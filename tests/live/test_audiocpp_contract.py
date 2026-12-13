"""Opt-in live check of the audio.cpp server behaviours Animama relies on.

It pins what the audio.cpp voice and Pocket's server mode depend on
(docs/plans/audiocpp-tts): model discovery with request parameters, SSE speech
streaming, errors before and during a stream, WAV sample rates, inline voice
references, cancellation and, for a server built with the ``bearer_auth``
frontend module, the token.

It runs only against a server the developer starts on this computer:

    ANIMAMA_TEST_AUDIOCPP_SERVER_URL=http://127.0.0.1:<port> uv run pytest -q tests/live/test_audiocpp_contract.py

The server needs a Pocket model in ``streaming`` mode and one in ``offline``
mode (the same GGUF), configured with ``"load_options": {"language": "english"}``.
``ANIMAMA_TEST_AUDIOCPP_POCKET_VOICE`` names a voice installed in that Pocket
package's ``embeddings/`` directory (default ``alba``, which upstream packages
ship). ``ANIMAMA_TEST_AUDIOCPP_REFERENCE_WAV`` optionally names a short 16-bit WAV
for the inline-reference check. Set ``ANIMAMA_TEST_AUDIOCPP_TOKEN`` when the
server uses ``bearer_auth``. The test suite's environment scrub keeps only
``ANIMAMA_TEST_*`` names, hence the prefix. Nothing is downloaded and no audio is saved.
"""

from __future__ import annotations

import base64
import io
import json
import os
import time
import wave
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import httpx
import pytest

SERVER_URL = os.getenv("ANIMAMA_TEST_AUDIOCPP_SERVER_URL", "").strip().rstrip("/")
TOKEN = os.getenv("ANIMAMA_TEST_AUDIOCPP_TOKEN", "").strip()
POCKET_VOICE = os.getenv("ANIMAMA_TEST_AUDIOCPP_POCKET_VOICE", "alba").strip()
REFERENCE_WAV = os.getenv("ANIMAMA_TEST_AUDIOCPP_REFERENCE_WAV", "").strip()

pytestmark = pytest.mark.skipif(not SERVER_URL, reason="requires ANIMAMA_TEST_AUDIOCPP_SERVER_URL")


def _headers() -> dict[str, str]:
    return {"Authorization": f"Bearer {TOKEN}"} if TOKEN else {}


@pytest.fixture(scope="module")
def client() -> Iterator[httpx.Client]:
    with httpx.Client(base_url=SERVER_URL, headers=_headers(), timeout=httpx.Timeout(300.0, connect=5.0)) as http:
        yield http


@pytest.fixture(scope="module")
def models(client: httpx.Client) -> list[dict[str, Any]]:
    response = client.get("/v1/models", params={"include_params": "true"})
    response.raise_for_status()
    data: list[dict[str, Any]] = response.json()["data"]
    return data


def _pocket(models: list[dict[str, Any]], mode: str) -> str:
    for model in models:
        if model["family"] == "pocket_tts" and model["mode"] == mode:
            return str(model["id"])
    pytest.skip(f"the server has no Pocket model in {mode} mode")


def _speech_events(client: httpx.Client, body: dict[str, Any], *, stop_after_audio: bool = False) -> dict[str, Any]:
    """POST one SSE speech request and collect its events and PCM byte count."""

    request = {**body, "response_format": "pcm", "stream_format": "sse"}
    events: list[dict[str, Any] | str] = []
    pcm = bytearray()
    with client.stream("POST", "/v1/audio/speech", json=request) as response:
        status = response.status_code
        content_type = response.headers.get("content-type", "")
        if status != 200:
            return {"status": status, "body": response.read().decode("utf-8", "replace")}
        for line in response.iter_lines():
            if not line.startswith("data: "):
                continue
            data = line[len("data: ") :]
            if data == "[DONE]":
                events.append("[DONE]")
                continue
            event = json.loads(data)
            events.append(event)
            if event.get("type") == "speech.audio.delta":
                pcm.extend(base64.b64decode(event["audio"]))
                if stop_after_audio:
                    break
    return {"status": status, "content_type": content_type, "events": events, "pcm": bytes(pcm)}


def test_health_reports_the_version(client: httpx.Client) -> None:
    response = client.get("/health")

    assert response.status_code == 200
    body = response.json()
    assert body["status"] == "ok"
    assert isinstance(body["version"], str) and body["version"]


def test_models_list_family_task_mode_and_request_parameters(models: list[dict[str, Any]]) -> None:
    assert models, "the server reports no models"
    for model in models:
        assert {"id", "family", "task", "mode"} <= model.keys()
        assert model["mode"] in {"offline", "streaming"}
        assert isinstance(model.get("params"), list)
        for param in model["params"]:
            assert isinstance(param.get("name"), str)
    # Built-in voices appear as the values of an enum parameter named voice_id.
    for model in models:
        voice_ids = [p for p in model["params"] if p["name"] == "voice_id" and "values" in p]
        for param in voice_ids:
            assert param["type"] == "enum"
            assert all(isinstance(value, str) and value for value in param["values"])


def test_streaming_speech_arrives_as_sse_pcm16_then_done(client: httpx.Client, models: list[dict[str, Any]]) -> None:
    result = _speech_events(
        client, {"model": _pocket(models, "streaming"), "input": "Hello there, this is a test.", "voice": POCKET_VOICE}
    )

    assert result["status"] == 200
    assert result["content_type"].startswith("text/event-stream")
    types = [e["type"] if isinstance(e, dict) else e for e in result["events"]]
    assert types[0] == "speech.audio.delta"
    assert types[-2:] == ["speech.audio.done", "[DONE]"]
    assert len(result["pcm"]) > 0 and len(result["pcm"]) % 2 == 0


def test_a_missing_pocket_voice_fails_inside_the_stream_without_audio(
    client: httpx.Client, models: list[dict[str, Any]]
) -> None:
    result = _speech_events(
        client, {"model": _pocket(models, "streaming"), "input": "Hello.", "voice": "animama_contract_missing_voice"}
    )

    # The 200 headers are sent before the voice is prepared, so the failure is an SSE error event.
    assert result["status"] == 200
    assert result["pcm"] == b""
    errors = [e for e in result["events"] if isinstance(e, dict) and e.get("type") == "error"]
    assert len(errors) == 1
    assert "safetensors" in errors[0]["error"]["message"]
    assert "[DONE]" not in result["events"]


def test_an_unknown_model_is_refused_before_streaming(client: httpx.Client) -> None:
    result = _speech_events(client, {"model": "animama-contract-missing-model", "input": "Hello."})

    assert result["status"] == 500
    assert "unknown model id" in json.loads(result["body"])["error"]["message"]


def test_streaming_needs_a_streaming_model(client: httpx.Client, models: list[dict[str, Any]]) -> None:
    result = _speech_events(client, {"model": _pocket(models, "offline"), "input": "Hello.", "voice": POCKET_VOICE})

    assert result["status"] == 500
    assert "mode=streaming" in json.loads(result["body"])["error"]["message"]


def test_a_wav_response_carries_the_models_sample_rate(client: httpx.Client, models: list[dict[str, Any]]) -> None:
    response = client.post(
        "/v1/audio/speech", json={"model": _pocket(models, "offline"), "input": "Hi.", "voice": POCKET_VOICE}
    )

    assert response.status_code == 200
    with wave.open(io.BytesIO(response.content)) as audio:
        assert (audio.getframerate(), audio.getnchannels(), audio.getsampwidth()) == (24_000, 1, 2)


def test_a_voice_name_and_a_reference_together_are_refused(client: httpx.Client, models: list[dict[str, Any]]) -> None:
    reference = _reference_base64()
    result = _speech_events(
        client,
        {
            "model": _pocket(models, "streaming"),
            "input": "Hello.",
            "voice": POCKET_VOICE,
            "voice_ref": {"type": "base64", "data": reference},
        },
    )

    # v0.9.6 refuses inside a 200 stream; a refusal before the stream is as good.
    if result["status"] != 200:
        assert 400 <= result["status"] < 500, result
        return
    errors = [e for e in result["events"] if isinstance(e, dict) and e.get("type") == "error"]
    assert result["pcm"] == b"" and len(errors) == 1


def test_an_inline_reference_clones_a_voice(client: httpx.Client, models: list[dict[str, Any]]) -> None:
    result = _speech_events(
        client,
        {
            "model": _pocket(models, "streaming"),
            "input": "This voice comes from a recording.",
            "voice_ref": {"type": "base64", "data": _reference_base64()},
        },
    )

    assert result["status"] == 200
    assert len(result["pcm"]) > 0
    assert result["events"][-1] == "[DONE]"


def test_closing_the_stream_frees_the_model(client: httpx.Client, models: list[dict[str, Any]]) -> None:
    model = _pocket(models, "streaming")
    long_text = "This sentence keeps going for a while so that the model needs several seconds to finish it. " * 3
    first = _speech_events(client, {"model": model, "input": long_text, "voice": POCKET_VOICE}, stop_after_audio=True)
    assert first["status"] == 200

    started = time.monotonic()
    second = _speech_events(client, {"model": model, "input": "Quick.", "voice": POCKET_VOICE})

    assert second["status"] == 200 and second["events"][-1] == "[DONE]"
    assert time.monotonic() - started < 10


@pytest.mark.skipif(not TOKEN, reason="requires ANIMAMA_TEST_AUDIOCPP_TOKEN for a bearer_auth server")
def test_bearer_auth_requires_the_token_except_for_health() -> None:
    with httpx.Client(base_url=SERVER_URL, timeout=10.0) as anonymous:
        assert anonymous.get("/health").status_code == 200
        refused = anonymous.get("/v1/models")
        wrong = anonymous.get("/v1/models", headers={"Authorization": "Bearer not-the-token"})

    assert refused.status_code == 401
    assert refused.headers.get("www-authenticate", "").startswith("Bearer")
    assert wrong.status_code == 401
    assert TOKEN not in refused.text and TOKEN not in wrong.text


def _reference_base64() -> str:
    """A short WAV for inline-reference checks: the named file, or a generated tone."""

    if REFERENCE_WAV:
        return base64.b64encode(Path(REFERENCE_WAV).read_bytes()).decode()
    import math

    rate = 24_000
    frames = bytearray()
    for index in range(rate * 3):
        sample = int(8000 * math.sin(2 * math.pi * 180 * index / rate) * (0.5 + 0.5 * math.sin(index / 2400)))
        frames += sample.to_bytes(2, "little", signed=True)
    buffer = io.BytesIO()
    with wave.open(buffer, "wb") as audio:
        audio.setnchannels(1)
        audio.setsampwidth(2)
        audio.setframerate(rate)
        audio.writeframes(bytes(frames))
    return base64.b64encode(buffer.getvalue()).decode()
