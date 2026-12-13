"""HTTP client for an audio.cpp server the installation owner runs (spec #962).

Only the backend talks to the server, and only to the one configured base URL;
the bearer token, when the owner gave one, travels only there. The server has
no security model of its own, so this client never asks it to touch the file
system: built-in voices go by name, recordings go inline as base64 WAV, and
only the few request options Animama uses (``SENT_OPTIONS``) may be sent.

Responses are untrusted input. Requests ask for uncompressed replies, a reply
with any content encoding is refused unread (a compressed body can expand
without limit before a byte cap could apply), every body is read raw with a
byte cap, and every exchange has an overall deadline: a few seconds for
discovery, ``SEGMENT_DEADLINE_SECONDS`` for one speech segment. A speech stream
also has line and event limits. Every failure maps to a stable ``audiocpp_*``
code: a refused connection is ``audiocpp_server_unreachable`` and no answer
within the deadline ``audiocpp_busy``; once a speech reply has begun, any
failure (a stall, a dropped connection, the deadline) is
``audiocpp_stream_failed``. The server's own error messages can contain host
paths, so they never leave this module.
"""

from __future__ import annotations

import asyncio
import base64
import io
import json
import re
import time
import wave
from collections.abc import AsyncGenerator, Mapping
from contextlib import aclosing
from dataclasses import dataclass, field
from pathlib import PurePosixPath, PureWindowsPath
from typing import Any, cast

import httpx

from animama.domain.audiocpp import is_audiocpp_model_id, is_builtin_voice_id

AUDIOCPP_SERVER_UNREACHABLE = "audiocpp_server_unreachable"
AUDIOCPP_UNAUTHORIZED = "audiocpp_unauthorized"
AUDIOCPP_UNSUPPORTED_SERVER = "audiocpp_unsupported_server"
AUDIOCPP_MODEL_MISSING = "audiocpp_model_missing"
AUDIOCPP_MODEL_FAILED = "audiocpp_model_failed"
AUDIOCPP_INSUFFICIENT_MEMORY = "audiocpp_insufficient_memory"
AUDIOCPP_BUSY = "audiocpp_busy"
AUDIOCPP_STREAM_FAILED = "audiocpp_stream_failed"
AUDIOCPP_VOICE_MISSING = "audiocpp_voice_missing"

MAX_MODELS = 256
MAX_VOICES = 2048
MAX_JSON_BYTES = 4 * 1024 * 1024
MAX_ERROR_BYTES = 64 * 1024
"""Enough of an error body to classify it; the rest is never read."""
MAX_SSE_LINE_BYTES = 8 * 1024 * 1024
"""One event line, which holds one base64 audio delta."""
MAX_SSE_EVENTS = 100_000
SEGMENT_DEADLINE_SECONDS = 300.0
"""The longest one speech segment may take from request to last byte, however the server sends."""
DISCOVERY_DEADLINE_SECONDS = 5.0
"""The longest a health, model or voice list exchange may take in all."""
ERROR_BODY_SECONDS = 5.0
"""How long an error body may take to read before it is classified by its status alone."""
MAX_TEXT_CHARACTERS = 4000
MAX_REFERENCE_BYTES = 5 * 1024 * 1024
"""audio.cpp's own limit for a decoded inline reference."""
DEFAULT_MAX_PCM_BYTES = 2 * 60 * 48_000 * 2 * 2
"""Two minutes of 48 kHz stereo 16-bit audio: far beyond one speech segment."""
MAX_COUNT_OPTION = 1_000_000
STREAM_TIMEOUT = httpx.Timeout(120.0, connect=3.0)
SYNTHESIS_TIMEOUT = httpx.Timeout(SEGMENT_DEADLINE_SECONDS, connect=3.0)
"""A WAV reply arrives only when the whole segment is spoken, so a slow model may send nothing for minutes."""
DISCOVERY_TIMEOUT = httpx.Timeout(3.0, connect=1.0)
"""Health and model lists are metadata on this computer; a slow answer means the server is stuck."""

SENT_OPTIONS = frozenset({"voice_id", "template_name", "language", "instruct", "max_tokens", "max_frames"})
"""The only request options Animama sends. audio.cpp also has options that take server
paths (voice files, LoRA weights, shared libraries, reference audio), so any other name
is refused rather than recognised by its spelling."""
_OPTION_TYPES = frozenset({"bool", "int", "float", "string", "enum", "string_list", "float_list"})
"""Parameter types that never name a server path; ``path``, ``audio_path``, their lists, untyped and
unknown types are left out of discovery."""
_NAME_OPTIONS = frozenset({"template_name", "language"})
_COUNT_OPTIONS = frozenset({"max_tokens", "max_frames"})
_UNENCODED = frozenset({"", "identity"})

_NAME = re.compile(r"^[A-Za-z0-9_.-]{1,128}$")
"""Model, family, template, language and file-backed voice names (Pocket's live in ``embeddings/``)."""
_OPTION_NAME = re.compile(r"^[a-z][a-z0-9_]{0,63}$")
_ALLOWED_BODY_FIELDS = frozenset(
    {"model", "input", "voice", "voice_ref", "reference_text", "options", "seed", "response_format", "stream_format"}
)


class AudiocppError(Exception):
    """A failed exchange, with a stable ``code``; never carries the server's message."""

    def __init__(self, code: str, *, status: int | None = None) -> None:
        super().__init__(code if status is None else f"{code} (HTTP {status})")
        self.code = code
        self.status = status


@dataclass(frozen=True, slots=True)
class AudiocppHealth:
    version: str
    git: str | None = None


@dataclass(frozen=True, slots=True)
class AudiocppModel:
    """One text-to-speech model the server reports, without its host directories."""

    id: str
    family: str
    streaming: bool
    file_name: str | None
    voice_ids: tuple[str, ...] = ()
    """Built-in voices: the values of the model's ``voice_id`` request parameter."""
    options: frozenset[str] = frozenset()
    """Request options the model accepts, without those that take a server path."""


@dataclass(frozen=True, slots=True)
class AudioFormat:
    rate: int
    channels: int


@dataclass(frozen=True, slots=True)
class AudiocppSpeech:
    """One speech request. ``voice`` (a built-in name) and ``reference`` (a WAV) exclude each other."""

    model_id: str
    text: str
    voice: str | None = None
    reference: bytes | None = field(default=None, repr=False)
    reference_text: str | None = None
    options: Mapping[str, str | int | float | bool] = field(default_factory=dict)
    seed: int | None = None


class AudiocppClient:
    """One owner-configured server. ``transport`` is a test seam, never request input."""

    def __init__(self, base_url: str, *, token: str | None, transport: httpx.AsyncBaseTransport | None = None) -> None:
        self._base_url = base_url.rstrip("/")
        self._token = token
        self._transport = transport

    def __repr__(self) -> str:
        return f"AudiocppClient({self._base_url!r}, token={'set' if self._token else 'none'})"

    async def health(self) -> AudiocppHealth:
        payload = await self._get_json("/health")
        version = payload.get("version") if isinstance(payload, dict) else None
        if payload.get("status") != "ok" or not isinstance(version, str) or not 0 < len(version) <= 64:
            raise AudiocppError(AUDIOCPP_UNSUPPORTED_SERVER)
        git = payload.get("git")
        return AudiocppHealth(version=version, git=git if isinstance(git, str) and len(git) <= 64 else None)

    async def models(self) -> list[AudiocppModel]:
        """The server's text-to-speech models, with their request parameters."""

        payload = await self._get_json("/v1/models", params={"include_params": "true"})
        data = payload.get("data") if isinstance(payload, dict) else None
        if not isinstance(data, list) or len(data) > MAX_MODELS:
            raise AudiocppError(AUDIOCPP_UNSUPPORTED_SERVER)
        models = []
        for entry in data:
            model = _model(entry)
            if model is not None:
                models.append(model)
        return models

    async def voices(self, model_id: str) -> tuple[str, ...]:
        """Voices the server lists for a model: presets, a voice folder and a package's voice files."""

        payload = await self._get_json("/v1/audio/voices", params={"model": _checked_model_id(model_id)})
        names = payload.get("voices") if isinstance(payload, dict) else None
        if not isinstance(names, list) or len(names) > MAX_VOICES:
            raise AudiocppError(AUDIOCPP_UNSUPPORTED_SERVER)
        # Only names a request may send as ``voice``.
        return tuple(name for name in names if _is_voice_name(name))

    async def synthesize(self, speech: AudiocppSpeech) -> tuple[AudioFormat, bytes]:
        """Speak one segment as a WAV and return its format and PCM16 frames."""

        body = speech_body(speech, streaming=False)
        answered = False
        try:
            async with asyncio.timeout(SEGMENT_DEADLINE_SECONDS), self._client(SYNTHESIS_TIMEOUT) as client:
                try:
                    async with client.stream(
                        "POST", f"{self._base_url}/v1/audio/speech", json=body, headers=self._headers()
                    ) as response:
                        answered = True
                        if response.status_code != 200:
                            raise await _status_error(response, discovery=False)
                        content, complete = await _read_up_to(
                            response, DEFAULT_MAX_PCM_BYTES + 4096, code=AUDIOCPP_STREAM_FAILED
                        )
                except (httpx.HTTPError, httpx.InvalidURL) as exc:
                    raise _speech_failure(exc, answered=answered) from None
        except TimeoutError:
            raise AudiocppError(AUDIOCPP_STREAM_FAILED if answered else AUDIOCPP_BUSY) from None
        if not complete:
            raise AudiocppError(AUDIOCPP_STREAM_FAILED)
        return _wav(content)

    async def stream(
        self, speech: AudiocppSpeech, *, max_pcm_bytes: int = DEFAULT_MAX_PCM_BYTES
    ) -> AsyncGenerator[bytes, None]:
        """Speak one segment and yield PCM16 chunks as they arrive; closing the iterator cancels it."""

        body = speech_body(speech, streaming=True)
        received = 0
        events = 0
        done = False
        # One deadline covers the request, the headers and every byte of the stream. Each wait is
        # bounded separately, since a timeout cannot span this generator's yields.
        deadline = time.monotonic() + SEGMENT_DEADLINE_SECONDS
        answered = False
        async with self._client(STREAM_TIMEOUT) as client:
            try:
                request = client.build_request(
                    "POST", f"{self._base_url}/v1/audio/speech", json=body, headers=self._headers()
                )
                try:
                    response = await asyncio.wait_for(client.send(request, stream=True), _remaining(deadline))
                except TimeoutError:
                    raise AudiocppError(AUDIOCPP_BUSY) from None
                answered = True
                try:
                    if response.status_code != 200:
                        raise await _status_error(response, discovery=False, deadline=deadline)
                    async with aclosing(_sse_lines(response, deadline)) as lines:
                        async for line in lines:
                            if not line.startswith(b"data: "):
                                continue
                            data = line[len(b"data: ") :]
                            if data == b"[DONE]":
                                break
                            events += 1
                            if events > MAX_SSE_EVENTS:
                                raise AudiocppError(AUDIOCPP_STREAM_FAILED)
                            event = _event(data)
                            kind = event.get("type")
                            if kind == "speech.audio.delta":
                                chunk = _audio(event)
                                received += len(chunk)
                                if received > max_pcm_bytes:
                                    raise AudiocppError(AUDIOCPP_STREAM_FAILED)
                                if chunk:
                                    yield chunk
                            elif kind == "speech.audio.done":
                                done = True
                            elif kind == "error":
                                raise AudiocppError(_stream_error_code(event))
                finally:
                    await response.aclose()
            except (httpx.HTTPError, httpx.InvalidURL) as exc:
                raise _speech_failure(exc, answered=answered) from None
        if not done:
            raise AudiocppError(AUDIOCPP_STREAM_FAILED)

    def _headers(self) -> dict[str, str]:
        return {"Authorization": f"Bearer {self._token}"} if self._token else {}

    def _client(self, timeout: httpx.Timeout) -> httpx.AsyncClient:
        # No proxies from the environment and no redirects: requests go only to the configured server.
        # Uncompressed replies only; _chunks refuses any encoding a server sends anyway.
        return httpx.AsyncClient(
            transport=self._transport,
            timeout=timeout,
            trust_env=False,
            follow_redirects=False,
            headers={"Accept-Encoding": "identity"},
        )

    async def _get_json(self, path: str, *, params: Mapping[str, str] | None = None) -> dict[str, Any]:
        try:
            async with asyncio.timeout(DISCOVERY_DEADLINE_SECONDS), self._client(DISCOVERY_TIMEOUT) as client:
                try:
                    async with client.stream(
                        "GET", f"{self._base_url}{path}", params=params, headers=self._headers()
                    ) as response:
                        if response.status_code != 200:
                            raise await _status_error(response, discovery=True)
                        content, complete = await _read_up_to(
                            response, MAX_JSON_BYTES, code=AUDIOCPP_UNSUPPORTED_SERVER
                        )
                except (httpx.HTTPError, httpx.InvalidURL) as exc:
                    raise _transport_error(exc) from None
        except TimeoutError:
            raise AudiocppError(AUDIOCPP_BUSY) from None
        if not complete:
            raise AudiocppError(AUDIOCPP_UNSUPPORTED_SERVER)
        try:
            payload = json.loads(content)
        except (ValueError, RecursionError):
            raise AudiocppError(AUDIOCPP_UNSUPPORTED_SERVER) from None
        if not isinstance(payload, dict):
            raise AudiocppError(AUDIOCPP_UNSUPPORTED_SERVER)
        return payload


def speech_body(speech: AudiocppSpeech, *, streaming: bool) -> dict[str, Any]:
    """Build a request body from allowlisted fields, refusing anything that could name a file."""

    if not speech.text.strip() or len(speech.text) > MAX_TEXT_CHARACTERS:
        raise ValueError("speech text must be 1 to 4000 characters")
    body: dict[str, Any] = {"model": _checked_model_id(speech.model_id), "input": speech.text}
    if speech.voice is not None and speech.reference is not None:
        raise ValueError("a speech request takes a voice name or a reference, not both")
    if speech.voice is not None:
        body["voice"] = _checked_name(speech.voice, "voice")
    if speech.reference is not None:
        if not 0 < len(speech.reference) <= MAX_REFERENCE_BYTES:
            raise ValueError("a voice reference must be 1 byte to 5 MiB")
        body["voice_ref"] = {"type": "base64", "data": base64.b64encode(speech.reference).decode()}
        if speech.reference_text:
            body["reference_text"] = speech.reference_text[:MAX_TEXT_CHARACTERS]
    options = {name: _checked_option(name, value) for name, value in speech.options.items()}
    if options:
        body["options"] = options
    if speech.seed is not None:
        body["seed"] = int(speech.seed)
    if streaming:
        body |= {"response_format": "pcm", "stream_format": "sse"}
    assert body.keys() <= _ALLOWED_BODY_FIELDS
    return body


def _is_voice_name(value: object) -> bool:
    """A name the server looks up as a voice: ASCII, with no separator and no ``..``."""

    return isinstance(value, str) and bool(_NAME.fullmatch(value)) and ".." not in value


def _checked_name(value: str, what: str) -> str:
    if not _is_voice_name(value):
        raise ValueError(f"invalid {what} name")
    return value


def _checked_model_id(value: str) -> str:
    if not is_audiocpp_model_id(value):
        raise ValueError("invalid model ID")
    return value


def _checked_option(name: str, value: object) -> str | int | float | bool:
    """An allowlisted option with a value of its kind: a name, a positive count or a short sentence."""

    if name not in SENT_OPTIONS:
        raise ValueError(f"option {name!r} is not one Animama sends")
    if name == "voice_id":
        if is_builtin_voice_id(value):
            return cast(str, value)
        raise ValueError("option 'voice_id' must be a voice name")
    if name in _NAME_OPTIONS:
        # Templates and languages are names, never paths.
        if isinstance(value, str) and _NAME.fullmatch(value) and ".." not in value:
            return value
        raise ValueError(f"option {name!r} must be a name")
    if name in _COUNT_OPTIONS:
        if isinstance(value, int) and not isinstance(value, bool) and 0 < value <= MAX_COUNT_OPTION:
            return value
        raise ValueError(f"option {name!r} must be a positive count")
    if isinstance(value, str) and 0 < len(value) <= MAX_TEXT_CHARACTERS:
        return value
    raise ValueError(f"option {name!r} must be a short sentence")


def _model(entry: object) -> AudiocppModel | None:
    if not isinstance(entry, dict):
        raise AudiocppError(AUDIOCPP_UNSUPPORTED_SERVER)
    model_id, family, task, mode = (entry.get(key) for key in ("id", "family", "task", "mode"))
    if not (isinstance(model_id, str) and isinstance(family, str) and isinstance(task, str) and isinstance(mode, str)):
        raise AudiocppError(AUDIOCPP_UNSUPPORTED_SERVER)
    if task != "tts" or not is_audiocpp_model_id(model_id) or not _NAME.fullmatch(family):
        return None
    params = entry.get("params")
    names: set[str] = set()
    voice_ids: tuple[str, ...] = ()
    if isinstance(params, list):
        for param in params[:256]:
            if not isinstance(param, dict) or not isinstance(param.get("name"), str):
                continue
            param_type = param.get("type")
            if not isinstance(param_type, str) or param_type not in _OPTION_TYPES:
                continue
            names.add(param["name"])
            values = param.get("values")
            if param["name"] == "voice_id" and isinstance(values, list):
                voice_ids = tuple(v for v in values[:MAX_VOICES] if is_builtin_voice_id(v))
    return AudiocppModel(
        id=model_id,
        family=family,
        streaming=mode == "streaming",
        file_name=_file_name(entry.get("path")),
        voice_ids=voice_ids,
        options=frozenset(name for name in names if _OPTION_NAME.fullmatch(name)),
    )


def _file_name(path: object) -> str | None:
    if not isinstance(path, str) or not path:
        return None
    name = PureWindowsPath(path).name if "\\" in path else PurePosixPath(path).name
    return name[:255] or None


def _event(data: bytes) -> dict[str, Any]:
    try:
        event = json.loads(data)
    except (ValueError, RecursionError):
        raise AudiocppError(AUDIOCPP_STREAM_FAILED) from None
    if not isinstance(event, dict):
        raise AudiocppError(AUDIOCPP_STREAM_FAILED)
    return event


def _audio(event: dict[str, Any]) -> bytes:
    encoded = event.get("audio")
    if not isinstance(encoded, str):
        raise AudiocppError(AUDIOCPP_STREAM_FAILED)
    try:
        chunk = base64.b64decode(encoded, validate=True)
    except ValueError:
        raise AudiocppError(AUDIOCPP_STREAM_FAILED) from None
    return chunk


def _voice_missing(message: object) -> bool:
    """Whether a server message says a voice file is missing (Pocket voices live in ``embeddings/``).

    Model weights also fail with safetensors messages; those are model failures, not missing voices.
    """

    return (
        isinstance(message, str)
        and "failed to open safetensors file" in message
        and ("/embeddings/" in message or "\\embeddings\\" in message)
    )


def _stream_error_code(event: dict[str, Any]) -> str:
    error = event.get("error")
    message = error.get("message") if isinstance(error, dict) else None
    return AUDIOCPP_VOICE_MISSING if _voice_missing(message) else AUDIOCPP_STREAM_FAILED


def _remaining(deadline: float) -> float:
    """Seconds left before ``deadline``; a wait that starts after it fails at once."""

    return max(deadline - time.monotonic(), 0.0)


async def _chunks(response: httpx.Response, *, deadline: float | None, code: str) -> AsyncGenerator[bytes, None]:
    """The body exactly as received, never decoded; ``deadline`` bounds the whole read with ``code``.

    httpx decodes a declared content encoding before a caller sees any bytes, and a compressed
    body can expand without limit, so a reply with an encoding is refused before its body is read.
    audio.cpp never compresses its replies.
    """

    if response.headers.get("content-encoding", "").strip().lower() not in _UNENCODED:
        raise AudiocppError(AUDIOCPP_UNSUPPORTED_SERVER)
    # httpx types aiter_raw as an iterator; it is an async generator, closed below.
    raw = cast(AsyncGenerator[bytes, None], response.aiter_raw())
    try:
        while True:
            try:
                if deadline is None:
                    chunk = await anext(raw)
                else:
                    if _remaining(deadline) <= 0:
                        raise AudiocppError(code)
                    chunk = await asyncio.wait_for(anext(raw), _remaining(deadline))
            except StopAsyncIteration:
                return
            except TimeoutError:
                raise AudiocppError(code) from None
            except httpx.StreamError:
                # A body already read or closed: never the case for a reply from a connection.
                raise AudiocppError(AUDIOCPP_UNSUPPORTED_SERVER) from None
            yield chunk
    finally:
        await raw.aclose()


async def _read_up_to(
    response: httpx.Response, limit: int, *, code: str, deadline: float | None = None
) -> tuple[bytes, bool]:
    """Read at most ``limit`` bytes of a body; ``False`` means it was longer and the rest was not read."""

    content = bytearray()
    async with aclosing(_chunks(response, deadline=deadline, code=code)) as chunks:
        async for chunk in chunks:
            content += chunk
            if len(content) > limit:
                return bytes(content[:limit]), False
    return bytes(content), True


async def _sse_lines(response: httpx.Response, deadline: float) -> AsyncGenerator[bytes, None]:
    """Split an event stream into lines, refusing a line longer than one audio delta can be."""

    buffer = bytearray()
    async with aclosing(_chunks(response, deadline=deadline, code=AUDIOCPP_STREAM_FAILED)) as chunks:
        async for chunk in chunks:
            buffer += chunk
            while (end := buffer.find(b"\n")) >= 0:
                line = bytes(buffer[:end]).rstrip(b"\r")
                del buffer[: end + 1]
                yield line
            if len(buffer) > MAX_SSE_LINE_BYTES:
                raise AudiocppError(AUDIOCPP_STREAM_FAILED)
    if buffer:
        yield bytes(buffer).rstrip(b"\r")


async def _status_error(response: httpx.Response, *, discovery: bool, deadline: float | None = None) -> AudiocppError:
    """Classify a non-200 answer from a bounded, briefly timed read of its body."""

    status = response.status_code
    if status in (401, 403):
        return AudiocppError(AUDIOCPP_UNAUTHORIZED, status=status)
    if discovery or status == 404:
        # Health, model and voice lists answer 200; anything else is not a usable audio.cpp server.
        return AudiocppError(AUDIOCPP_UNSUPPORTED_SERVER, status=status)
    read_until = time.monotonic() + ERROR_BODY_SECONDS
    try:
        body, _ = await _read_up_to(
            response,
            MAX_ERROR_BYTES,
            code=AUDIOCPP_MODEL_FAILED,
            deadline=read_until if deadline is None else min(read_until, deadline),
        )
    except (AudiocppError, httpx.HTTPError):
        # A compressed, slow or broken error body is classified by its status alone.
        body = b""
    error_type, message = "", ""
    try:
        error = json.loads(body).get("error")
        if isinstance(error, dict):
            error_type = str(error.get("type") or "")
            message = str(error.get("message") or "")
    except (ValueError, AttributeError, RecursionError):
        pass
    if status == 503 and error_type == "insufficient_memory":
        return AudiocppError(AUDIOCPP_INSUFFICIENT_MEMORY, status=status)
    if status == 503:
        return AudiocppError(AUDIOCPP_BUSY, status=status)
    if message.startswith("unknown model id"):
        return AudiocppError(AUDIOCPP_MODEL_MISSING, status=status)
    if _voice_missing(message):
        return AudiocppError(AUDIOCPP_VOICE_MISSING, status=status)
    return AudiocppError(AUDIOCPP_MODEL_FAILED, status=status)


def _speech_failure(exc: httpx.HTTPError | httpx.InvalidURL, *, answered: bool) -> AudiocppError:
    """A speech exchange's transport failure: before any answer as for discovery, after it a failed stream."""

    return AudiocppError(AUDIOCPP_STREAM_FAILED) if answered else _transport_error(exc)


def _transport_error(exc: httpx.HTTPError | httpx.InvalidURL) -> AudiocppError:
    if isinstance(exc, httpx.ConnectError | httpx.ConnectTimeout):
        return AudiocppError(AUDIOCPP_SERVER_UNREACHABLE)
    if isinstance(exc, httpx.TimeoutException):
        return AudiocppError(AUDIOCPP_BUSY)
    return AudiocppError(AUDIOCPP_SERVER_UNREACHABLE)


def _wav(content: bytes) -> tuple[AudioFormat, bytes]:
    try:
        with wave.open(io.BytesIO(content)) as audio:
            if audio.getsampwidth() != 2 or audio.getcomptype() != "NONE":
                raise AudiocppError(AUDIOCPP_UNSUPPORTED_SERVER)
            audio_format = AudioFormat(rate=audio.getframerate(), channels=audio.getnchannels())
            frames = audio.readframes(audio.getnframes())
    except (wave.Error, EOFError):
        raise AudiocppError(AUDIOCPP_UNSUPPORTED_SERVER) from None
    if not 8_000 <= audio_format.rate <= 192_000 or not 1 <= audio_format.channels <= 2:
        raise AudiocppError(AUDIOCPP_UNSUPPORTED_SERVER)
    return audio_format, frames


__all__ = [
    "SENT_OPTIONS",
    "AUDIOCPP_BUSY",
    "AUDIOCPP_INSUFFICIENT_MEMORY",
    "AUDIOCPP_MODEL_FAILED",
    "AUDIOCPP_MODEL_MISSING",
    "AUDIOCPP_SERVER_UNREACHABLE",
    "AUDIOCPP_STREAM_FAILED",
    "AUDIOCPP_UNAUTHORIZED",
    "AUDIOCPP_UNSUPPORTED_SERVER",
    "AUDIOCPP_VOICE_MISSING",
    "DEFAULT_MAX_PCM_BYTES",
    "MAX_MODELS",
    "AudioFormat",
    "AudiocppClient",
    "AudiocppError",
    "AudiocppHealth",
    "AudiocppModel",
    "AudiocppSpeech",
    "speech_body",
]
