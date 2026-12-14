"""The connector end to end: pairing on the page's routes, a paired client's calls, and the page's poll (spec R9).

The app here mounts the assistant's routes and the connector's route behind
the real local HTTP boundary. Two clients talk to it: the page, with a
browser's headers at the installation's origin, and a paired client, with
nothing but its token at the loopback address. A model client registry is
installed that fails the test if anything asks it for a client.
"""

from __future__ import annotations

import asyncio
import json
import logging
from collections.abc import AsyncIterator
from typing import Any
from uuid import uuid4

import httpx
import pytest
import pytest_asyncio
from fastapi import FastAPI
from sqlalchemy import delete, select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from animama.app.generation import connector
from animama.app.generation.connections import token_hash
from animama.app.generation.connector_work import MAX_CALLS_PER_MINUTE
from animama.local.http.composition import install_local_http
from animama.local.http.config import LocalHTTPConfig
from animama.orm.generation import ORMGenerationConnection, ORMGenerationConversation
from animama.server import generation_connector as composition
from animama.server.generation import generation_runtime, generation_service
from animama.server.routers import generation as generation_routes, generation_connector as connector_routes
from tests.test_generation_connector import FAILED, GESTURE, PASSED
from tests.test_generation_run import _sheet_bytes

ORIGIN = "http://localhost:8200"
ADDRESS = "http://127.0.0.1:8200"
PATH = composition.CONNECTOR_PATH
PAGE_HEADERS = {"origin": ORIGIN, "sec-fetch-site": "same-origin", "x-animama-csrf": "1"}


class _NoModels:
    """A model client registry that nothing may use: the connector makes no model request (threat T3)."""

    def get(self, provider_type: str) -> Any:
        raise AssertionError(f"a model client was asked for: {provider_type}")

    def __getattr__(self, name: str) -> Any:
        raise AssertionError(f"the model client registry was touched: {name}")


class _Installation:
    """One installation: its app, the page's client and a way to talk as a paired client."""

    def __init__(self, factory: async_sessionmaker[AsyncSession], origin: str = ORIGIN) -> None:
        self.owner = f"owner-{uuid4().hex}"
        self.app = FastAPI(version="9.9.9")
        self.app.include_router(generation_routes.router)
        self.app.include_router(connector_routes.router)
        self.app.state.session_factory = factory
        self.app.state.model_client_registry = _NoModels()
        config = LocalHTTPConfig(origin, connector_path=PATH)
        self.app.state.local_http_config = config
        lifecycle = install_local_http(
            self.app, config, connector_verifier=composition.connector_token_verifier(self.app)
        )
        lifecycle.mark_ready(self.owner)
        self.page = httpx.AsyncClient(
            transport=httpx.ASGITransport(self.app),
            base_url=origin,
            headers={"origin": origin, "sec-fetch-site": "same-origin", "x-animama-csrf": "1"},
        )
        self.outside = httpx.AsyncClient(transport=httpx.ASGITransport(self.app), base_url=ADDRESS)
        self._ids = 0

    async def pair(self, name: str = "Claude Code") -> dict[str, Any]:
        response = await self.page.post("/v1/generation/connections", json={"name": name})
        assert response.status_code == 201, response.text
        created: dict[str, Any] = response.json()
        return created

    async def rpc(self, token: str, method: str, params: dict[str, Any] | None = None) -> httpx.Response:
        self._ids += 1
        message: dict[str, Any] = {"jsonrpc": "2.0", "id": self._ids, "method": method}
        if params is not None:
            message["params"] = params
        return await self.outside.post(PATH, headers={"authorization": f"Bearer {token}"}, json=message)

    async def tool(self, token: str, tool: str, /, **arguments: Any) -> dict[str, Any]:
        response = await self.rpc(token, "tools/call", {"name": tool, "arguments": arguments})
        assert response.status_code == 200, response.text
        result: dict[str, Any] = response.json()["result"]
        return result

    async def create(self, token: str, **overrides: Any) -> dict[str, Any]:
        result = await self.tool(token, "create_draft", **{**GESTURE, **overrides})
        assert result["isError"] is False, result
        made: dict[str, Any] = json.loads(result["content"][0]["text"].splitlines()[0])
        return made

    async def aclose(self) -> None:
        await self.page.aclose()
        await self.outside.aclose()


@pytest_asyncio.fixture
async def installation(async_session_factory: async_sessionmaker[AsyncSession]) -> AsyncIterator[_Installation]:
    made = _Installation(async_session_factory)
    yield made
    await made.aclose()
    async with async_session_factory() as session:
        await session.execute(delete(ORMGenerationConversation))
        await session.execute(delete(ORMGenerationConnection))
        await session.commit()


@pytest.fixture(autouse=True)
def _short_waits(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(connector, "CHECK_WAIT_SECONDS", 2.0)
    monkeypatch.setattr(connector, "FRAMES_WAIT_SECONDS", 2.0)
    monkeypatch.setattr(connector, "_WAIT_SLICE_SECONDS", 0.05)
    monkeypatch.setattr(composition, "WORK_POLL_SECONDS", 0.3)
    monkeypatch.setattr(composition, "_POLL_SLICE_SECONDS", 0.05)


# ------------------------------------------------------------------- pairing


async def test_pairing_shows_the_token_once_and_lists_no_token_afterwards(
    installation: _Installation, async_session_factory: async_sessionmaker[AsyncSession]
) -> None:
    before = (await installation.page.get("/v1/generation/connections")).json()
    assert before == {"address": f"{ADDRESS}{PATH}", "limit": 5, "connections": []}

    response = await installation.page.post("/v1/generation/connections", json={"name": "  Claude   Code "})

    assert response.status_code == 201
    assert response.headers["cache-control"] == "no-store"
    created = response.json()
    assert created["address"] == f"{ADDRESS}{PATH}"
    assert created["connection"]["name"] == "Claude Code" and created["connection"]["last_used_at"] is None
    token = created["token"]
    # The three forms a client takes the address and token in, built here and not by the page.
    assert created["header"] == f"Authorization: Bearer {token}"
    assert created["claude_code_command"] == (
        f'claude mcp add --transport http animama {ADDRESS}{PATH} --header "Authorization: Bearer {token}" --scope user'
    )
    assert created["connection_code"] == f"{ADDRESS}{PATH}#{token}"
    listed = await installation.page.get("/v1/generation/connections")
    assert token not in listed.text
    assert [item["id"] for item in listed.json()["connections"]] == [created["connection"]["id"]]
    async with async_session_factory() as session:
        row = (await session.execute(select(ORMGenerationConnection))).scalar_one()
    assert token not in (row.id, row.name, row.token_hash)


async def test_pairing_is_the_pages_action_and_never_a_tokens(installation: _Installation) -> None:
    token = (await installation.pair())["token"]
    bearer = {"authorization": f"Bearer {token}"}

    # A paired client cannot pair another, list connections or revoke one, at either address.
    for client in (installation.outside, httpx.AsyncClient(transport=installation.outside._transport, base_url=ORIGIN)):
        assert (await client.post("/v1/generation/connections", headers=bearer, json={"name": "x"})).status_code in (
            403,
            421,
        )
        listed = await client.get("/v1/generation/connections", headers={**bearer, "sec-fetch-site": "cross-site"})
        assert listed.status_code in (403, 421)
    assert len((await installation.page.get("/v1/generation/connections")).json()["connections"]) == 1


@pytest.mark.parametrize(
    ("body", "status", "code"),
    [
        ({"name": ""}, 422, None),
        ({"name": "   "}, 422, "generation_connection_name_invalid"),
        ({"name": "x" * 61}, 422, "generation_connection_name_invalid"),
        ({"name": "ok", "token": "chosen-by-the-page"}, 422, None),
        ({}, 422, None),
    ],
)
async def test_a_connection_needs_a_short_name_and_nothing_else(
    installation: _Installation, body: dict[str, Any], status: int, code: str | None
) -> None:
    response = await installation.page.post("/v1/generation/connections", json=body)

    assert response.status_code == status
    if code is not None:
        assert response.json()["detail"]["code"] == code
    assert (await installation.page.get("/v1/generation/connections")).json()["connections"] == []


async def test_the_sixth_connection_is_refused(installation: _Installation) -> None:
    for number in range(5):
        await installation.pair(f"Client {number}")

    refused = await installation.page.post("/v1/generation/connections", json={"name": "One too many"})

    assert refused.status_code == 409
    assert refused.json()["detail"]["code"] == "generation_connection_limit"


async def test_where_the_origin_is_not_loopback_there_is_no_connector_to_pair(
    async_session_factory: async_sessionmaker[AsyncSession],
) -> None:
    remote = _Installation(async_session_factory, origin="https://animama.example")
    try:
        listed = await remote.page.get("/v1/generation/connections")
        refused = await remote.page.post("/v1/generation/connections", json={"name": "Claude Code"})
        called = await remote.outside.post(PATH, headers={"authorization": "Bearer amc_" + "t" * 43}, json={})
    finally:
        await remote.aclose()

    assert listed.json()["address"] is None
    assert refused.status_code == 409
    assert refused.json()["detail"]["code"] == "generation_connector_unavailable"
    assert called.status_code == 404


# ------------------------------------------------------- a paired client's calls


async def test_an_unpaired_or_revoked_client_is_refused_and_a_paired_one_is_answered(
    installation: _Installation,
) -> None:
    paired = await installation.pair()
    token, connection_id = paired["token"], paired["connection"]["id"]

    assert (await installation.rpc("amc_" + "x" * 43, "tools/list")).status_code == 401
    hello = await installation.rpc(token, "initialize", {"protocolVersion": "2025-11-25"})
    assert hello.status_code == 200
    assert hello.headers["cache-control"] == "no-store"
    assert hello.json()["result"]["serverInfo"] == {"name": "animama", "title": "Animama authoring", "version": "9.9.9"}
    listed = await installation.rpc(token, "tools/list")
    assert [tool["name"] for tool in listed.json()["result"]["tools"]] == list(connector.TOOL_NAMES)
    used = (await installation.page.get("/v1/generation/connections")).json()["connections"][0]
    assert used["last_used_at"] is not None

    revoked = await installation.page.delete(f"/v1/generation/connections/{connection_id}")
    assert revoked.status_code == 204
    assert (await installation.rpc(token, "tools/list")).status_code == 401
    assert (await installation.page.delete(f"/v1/generation/connections/{connection_id}")).status_code == 404


async def test_a_body_that_is_not_json_and_a_message_that_is_not_a_request_are_refused(
    installation: _Installation,
) -> None:
    token = (await installation.pair())["token"]
    bearer = {"authorization": f"Bearer {token}"}

    not_json = await installation.outside.post(PATH, headers=bearer, content=b"{not json")
    batch = await installation.outside.post(PATH, headers=bearer, json=[{"jsonrpc": "2.0", "id": 1, "method": "ping"}])
    unknown_tool = await installation.rpc(token, "tools/call", {"name": "save_draft", "arguments": {}})
    unknown_method = await installation.rpc(token, "resources/list")
    notification = await installation.outside.post(
        PATH, headers=bearer, json={"jsonrpc": "2.0", "method": "notifications/initialized"}
    )

    assert (not_json.status_code, not_json.json()["error"]["code"]) == (400, -32700)
    assert (batch.status_code, batch.json()["error"]["code"]) == (400, -32600)
    assert unknown_tool.json()["error"]["code"] == -32602
    assert unknown_method.json()["error"]["code"] == -32601
    assert (notification.status_code, notification.content) == (202, b"")


async def test_a_message_no_answer_can_quote_is_refused_not_a_broken_answer(installation: _Installation) -> None:
    """Python reads ``NaN`` and half a surrogate pair as JSON; an answer that echoed either could not be written.

    Review findings P8-R1-FA5 and P8-R2-FA2.
    """

    token = (await installation.pair())["token"]
    bearer = {"authorization": f"Bearer {token}", "content-type": "application/json"}

    for body in (
        b'{"jsonrpc":"2.0","id":NaN,"method":5}',
        b'{"jsonrpc":"2.0","id":Infinity,"method":"ping"}',
        b'{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"read_draft","arguments":{"draft_id":NaN}}}',
    ):
        refused = await installation.outside.post(PATH, headers=bearer, content=body)
        assert (refused.status_code, refused.json()["error"]["code"]) == (400, -32700), body
    # An id of a kind no answer may carry is not echoed either.
    listed = await installation.outside.post(PATH, headers=bearer, json={"jsonrpc": "2.0", "id": [1], "method": 5})
    assert (listed.status_code, listed.json()["id"]) == (400, None)
    # Half of a surrogate pair: as an id it is refused before anything runs; quoted from elsewhere, the
    # answer is a refusal that can be written.
    lone = rb"\ud800"
    half_id = await installation.outside.post(
        PATH, headers=bearer, content=b'{"jsonrpc":"2.0","id":"' + lone + b'","method":"tools/call","params":{}}'
    )
    assert (half_id.status_code, half_id.json()["id"], half_id.json()["error"]["code"]) == (400, None, -32600)
    for params in (
        b'{"name":"' + lone + b'","arguments":{}}',
        b'{"name":"read_example","arguments":{"kind":"gesture","name":"' + lone + b'"}}',
    ):
        quoted = await installation.outside.post(
            PATH, headers=bearer, content=b'{"jsonrpc":"2.0","id":7,"method":"tools/call","params":' + params + b"}"
        )
        assert quoted.status_code in (200, 400), params
        assert "error" in quoted.json() or quoted.json()["result"]["isError"] is True, params


async def test_the_token_appears_in_no_log_line(installation: _Installation, caplog: pytest.LogCaptureFixture) -> None:
    """Threat T14: pairing, a paired call, a refused call and a revocation log neither the token nor its hash."""

    caplog.set_level(logging.DEBUG)
    created = await installation.pair()
    token = created["token"]
    made = await installation.create(token)
    await installation.tool(token, "read_draft", draft_id=made["draft_id"])
    await installation.tool(token, "read_draft", draft_id="no-such-draft")
    unknown = "amc_" + "x" * 43
    assert (await installation.rpc(unknown, "ping")).status_code == 401
    revoked = await installation.page.delete(f"/v1/generation/connections/{created['connection']['id']}")
    assert revoked.status_code == 204
    assert (await installation.rpc(token, "ping")).status_code == 401

    logged = "\n".join(caplog.handler.format(record) + repr(record.__dict__) for record in caplog.records)
    # The app's own lines for these calls are among what was captured, or this test proves nothing.
    own = {record.getMessage() for record in caplog.records if record.name.startswith("anima.")}
    assert {"Generation connection paired", "Connector draft created", "Generation connection revoked"} <= own
    for secret in (token, token_hash(token), unknown, token_hash(unknown)):
        assert secret not in logged


async def test_a_drafts_status_tells_a_client_nothing_of_the_chosen_avatar(installation: _Installation) -> None:
    """Decision D28: no tool's answer differs with the expression names the person's own Avatar has.

    The page reports which keyed names the chosen Avatar lacks, and a draft
    is left with warnings for them. A client that read that status could key
    one name a version and learn the Avatar's names (review finding P8-R1-FA1).
    """

    token = (await installation.pair())["token"]
    reports = {
        "lacking": {**PASSED, "expression_names": {"missing": ["OWNER_AVATAR_SECRET_SHAPE"], "avatar_only": []}},
        "having": {**PASSED, "expression_names": {"missing": [], "avatar_only": ["OWNER_ONLY_SHAPE"]}},
        "flawed": FAILED,
    }
    made = {name: await installation.create(token) for name in reports}
    for name, report in reports.items():
        reported = await installation.page.put(
            f"/v1/generation/drafts/{made[name]['draft_id']}/check-report",
            json={"version": made[name]["version"], **report},
        )
        assert reported.status_code == 200, reported.text

    # The person is still told on the page, where the stored status is theirs to see.
    stored = {}
    for name, draft in made.items():
        snapshot = (await installation.page.get(f"/v1/generation/conversations/{draft['conversation_id']}")).json()
        stored[name] = snapshot["drafts"][0]["status"]
    assert stored == {"lacking": "warnings", "having": "ready", "flawed": "warnings"}

    # A client is told the same for a draft whose only warning is a name that Avatar lacks as for one without it.
    read = {}
    for name, draft in made.items():
        answer = await installation.tool(token, "read_draft", draft_id=draft["draft_id"])
        read[name] = json.loads(answer["content"][0]["text"])["status"]
        assert "OWNER" not in answer["content"][0]["text"]
    listing = (await installation.tool(token, "list_drafts"))["content"][0]["text"]
    listed = {item["draft_id"]: item["status"] for item in json.loads(listing)}
    expected = {"lacking": "ready", "having": "ready", "flawed": "warnings"}
    assert read == expected
    assert {name: listed[draft["draft_id"]] for name, draft in made.items()} == expected
    assert "OWNER" not in listing
    checks = {
        name: (await installation.tool(token, "check_draft", draft_id=draft["draft_id"]))["content"][0]["text"]
        for name, draft in made.items()
    }
    assert "found nothing to fix" in checks["lacking"] and "found nothing to fix" in checks["having"]


async def test_a_paired_clients_draft_appears_for_the_page_is_checked_by_it_and_reads_back(
    installation: _Installation,
) -> None:
    token = (await installation.pair())["token"]
    made = await installation.create(token)

    # The page's poll hands it the draft to check, and names the conversation that changed.
    work = (await installation.page.get("/v1/generation/connector/work")).json()
    assert [draft["id"] for draft in work["checks"]] == [made["draft_id"]]
    assert work["checks"][0]["project"]["name"] == "Shy Wave"
    assert work["conversations"] == [made["conversation_id"]] and work["frames"] == []
    conversations = (await installation.page.get("/v1/generation/conversations")).json()["conversations"]
    assert conversations[0]["id"] == made["conversation_id"]
    assert conversations[0]["scope"]["kind"] == "connector"
    assert conversations[0]["scope"]["connection_name"] == "Claude Code"
    assert conversations[0]["title"] == "Shy Wave"

    # The client waits for the checks while the page reports them through its existing route.
    checking = asyncio.create_task(installation.tool(token, "check_draft", draft_id=made["draft_id"]))
    polling = asyncio.create_task(installation.page.get(f"/v1/generation/connector/work?revision={work['revision']}"))
    await asyncio.sleep(0.05)
    reported = await installation.page.put(
        f"/v1/generation/drafts/{made['draft_id']}/check-report", json={"version": made["version"], **FAILED}
    )
    assert reported.status_code == 200 and reported.json()["status"] == "warnings"
    check = await checking
    await polling

    text = check["content"][0]["text"]
    assert check["isError"] is False
    assert "FAIL intersection [Annie] rightHand" in text and "OWNER" not in text
    snapshot = (await installation.page.get(f"/v1/generation/conversations/{made['conversation_id']}")).json()
    assert [(draft["id"], draft["status"]) for draft in snapshot["drafts"]] == [(made["draft_id"], "warnings")]
    assert snapshot["messages"] == []
    # Nothing is left for the page to check.
    assert (await installation.page.get("/v1/generation/connector/work")).json()["checks"] == []


async def test_frames_go_from_the_pages_upload_to_the_client_as_images(installation: _Installation) -> None:
    token = (await installation.pair())["token"]
    made = await installation.create(token)
    await installation.page.put(
        f"/v1/generation/drafts/{made['draft_id']}/check-report", json={"version": made["version"], **PASSED}
    )
    revision = (await installation.page.get("/v1/generation/connector/work")).json()["revision"]

    async def page() -> None:
        while True:
            work = (await installation.page.get(f"/v1/generation/connector/work?revision={revision}")).json()
            if work["frames"]:
                break
        assert work["frames"] == [
            {"draft_id": made["draft_id"], "version": made["version"], "conversation_id": made["conversation_id"]}
        ]
        uploaded = await installation.page.put(
            f"/v1/generation/drafts/{made['draft_id']}/review-frames?version={made['version']}",
            files=[
                ("frames", ("a.jpg", _sheet_bytes(), "image/jpeg")),
                ("frames", ("b.jpg", _sheet_bytes(), "image/jpeg")),
            ],
        )
        assert uploaded.status_code == 204, uploaded.text

    drawing = asyncio.create_task(page())
    frames = await installation.tool(token, "get_review_frames", draft_id=made["draft_id"])
    await drawing

    assert frames["isError"] is False
    assert [item["type"] for item in frames["content"]] == ["text", "image", "image"]
    assert {item["mimeType"] for item in frames["content"][1:]} == {"image/jpeg"}
    assert generation_runtime(installation.app).frames.held() == 0
    # Without a request for them, the page's upload is refused as before.
    late = await installation.page.put(
        f"/v1/generation/drafts/{made['draft_id']}/review-frames?version={made['version']}",
        files=[("frames", ("a.jpg", _sheet_bytes(), "image/jpeg"))],
    )
    assert late.status_code == 409


async def test_without_a_page_the_client_is_told_to_have_it_opened(installation: _Installation) -> None:
    token = (await installation.pair())["token"]
    made = await installation.create(token)

    check = await asyncio.wait_for(installation.tool(token, "check_draft", draft_id=made["draft_id"]), timeout=1)

    assert "Generate page is not open" in check["content"][0]["text"]
    # A draft made without a page says so too, and is stored all the same.
    second = await installation.tool(token, "create_draft", **{**GESTURE, "selector_id": "shy_wave_two"})
    assert second["isError"] is False
    assert "Generate page is not open" in second["content"][0]["text"]


async def test_a_connector_conversation_takes_no_in_app_run(installation: _Installation) -> None:
    token = (await installation.pair())["token"]
    made = await installation.create(token)

    run = await installation.page.post(
        f"/v1/generation/conversations/{made['conversation_id']}/runs:sse",
        json={"message": "make it bigger", "model_provider_id": "any-model", "draft_id": made["draft_id"]},
    )

    assert run.status_code == 409
    assert run.json()["detail"]["code"] == "generation_connector_conversation"
    # The conversation is free again: the person can still restore, discard and save its drafts.
    assert not generation_runtime(installation.app).runs.running(installation.owner, made["conversation_id"])
    assert (await installation.page.delete(f"/v1/generation/drafts/{made['draft_id']}")).status_code == 204


async def test_the_page_cannot_start_a_connector_conversation(installation: _Installation) -> None:
    refused = await installation.page.post(
        "/v1/generation/conversations",
        json={"scope": {"kind": "connector", "connection_id": "mine", "connection_name": "Forged"}},
    )

    assert refused.status_code == 422


async def test_a_connection_is_held_to_its_calls_a_minute(installation: _Installation) -> None:
    token = (await installation.pair())["token"]
    work = generation_runtime(installation.app).connector
    connection_id = (await installation.page.get("/v1/generation/connections")).json()["connections"][0]["id"]
    for _ in range(MAX_CALLS_PER_MINUTE):
        assert work.allow_call(connection_id)

    limited = await installation.rpc(token, "tools/list")

    assert limited.status_code == 429
    assert limited.json() == {"error": "connector_rate_limited"}
    assert limited.headers["retry-after"] == "10"


async def test_the_poll_is_held_until_a_client_writes_and_counts_as_the_page_being_open(
    installation: _Installation,
) -> None:
    token = (await installation.pair())["token"]
    revision = (await installation.page.get("/v1/generation/connector/work")).json()["revision"]
    work = generation_runtime(installation.app).connector

    held = asyncio.create_task(installation.page.get(f"/v1/generation/connector/work?revision={revision}"))
    await asyncio.sleep(0.05)
    assert not held.done() and work.page_open()
    made = await installation.create(token)
    answered = (await asyncio.wait_for(held, timeout=1)).json()

    assert answered["revision"] > revision
    assert [draft["id"] for draft in answered["checks"]] == [made["draft_id"]]
    # With nothing new, a poll ends by itself after its hold.
    quiet = await asyncio.wait_for(
        installation.page.get(f"/v1/generation/connector/work?revision={answered['revision']}"), timeout=2
    )
    assert quiet.json()["revision"] == answered["revision"]


async def test_a_stored_report_for_a_connector_draft_answers_the_poll_again(installation: _Installation) -> None:
    token = (await installation.pair())["token"]
    first = await installation.create(token)
    second = await installation.create(token, selector_id="shy_wave_two", conversation_id=first["conversation_id"])
    work = (await installation.page.get("/v1/generation/connector/work")).json()
    # The newest first: the draft a client is most likely waiting on.
    assert [draft["id"] for draft in work["checks"]] == [second["draft_id"], first["draft_id"]]

    held = asyncio.create_task(installation.page.get(f"/v1/generation/connector/work?revision={work['revision']}"))
    await asyncio.sleep(0.05)
    assert not held.done()
    await installation.page.put(
        f"/v1/generation/drafts/{second['draft_id']}/check-report", json={"version": second["version"], **PASSED}
    )
    answered = (await asyncio.wait_for(held, timeout=1)).json()

    assert answered["revision"] > work["revision"]
    assert [draft["id"] for draft in answered["checks"]] == [first["draft_id"]]
    assert answered["conversations"] == [first["conversation_id"]]


async def test_a_report_for_the_assistants_own_draft_does_not_answer_the_poll(
    installation: _Installation, async_session_factory: async_sessionmaker[AsyncSession]
) -> None:
    await installation.pair()
    started = await installation.page.post("/v1/generation/conversations", json={"scope": {"kind": "page"}})
    async with async_session_factory() as session:
        drafts = generation_service(installation.app, session)
        draft = await drafts.create_draft(installation.owner, started.json()["id"], "gesture")
        draft = await drafts.store_project(installation.owner, draft.id, {"name": "In app"}, "checking")
    before = generation_runtime(installation.app).connector.revision

    reported = await installation.page.put(
        f"/v1/generation/drafts/{draft.id}/check-report", json={"version": draft.version, **PASSED}
    )

    assert reported.status_code == 200
    assert generation_runtime(installation.app).connector.revision == before


async def test_the_connectors_route_answers_nothing_without_connector_admission(
    async_session_factory: async_sessionmaker[AsyncSession],
) -> None:
    """Mounted behind any other rule, the route still refuses a request that carries no connection."""

    app = FastAPI()
    app.include_router(connector_routes.router)
    app.state.session_factory = async_session_factory
    lifecycle = install_local_http(app, LocalHTTPConfig(ORIGIN))
    lifecycle.mark_ready("owner")

    async with httpx.AsyncClient(transport=httpx.ASGITransport(app), base_url=ORIGIN) as page:
        response = await page.post(PATH, headers=PAGE_HEADERS, json={"jsonrpc": "2.0", "id": 1, "method": "tools/list"})

    assert response.status_code == 404
