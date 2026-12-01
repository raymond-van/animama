"""The owner's audio.cpp server: setting, token, discovery and capability (spec #962 R1, R4, R5, R7)."""

from __future__ import annotations

import logging
from uuid import uuid4

import httpx
import pytest
from fastapi import FastAPI
from fastapi.routing import APIRoute
from sqlalchemy import delete, select

from animama.app.model_clients.credential_store import (
    AUDIOCPP_MANAGED_CREDENTIAL_ENV,
    is_deliverable_credential_env,
    is_process_credential_env,
)
from animama.app.model_clients.credentials import is_allowed_credential_env
from animama.domain.audiocpp import load_audiocpp_families
from animama.domain.request_principal import RequestPrincipal
from animama.orm import ORMAudiocppServerSettings
from animama.product_http.routes import runtime_capabilities
from animama.server import audiocpp as audiocpp_composition
from animama.server.config import Settings
from animama.server.deps import get_async_session, get_current_principal
from animama.server.routers import audiocpp as audiocpp_routes, router as shared_router
from tests.audiocpp_support import (
    MING,
    POCKET,
    QWEN3_CUSTOMVOICE,
    UNKNOWN_FAMILY,
    FakeAudiocppServer,
    StreamedTransport,
)
from tests.local_http_client import local_client
from tests.product_http_support import install_local_ports
from tests.route_support import served_routes

ORIGIN_ENV = "ANIMAMA_CONNECTION_AUDIOCPP_ORIGIN"


def _refusing_transport() -> httpx.MockTransport:
    def refuse(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("refused", request=request)

    return httpx.MockTransport(refuse)


def _app(session, tmp_path, fake: FakeAudiocppServer | None = None) -> FastAPI:
    app = FastAPI()
    app.state.runtime_settings = Settings(
        animama_content_root=tmp_path / "content",
        animama_data_root=tmp_path / "data",
        animama_user_file_processing_enabled=False,
    )
    app.state.audiocpp_enabled = True
    # Never reach a real server: without a fake, every request is refused.
    app.state.audiocpp_transport = fake.transport() if fake is not None else _refusing_transport()
    app.include_router(audiocpp_routes.router)
    app.include_router(runtime_capabilities.router)

    async def principal():
        return RequestPrincipal(id=f"owner-{uuid4().hex[:8]}")

    async def database():
        yield session

    app.dependency_overrides[get_current_principal] = principal
    app.dependency_overrides[get_async_session] = database
    install_local_ports(app, session)
    return app


@pytest.fixture(autouse=True)
async def _clean(async_session, set_runtime_credentials):
    audiocpp_composition.reset_discovery_cache()
    set_runtime_credentials()
    await async_session.execute(delete(ORMAudiocppServerSettings))
    await async_session.commit()
    yield
    await async_session.execute(delete(ORMAudiocppServerSettings))
    await async_session.commit()
    audiocpp_composition.reset_discovery_cache()


def test_the_token_is_a_managed_key_no_model_connection_may_name() -> None:
    assert AUDIOCPP_MANAGED_CREDENTIAL_ENV == "ANIMAMA_CONNECTION_AUDIOCPP_API_KEY"
    assert is_process_credential_env(AUDIOCPP_MANAGED_CREDENTIAL_ENV)
    assert is_process_credential_env(ORIGIN_ENV)
    assert is_deliverable_credential_env(AUDIOCPP_MANAGED_CREDENTIAL_ENV)
    assert is_deliverable_credential_env(ORIGIN_ENV)
    # A model connection must never send the audio.cpp token to its own endpoint.
    assert not is_allowed_credential_env(AUDIOCPP_MANAGED_CREDENTIAL_ENV)


def test_only_the_local_composition_mounts_the_audiocpp_routes(tmp_path) -> None:
    from animama.server.app import create_local_app

    paths = {route.path for route in audiocpp_routes.router.routes if isinstance(route, APIRoute)}
    shared = {route.path for route in served_routes(shared_router) if isinstance(route, APIRoute)}
    local = create_local_app(
        runtime_settings=Settings(animama_content_root=tmp_path / "content", animama_data_root=tmp_path / "data")
    )
    local_paths = {route.path for route in served_routes(local) if isinstance(route, APIRoute)}

    assert {"/v1/audiocpp", "/v1/audiocpp/server", "/v1/audiocpp/models"} <= paths
    assert not paths & shared
    assert paths <= local_paths
    assert local.state.audiocpp_enabled is True


@pytest.mark.parametrize(
    "base_url",
    ["http://127.0.0.1:8080", "http://localhost:8080/", "http://host.docker.internal:8080", "http://tts.localhost"],
)
async def test_an_address_on_this_computer_is_saved(async_session, tmp_path, base_url) -> None:
    async with local_client(_app(async_session, tmp_path)) as client:
        saved = await client.put("/v1/audiocpp/server", json={"base_url": base_url})

    assert saved.status_code == 200, saved.text
    assert saved.json()["base_url"] == base_url.rstrip("/")
    row = (await async_session.execute(select(ORMAudiocppServerSettings))).scalar_one()
    assert row.base_url == base_url.rstrip("/")


@pytest.mark.parametrize(
    ("base_url", "code"),
    [
        ("http://192.168.1.20:8080", "audiocpp_server_not_local"),
        ("https://tts.example.com", "audiocpp_server_not_local"),
        ("http://user:pw@127.0.0.1:8080", "invalid_base_url"),
        ("ftp://127.0.0.1", "invalid_base_url"),
        ("not a url", "invalid_base_url"),
        ("http://127.0.0.1:8080/a\tb", "invalid_base_url"),
        ("http://127.0.0.1:8080/\nx", "invalid_base_url"),
        ("http://evil.com\\.localhost:8080", "invalid_base_url"),
        ("http://evil_host.localhost:8080", "invalid_base_url"),
    ],
)
async def test_an_address_on_another_computer_is_refused(async_session, tmp_path, base_url, code) -> None:
    async with local_client(_app(async_session, tmp_path)) as client:
        refused = await client.put("/v1/audiocpp/server", json={"base_url": base_url})

    assert refused.status_code == 400
    assert refused.json()["detail"]["code"] == code
    assert (await async_session.execute(select(ORMAudiocppServerSettings))).scalar_one_or_none() is None


async def test_status_reports_the_server_version_and_whether_pocket_is_ready(async_session, tmp_path) -> None:
    fake = FakeAudiocppServer()
    async with local_client(_app(async_session, tmp_path, fake)) as client:
        empty = (await client.get("/v1/audiocpp")).json()
        await client.put("/v1/audiocpp/server", json={"base_url": "http://127.0.0.1:8080", "pocket_model_id": "pocket"})
        status = (await client.get("/v1/audiocpp")).json()

    assert empty["configured"] is False and empty["reason"] == "audiocpp_server_not_set"
    assert status["configured"] is True
    assert status["reachable"] is True
    assert status["version"] == "0.9.6"
    assert status["pocket_model_id"] == "pocket"
    assert status["pocket_ready"] is True
    assert status["reason"] is None
    assert status["token"] == "not_set"
    assert status["managed_credential_env"] == "ANIMAMA_CONNECTION_AUDIOCPP_API_KEY"


async def test_a_stopped_server_reports_its_reason(async_session, tmp_path) -> None:
    app = _app(async_session, tmp_path)
    async with local_client(app) as client:
        await client.put("/v1/audiocpp/server", json={"base_url": "http://127.0.0.1:8080"})
        status = (await client.get("/v1/audiocpp")).json()
        models = await client.get("/v1/audiocpp/models")

    assert status["reachable"] is False
    assert status["reason"] == "audiocpp_server_unreachable"
    assert models.status_code == 502
    assert models.json()["detail"]["code"] == "audiocpp_server_unreachable"


async def test_models_are_enriched_from_the_family_table(async_session, tmp_path) -> None:
    fake = FakeAudiocppServer(models=[POCKET, QWEN3_CUSTOMVOICE, MING, UNKNOWN_FAMILY])
    async with local_client(_app(async_session, tmp_path, fake)) as client:
        await client.put("/v1/audiocpp/server", json={"base_url": "http://127.0.0.1:8080"})
        listed = (await client.get("/v1/audiocpp/models")).json()

    by_id = {model["id"]: model for model in listed["models"]}
    assert [model["id"] for model in listed["pocket_models"]] == ["pocket"]
    assert "pocket" not in by_id
    qwen3 = by_id["qwen3"]
    assert qwen3["display_name"] == "Qwen3-TTS"
    assert qwen3["variant"] == "1.7B CustomVoice"
    assert qwen3["confirmed_style"] is True
    assert qwen3["measured_memory_gb"] == 3.6
    assert qwen3["voices"] == ["ryan", "serena"]
    assert qwen3["clone"] is True and qwen3["reference_text"] == "required"
    assert qwen3["licence"]["commercial"] == "yes"
    assert "en" in qwen3["languages"]
    assert by_id["ming"]["streaming"] is False
    assert by_id["ming"]["voices"] == ["US_Emma"]
    # A family Animama does not know still works, with no extra information.
    future = by_id["future"]
    assert future["display_name"] == "future"
    assert future["licence"] is None and future["measured_memory_gb"] is None and future["confirmed_style"] is False


async def test_voices_list_the_servers_voices_for_a_model(async_session, tmp_path) -> None:
    fake = FakeAudiocppServer(voices={"qwen3": ["narrator"]})
    async with local_client(_app(async_session, tmp_path, fake)) as client:
        await client.put("/v1/audiocpp/server", json={"base_url": "http://127.0.0.1:8080"})
        voices = (await client.get("/v1/audiocpp/models/qwen3/voices")).json()
        missing = await client.get("/v1/audiocpp/models/gone/voices")

    assert voices == {"model_id": "qwen3", "voices": ["ryan", "serena", "narrator"]}
    assert missing.status_code == 404
    assert missing.json()["detail"]["code"] == "audiocpp_model_missing"


async def test_the_token_goes_only_to_the_address_it_was_saved_for(
    async_session, tmp_path, set_runtime_credentials, caplog
) -> None:
    fake = FakeAudiocppServer(token="secret-token")
    set_runtime_credentials(**{AUDIOCPP_MANAGED_CREDENTIAL_ENV: "secret-token", ORIGIN_ENV: "http://127.0.0.1:8080"})
    app = _app(async_session, tmp_path, fake)

    with caplog.at_level(logging.DEBUG):
        async with local_client(app) as client:
            await client.put("/v1/audiocpp/server", json={"base_url": "http://127.0.0.1:8080/"})
            matching = (await client.get("/v1/audiocpp")).json()
            sent = [r.headers.get("authorization") for r in fake.requests]
            fake.requests.clear()
            audiocpp_composition.reset_discovery_cache()
            await client.put("/v1/audiocpp/server", json={"base_url": "http://localhost:9999"})
            other = (await client.get("/v1/audiocpp")).json()

    assert matching["token"] == "configured" and matching["reachable"] is True
    assert set(sent) == {"Bearer secret-token"}
    # A token saved for another address is never sent there.
    assert other["token"] == "other_address"
    assert all(r.headers.get("authorization") is None for r in fake.requests)
    assert other["reason"] == "audiocpp_unauthorized"
    assert "secret-token" not in str(matching) + str(other) + caplog.text


async def test_clearing_the_address_turns_the_voice_off(async_session, tmp_path) -> None:
    async with local_client(_app(async_session, tmp_path, FakeAudiocppServer())) as client:
        await client.put("/v1/audiocpp/server", json={"base_url": "http://127.0.0.1:8080"})
        cleared = await client.delete("/v1/audiocpp/server")
        status = (await client.get("/v1/audiocpp")).json()
        models = await client.get("/v1/audiocpp/models")

    assert cleared.status_code == 204
    assert status["configured"] is False
    assert models.status_code == 409
    assert models.json()["detail"]["code"] == "audiocpp_server_not_set"


async def test_the_runtime_capability_reports_the_server(async_session, tmp_path) -> None:
    async with local_client(_app(async_session, tmp_path, FakeAudiocppServer())) as client:
        before = (await client.get("/v1/runtime-capabilities")).json()["audiocpp_tts"]
        await client.put("/v1/audiocpp/server", json={"base_url": "http://127.0.0.1:8080", "pocket_model_id": "pocket"})
        audiocpp_composition.reset_discovery_cache()
        after = (await client.get("/v1/runtime-capabilities")).json()["audiocpp_tts"]

    assert before == {
        "configured": False,
        "reachable": False,
        "pocket_ready": False,
        "reason": "audiocpp_server_not_set",
    }
    assert after == {"configured": True, "reachable": True, "pocket_ready": True, "reason": None}


def test_the_family_table_names_the_two_confirmed_style_models() -> None:
    families = load_audiocpp_families()

    confirmed = sorted(
        (name, variant.file_contains)
        for name, family in families.items()
        for variant in family.variants
        if variant.confirmed_style
    )
    assert confirmed == [("breeze_tts", "breeze-tts-2"), ("qwen3_tts", "1.7b-customvoice")]
    assert families["pocket_tts"].builtin_voice_field == "voice"
    assert families["ming3_tts"].builtin_voice_with == {"template_name": "ip"}


@pytest.mark.parametrize("pocket_model_id", ["../pocket", ".pocket", "a..b", "a/b"])
async def test_an_invalid_pocket_model_id_is_refused(async_session, tmp_path, pocket_model_id) -> None:
    async with local_client(_app(async_session, tmp_path)) as client:
        refused = await client.put(
            "/v1/audiocpp/server", json={"base_url": "http://127.0.0.1:8080", "pocket_model_id": pocket_model_id}
        )

    # The same rule decides which model IDs discovery lists, so a saved choice can always match one.
    assert refused.status_code == 400
    assert refused.json()["detail"]["code"] == "invalid_model_id"


async def test_a_server_with_a_strange_reply_reports_a_reason_not_an_error(async_session, tmp_path) -> None:
    def nested(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/health":
            return httpx.Response(200, json={"status": "ok", "version": "0.9.6"})
        return httpx.Response(200, content=b"[" * 100_000)

    app = _app(async_session, tmp_path)
    app.state.audiocpp_transport = StreamedTransport(nested)
    async with local_client(app) as client:
        await client.put("/v1/audiocpp/server", json={"base_url": "http://127.0.0.1:8080"})
        status = (await client.get("/v1/audiocpp")).json()
        capabilities = await client.get("/v1/runtime-capabilities")

    assert status["reason"] == "audiocpp_unsupported_server"
    # The server answered its health check, so it is reachable with a version even though its models failed.
    assert status["reachable"] is True and status["version"] == "0.9.6"
    assert capabilities.status_code == 200
    assert capabilities.json()["audiocpp_tts"]["reason"] == "audiocpp_unsupported_server"


async def test_an_unexpected_client_failure_never_breaks_the_capability_report(
    async_session, tmp_path, monkeypatch
) -> None:
    async def explode(self):
        raise RuntimeError("boom")

    monkeypatch.setattr("animama.adapters.voice.audiocpp_client.AudiocppClient.health", explode)
    async with local_client(_app(async_session, tmp_path, FakeAudiocppServer())) as client:
        await client.put("/v1/audiocpp/server", json={"base_url": "http://127.0.0.1:8080"})
        capabilities = await client.get("/v1/runtime-capabilities")

    assert capabilities.status_code == 200
    assert capabilities.json()["audiocpp_tts"]["reason"] == "audiocpp_unsupported_server"


async def test_a_server_that_refuses_the_token_still_reports_its_version(async_session, tmp_path) -> None:
    async with local_client(_app(async_session, tmp_path, FakeAudiocppServer(token="needed"))) as client:
        await client.put("/v1/audiocpp/server", json={"base_url": "http://127.0.0.1:8080"})
        status = (await client.get("/v1/audiocpp")).json()

    assert status["reachable"] is True
    assert status["version"] == "0.9.6"
    assert status["reason"] == "audiocpp_unauthorized"
    assert status["pocket_ready"] is False and status["pocket_reason"] is None


async def test_a_token_saved_without_its_origin_is_not_sent(async_session, tmp_path, set_runtime_credentials) -> None:
    fake = FakeAudiocppServer(token="secret-token")
    set_runtime_credentials(**{AUDIOCPP_MANAGED_CREDENTIAL_ENV: "secret-token"})
    async with local_client(_app(async_session, tmp_path, fake)) as client:
        await client.put("/v1/audiocpp/server", json={"base_url": "http://127.0.0.1:8080"})
        status = (await client.get("/v1/audiocpp")).json()

    assert status["token"] == "no_origin"
    assert all(r.headers.get("authorization") is None for r in fake.requests)
    assert status["reason"] == "audiocpp_unauthorized"


async def test_a_corrected_token_applies_at_once(async_session, tmp_path, set_runtime_credentials) -> None:
    from animama.server.runtime_credentials import runtime_credentials

    fake = FakeAudiocppServer(token="secret-token")
    set_runtime_credentials(**{AUDIOCPP_MANAGED_CREDENTIAL_ENV: "wrong-token", ORIGIN_ENV: "http://127.0.0.1:8080"})
    async with local_client(_app(async_session, tmp_path, fake)) as client:
        await client.put("/v1/audiocpp/server", json={"base_url": "http://127.0.0.1:8080"})
        before = (await client.get("/v1/audiocpp")).json()
        # The desktop delivers a corrected token while the backend runs; the cached refusal must not linger.
        runtime_credentials.replace(
            {AUDIOCPP_MANAGED_CREDENTIAL_ENV: "secret-token", ORIGIN_ENV: "http://127.0.0.1:8080"},
            generation=runtime_credentials.current().generation + 1,
        )
        after = (await client.get("/v1/audiocpp")).json()

    assert before["token"] == "configured" and before["reason"] == "audiocpp_unauthorized"
    assert after["reason"] is None and after["pocket_ready"] is True


@pytest.mark.parametrize(
    ("models", "pocket_model_id", "ready", "pocket_reason"),
    [
        ([QWEN3_CUSTOMVOICE], None, False, "audiocpp_no_pocket_model"),
        ([POCKET], "pocket-gone", False, "audiocpp_pocket_model_missing"),
        ([POCKET, POCKET | {"id": "pocket-2"}], None, False, "audiocpp_pocket_model_not_chosen"),
        ([POCKET, POCKET | {"id": "pocket-2"}], "pocket-2", True, None),
        ([POCKET], None, True, None),
    ],
)
async def test_pocket_explains_why_it_cannot_use_the_server(
    async_session, tmp_path, models, pocket_model_id, ready, pocket_reason
) -> None:
    async with local_client(_app(async_session, tmp_path, FakeAudiocppServer(models=models))) as client:
        await client.put(
            "/v1/audiocpp/server", json={"base_url": "http://127.0.0.1:8080", "pocket_model_id": pocket_model_id}
        )
        status = (await client.get("/v1/audiocpp")).json()

    assert status["reason"] is None
    assert status["pocket_ready"] is ready
    assert status["pocket_reason"] == pocket_reason


async def test_the_capability_is_absent_where_the_composition_offers_no_audiocpp(async_session, tmp_path) -> None:
    app = _app(async_session, tmp_path, FakeAudiocppServer())
    app.state.audiocpp_enabled = False
    async with local_client(app) as client:
        capabilities = (await client.get("/v1/runtime-capabilities")).json()

    assert capabilities.get("audiocpp_tts") is None


async def test_memory_and_style_follow_the_exact_model_file(async_session, tmp_path) -> None:
    bf16 = QWEN3_CUSTOMVOICE | {
        "id": "qwen3-bf16",
        "path": "/models/Qwen3-TTS-12Hz-1.7B-CustomVoice-GGUF/qwen3-tts-12hz-1.7b-customvoice-bf16.gguf",
    }
    small = QWEN3_CUSTOMVOICE | {
        "id": "qwen3-small",
        "path": "/models/Qwen3-TTS-12Hz-0.6B-CustomVoice-GGUF/qwen3-tts-12hz-0.6b-customvoice-q8_0.gguf",
    }
    base = QWEN3_CUSTOMVOICE | {
        "id": "qwen3-base",
        "path": "/models/Qwen3-TTS-12Hz-1.7B-Base-GGUF/qwen3-tts-12hz-1.7b-base-q8_0.gguf",
    }
    fake = FakeAudiocppServer(models=[bf16, small, base])
    async with local_client(_app(async_session, tmp_path, fake)) as client:
        await client.put("/v1/audiocpp/server", json={"base_url": "http://127.0.0.1:8080"})
        by_id = {model["id"]: model for model in (await client.get("/v1/audiocpp/models")).json()["models"]}

    # Another quantization of a measured model is not measured.
    assert by_id["qwen3-bf16"]["measured_memory_gb"] is None
    assert by_id["qwen3-bf16"]["confirmed_style"] is True
    # Only the 1.7B CustomVoice variant was confirmed to follow a speaking style.
    assert by_id["qwen3-small"]["confirmed_style"] is False and by_id["qwen3-small"]["variant"] is None
    assert by_id["qwen3-base"]["confirmed_style"] is False and by_id["qwen3-base"]["variant"] == "1.7B Base"
