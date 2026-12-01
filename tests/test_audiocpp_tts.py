"""audio.cpp speech for chat replies through the owner's server (spec #962 R3, R5–R7; plan P5, P8)."""

from __future__ import annotations

import asyncio
import base64
import json
from collections.abc import AsyncIterator
from typing import Any

import httpx
import pytest
from fastapi import FastAPI
from sqlalchemy import delete
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from animama.adapters.repositories.sqlalchemy.audiocpp_settings_repo import SQLAlchemyAudiocppSettingsRepository
from animama.domain.audiocpp import AudiocppServerSettings
from animama.domain.request_principal import RequestPrincipal
from animama.orm import ORMAudiocppServerSettings
from animama.product_http.ports import AudiocppVoiceChoice, ProductRefusal
from animama.server import audiocpp as audiocpp_composition
from animama.server.audiocpp_tts_service import (
    AudiocppFinalizedSpeech,
    LocalAudiocppSpeech,
    reset_audiocpp_formats,
)
from tests.audiocpp_support import (
    MING,
    QWEN3_CUSTOMVOICE,
    UNKNOWN_FAMILY,
    FakeAudiocppServer,
    StreamedTransport,
    pcm_events,
    sse_body,
    wav_bytes,
)

OWNER = RequestPrincipal(id="owner-audiocpp-tts")
SERVER = "http://127.0.0.1:8080"
KOKORO_STEREO = {
    "id": "kokoro",
    "family": "kokoro_tts",
    "task": "tts",
    "mode": "streaming",
    "path": "/models/Kokoro-82M-GGUF/kokoro-82m-q8_0.gguf",
    "params": [{"name": "voice_id", "type": "enum", "values": ["af_heart"]}],
}


@pytest.fixture(autouse=True)
async def _clean(async_session_factory: async_sessionmaker[AsyncSession], set_runtime_credentials):
    set_runtime_credentials()
    audiocpp_composition.reset_discovery_cache()
    reset_audiocpp_formats()
    yield
    async with async_session_factory() as session:
        await session.execute(delete(ORMAudiocppServerSettings))
        await session.commit()
    audiocpp_composition.reset_discovery_cache()
    reset_audiocpp_formats()


async def _app(
    factory: async_sessionmaker[AsyncSession], transport: httpx.AsyncBaseTransport, *, saved: bool = True
) -> FastAPI:
    app = FastAPI()
    app.state.session_factory = factory
    app.state.audiocpp_enabled = True
    app.state.audiocpp_transport = transport
    if saved:
        async with factory() as session:
            await SQLAlchemyAudiocppSettingsRepository(session).save(AudiocppServerSettings(base_url=SERVER))
            await session.commit()
    return app


async def _prepare(
    speech: LocalAudiocppSpeech,
    voice: AudiocppVoiceChoice,
    text: str = "Hello there.",
    *,
    tone: str | None = "joy",
    language_code: str | None = None,
) -> AudiocppFinalizedSpeech:
    return await speech.prepare_finalized(
        OWNER,
        voice=voice,
        run_id="run-1",
        text=text,
        emotional_tone=tone,
        emotional_state={"joy": 12},
        language_code=language_code,
    )


async def _payloads(speech: LocalAudiocppSpeech, prepared: AudiocppFinalizedSpeech) -> list[dict[str, Any]]:
    return [payload async for payload in speech.stream_finalized(prepared)]


def _audio(payloads: list[dict[str, Any]]) -> bytes:
    return b"".join(base64.b64decode(p["audio_base64"]) for p in payloads if p["type"] == "audio")


async def test_a_44_1_khz_stereo_model_frames_mono_at_its_own_rate(async_session_factory) -> None:
    fake = FakeAudiocppServer(models=[KOKORO_STEREO], formats={"kokoro": (44_100, 2)})
    speech = LocalAudiocppSpeech(await _app(async_session_factory, fake.transport()))
    voice = AudiocppVoiceChoice(model_id="kokoro", voice_id="af_heart")

    first = await _prepare(speech, voice)
    first_payloads = await _payloads(speech, first)
    second = await _prepare(speech, voice, "And again.")
    second_payloads = await _payloads(speech, second)

    stereo_frames = len(wav_bytes(rate=44_100, channels=2)) - 44
    for prepared, payloads in ((first, first_payloads), (second, second_payloads)):
        assert prepared.output_format == "pcm_44100"
        assert {p["output_format"] for p in payloads} == {"pcm_44100"}
        assert payloads[-1]["type"] == "done"
        # Mono: half the stereo bytes, in frames of at least 0.2 s except the last.
        assert len(_audio(payloads)) == stereo_frames // 2
        sizes = [len(base64.b64decode(p["audio_base64"])) for p in payloads if p["type"] == "audio"]
        assert all(size >= 17_640 for size in sizes[:-1])
    # The first segment teaches the format as a WAV; the next one streams.
    bodies = fake.bodies()
    assert "stream_format" not in bodies[0]
    assert bodies[1]["stream_format"] == "sse"


async def test_the_format_is_learned_once_per_model(async_session_factory) -> None:
    fake = FakeAudiocppServer(models=[KOKORO_STEREO], formats={"kokoro": (44_100, 2)})
    app = await _app(async_session_factory, fake.transport())
    voice = AudiocppVoiceChoice(model_id="kokoro", voice_id="af_heart")

    await _prepare(LocalAudiocppSpeech(app), voice)
    later = await _prepare(LocalAudiocppSpeech(app), voice)

    assert later.pcm is None and later.output_format == "pcm_44100"
    assert len(fake.bodies()) == 1


async def test_a_model_that_does_not_stream_speaks_each_segment_as_a_wav(async_session_factory) -> None:
    fake = FakeAudiocppServer()
    speech = LocalAudiocppSpeech(await _app(async_session_factory, fake.transport()))
    voice = AudiocppVoiceChoice(model_id="ming")

    for text in ("One.", "Two."):
        prepared = await _prepare(speech, voice, text)
        assert prepared.output_format == "pcm_44100" and prepared.pcm is not None
        await _payloads(speech, prepared)

    assert all("stream_format" not in body for body in fake.bodies())


async def test_the_tone_sentence_reaches_only_a_confirmed_model(async_session_factory) -> None:
    fake = FakeAudiocppServer(models=[QWEN3_CUSTOMVOICE, MING, UNKNOWN_FAMILY])
    speech = LocalAudiocppSpeech(await _app(async_session_factory, fake.transport()))

    for model_id in ("qwen3", "ming", "future"):
        await _prepare(speech, AudiocppVoiceChoice(model_id=model_id), tone="joy")

    options = {body["model"]: body.get("options", {}) for body in fake.bodies()}
    assert options["qwen3"]["instruct"] == "Speak in a happy tone."
    assert "instruct" not in options["ming"] and "instruct" not in options["future"]


async def test_built_in_voices_go_as_the_models_voice_option(async_session_factory) -> None:
    fake = FakeAudiocppServer(models=[QWEN3_CUSTOMVOICE, MING])
    speech = LocalAudiocppSpeech(await _app(async_session_factory, fake.transport()))

    await _prepare(speech, AudiocppVoiceChoice(model_id="qwen3", voice_id="ryan"))
    await _prepare(speech, AudiocppVoiceChoice(model_id="ming", voice_id="US_Emma"))
    with pytest.raises(ProductRefusal) as refused:
        await _prepare(speech, AudiocppVoiceChoice(model_id="qwen3", voice_id="nobody"))

    qwen3, ming = fake.bodies()
    assert qwen3["options"]["voice_id"] == "ryan" and "voice" not in qwen3
    # Ming 3.0 takes a built-in voice only with its ip template.
    assert ming["options"] == {"voice_id": "US_Emma", "template_name": "ip"}
    assert refused.value.code == "audiocpp_voice_missing"


async def test_a_clone_goes_inline_with_its_transcript(async_session_factory) -> None:
    fake = FakeAudiocppServer(models=[QWEN3_CUSTOMVOICE, KOKORO_STEREO])
    speech = LocalAudiocppSpeech(await _app(async_session_factory, fake.transport()))
    reference = wav_bytes(rate=24_000)

    await _prepare(
        speech, AudiocppVoiceChoice(model_id="qwen3", reference_wav=reference, reference_text="Words in the clip.")
    )
    refusals = []
    for voice in (
        AudiocppVoiceChoice(model_id="qwen3", reference_wav=reference),  # Qwen3 needs the transcript.
        AudiocppVoiceChoice(model_id="kokoro", reference_wav=reference),  # Kokoro cannot clone.
    ):
        with pytest.raises(ProductRefusal) as refused:
            await _prepare(speech, voice)
        refusals.append(refused.value.code)

    [body] = fake.bodies()
    assert body["voice_ref"] == {"type": "base64", "data": base64.b64encode(reference).decode()}
    assert body["reference_text"] == "Words in the clip."
    assert refusals == ["audiocpp_voice_missing", "audiocpp_voice_missing"]


@pytest.mark.parametrize(("language_code", "sent"), [("ja", "ja"), ("zh", "zh"), ("en-US", "en"), ("fr", None)])
async def test_the_conversation_language_goes_to_models_that_take_it(
    async_session_factory, language_code: str, sent: str | None
) -> None:
    fake = FakeAudiocppServer(models=[QWEN3_CUSTOMVOICE, KOKORO_STEREO])
    speech = LocalAudiocppSpeech(await _app(async_session_factory, fake.transport()))

    await _prepare(speech, AudiocppVoiceChoice(model_id="qwen3"), language_code=language_code)
    await _prepare(speech, AudiocppVoiceChoice(model_id="kokoro"), language_code=language_code)

    qwen3, kokoro = fake.bodies()
    assert qwen3.get("options", {}).get("language") == sent
    assert "language" not in kokoro.get("options", {})


async def test_check_server_refuses_only_while_no_server_is_saved(async_session_factory) -> None:
    # The apps share one database, so the server is saved only after the first check.
    unsaved = LocalAudiocppSpeech(await _app(async_session_factory, FakeAudiocppServer().transport(), saved=False))
    with pytest.raises(ProductRefusal) as refused:
        await unsaved.check_server()
    saved = LocalAudiocppSpeech(await _app(async_session_factory, FakeAudiocppServer().transport()))
    await saved.check_server()

    assert refused.value.code == "audiocpp_server_not_set"


async def test_failures_before_speech_carry_their_codes(async_session_factory) -> None:
    voice = AudiocppVoiceChoice(model_id="qwen3")
    cases = [
        (await _app(async_session_factory, FakeAudiocppServer().transport(), saved=False), "audiocpp_server_not_set"),
    ]
    codes = []
    for app, _ in cases:
        with pytest.raises(ProductRefusal) as refused:
            await _prepare(LocalAudiocppSpeech(app), voice)
        codes.append(refused.value.code)
    app = await _app(async_session_factory, FakeAudiocppServer(models=[MING]).transport())
    with pytest.raises(ProductRefusal) as missing:
        await _prepare(LocalAudiocppSpeech(app), voice)
    audiocpp_composition.reset_discovery_cache()
    app.state.audiocpp_transport = FakeAudiocppServer(token="needed").transport()
    with pytest.raises(ProductRefusal) as unauthorized:
        await _prepare(LocalAudiocppSpeech(app), voice)

    def refuse(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("refused", request=request)

    audiocpp_composition.reset_discovery_cache()
    app.state.audiocpp_transport = StreamedTransport(refuse)
    with pytest.raises(ProductRefusal) as unreachable:
        await _prepare(LocalAudiocppSpeech(app), voice)

    assert codes == ["audiocpp_server_not_set"]
    assert missing.value.code == "audiocpp_model_missing"
    assert unauthorized.value.code == "audiocpp_unauthorized"
    assert unreachable.value.code == "audiocpp_server_unreachable"


@pytest.mark.parametrize(
    ("event", "code"),
    [
        ({"type": "error", "error": {"message": "decoder failed at /models/x"}}, "audiocpp_stream_failed"),
        (
            {"type": "error", "error": {"message": "failed to open safetensors file: /m/embeddings/x.safetensors"}},
            "audiocpp_voice_missing",
        ),
    ],
)
async def test_a_stream_that_fails_midway_ends_with_its_code(async_session_factory, event, code) -> None:
    pcm = b"\x01\x00" * 6000
    events = [*pcm_events(pcm)[:1], event]
    fake = FakeAudiocppServer(
        models=[QWEN3_CUSTOMVOICE],
        speech=lambda body: (
            httpx.Response(200, content=sse_body(events))
            if body.get("stream_format") == "sse"
            else httpx.Response(200, content=wav_bytes())
        ),
    )
    speech = LocalAudiocppSpeech(await _app(async_session_factory, fake.transport()))
    voice = AudiocppVoiceChoice(model_id="qwen3")
    await _payloads(speech, await _prepare(speech, voice))  # Learns the format.

    payloads = await _payloads(speech, await _prepare(speech, voice, "Then this."))

    assert payloads[-1]["type"] == "error" and payloads[-1]["code"] == code
    assert "/models" not in json.dumps(payloads) and "safetensors" not in json.dumps(payloads)
    assert _audio(payloads)  # The audio before the failure was sent.


class EndlessEvents(httpx.AsyncByteStream):
    """A speech stream that never ends; records whether the client closed it."""

    def __init__(self) -> None:
        self.closed = False

    async def __aiter__(self) -> AsyncIterator[bytes]:
        delta = sse_body(pcm_events(b"\x01\x00" * 4800, chunks=1)[:1])
        while True:
            yield delta
            await asyncio.sleep(0.01)

    async def aclose(self) -> None:
        self.closed = True


async def test_closing_the_speech_closes_the_servers_stream(async_session_factory) -> None:
    body = EndlessEvents()
    fake = FakeAudiocppServer(
        models=[QWEN3_CUSTOMVOICE],
        speech=lambda request: (
            httpx.Response(200, stream=body)
            if request.get("stream_format") == "sse"
            else httpx.Response(200, content=wav_bytes())
        ),
    )
    speech = LocalAudiocppSpeech(await _app(async_session_factory, fake.transport()))
    voice = AudiocppVoiceChoice(model_id="qwen3")
    await _payloads(speech, await _prepare(speech, voice))

    stream = speech.stream_finalized(await _prepare(speech, voice, "Forever."))
    first = await anext(stream)
    await stream.aclose()  # type: ignore[attr-defined]

    assert first["type"] == "audio"
    assert body.closed


BREEZE = {
    "id": "breeze",
    "family": "breeze_tts",
    "task": "tts",
    "mode": "streaming",
    "path": "/models/BreezeTTS-2-GGUF/breeze-tts-2-q8_0.gguf",
    "params": [{"name": "instruct", "type": "string"}, {"name": "reference_text", "type": "string"}],
}


def _with_routes(app: FastAPI) -> FastAPI:
    """The app with the audio.cpp routes, served as the owner."""

    from animama.server.deps import get_current_principal
    from animama.server.routers import audiocpp as audiocpp_routes

    app.include_router(audiocpp_routes.router)

    async def principal() -> RequestPrincipal:
        return OWNER

    app.dependency_overrides[get_current_principal] = principal
    return app


async def test_every_voice_the_api_lists_can_speak(async_session_factory) -> None:
    from tests.local_http_client import local_client

    fake = FakeAudiocppServer(
        models=[QWEN3_CUSTOMVOICE, MING, BREEZE, KOKORO_STEREO, UNKNOWN_FAMILY | {"params": []}],
        voices={
            "qwen3": ["my_preset"],
            "breeze": ["narrator"],
            # The server lists its voice files for every model, also those that cannot clone.
            "kokoro": ["demo_01_man"],
            "future": ["demo_01_man"],
        },
        formats={"kokoro": (24_000, 1)},
    )
    app = _with_routes(await _app(async_session_factory, fake.transport()))
    listed: dict[str, list[str]] = {}
    async with local_client(app) as client:
        for model_id in ("qwen3", "ming", "breeze", "kokoro", "future"):
            response = await client.get(f"/v1/audiocpp/models/{model_id}/voices")
            assert response.status_code == 200, response.text
            listed[model_id] = response.json()["voices"]
    fake.requests.clear()

    for model_id, voices in listed.items():
        speech = LocalAudiocppSpeech(app)
        for voice_id in voices:
            payloads = await _payloads(
                speech, await _prepare(speech, AudiocppVoiceChoice(model_id=model_id, voice_id=voice_id))
            )
            assert payloads[-1]["type"] == "done"

    sent = [(body["model"], body.get("voice"), body.get("options", {}).get("voice_id")) for body in fake.bodies()]
    # A model that cannot clone, or one Animama does not know, is offered only its own voices.
    assert listed == {
        "qwen3": ["ryan", "serena", "my_preset"],
        "ming": ["US_Emma"],
        "breeze": ["narrator"],
        "kokoro": ["af_heart"],
        "future": [],
    }
    # A built-in voice goes as the voice_id option; a voice the server lists goes as ``voice``.
    assert sent == [
        ("qwen3", None, "ryan"),
        ("qwen3", None, "serena"),
        ("qwen3", "my_preset", None),
        ("ming", None, "US_Emma"),
        ("breeze", "narrator", None),
        ("kokoro", None, "af_heart"),
    ]


async def test_a_voice_file_is_never_sent_to_a_model_that_cannot_clone(async_session_factory) -> None:
    fake = FakeAudiocppServer(models=[KOKORO_STEREO], voices={"kokoro": ["demo_01_man"]})
    speech = LocalAudiocppSpeech(await _app(async_session_factory, fake.transport()))

    with pytest.raises(ProductRefusal) as refused:
        await _prepare(speech, AudiocppVoiceChoice(model_id="kokoro", voice_id="demo_01_man"))

    # Kokoro would ignore the file and speak its default voice, so the reply says why instead (R7).
    assert refused.value.code == "audiocpp_voice_missing"
    assert not fake.bodies()


async def test_a_voice_list_that_fails_during_a_reply_gives_its_code(async_session_factory) -> None:
    fake = FakeAudiocppServer(models=[QWEN3_CUSTOMVOICE])

    def handle(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/v1/audio/voices":
            return httpx.Response(500, json={"error": {"message": "listing failed under /models"}})
        return fake._handle(request)

    speech = LocalAudiocppSpeech(await _app(async_session_factory, StreamedTransport(handle)))

    with pytest.raises(ProductRefusal) as refused:
        await _prepare(speech, AudiocppVoiceChoice(model_id="qwen3", voice_id="my_preset"))

    assert refused.value.code == "audiocpp_unsupported_server"
    assert not fake.bodies()


async def test_a_long_segment_spoken_as_a_wav_arrives_in_short_frames(async_session_factory) -> None:
    fake = FakeAudiocppServer(seconds=1.0)
    speech = LocalAudiocppSpeech(await _app(async_session_factory, fake.transport()))

    prepared = await _prepare(speech, AudiocppVoiceChoice(model_id="ming"))
    payloads = await _payloads(speech, prepared)

    sizes = [len(base64.b64decode(p["audio_base64"])) for p in payloads if p["type"] == "audio"]
    # One second at 44.1 kHz: five frames of 0.2 s.
    assert sizes == [17_640] * 5


VOICEDESIGN = QWEN3_CUSTOMVOICE | {
    "id": "design",
    "path": "/models/Qwen3-TTS-12Hz-1.7B-VoiceDesign-GGUF/qwen3-tts-12hz-1.7b-voicedesign-q8_0.gguf",
}
XTTS = {
    "id": "xtts",
    "family": "xtts_v2",
    "task": "tts",
    "mode": "streaming",
    "path": "/models/XTTS-v2-GGUF/xtts-v2-q8_0.gguf",
    "params": [],
}


async def test_a_model_that_speaks_only_from_an_instruction_is_offered_no_voice(async_session_factory) -> None:
    from tests.local_http_client import local_client

    fake = FakeAudiocppServer(models=[VOICEDESIGN, XTTS], voices={"design": ["demo_01_man"], "xtts": ["narrator"]})
    app = _with_routes(await _app(async_session_factory, fake.transport()))
    async with local_client(app) as client:
        design = (await client.get("/v1/audiocpp/models/design/voices")).json()["voices"]
        xtts = (await client.get("/v1/audiocpp/models/xtts/voices")).json()["voices"]
        listed = (await client.get("/v1/audiocpp/models")).json()["models"]
    speech = LocalAudiocppSpeech(app)
    refused = []
    for voice in (
        AudiocppVoiceChoice(model_id="design", voice_id="ryan"),
        AudiocppVoiceChoice(model_id="design", voice_id="demo_01_man"),
        AudiocppVoiceChoice(model_id="design", reference_wav=wav_bytes(), reference_text="Words."),
    ):
        with pytest.raises(ProductRefusal) as refusal:
            await _prepare(speech, voice)
        refused.append(refusal.value.code)
    default = await _payloads(speech, await _prepare(speech, AudiocppVoiceChoice(model_id="design")))

    # VoiceDesign ignores every voice, so none is offered and none is sent (R7),
    # and the model list does not offer it clones either.
    assert design == []
    assert refused == ["audiocpp_voice_missing"] * 3
    assert {model["id"]: model["clone"] for model in listed} == {"design": False, "xtts": True}
    assert default[-1]["type"] == "done"
    # XTTS v2 speaks from a reference, so the server's voice files are offered to it.
    assert xtts == ["narrator"]


async def test_a_clone_is_never_sent_to_a_family_animama_does_not_know(async_session_factory) -> None:
    fake = FakeAudiocppServer(models=[UNKNOWN_FAMILY])
    speech = LocalAudiocppSpeech(await _app(async_session_factory, fake.transport()))

    with pytest.raises(ProductRefusal) as refused:
        await _prepare(speech, AudiocppVoiceChoice(model_id="future", reference_wav=wav_bytes()))

    assert refused.value.code == "audiocpp_voice_missing"
    assert not fake.bodies()
