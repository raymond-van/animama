"""audio.cpp speech for chat replies, through the owner's server (spec #962 R3, R5–R7).

Each reply segment is one request to the model the Anima's settings name, with
its voice, its clone's reference sent inline, or the model's own voice. A voice
is one the voices route lists: a built-in voice the model declares goes as the
``voice_id`` option, and a preset, cached voice or voice file the server lists
goes as the request's ``voice``.
The segment's text arrives without emoji or tags; the reply's speaking-style
sentence goes only to confirmed style models (R6), and the conversation
language only to models that take a ``language`` option.

audio.cpp declares no output rate, so a model's format is learned from a WAV
reply and cached per server address, version, model ID and file name (P5): the
first segment of a run on a model whose format is not known yet is requested as
a WAV, and later segments stream. A model that does not stream speaks every
segment as a WAV. Audio is downmixed to mono and cut into 0.2 s ``pcm_<rate>``
payloads at the model's own rate (P8), so a long segment spoken as one WAV
still arrives as many frames. At most ``AUDIOCPP_TTS_MAX_IN_FLIGHT``
requests run at once across the process. Every failure is an ``audiocpp_*``
code; the server's own text never leaves the client.
"""

from __future__ import annotations

import asyncio
import base64
from collections.abc import AsyncGenerator, AsyncIterator, Iterator, Mapping
from contextlib import aclosing
from dataclasses import dataclass, field
from typing import Any

from fastapi import status

from animama.adapters.repositories.sqlalchemy.audiocpp_settings_repo import SQLAlchemyAudiocppSettingsRepository
from animama.adapters.voice.audiocpp_client import (
    AUDIOCPP_BUSY,
    AUDIOCPP_INSUFFICIENT_MEMORY,
    AUDIOCPP_MODEL_MISSING,
    AUDIOCPP_STREAM_FAILED,
    AUDIOCPP_UNAUTHORIZED,
    AudiocppClient,
    AudiocppError,
    AudiocppModel,
    AudiocppSpeech,
    AudioFormat,
    speech_body,
)
from animama.app.voice_emotional_tone import gemini_speaking_style
from animama.domain.audiocpp import AudiocppFamily, AudiocppServerSettings
from animama.domain.request_principal import RequestPrincipal
from animama.logging_config import get_logger
from animama.product_http.chat.tts import AUDIOCPP_VOICE_MISSING
from animama.product_http.ports import AudiocppVoiceChoice, ProductRefusal
from animama.server.audiocpp import (
    AUDIOCPP_NO_POCKET_MODEL,
    AUDIOCPP_POCKET_MODEL_MISSING,
    AUDIOCPP_POCKET_MODEL_NOT_CHOSEN,
    AUDIOCPP_SERVER_NOT_SET,
    audiocpp_client,
    confirmed_style,
    discover,
    family_for,
    pocket_choice,
    takes_clones,
    voice_route,
)
from animama.server.deps import get_async_session_factory
from animama.server.finalized_speech import mono_pcm16, pcm_frame_bytes, pcm_output_format, pop_exact_pcm_frames

_log = get_logger("server.audiocpp_tts_service")

AUDIOCPP_TTS_MAX_IN_FLIGHT = 2
"""audio.cpp requests in flight across the process; others wait for a slot."""
AUDIOCPP_TTS_FAILED_TEXT = "audio.cpp text-to-speech failed."

_semaphore = asyncio.Semaphore(AUDIOCPP_TTS_MAX_IN_FLIGHT)
_formats: dict[tuple[str, str, str, str | None], AudioFormat] = {}
"""Each model's audio format, learned from a WAV reply, by server address, version, model ID and file."""
_REFUSAL_STATUS = {
    AUDIOCPP_SERVER_NOT_SET: status.HTTP_409_CONFLICT,
    AUDIOCPP_NO_POCKET_MODEL: status.HTTP_409_CONFLICT,
    AUDIOCPP_POCKET_MODEL_MISSING: status.HTTP_409_CONFLICT,
    AUDIOCPP_POCKET_MODEL_NOT_CHOSEN: status.HTTP_409_CONFLICT,
    AUDIOCPP_MODEL_MISSING: status.HTTP_404_NOT_FOUND,
    AUDIOCPP_VOICE_MISSING: status.HTTP_409_CONFLICT,
    AUDIOCPP_UNAUTHORIZED: status.HTTP_401_UNAUTHORIZED,
    AUDIOCPP_BUSY: status.HTTP_503_SERVICE_UNAVAILABLE,
    AUDIOCPP_INSUFFICIENT_MEMORY: status.HTTP_503_SERVICE_UNAVAILABLE,
}


def reset_audiocpp_formats() -> None:
    """Forget learned audio formats; tests call it between cases."""

    _formats.clear()


def _refusal(code: str) -> ProductRefusal:
    return ProductRefusal(_REFUSAL_STATUS.get(code, status.HTTP_502_BAD_GATEWAY), code)


@dataclass(frozen=True, slots=True)
class AudiocppFinalizedSpeech:
    """One reply segment ready to speak, at the model's rate (``output_format`` ``pcm_<rate>``)."""

    run_id: str
    model_id: str
    voice_id: str
    """The built-in voice, or ``clone`` or ``default``."""
    output_format: str
    audio_format: AudioFormat
    request: AudiocppSpeech = field(repr=False)
    client: AudiocppClient = field(repr=False)
    pcm: bytes | None = field(default=None, repr=False)
    """The segment's mono audio when it was already spoken as a WAV; otherwise it streams."""


def _language_option(family: AudiocppFamily | None, model: AudiocppModel, language_code: str | None) -> str | None:
    """The ``language`` option for the conversation language, when the family maps it and the model takes it."""

    if family is None or family.language_option is None or "language" not in model.options or not language_code:
        return None
    mapping = family.language_option
    primary = language_code.split("-", 1)[0]
    for key in (language_code, primary, *(key for key in mapping if key.split("-", 1)[0] == primary)):
        if key in mapping:
            return mapping[key]
    return None


def speech_request(
    model: AudiocppModel,
    voice: AudiocppVoiceChoice,
    *,
    text: str,
    emotional_tone: str | None,
    emotional_state: Mapping[str, Any] | None,
    language_code: str | None,
    listed_voices: frozenset[str] = frozenset(),
) -> AudiocppSpeech:
    """The request for one segment, sending only what the model takes; a voice it cannot use is refused.

    ``listed_voices`` are the presets, cached voices and voice files the server lists for the model.
    """

    family = family_for(model)
    options: dict[str, str | int | float | bool] = {}
    voice_name: str | None = None
    if voice.voice_id is not None:
        route = voice_route(model, voice.voice_id)
        if route == "name":
            # Pocket's voices go by name and live in the server's embeddings folder.
            voice_name = voice.voice_id
        elif route == "option":
            options["voice_id"] = voice.voice_id
            # Ming 3.0 takes a built-in voice only with its ``ip`` template.
            builtin_with = family.builtin_voice_with if family is not None else {}
            options.update({name: value for name, value in builtin_with.items() if name in model.options})
        elif route == "listed" and voice.voice_id in listed_voices:
            # A preset, cached voice or voice file the server names; it looks the name up itself.
            voice_name = voice.voice_id
        else:
            raise _refusal(AUDIOCPP_VOICE_MISSING)
    reference: bytes | None = None
    reference_text: str | None = None
    if voice.reference_wav is not None:
        # A model that does not take clones would ignore the reference and speak another voice (R7).
        if not takes_clones(model):
            raise _refusal(AUDIOCPP_VOICE_MISSING)
        if family is not None and family.reference_text == "required" and not voice.reference_text:
            raise _refusal(AUDIOCPP_VOICE_MISSING)
        reference = voice.reference_wav
        # The transcript goes only to a model that lists it.
        reference_text = voice.reference_text if "reference_text" in model.options else None
    language = _language_option(family, model, language_code)
    if language is not None:
        options["language"] = language
    if confirmed_style(model):
        options["instruct"] = gemini_speaking_style(emotional_tone=emotional_tone, emotional_state=emotional_state)
    return AudiocppSpeech(
        model_id=model.id,
        text=text,
        voice=voice_name,
        reference=reference,
        reference_text=reference_text,
        options=options,
    )


def _voice_label(voice: AudiocppVoiceChoice) -> str:
    if voice.voice_id is not None:
        return voice.voice_id
    return "clone" if voice.reference_wav is not None else "default"


class LocalAudiocppSpeech:
    """The local composition's audio.cpp speech port (``ChatTurnServices.audiocpp_speech``).

    One instance serves one reply: the server's saved address is read on the
    first segment and kept for the rest.
    """

    def __init__(self, app: Any) -> None:
        self._app = app
        self._settings: AudiocppServerSettings | None = None
        self._listed: dict[str, frozenset[str]] = {}

    async def _server(self) -> AudiocppServerSettings:
        if self._settings is None:
            async with get_async_session_factory(self._app)() as session:
                self._settings = await SQLAlchemyAudiocppSettingsRepository(session).get()
            if self._settings is None:
                raise _refusal(AUDIOCPP_SERVER_NOT_SET)
        return self._settings

    async def check_server(self) -> None:
        await self._server()

    async def pocket_model(self) -> str:
        settings = await self._server()
        try:
            discovery = await discover(self._app, settings)
        except AudiocppError as exc:
            raise _refusal(exc.code) from None
        model, reason = pocket_choice(settings, discovery.models)
        if model is None:
            raise _refusal(reason or AUDIOCPP_NO_POCKET_MODEL)
        return model.id

    async def _listed_voices(self, client: AudiocppClient, model: AudiocppModel) -> frozenset[str]:
        """The voices the server lists for ``model``, asked once per reply."""

        if model.id not in self._listed:
            try:
                self._listed[model.id] = frozenset(await client.voices(model.id))
            except AudiocppError as exc:
                raise _refusal(exc.code) from None
        return self._listed[model.id]

    async def prepare_finalized(
        self,
        principal: RequestPrincipal,
        *,
        voice: AudiocppVoiceChoice,
        run_id: str,
        text: str,
        emotional_tone: str | None,
        emotional_state: dict[str, int] | None,
        language_code: str | None = None,
    ) -> AudiocppFinalizedSpeech:
        settings = await self._server()
        try:
            discovery = await discover(self._app, settings)
        except AudiocppError as exc:
            raise _refusal(exc.code) from None
        model = next((model for model in discovery.models if model.id == voice.model_id), None)
        if model is None:
            raise _refusal(AUDIOCPP_MODEL_MISSING)
        client = audiocpp_client(self._app, settings)
        listed = (
            await self._listed_voices(client, model)
            if voice.voice_id is not None and voice_route(model, voice.voice_id) == "listed"
            else frozenset()
        )
        request = speech_request(
            model,
            voice,
            text=text,
            emotional_tone=emotional_tone,
            emotional_state=emotional_state,
            language_code=language_code,
            listed_voices=listed,
        )
        # Refuse a request the client would refuse, before any audio is asked for.
        speech_body(request, streaming=model.streaming)
        key = (settings.base_url, discovery.health.version, model.id, model.file_name)
        audio_format = _formats.get(key)
        pcm: bytes | None = None
        if audio_format is None or not model.streaming:
            try:
                async with _semaphore:
                    audio_format, wav_pcm = await client.synthesize(request)
            except AudiocppError as exc:
                _log.info("audio.cpp speech failed", run_id=run_id, model_id=model.id, code=exc.code)
                raise _refusal(exc.code) from None
            _formats[key] = audio_format
            pcm = mono_pcm16(wav_pcm, audio_format.channels)
        return AudiocppFinalizedSpeech(
            run_id=run_id,
            model_id=model.id,
            voice_id=_voice_label(voice),
            output_format=pcm_output_format(audio_format.rate),
            audio_format=audio_format,
            request=request,
            client=client,
            pcm=pcm,
        )

    def stream_finalized(self, prepared: Any) -> AsyncIterator[dict[str, Any]]:
        return stream_audiocpp_finalized_speech(prepared)


def _audio_payload(prepared: AudiocppFinalizedSpeech, audio: bytes) -> dict[str, Any]:
    return {
        "type": "audio",
        "run_id": prepared.run_id,
        "model_id": prepared.model_id,
        "output_format": prepared.output_format,
        "audio_base64": base64.b64encode(audio).decode("ascii"),
    }


def _drain(prepared: AudiocppFinalizedSpeech, buffer: bytearray, *, force: bool) -> Iterator[dict[str, Any]]:
    """Cut ``buffer`` into 0.2 s frames, and with ``force`` send what remains as a last, shorter one."""

    for frame in pop_exact_pcm_frames(buffer, pcm_frame_bytes(prepared.audio_format.rate), force=force):
        yield _audio_payload(prepared, frame)


async def stream_audiocpp_finalized_speech(
    prepared: AudiocppFinalizedSpeech,
) -> AsyncGenerator[dict[str, Any], None]:
    """Stream one segment as ``audio`` payloads, then ``done``, or one ``error`` with its code.

    Closing the generator, as a cancelled reply does, closes the server's stream.
    """

    final = {"run_id": prepared.run_id, "model_id": prepared.model_id, "output_format": prepared.output_format}
    if prepared.pcm is not None:
        for payload in _drain(prepared, bytearray(prepared.pcm), force=True):
            yield payload
        yield {"type": "done", **final}
        return
    channels = prepared.audio_format.channels
    sample_bytes = 2 * channels
    buffer = bytearray()
    carry = b""
    async with _semaphore:
        try:
            async with aclosing(prepared.client.stream(prepared.request)) as chunks:
                async for chunk in chunks:
                    data = carry + chunk
                    whole = len(data) - len(data) % sample_bytes
                    carry = data[whole:]
                    buffer += mono_pcm16(data[:whole], channels)
                    for payload in _drain(prepared, buffer, force=False):
                        yield payload
        except AudiocppError as exc:
            _log.info(
                "audio.cpp speech stream failed", run_id=prepared.run_id, model_id=prepared.model_id, code=exc.code
            )
            # The audio that arrived before the failure still plays; the reply then says why it stopped.
            for payload in _drain(prepared, buffer, force=True):
                yield payload
            yield {"type": "error", **final, "error": AUDIOCPP_TTS_FAILED_TEXT, "code": exc.code}
            return
    for payload in _drain(prepared, buffer, force=True):
        yield payload
    yield {"type": "done", **final}


__all__ = [
    "AUDIOCPP_STREAM_FAILED",
    "AUDIOCPP_TTS_MAX_IN_FLIGHT",
    "AudiocppFinalizedSpeech",
    "LocalAudiocppSpeech",
    "reset_audiocpp_formats",
    "speech_request",
    "stream_audiocpp_finalized_speech",
]
