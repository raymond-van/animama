"""The audio.cpp server client: discovery, speech, bounds and error codes (spec #962 R1, R3, R5, R7)."""

from __future__ import annotations

import asyncio
import base64
import gzip
import json
import time
from collections.abc import AsyncIterator

import httpx
import pytest

from animama.adapters.voice import audiocpp_client
from animama.adapters.voice.audiocpp_client import (
    AUDIOCPP_BUSY,
    AUDIOCPP_INSUFFICIENT_MEMORY,
    AUDIOCPP_MODEL_FAILED,
    AUDIOCPP_MODEL_MISSING,
    AUDIOCPP_SERVER_UNREACHABLE,
    AUDIOCPP_STREAM_FAILED,
    AUDIOCPP_UNAUTHORIZED,
    AUDIOCPP_UNSUPPORTED_SERVER,
    AUDIOCPP_VOICE_MISSING,
    MAX_MODELS,
    AudiocppClient,
    AudiocppError,
    AudiocppSpeech,
    AudioFormat,
)
from tests.audiocpp_support import (
    MING,
    POCKET,
    QWEN3_CUSTOMVOICE,
    TRANSCRIBER,
    ChunkedBody,
    FakeAudiocppServer,
    StreamedTransport,
    pcm_events,
    sse_body,
    wav_bytes,
)

BASE = "http://127.0.0.1:8080"


def client_for(fake: FakeAudiocppServer, *, token: str | None = None) -> AudiocppClient:
    return AudiocppClient(BASE, token=token, transport=fake.transport())


async def test_health_reports_the_version_and_sends_no_token_unless_one_is_set() -> None:
    fake = FakeAudiocppServer()

    health = await client_for(fake).health()

    assert health.version == "0.9.6"
    assert "authorization" not in fake.requests[0].headers


async def test_a_token_goes_with_every_request() -> None:
    fake = FakeAudiocppServer(token="secret-token")
    client = client_for(fake, token="secret-token")

    await client.health()
    await client.models()
    await client.voices("pocket")

    assert [r.headers.get("authorization") for r in fake.requests] == ["Bearer secret-token"] * 3


async def test_a_rejected_or_missing_token_is_unauthorized() -> None:
    fake = FakeAudiocppServer(token="secret-token")

    with pytest.raises(AudiocppError) as missing:
        await client_for(fake).models()
    with pytest.raises(AudiocppError) as wrong:
        await client_for(fake, token="other").models()

    assert missing.value.code == AUDIOCPP_UNAUTHORIZED
    assert wrong.value.code == AUDIOCPP_UNAUTHORIZED
    assert "secret-token" not in str(missing.value)


async def test_models_lists_text_to_speech_models_with_their_voices_and_options() -> None:
    fake = FakeAudiocppServer(models=[POCKET, QWEN3_CUSTOMVOICE, MING, TRANSCRIBER])

    models = await client_for(fake).models()

    assert [m.id for m in models] == ["pocket", "qwen3", "ming"]
    qwen3 = models[1]
    assert qwen3.family == "qwen3_tts"
    assert qwen3.streaming is True
    # Only the file's name leaves the client; the server's host directories do not.
    assert qwen3.file_name == "qwen3-tts-12hz-1.7b-customvoice-q8_0.gguf"
    assert qwen3.voice_ids == ("ryan", "serena")
    assert {"instruct", "language", "reference_text"} <= qwen3.options
    assert models[2].streaming is False
    assert fake.requests[0].url.params["include_params"] == "true"


async def test_an_unreachable_server_is_reported_by_code() -> None:
    def refuse(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("connection refused", request=request)

    client = AudiocppClient(BASE, token=None, transport=httpx.MockTransport(refuse))

    with pytest.raises(AudiocppError) as raised:
        await client.health()

    assert raised.value.code == AUDIOCPP_SERVER_UNREACHABLE


@pytest.mark.parametrize(
    "response",
    [
        httpx.Response(200, text="<html>not audio.cpp</html>"),
        httpx.Response(200, json={"object": "list", "data": "nope"}),
        httpx.Response(200, json={"object": "list", "data": [{"id": 5}]}),
        httpx.Response(404, json={"detail": "Not Found"}),
    ],
)
async def test_responses_that_are_not_audio_cpp_are_unsupported(response: httpx.Response) -> None:
    client = AudiocppClient(BASE, token=None, transport=_transport_with(response))

    with pytest.raises(AudiocppError) as raised:
        await client.models()

    assert raised.value.code == AUDIOCPP_UNSUPPORTED_SERVER


async def test_a_reply_already_read_into_memory_is_not_a_connections_reply() -> None:
    # Only an in-process transport can hand over a body httpx has already read.
    client = AudiocppClient(
        BASE, token=None, transport=httpx.MockTransport(lambda request: httpx.Response(200, json={"status": "ok"}))
    )

    with pytest.raises(AudiocppError) as raised:
        await client.health()

    assert raised.value.code == AUDIOCPP_UNSUPPORTED_SERVER


async def test_model_lists_are_bounded() -> None:
    fake = FakeAudiocppServer(models=[POCKET | {"id": f"pocket-{index}"} for index in range(MAX_MODELS + 1)])

    with pytest.raises(AudiocppError) as raised:
        await client_for(fake).models()

    assert raised.value.code == AUDIOCPP_UNSUPPORTED_SERVER


async def test_streaming_speech_yields_pcm16_until_done() -> None:
    fake = FakeAudiocppServer()
    speech = AudiocppSpeech(model_id="pocket", text="Hello there.", voice="eve")

    chunks = [chunk async for chunk in client_for(fake).stream(speech)]

    assert sum(len(chunk) for chunk in chunks) > 0
    body = fake.bodies()[0]
    assert body == {
        "model": "pocket",
        "input": "Hello there.",
        "voice": "eve",
        "response_format": "pcm",
        "stream_format": "sse",
    }


async def test_a_reference_goes_inline_as_base64_never_as_a_path() -> None:
    fake = FakeAudiocppServer()
    reference = b"RIFF fake wav bytes"
    speech = AudiocppSpeech(
        model_id="qwen3", text="Hello.", reference=reference, reference_text="Words in the clip.", options={}
    )

    [chunk async for chunk in client_for(fake).stream(speech)]

    body = fake.bodies()[0]
    assert body["voice_ref"] == {"type": "base64", "data": base64.b64encode(reference).decode()}
    assert body["reference_text"] == "Words in the clip."
    assert "voice" not in body


@pytest.mark.parametrize(
    "speech",
    [
        AudiocppSpeech(model_id="pocket", text="Hi.", voice="../embeddings/eve"),
        AudiocppSpeech(model_id="pocket", text="Hi.", voice="eve/../../x"),
        AudiocppSpeech(model_id="pocket", text="Hi.", voice="/etc/passwd"),
        AudiocppSpeech(model_id="pocket", text="Hi.", voice="eve", reference=b"RIFF"),
        AudiocppSpeech(model_id="pocket", text="Hi.", options={"voice_embedding_file": "/tmp/x"}),
        AudiocppSpeech(model_id="pocket", text="Hi.", options={"export_voice_state_file": "/tmp/x"}),
        AudiocppSpeech(model_id="pocket", text="Hi.", options={"espeak_data_path": "/tmp"}),
        AudiocppSpeech(model_id="pocket", text="Hi.", options={"voice_dir": "/tmp"}),
        AudiocppSpeech(model_id="pocket", text="Hi.", options={"lora": "/tmp/x"}),
        AudiocppSpeech(model_id="pocket", text="Hi.", options={"g2p_library": "/tmp/x"}),
        AudiocppSpeech(model_id="pocket", text="Hi.", options={"target_voice": "/tmp/x"}),
        AudiocppSpeech(model_id="pocket", text="Hi.", options={"source_audio": "/tmp/x"}),
        AudiocppSpeech(model_id="pocket", text="Hi.", options={"prosody_ref": "/tmp/x"}),
        AudiocppSpeech(model_id="pocket", text="Hi.", options={"style_ref": "/tmp/x"}),
        AudiocppSpeech(model_id="pocket", text="Hi.", options={"voice_samples": "/tmp/x"}),
        AudiocppSpeech(model_id="pocket", text="Hi.", options={"model_gguf": "/tmp/x"}),
        AudiocppSpeech(model_id="pocket", text="Hi.", options={"vocoder_gguf": "/tmp/x"}),
        AudiocppSpeech(model_id="pocket", text="Hi.", options={"multi_reference_cond": "/tmp/x"}),
        AudiocppSpeech(model_id="pocket", text="Hi.", options={"previous_takes": "/tmp/x"}),
        AudiocppSpeech(model_id="pocket", text="Hi.", options={"pronunciations": "/tmp/x"}),
        AudiocppSpeech(model_id="pocket", text="Hi.", options={"path": "/tmp/x"}),
        AudiocppSpeech(model_id="pocket", text="Hi.", options={"file": "/tmp/x"}),
        AudiocppSpeech(model_id="pocket", text="Hi.", options={"dir": "/tmp/x"}),
        AudiocppSpeech(model_id="pocket", text="Hi.", options={"instruct": ["not", "a", "scalar"]}),  # type: ignore[dict-item]
        AudiocppSpeech(model_id="pocket", text="", voice="eve"),
        AudiocppSpeech(model_id="pocket", text="Hi.", reference=b"x" * (5 * 1024 * 1024 + 1)),
    ],
)
async def test_unsafe_or_invalid_requests_are_never_sent(speech: AudiocppSpeech) -> None:
    fake = FakeAudiocppServer()

    with pytest.raises(ValueError):
        [chunk async for chunk in client_for(fake).stream(speech)]

    assert fake.requests == []


async def test_a_stream_error_event_fails_with_a_code_and_without_the_servers_message() -> None:
    message = "failed to open safetensors file: /Users/someone/models/embeddings/missing.safetensors"
    fake = FakeAudiocppServer(
        speech=lambda body: httpx.Response(
            200,
            headers={"content-type": "text/event-stream"},
            content=sse_body([{"type": "error", "error": {"message": message}}]),
        )
    )

    with pytest.raises(AudiocppError) as raised:
        [chunk async for chunk in client_for(fake).stream(AudiocppSpeech(model_id="pocket", text="Hi.", voice="x"))]

    assert raised.value.code == AUDIOCPP_VOICE_MISSING
    assert "/Users/someone" not in str(raised.value)


async def test_other_stream_errors_and_truncated_streams_fail() -> None:
    other = FakeAudiocppServer(
        speech=lambda body: httpx.Response(
            200, content=sse_body([{"type": "error", "error": {"message": "decoder exploded"}}])
        )
    )
    truncated = FakeAudiocppServer(
        speech=lambda body: httpx.Response(200, content=sse_body(pcm_events(b"\x01\x00" * 100)[:1]))
    )
    speech = AudiocppSpeech(model_id="pocket", text="Hi.", voice="eve")

    for fake in (other, truncated):
        with pytest.raises(AudiocppError) as raised:
            [chunk async for chunk in client_for(fake).stream(speech)]
        assert raised.value.code == AUDIOCPP_STREAM_FAILED


async def test_streamed_audio_is_bounded() -> None:
    fake = FakeAudiocppServer(speech=lambda body: httpx.Response(200, content=sse_body(pcm_events(b"\x01\x00" * 600))))

    with pytest.raises(AudiocppError) as raised:
        speech = AudiocppSpeech(model_id="pocket", text="Hi.", voice="eve")
        [chunk async for chunk in client_for(fake).stream(speech, max_pcm_bytes=1000)]

    assert raised.value.code == AUDIOCPP_STREAM_FAILED


async def test_a_wav_reply_gives_the_models_format() -> None:
    fake = FakeAudiocppServer()

    audio_format, pcm = await client_for(fake).synthesize(
        AudiocppSpeech(model_id="ming", text="Hello.", options={"template_name": "ip", "voice_id": "US_Emma"})
    )

    assert audio_format == AudioFormat(rate=44_100, channels=1)
    assert len(pcm) == 44_100 * 2 // 5
    body = fake.bodies()[0]
    assert "stream_format" not in body and "response_format" not in body
    assert body["options"] == {"template_name": "ip", "voice_id": "US_Emma"}


@pytest.mark.parametrize(
    ("status", "error", "code"),
    [
        (500, {"message": "unknown model id: gone", "type": "server_error"}, AUDIOCPP_MODEL_MISSING),
        (500, {"message": "failed to load the model weights", "type": "server_error"}, AUDIOCPP_MODEL_FAILED),
        (503, {"message": "not enough memory", "type": "insufficient_memory"}, AUDIOCPP_INSUFFICIENT_MEMORY),
        (503, {"message": "model qwen3 is running job 42", "type": "server_busy"}, AUDIOCPP_BUSY),
        (400, {"message": "bad option", "type": "invalid_request_error"}, AUDIOCPP_MODEL_FAILED),
    ],
)
async def test_speech_errors_map_to_codes(status: int, error: dict[str, str], code: str) -> None:
    fake = FakeAudiocppServer(speech=lambda body: httpx.Response(status, json={"error": error}))

    with pytest.raises(AudiocppError) as raised:
        await client_for(fake).synthesize(AudiocppSpeech(model_id="ming", text="Hi."))

    assert raised.value.code == code
    assert error["message"] not in str(raised.value)


async def test_a_non_wav_reply_is_unsupported() -> None:
    fake = FakeAudiocppServer(speech=lambda body: httpx.Response(200, content=b"definitely not a wav"))

    with pytest.raises(AudiocppError) as raised:
        await client_for(fake).synthesize(AudiocppSpeech(model_id="ming", text="Hi."))

    assert raised.value.code == AUDIOCPP_UNSUPPORTED_SERVER


def test_the_client_never_logs_or_shows_its_token() -> None:
    client = AudiocppClient(BASE, token="secret-token", transport=FakeAudiocppServer().transport())

    assert "secret-token" not in repr(client)
    assert json.dumps({"client": repr(client)})


class CountingBody(httpx.AsyncByteStream):
    """A response body of ``total`` bytes in 64 KiB chunks that records how much was read."""

    def __init__(self, total: int, *, chunk: bytes = b"x" * 65536) -> None:
        self.total = total
        self.chunk = chunk
        self.read = 0

    async def __aiter__(self) -> AsyncIterator[bytes]:
        while self.read < self.total:
            self.read += len(self.chunk)
            yield self.chunk


def _transport_with(response: httpx.Response) -> StreamedTransport:
    return StreamedTransport(lambda request: response)


async def test_error_bodies_are_read_only_up_to_a_cap() -> None:
    for stream in (False, True):
        body = CountingBody(64 * 1024 * 1024)
        client = AudiocppClient(BASE, token=None, transport=_transport_with(httpx.Response(500, stream=body)))
        speech = AudiocppSpeech(model_id="pocket", text="Hi.", voice="eve")

        with pytest.raises(AudiocppError) as raised:
            if stream:
                [chunk async for chunk in client.stream(speech)]
            else:
                await client.synthesize(speech)

        assert raised.value.code == AUDIOCPP_MODEL_FAILED
        assert body.read <= 256 * 1024


async def test_an_oversized_wav_is_refused_without_reading_it_all() -> None:
    body = CountingBody(64 * 1024 * 1024)
    client = AudiocppClient(BASE, token=None, transport=_transport_with(httpx.Response(200, stream=body)))

    with pytest.raises(AudiocppError) as raised:
        await client.synthesize(AudiocppSpeech(model_id="ming", text="Hi."))

    assert raised.value.code == AUDIOCPP_STREAM_FAILED
    assert body.read < 40 * 1024 * 1024


async def test_an_unterminated_event_line_is_refused() -> None:
    body = CountingBody(64 * 1024 * 1024, chunk=b"data: " + b"A" * 65530)
    client = AudiocppClient(BASE, token=None, transport=_transport_with(httpx.Response(200, stream=body)))

    with pytest.raises(AudiocppError) as raised:
        [chunk async for chunk in client.stream(AudiocppSpeech(model_id="pocket", text="Hi.", voice="eve"))]

    assert raised.value.code == AUDIOCPP_STREAM_FAILED
    assert body.read <= audiocpp_client.MAX_SSE_LINE_BYTES + 2 * 65536


async def test_a_stream_of_endless_events_is_cut_off(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(audiocpp_client, "MAX_SSE_EVENTS", 50)
    events = sse_body([{"type": "speech.audio.progress"}] * 200)
    client = AudiocppClient(BASE, token=None, transport=_transport_with(httpx.Response(200, content=events)))

    with pytest.raises(AudiocppError) as raised:
        [chunk async for chunk in client.stream(AudiocppSpeech(model_id="pocket", text="Hi.", voice="eve"))]

    assert raised.value.code == AUDIOCPP_STREAM_FAILED


async def test_a_malformed_event_fails_the_stream() -> None:
    client = AudiocppClient(
        BASE, token=None, transport=_transport_with(httpx.Response(200, content=b"data: {not json\n\n"))
    )

    with pytest.raises(AudiocppError) as raised:
        [chunk async for chunk in client.stream(AudiocppSpeech(model_id="pocket", text="Hi.", voice="eve"))]

    assert raised.value.code == AUDIOCPP_STREAM_FAILED


async def test_a_deeply_nested_reply_is_unsupported_not_a_crash() -> None:
    client = AudiocppClient(BASE, token=None, transport=_transport_with(httpx.Response(200, content=b"[" * 100_000)))

    with pytest.raises(AudiocppError) as raised:
        await client.models()

    assert raised.value.code == AUDIOCPP_UNSUPPORTED_SERVER


async def test_an_unusable_address_is_reported_by_code() -> None:
    client = AudiocppClient("http://127.0.0.1:8080/a\tb", token=None, transport=FakeAudiocppServer().transport())

    with pytest.raises(AudiocppError) as raised:
        await client.health()

    assert raised.value.code == AUDIOCPP_SERVER_UNREACHABLE


@pytest.mark.parametrize(
    ("message", "code"),
    [
        (
            "failed to open safetensors file: /m/PocketTTS/embeddings/gone.safetensors; the file may be missing",
            AUDIOCPP_VOICE_MISSING,
        ),
        ("failed to read safetensors header: /m/model.safetensors", AUDIOCPP_MODEL_FAILED),
        ("zipvoice: no safetensors checkpoint in /m/zipvoice", AUDIOCPP_MODEL_FAILED),
    ],
)
async def test_only_a_missing_voice_file_is_a_missing_voice(message: str, code: str) -> None:
    fake = FakeAudiocppServer(speech=lambda body: httpx.Response(500, json={"error": {"message": message}}))

    with pytest.raises(AudiocppError) as raised:
        await client_for(fake).synthesize(AudiocppSpeech(model_id="ming", text="Hi."))

    assert raised.value.code == code


async def test_a_failing_health_or_model_list_is_an_unsupported_server() -> None:
    client = AudiocppClient(
        BASE, token=None, transport=_transport_with(httpx.Response(500, json={"error": {"message": "x"}}))
    )

    for call in (client.health, client.models):
        with pytest.raises(AudiocppError) as raised:
            await call()
        assert raised.value.code == AUDIOCPP_UNSUPPORTED_SERVER


async def test_only_parameters_of_known_safe_types_are_offered_as_options() -> None:
    model = POCKET | {
        "params": [
            {"name": "voice_embedding_file", "type": "path"},
            {"name": "source_audio", "type": "audio_path"},
            {"name": "speaker_embedding_file", "type": "path_list"},
            {"name": "reference_audio_files", "type": "audio_path_list"},
            {"name": "future_option", "type": "future_type"},
            {"name": "untyped_option"},
            {"name": "seed", "type": "int"},
            {"name": "temperature", "type": "float"},
            {"name": "language", "type": "string"},
            {"name": "phonemes", "type": "string_list"},
        ]
    }

    [listed] = await client_for(FakeAudiocppServer(models=[model])).models()

    assert listed.options == frozenset({"seed", "temperature", "language", "phonemes"})


class TrickleBody(httpx.AsyncByteStream):
    """A body that sends ``piece`` every ``interval`` seconds and never ends."""

    def __init__(self, piece: bytes = b"x", interval: float = 0.05) -> None:
        self.piece = piece
        self.interval = interval

    async def __aiter__(self) -> AsyncIterator[bytes]:
        while True:
            await asyncio.sleep(self.interval)
            yield self.piece


async def test_requests_ask_for_uncompressed_replies() -> None:
    fake = FakeAudiocppServer()
    client = client_for(fake)

    await client.health()
    await client.models()
    await client.synthesize(AudiocppSpeech(model_id="ming", text="Hi."))
    [chunk async for chunk in client.stream(AudiocppSpeech(model_id="pocket", text="Hi.", voice="eve"))]

    assert {request.headers.get("accept-encoding") for request in fake.requests} == {"identity"}


@pytest.mark.parametrize(
    ("call", "status", "code"),
    [
        ("models", 200, AUDIOCPP_UNSUPPORTED_SERVER),
        ("synthesize", 200, AUDIOCPP_UNSUPPORTED_SERVER),
        ("stream", 200, AUDIOCPP_UNSUPPORTED_SERVER),
        # An error body that is compressed is classified by its status alone.
        ("synthesize", 500, AUDIOCPP_MODEL_FAILED),
        ("stream", 500, AUDIOCPP_MODEL_FAILED),
    ],
)
async def test_a_compressed_reply_is_refused_without_decoding_it(call: str, status: int, code: str) -> None:
    # A few kilobytes of gzip that would expand to 64 MiB if decoded.
    body = CountingBody(64 * 1024, chunk=gzip.compress(b"\0" * (64 * 1024 * 1024)))
    response = httpx.Response(status, headers={"content-encoding": "gzip"}, stream=body)
    client = AudiocppClient(BASE, token=None, transport=_transport_with(response))
    speech = AudiocppSpeech(model_id="pocket", text="Hi.", voice="eve")

    with pytest.raises(AudiocppError) as raised:
        if call == "models":
            await client.models()
        elif call == "synthesize":
            await client.synthesize(speech)
        else:
            [chunk async for chunk in client.stream(speech)]

    assert raised.value.code == code
    assert body.read == 0


async def test_a_trickling_stream_meets_its_segment_deadline(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(audiocpp_client, "SEGMENT_DEADLINE_SECONDS", 0.3)
    for piece in (b"x", b": keep-alive\n"):
        client = AudiocppClient(
            BASE, token=None, transport=_transport_with(httpx.Response(200, stream=TrickleBody(piece)))
        )
        started = time.monotonic()

        with pytest.raises(AudiocppError) as raised:
            [chunk async for chunk in client.stream(AudiocppSpeech(model_id="pocket", text="Hi.", voice="eve"))]

        assert raised.value.code == AUDIOCPP_STREAM_FAILED
        assert time.monotonic() - started < 2.0


async def test_a_stream_whose_headers_never_come_fails_at_its_deadline(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(audiocpp_client, "SEGMENT_DEADLINE_SECONDS", 0.3)

    async def stall(request: httpx.Request) -> httpx.Response:
        await asyncio.sleep(30)
        return httpx.Response(200)

    client = AudiocppClient(BASE, token=None, transport=httpx.MockTransport(stall))
    started = time.monotonic()

    with pytest.raises(AudiocppError) as raised:
        [chunk async for chunk in client.stream(AudiocppSpeech(model_id="pocket", text="Hi.", voice="eve"))]

    assert raised.value.code == AUDIOCPP_BUSY
    assert time.monotonic() - started < 2.0


async def test_a_trickling_wav_meets_its_segment_deadline(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(audiocpp_client, "SEGMENT_DEADLINE_SECONDS", 0.3)
    client = AudiocppClient(BASE, token=None, transport=_transport_with(httpx.Response(200, stream=TrickleBody())))
    started = time.monotonic()

    with pytest.raises(AudiocppError) as raised:
        await client.synthesize(AudiocppSpeech(model_id="ming", text="Hi."))

    # The reply had begun, so its failure is a failed stream.
    assert raised.value.code == AUDIOCPP_STREAM_FAILED
    assert time.monotonic() - started < 2.0


async def test_a_wav_whose_headers_never_come_is_busy(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(audiocpp_client, "SEGMENT_DEADLINE_SECONDS", 0.3)

    async def stall(request: httpx.Request) -> httpx.Response:
        await asyncio.sleep(30)
        return httpx.Response(200)

    client = AudiocppClient(BASE, token=None, transport=httpx.MockTransport(stall))

    with pytest.raises(AudiocppError) as raised:
        await client.synthesize(AudiocppSpeech(model_id="ming", text="Hi."))

    assert raised.value.code == AUDIOCPP_BUSY


async def test_a_trickling_discovery_reply_meets_its_deadline(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(audiocpp_client, "DISCOVERY_DEADLINE_SECONDS", 0.3)
    client = AudiocppClient(
        BASE, token=None, transport=httpx.MockTransport(lambda request: httpx.Response(200, stream=TrickleBody()))
    )
    started = time.monotonic()

    for call in (client.health, client.models):
        with pytest.raises(AudiocppError) as raised:
            await call()
        assert raised.value.code == AUDIOCPP_BUSY
    assert time.monotonic() - started < 3.0


@pytest.mark.parametrize(
    "options",
    [
        {"voice_id": "../voices/x"},
        {"voice_id": "/etc/passwd"},
        {"template_name": "a/b"},
        {"language": "en us"},
        {"max_tokens": True},
        {"max_tokens": 0},
        {"max_frames": "100"},
        {"instruct": ""},
        {"instruct": "x" * 4001},
    ],
)
def test_option_values_are_checked_by_option(options: dict[str, object]) -> None:
    speech = AudiocppSpeech(model_id="ming", text="Hi.", options=options)  # type: ignore[arg-type]

    with pytest.raises(ValueError):
        audiocpp_client.speech_body(speech, streaming=False)


def test_valid_option_values_are_sent_unchanged() -> None:
    options: dict[str, str | int | float | bool] = {
        "voice_id": "US_Emma",
        "template_name": "ip",
        "language": "zh-Hans",
        "instruct": "Speak in a very happy tone.",
        "max_tokens": 2048,
        "max_frames": 900,
    }

    body = audiocpp_client.speech_body(AudiocppSpeech(model_id="ming", text="Hi.", options=options), streaming=False)

    assert body["options"] == options


class BrokenBody(httpx.AsyncByteStream):
    """A body that sends ``content`` and then loses its connection."""

    def __init__(self, content: bytes) -> None:
        self.content = content

    async def __aiter__(self) -> AsyncIterator[bytes]:
        yield self.content
        raise httpx.RemoteProtocolError("peer closed connection without sending complete message body")


async def test_a_connection_lost_after_the_reply_began_is_a_failed_stream() -> None:
    audio = sse_body(pcm_events(b"\x01\x00" * 50))[:40]
    for call in ("synthesize", "stream"):
        response = httpx.Response(200, stream=BrokenBody(audio))
        client = AudiocppClient(BASE, token=None, transport=_transport_with(response))
        speech = AudiocppSpeech(model_id="pocket", text="Hi.", voice="eve")

        with pytest.raises(AudiocppError) as raised:
            if call == "synthesize":
                await client.synthesize(speech)
            else:
                [chunk async for chunk in client.stream(speech)]

        assert raised.value.code == AUDIOCPP_STREAM_FAILED


@pytest.mark.parametrize(("status", "code"), [(503, AUDIOCPP_BUSY), (500, AUDIOCPP_MODEL_FAILED)])
async def test_an_error_body_that_breaks_off_is_classified_by_its_status(status: int, code: str) -> None:
    for call in ("synthesize", "stream"):
        response = httpx.Response(status, stream=BrokenBody(b'{"error": {"mess'))
        client = AudiocppClient(BASE, token=None, transport=_transport_with(response))
        speech = AudiocppSpeech(model_id="pocket", text="Hi.", voice="eve")

        with pytest.raises(AudiocppError) as raised:
            if call == "synthesize":
                await client.synthesize(speech)
            else:
                [chunk async for chunk in client.stream(speech)]

        assert raised.value.code == code


async def test_replies_split_into_small_pieces_read_to_their_end() -> None:
    pcm = b"\x01\x00\x02\x00" * 300
    events = pcm_events(pcm, chunks=3)
    tiny = StreamedTransport(
        FakeAudiocppServer(speech=lambda body: httpx.Response(200, content=sse_body(events)))._handle, chunk_size=7
    )
    client = AudiocppClient(BASE, token=None, transport=tiny)

    assert (await client.health()).version == "0.9.6"
    assert b"".join([c async for c in client.stream(AudiocppSpeech(model_id="pocket", text="Hi.", voice="eve"))]) == pcm


async def test_a_stream_may_end_without_done_marker_or_final_newline() -> None:
    pcm = b"\x01\x00" * 100
    # The done event is the last line, with no "[DONE]" and no newline after it.
    body = sse_body(pcm_events(pcm)[:-1]).rstrip(b"\n")
    client = AudiocppClient(BASE, token=None, transport=_transport_with(httpx.Response(200, content=body)))

    chunks = [c async for c in client.stream(AudiocppSpeech(model_id="pocket", text="Hi.", voice="eve"))]

    assert b"".join(chunks) == pcm


async def test_a_streamed_wav_reads_to_its_end() -> None:
    wav = wav_bytes(rate=44_100, channels=2)
    response = httpx.Response(200, headers={"content-type": "audio/wav"}, stream=ChunkedBody(wav, chunk_size=333))
    client = AudiocppClient(BASE, token=None, transport=_transport_with(response))

    audio_format, frames = await client.synthesize(AudiocppSpeech(model_id="ming", text="Hi."))

    assert audio_format == AudioFormat(rate=44_100, channels=2)
    assert len(frames) == len(wav) - 44


async def test_a_parameter_with_a_strange_type_is_left_out() -> None:
    model = POCKET | {"params": [{"name": "odd", "type": ["path"]}, {"name": "seed", "type": "int"}]}

    [listed] = await client_for(FakeAudiocppServer(models=[model])).models()

    assert listed.options == frozenset({"seed"})


async def test_built_in_voice_names_may_use_any_script_but_never_a_path() -> None:
    model = MING | {
        "params": [{"name": "voice_id", "type": "enum", "values": ["灵小柔", "US_Emma", "../x", "a/b", "a\\b"]}]
    }

    [listed] = await client_for(FakeAudiocppServer(models=[model])).models()
    body = audiocpp_client.speech_body(
        AudiocppSpeech(model_id="ming", text="Hi.", options={"voice_id": "灵小柔"}), streaming=False
    )

    assert listed.voice_ids == ("灵小柔", "US_Emma")
    assert body["options"]["voice_id"] == "灵小柔"
    for bad in ("../x", "a/b", "a\\b", "灵/柔"):
        with pytest.raises(ValueError):
            audiocpp_client.speech_body(
                AudiocppSpeech(model_id="ming", text="Hi.", options={"voice_id": bad}), streaming=False
            )


async def test_listed_voices_and_models_follow_the_name_rules() -> None:
    fake = FakeAudiocppServer(
        models=[POCKET | {"id": ".hidden"}, POCKET | {"id": "a..b"}, POCKET],
        voices={"pocket": ["eve", "v..1", "../x", ".dot", "a/b"]},
    )
    client = client_for(fake)

    models = await client.models()
    voices = await client.voices("pocket")

    # A model ID that the voices route and the Anima setting would refuse is never listed.
    assert [model.id for model in models] == ["pocket"]
    # Only names a request may send as ``voice``.
    assert voices == ("eve", ".dot")
    with pytest.raises(ValueError):
        await client.voices(".hidden")
