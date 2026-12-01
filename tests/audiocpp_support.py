"""A fake audio.cpp server for tests, served through ``httpx.MockTransport``.

It answers the routes Animama uses with the shapes the live contract test pins
(``tests/live/test_audiocpp_contract.py``): ``/health``, ``/v1/models`` with
request parameters, ``/v1/audio/voices`` and ``/v1/audio/speech`` as WAV or SSE.
Every request is recorded so tests can check what was sent, including headers.

``StreamedTransport`` delivers each reply the way a connection does, in small
chunks that were never read in advance, so tests exercise the client's real
read path (raw bytes, deadlines and the end of a body).
"""

from __future__ import annotations

import base64
import io
import json
import math
import wave
from collections.abc import AsyncIterator, Callable, Coroutine
from dataclasses import dataclass, field
from typing import Any

import httpx

POCKET = {
    "id": "pocket",
    "family": "pocket_tts",
    "task": "tts",
    "mode": "streaming",
    "path": "/models/PocketTTS-GGUF/english/pocket-tts-english-q8_0.gguf",
    "params": [{"name": "seed", "type": "int"}, {"name": "max_frames", "type": "int"}],
}
QWEN3_CUSTOMVOICE = {
    "id": "qwen3",
    "family": "qwen3_tts",
    "task": "tts",
    "mode": "streaming",
    "path": "/models/Qwen3-TTS-12Hz-1.7B-CustomVoice-GGUF/qwen3-tts-12hz-1.7b-customvoice-q8_0.gguf",
    "params": [
        {"name": "language", "type": "string"},
        {"name": "instruct", "type": "string"},
        {"name": "reference_text", "type": "string"},
        {"name": "voice_id", "type": "enum", "values": ["ryan", "serena"]},
        {"name": "max_tokens", "type": "int"},
    ],
}
MING = {
    "id": "ming",
    "family": "ming3_tts",
    "task": "tts",
    "mode": "offline",
    "path": "/models/Ming-3.0-TTS-0.5B-GGUF/ming-3.0-tts-0.5b-q8_0.gguf",
    "params": [
        {"name": "template_name", "type": "enum", "values": ["tts", "ip"]},
        {"name": "language", "type": "string"},
        {"name": "voice_id", "type": "enum", "values": ["US_Emma"]},
        {"name": "reference_text", "type": "string"},
    ],
}
UNKNOWN_FAMILY = {
    "id": "future",
    "family": "future_tts",
    "task": "tts",
    "mode": "streaming",
    "path": "/models/future.gguf",
    "params": [],
}
TRANSCRIBER = {"id": "asr", "family": "sense_asr", "task": "asr", "mode": "offline", "path": "/m/s.gguf", "params": []}


class ChunkedBody(httpx.AsyncByteStream):
    """A finite body sent in ``chunk_size`` pieces, so lines and JSON arrive split across reads."""

    def __init__(self, content: bytes, *, chunk_size: int = 1000) -> None:
        self.content = content
        self.chunk_size = chunk_size

    async def __aiter__(self) -> AsyncIterator[bytes]:
        for start in range(0, len(self.content), self.chunk_size):
            yield self.content[start : start + self.chunk_size]


Handler = Callable[[httpx.Request], httpx.Response] | Callable[[httpx.Request], Coroutine[None, None, httpx.Response]]


class StreamedTransport(httpx.AsyncBaseTransport):
    """A mock transport whose replies stream like a connection's instead of arriving pre-read.

    httpx reads a reply built from ``content=`` or ``json=`` at once, which a reply
    from a connection never is; such a reply is re-sent here as a fresh chunked body,
    so the same reply object can answer many requests. A reply built with ``stream=``
    passes through unchanged.
    """

    def __init__(self, handler: Handler, *, chunk_size: int = 1000) -> None:
        self._mock = httpx.MockTransport(handler)
        self._chunk_size = chunk_size

    async def handle_async_request(self, request: httpx.Request) -> httpx.Response:
        response = await self._mock.handle_async_request(request)
        if not response.is_stream_consumed:
            return response
        return httpx.Response(
            response.status_code,
            headers=response.headers,
            stream=ChunkedBody(response.content, chunk_size=self._chunk_size),
        )


def wav_bytes(*, rate: int = 24_000, channels: int = 1, seconds: float = 0.2) -> bytes:
    """A short 16-bit WAV of a quiet tone."""

    frames = bytearray()
    for index in range(int(rate * seconds)):
        sample = int(3000 * math.sin(2 * math.pi * 220 * index / rate)).to_bytes(2, "little", signed=True)
        frames += sample * channels
    buffer = io.BytesIO()
    with wave.open(buffer, "wb") as audio:
        audio.setnchannels(channels)
        audio.setsampwidth(2)
        audio.setframerate(rate)
        audio.writeframes(bytes(frames))
    return buffer.getvalue()


def sse_body(events: list[dict[str, Any] | str]) -> bytes:
    lines = []
    for event in events:
        data = event if isinstance(event, str) else json.dumps(event)
        lines.append(f"data: {data}\n\n")
    return "".join(lines).encode()


def pcm_events(pcm: bytes, *, chunks: int = 2) -> list[dict[str, Any] | str]:
    size = max(2, len(pcm) // chunks // 2 * 2)
    deltas: list[dict[str, Any] | str] = [
        {"type": "speech.audio.delta", "audio": base64.b64encode(pcm[i : i + size]).decode()}
        for i in range(0, len(pcm), size)
    ]
    return [*deltas, {"type": "speech.audio.done", "timing": {"ttft_ms": 12.5}}, "[DONE]"]


@dataclass
class FakeAudiocppServer:
    """Configurable responses; ``requests`` records every request the client sent."""

    models: list[dict[str, Any]] = field(default_factory=lambda: [POCKET, QWEN3_CUSTOMVOICE, MING])
    version: str = "0.9.6"
    token: str | None = None
    voices: dict[str, list[str]] = field(default_factory=dict)
    formats: dict[str, tuple[int, int]] = field(default_factory=lambda: {"ming": (44_100, 1)})
    seconds: float = 0.2
    """How long each spoken segment is."""
    speech: Callable[[dict[str, Any]], httpx.Response] | None = None
    requests: list[httpx.Request] = field(default_factory=list)

    def transport(self) -> StreamedTransport:
        return StreamedTransport(self._handle)

    def bodies(self, path: str = "/v1/audio/speech") -> list[dict[str, Any]]:
        return [json.loads(r.content) for r in self.requests if r.url.path == path and r.content]

    def _handle(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        path = request.url.path
        if path == "/health":
            return httpx.Response(200, json={"status": "ok", "backend": "metal", "version": self.version, "git": "abc"})
        if self.token is not None and request.headers.get("authorization") != f"Bearer {self.token}":
            return httpx.Response(401, headers={"www-authenticate": "Bearer"}, json={"error": {"message": "no"}})
        if path == "/v1/models":
            include_params = request.url.params.get("include_params") == "true"
            data = [
                {key: value for key, value in model.items() if key != "params" or include_params}
                | {"object": "model", "loaded": False, "configured": True}
                for model in self.models
            ]
            return httpx.Response(200, json={"object": "list", "data": data})
        if path == "/v1/audio/voices":
            return httpx.Response(200, json={"voices": self.voices.get(request.url.params.get("model", ""), [])})
        if path == "/v1/audio/speech":
            body = json.loads(request.content)
            if self.speech is not None:
                return self.speech(body)
            return self.default_speech(body)
        return httpx.Response(404, json={"error": {"message": "not found"}})

    def default_speech(self, body: dict[str, Any]) -> httpx.Response:
        model = next((m for m in self.models if m["id"] == body.get("model")), None)
        if model is None:
            message = f"unknown model id: {body.get('model')}"
            return httpx.Response(500, json={"error": {"message": message, "type": "server_error"}})
        rate, channels = self.formats.get(model["id"], (24_000, 1))
        wav = wav_bytes(rate=rate, channels=channels, seconds=self.seconds)
        if body.get("stream_format") == "sse":
            if model["mode"] != "streaming":
                message = "speech streaming requires a model configured with mode=streaming"
                return httpx.Response(500, json={"error": {"message": message, "type": "server_error"}})
            with wave.open(io.BytesIO(wav)) as audio:
                pcm = audio.readframes(audio.getnframes())
            return httpx.Response(
                200, headers={"content-type": "text/event-stream; charset=utf-8"}, content=sse_body(pcm_events(pcm))
            )
        return httpx.Response(200, headers={"content-type": "audio/wav"}, content=wav)


__all__ = [
    "ChunkedBody",
    "MING",
    "POCKET",
    "QWEN3_CUSTOMVOICE",
    "TRANSCRIBER",
    "UNKNOWN_FAMILY",
    "FakeAudiocppServer",
    "StreamedTransport",
    "pcm_events",
    "sse_body",
    "wav_bytes",
]
