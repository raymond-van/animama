"""Pocket TTS spoken by the owner's audio.cpp server, with the browser engine as fallback (spec #962 R2; plan P9, P10,
P13, P15)."""

from __future__ import annotations

import base64
import json
from types import SimpleNamespace
from typing import Any, cast

import httpx
import pytest
from fastapi import FastAPI
from pydantic import ValidationError
from sqlalchemy import delete
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from animama.adapters.repositories.sqlalchemy.audiocpp_settings_repo import SQLAlchemyAudiocppSettingsRepository
from animama.app.chat.options import DirectChatOptions, DirectChatPocketVoice, merge_chat_request_options
from animama.app.contracts.dispatch import PyAnimaTtsRunOptions
from animama.domain.audiocpp import AudiocppServerSettings
from animama.domain.request_principal import RequestPrincipal
from animama.orm import ORMAudiocppServerSettings
from animama.product_http.chat import tts as chat_tts
from animama.product_http.chat.setup_helpers import TurnSessions
from animama.product_http.ports import AudiocppVoiceChoice, ProductRefusal
from animama.server import audiocpp as audiocpp_composition
from animama.server.audiocpp_tts_service import LocalAudiocppSpeech, reset_audiocpp_formats
from animama.server.product_ports import LocalChatTurnServices
from tests.audiocpp_support import POCKET, QWEN3_CUSTOMVOICE, FakeAudiocppServer, pcm_events, sse_body, wav_bytes
from tests.test_anima_chat_sse import (
    _chat_request,
    _collect_chunks,
    _direct_structured_response,
    _event_data,
    _event_data_all,
    _install_route_mocks,
    _prepared_tts_segment,
    _RouteModelClient,
    _test_request,
    chat_anima_direct_sse,
)

OWNER = RequestPrincipal(id="owner-pocket-server")
SERVER = "http://127.0.0.1:8080"
POCKET_SMALL = {**POCKET, "id": "pocket-small"}
EVE = {"kind": "builtin", "id": "eve"}
MISSING_VOICE = {
    "type": "error",
    "error": {"message": "failed to open safetensors file: /p/embeddings/eve.safetensors"},
}


def _pocket_tts(voice: dict[str, object] | None = None, **values: object) -> dict[str, object]:
    return {
        "enabled": True,
        "provider": "pocket_tts",
        "transport": "server",
        "pocket_voice": voice or EVE,
        "finalized_chunking": "sentence",
        **values,
    }


# Dispatch: the server transport is Pocket's, and always names a usable voice.


@pytest.mark.parametrize("voice", [EVE, {"kind": "clone"}])
def test_the_server_transport_carries_the_voice_the_browser_resolved(voice) -> None:
    accepted = PyAnimaTtsRunOptions.model_validate(_pocket_tts(voice))
    options = DirectChatOptions.from_value({"tts": accepted.model_dump(exclude_none=True)})

    assert options.tts is not None and options.tts.transport == "server"
    assert options.tts.pocket_voice == DirectChatPocketVoice(kind=voice["kind"], id=voice.get("id"))
    assert DirectChatOptions.from_value(options.to_dict()) == options
    assert chat_tts.pocket_server_tts_requested(options)


@pytest.mark.parametrize(
    "tts",
    [
        {"enabled": True, "provider": "pocket_tts", "transport": "server"},
        {**_pocket_tts(), "provider": "audiocpp"},
        {"enabled": True, "provider": "pocket_tts", "pocket_voice": EVE},
        _pocket_tts({"kind": "builtin"}),
        _pocket_tts({"kind": "builtin", "id": "../eve"}),
        _pocket_tts({"kind": "builtin", "id": "Eve"}),
        _pocket_tts({"kind": "clone", "id": "eve"}),
        _pocket_tts({"kind": "catalog", "id": "eve"}),
        _pocket_tts({"kind": "clone", "path": "/voices/x.wav"}),
    ],
)
def test_a_server_request_without_a_usable_voice_is_refused(tts) -> None:
    with pytest.raises(ValidationError):
        PyAnimaTtsRunOptions.model_validate(tts)


def test_the_merged_request_options_keep_the_server_voice() -> None:
    def merged(tts: dict[str, object]) -> DirectChatOptions:
        return merge_chat_request_options(request_opts={"tts": tts}, user_prefs=None, anima_prefs=None)

    kept = merged(_pocket_tts())
    # A voice with any other provider or transport is dropped, as is a malformed one.
    dropped = [
        merged({**_pocket_tts(), "provider": "audiocpp"}),
        merged({**_pocket_tts(), "transport": "direct"}),
        merged(_pocket_tts({"kind": "builtin", "id": "../eve"})),
    ]

    assert chat_tts.pocket_server_tts_requested(kept)
    assert kept.tts is not None and kept.tts.pocket_voice == DirectChatPocketVoice(kind="builtin", id="eve")
    assert [options.tts.pocket_voice if options.tts else None for options in dropped] == [None, None, None]


def test_browser_pocket_asks_for_no_server_speech() -> None:
    options = DirectChatOptions.from_value({"tts": {"enabled": True, "provider": "pocket_tts"}})

    assert not chat_tts.pocket_server_tts_requested(options)
    assert chat_tts.finalized_provider(options, audiocpp_speech=cast(Any, object())) is None


# The Pocket model on the owner's server.


@pytest.fixture
async def clean_server(async_session_factory: async_sessionmaker[AsyncSession], set_runtime_credentials):
    set_runtime_credentials()
    audiocpp_composition.reset_discovery_cache()
    reset_audiocpp_formats()
    yield
    async with async_session_factory() as session:
        await session.execute(delete(ORMAudiocppServerSettings))
        await session.commit()
    audiocpp_composition.reset_discovery_cache()
    reset_audiocpp_formats()


async def _speech(
    factory: async_sessionmaker[AsyncSession],
    transport: httpx.AsyncBaseTransport,
    *,
    pocket_model_id: str | None = None,
    saved: bool = True,
) -> LocalAudiocppSpeech:
    app = FastAPI()
    app.state.session_factory = factory
    app.state.audiocpp_enabled = True
    app.state.audiocpp_transport = transport
    if saved:
        async with factory() as session:
            await SQLAlchemyAudiocppSettingsRepository(session).save(
                AudiocppServerSettings(base_url=SERVER, pocket_model_id=pocket_model_id)
            )
            await session.commit()
    audiocpp_composition.reset_discovery_cache()
    return LocalAudiocppSpeech(app)


@pytest.mark.parametrize(
    ("models", "chosen", "expected"),
    [
        ([POCKET, QWEN3_CUSTOMVOICE], None, "pocket"),
        ([POCKET, POCKET_SMALL], "pocket-small", "pocket-small"),
        ([QWEN3_CUSTOMVOICE], None, "audiocpp_no_pocket_model"),
        ([POCKET, POCKET_SMALL], None, "audiocpp_pocket_model_not_chosen"),
        ([POCKET], "pocket-small", "audiocpp_pocket_model_missing"),
    ],
)
async def test_pocket_speaks_with_the_only_or_the_chosen_model(
    async_session_factory, clean_server, models, chosen, expected
) -> None:
    speech = await _speech(async_session_factory, FakeAudiocppServer(models=models).transport(), pocket_model_id=chosen)

    try:
        result = await speech.pocket_model()
    except ProductRefusal as refused:
        result = refused.code

    assert result == expected


async def test_pocket_needs_a_saved_server(async_session_factory, clean_server) -> None:
    speech = await _speech(async_session_factory, FakeAudiocppServer().transport(), saved=False)

    with pytest.raises(ProductRefusal) as refused:
        await speech.pocket_model()

    assert refused.value.code == "audiocpp_server_not_set"


# The provider against a scripted server: what it asks for, and how a missing voice fails.


def _sessions() -> TurnSessions:
    return cast(TurnSessions, SimpleNamespace(principal=OWNER))


async def _speak(provider: chat_tts.PocketServerFinalizedProvider, text: str) -> list[dict[str, Any]]:
    prepared = await provider.prepare(
        _sessions(),
        anima_id="anima-1",
        run_id="run-1",
        text=text,
        emotional_tone="joy",
        emotional_state={"joy": 12},
        language_code="ja",
    )
    return [payload async for payload in provider.stream(prepared)]


async def test_a_built_in_voice_goes_by_name_with_no_tone_or_language(async_session_factory, clean_server) -> None:
    fake = FakeAudiocppServer(models=[POCKET, QWEN3_CUSTOMVOICE])
    port = await _speech(async_session_factory, fake.transport())
    provider = chat_tts.PocketServerFinalizedProvider(port=port, voice=DirectChatPocketVoice(kind="builtin", id="eve"))

    await _speak(provider, "First.")
    await _speak(provider, "Then this.")

    bodies = fake.bodies()
    assert [body["input"] for body in bodies] == ["First.", "Then this."]
    assert {(body["model"], body["voice"]) for body in bodies} == {("pocket", "eve")}
    assert all("options" not in body and "voice_ref" not in body for body in bodies)
    # The model and voice are resolved once per reply.
    assert sum(request.url.path == "/v1/models" for request in fake.requests) == 1


def test_pocket_text_is_spelled_out_as_the_browser_speaks_it() -> None:
    provider = chat_tts.PocketServerFinalizedProvider(
        port=cast(Any, object()), voice=DirectChatPocketVoice(kind="builtin", id="eve")
    )
    batcher = chat_tts.FinalizedTtsSegmentBatcher("sentence", speech_text=provider.speech_text())
    for index, text in enumerate(["[laughs] I have 3 cats.", " 😀 ", " Dr. Kim waits."]):
        batcher.add_segment(_prepared_tts_segment(text, part_index=index))
    batcher.close()

    batches = []
    while (batch := batcher.pop_ready()) is not None:
        batches.append((batch.part_index, batch.text))

    # Tags and emoji are left out; a segment with nothing to say is skipped but keeps the others' parts.
    assert batches == [(0, "I have three cats."), (2, "Doctor Kim waits.")]


async def test_a_voice_the_server_lacks_is_not_on_the_server(async_session_factory, clean_server) -> None:
    # The first segment learns the model's format as a WAV; the next streams.
    def speech(body: dict[str, Any]) -> httpx.Response:
        if body.get("stream_format") == "sse":
            return httpx.Response(200, content=sse_body([*pcm_events(b"\x01\x00" * 4800)[:1], MISSING_VOICE]))
        return httpx.Response(200, content=wav_bytes())

    port = await _speech(async_session_factory, FakeAudiocppServer(models=[POCKET], speech=speech).transport())
    provider = chat_tts.PocketServerFinalizedProvider(port=port, voice=DirectChatPocketVoice(kind="builtin", id="eve"))
    await _speak(provider, "First.")

    payloads = await _speak(provider, "Then this.")

    assert payloads[-1]["type"] == "error" and payloads[-1]["code"] == "pocket_voice_not_on_server"
    assert "embeddings" not in json.dumps(payloads)


async def test_a_missing_voice_before_any_audio_is_not_on_the_server(async_session_factory, clean_server) -> None:
    def speech(body: dict[str, Any]) -> httpx.Response:
        return httpx.Response(500, json={"error": MISSING_VOICE["error"]})

    port = await _speech(async_session_factory, FakeAudiocppServer(models=[POCKET], speech=speech).transport())
    provider = chat_tts.PocketServerFinalizedProvider(port=port, voice=DirectChatPocketVoice(kind="builtin", id="eve"))

    with pytest.raises(ProductRefusal) as refused:
        await _speak(provider, "First.")

    assert refused.value.code == "pocket_voice_not_on_server"


async def test_a_clone_goes_inline_from_the_animas_equipped_reference(monkeypatch) -> None:
    reads: list[str] = []

    async def reference(sessions, anima_id: str) -> bytes:
        reads.append(anima_id)
        return b"RIFF-reference"

    calls: list[AudiocppVoiceChoice] = []

    class _Port:
        async def pocket_model(self) -> str:
            return "pocket"

        async def prepare_finalized(self, principal, *, voice, emotional_tone, language_code, **_values):
            assert emotional_tone is None and language_code is None
            calls.append(voice)
            return SimpleNamespace()

    monkeypatch.setattr(chat_tts, "anima_pocket_clone_reference", reference)
    provider = chat_tts.PocketServerFinalizedProvider(
        port=cast(Any, _Port()), voice=DirectChatPocketVoice(kind="clone")
    )

    for text in ("First.", "Then this."):
        await provider.prepare(
            _sessions(),
            anima_id="anima-1",
            run_id="run-1",
            text=text,
            emotional_tone="joy",
            emotional_state=None,
            language_code=None,
        )

    assert reads == ["anima-1"]
    assert calls == [AudiocppVoiceChoice(model_id="pocket", reference_wav=b"RIFF-reference")] * 2


# Whole replies: the frames the browser falls back from (P15).


class _FakePocketServer:
    """A composition's audio.cpp port for Pocket: each segment streams one audio frame, then done.

    ``refuse_at`` declines that segment's preparation (0 is the first); ``stream_error_at``
    ends that segment's stream with ``code`` after its audio.
    """

    def __init__(
        self,
        *,
        refuse_at: int | None = None,
        stream_error_at: int | None = None,
        code: str = "audiocpp_stream_failed",
        model_refusal: str | None = None,
        raise_at: int | None = None,
    ) -> None:
        self.refuse_at = refuse_at
        self.stream_error_at = stream_error_at
        self.raise_at = raise_at
        self.code = code
        self.model_refusal = model_refusal
        self.calls: list[dict[str, Any]] = []

    async def check_server(self) -> None:
        return None

    async def pocket_model(self) -> str:
        if self.model_refusal is not None:
            raise ProductRefusal(409, self.model_refusal)
        return "pocket"

    async def prepare_finalized(self, principal, *, voice, text, emotional_tone, language_code, **_values):
        index = len(self.calls)
        self.calls.append({"voice": voice, "text": text, "tone": emotional_tone, "language": language_code})
        if index == self.refuse_at:
            raise ProductRefusal(409, self.code)
        return SimpleNamespace(index=index, model_id=voice.model_id, output_format="pcm_24000")

    async def stream_finalized(self, prepared):
        frame = {"run_id": "run-1", "model_id": prepared.model_id, "output_format": prepared.output_format}
        yield {"type": "audio", "audio_base64": base64.b64encode(b"\x01\x00").decode(), **frame}
        if prepared.index == self.raise_at:
            raise RuntimeError("unexpected")
        if prepared.index == self.stream_error_at:
            yield {"type": "error", "error": "audio.cpp text-to-speech failed.", "code": self.code, **frame}
            return
        yield {"type": "done", **frame}


async def _pocket_turn(monkeypatch, port: _FakePocketServer, speech: str) -> list[str]:
    _install_route_mocks(
        monkeypatch,
        chat_options={"main_structured_response": True, "disable_emotion_updates": True, "tts": _pocket_tts()},
        emotional_state={"joy": 16},
        model_client=_RouteModelClient(text=_direct_structured_response(speech=speech, emotional_tone="joy")),
    )
    monkeypatch.setattr(LocalChatTurnServices, "audiocpp_speech", property(lambda self: port))
    request = _chat_request(
        message="hello",
        run_id="run-1",
        chat_id="chat-1",
        dispatch_options={"main_structured_response": True, "tts": _pocket_tts()},
    )
    response = await chat_anima_direct_sse(
        "anima-1", request, request=_test_request(), user=RequestPrincipal(id="user-1")
    )
    return await _collect_chunks(response)


@pytest.mark.asyncio
async def test_each_sentence_streams_as_pocket_audio_with_its_spoken_text(monkeypatch) -> None:
    port = _FakePocketServer()

    chunks = await _pocket_turn(monkeypatch, port, "Hello there. I have 2 cats.")

    assert [call["text"] for call in port.calls] == ["Hello there.", "I have two cats."]
    assert {call["voice"] for call in port.calls} == {AudiocppVoiceChoice(model_id="pocket", voice_id="eve")}
    assert {(call["tone"], call["language"]) for call in port.calls} == {(None, None)}
    audio = _event_data_all(chunks, "tts.audio")
    assert {(event["provider"], event["model_id"]) for event in audio} == {("pocket_tts", "pocket")}
    assert [event.get("part_text") for event in audio] == ["Hello there.", "I have two cats."]
    assert _event_data(chunks, "tts.done")["provider"] == "pocket_tts"


@pytest.mark.parametrize(
    ("port", "code", "part_index"),
    [
        # No usable Pocket model: the browser speaks the whole reply.
        (_FakePocketServer(model_refusal="audiocpp_no_pocket_model"), "audiocpp_no_pocket_model", 0),
        # The server stops partway through the second sentence: the browser speaks from it.
        (_FakePocketServer(stream_error_at=1), "audiocpp_stream_failed", 1),
        (_FakePocketServer(stream_error_at=0, code="audiocpp_voice_missing"), "pocket_voice_not_on_server", 0),
        (_FakePocketServer(refuse_at=2, code="audiocpp_busy"), "audiocpp_busy", 2),
        # An unexpected failure mid-part still names the part.
        (_FakePocketServer(raise_at=1), "pocket_server_stream_failed", 1),
    ],
)
@pytest.mark.asyncio
async def test_a_failure_names_the_part_whose_audio_did_not_arrive(monkeypatch, port, code, part_index) -> None:
    chunks = await _pocket_turn(monkeypatch, port, "One. Two. Three.")

    error = _event_data(chunks, "tts.error")
    assert (error["provider"], error["code"], error["part_index"]) == ("pocket_tts", code, part_index)
    # Every part before it arrived; none after it was asked for.
    mid_part = port.stream_error_at is not None or port.raise_at is not None
    assert len(_event_data_all(chunks, "tts.audio")) == part_index + (1 if mid_part else 0)
    assert sum("run.completed" in chunk for chunk in chunks) == 1
