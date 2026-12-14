"""The connector's admission: a paired token opens one path, and nothing else opens it (spec #942, R9.3).

Each test is one line of the rule's negative tests in the execution plan's
Phase 8 (decision D22). The route here stands in for the connector's own: it
answers with the principal and the connection that admission installed.
"""

from __future__ import annotations

from typing import Annotated, Any

import httpx
import pytest
from fastapi import Depends, FastAPI, Request
from starlette.types import Message

from animama.domain.request_principal import RequestPrincipal
from animama.local.http.admission import connector_connection
from animama.local.http.composition import install_local_http
from animama.local.http.config import (
    CAPABILITY_COOKIE,
    CONNECTOR_BODY_LIMIT,
    DesktopAccess,
    LocalHTTPConfig,
)
from animama.server.deps import get_current_principal

ORIGIN = "http://localhost:8200"
ADDRESS = "http://127.0.0.1:8200"
PATH = "/connector/mcp"
TOKEN = "amc_" + "t" * 43
REVOKED = "amc_" + "r" * 43
DESKTOP = DesktopAccess(renderer_capability="r" * 64, control_token="c" * 64)
COOKIE = {"cookie": f"{CAPABILITY_COOKIE}={DESKTOP.renderer_capability}"}
BEARER = {"authorization": f"Bearer {TOKEN}"}
BROWSER = {"origin": ORIGIN, "sec-fetch-site": "same-origin", "x-animama-csrf": "1"}


def make_app(
    *,
    origin: str = ORIGIN,
    desktop: bool = False,
    ready: bool = True,
    offered: bool = True,
    verified: list[str] | None = None,
) -> FastAPI:
    """An installation with the connector's stand-in route and two ordinary product routes."""

    app = FastAPI()

    @app.post(PATH)
    async def connector(
        request: Request, principal: Annotated[RequestPrincipal, Depends(get_current_principal)]
    ) -> dict[str, Any]:
        return {
            "id": principal.id,
            "connection": connector_connection(request.scope),
            "body": (await request.body()).decode(),
        }

    @app.get("/v1/owner")
    async def owner(principal: Annotated[RequestPrincipal, Depends(get_current_principal)]) -> dict[str, str]:
        return {"id": principal.id}

    @app.post("/v1/body")
    async def body(principal: Annotated[RequestPrincipal, Depends(get_current_principal)]) -> dict[str, str]:
        return {"id": principal.id}

    async def verify(token: str) -> str | None:
        if verified is not None:
            verified.append(token)
        return "connection-1" if token == TOKEN else None

    config = LocalHTTPConfig(origin, desktop=DESKTOP if desktop else None, connector_path=PATH if offered else None)
    lifecycle = install_local_http(app, config, connector_verifier=verify)
    if ready:
        lifecycle.mark_ready("installation-owner")
    return app


def client(app: FastAPI, base_url: str = ADDRESS) -> httpx.AsyncClient:
    return httpx.AsyncClient(transport=httpx.ASGITransport(app), base_url=base_url)


@pytest.mark.parametrize("desktop", [False, True])
@pytest.mark.parametrize("origin", [ORIGIN, ADDRESS, "http://animama-task.localhost:8200"])
async def test_a_paired_token_is_admitted_as_the_owner_on_the_connector_path(origin: str, desktop: bool) -> None:
    async with client(make_app(origin=origin, desktop=desktop)) as http:
        response = await http.post(PATH, headers=BEARER, content='{"jsonrpc":"2.0"}')
    assert response.status_code == 200
    assert response.json() == {"id": "installation-owner", "connection": "connection-1", "body": '{"jsonrpc":"2.0"}'}
    assert TOKEN not in response.text


@pytest.mark.parametrize(
    "headers",
    [
        {},
        {"authorization": TOKEN},
        {"authorization": f"Basic {TOKEN}"},
        {"authorization": "Bearer "},
        {"authorization": f"Bearer {TOKEN} extra"},
        {"authorization": f"Bearer {REVOKED}"},
        {"authorization": "Bearer short"},
        {"cookie": f"token={TOKEN}"},
        {"x-animama-connector-token": TOKEN},
        # What admits a page's own request admits nothing here.
        {"x-animama-csrf": "1"},
        {"x-animama-csrf": "1", "sec-fetch-mode": "cors"},
    ],
)
async def test_a_missing_malformed_unknown_or_revoked_token_is_refused(headers: dict[str, str]) -> None:
    async with client(make_app()) as http:
        response = await http.post(PATH, headers=headers, content="{}")
        in_query = await http.post(f"{PATH}?token={TOKEN}&authorization=Bearer%20{TOKEN}", content="{}")
    for refused in (response, in_query):
        assert refused.status_code == 401
        assert refused.json() == {"error": "connector_unauthorized"}
        # No sign-in details: a client must not start a sign-in of its own.
        assert "www-authenticate" not in refused.headers


async def test_two_authorization_headers_or_a_token_outside_ascii_are_refused() -> None:
    async with client(make_app()) as http:
        twice = await http.post(
            PATH,
            headers=[("authorization", f"Bearer {TOKEN}"), ("authorization", f"Bearer {TOKEN}")],
            content="{}",
        )
        not_ascii = await http.post(
            PATH, headers=[(b"authorization", ("Bearer " + "é" * 43).encode("latin-1"))], content="{}"
        )
    assert twice.status_code == 401
    assert not_ascii.status_code == 401


@pytest.mark.parametrize(
    "page",
    [
        {"origin": ORIGIN},
        {"origin": ADDRESS},
        {"origin": "http://evil.test"},
        {"origin": "null"},
        {"sec-fetch-site": "same-origin"},
        {"sec-fetch-site": "none"},
        {"sec-fetch-site": "cross-site", "sec-fetch-mode": "cors"},
        {"sec-fetch-dest": "empty"},
        BROWSER,
    ],
)
async def test_a_page_is_refused_even_with_a_valid_token(page: dict[str, str]) -> None:
    verified: list[str] = []
    async with client(make_app(verified=verified)) as http:
        response = await http.post(PATH, headers={**BEARER, **page}, content="{}")
    assert response.status_code == 403
    assert response.json() == {"error": "gateway_request_rejected"}
    assert verified == []


async def test_a_client_built_on_nodes_fetch_is_admitted() -> None:
    """Node's ``fetch`` adds ``Sec-Fetch-Mode: cors`` to every request, and no other header a browser attaches."""

    node_fetch = {
        "accept": "application/json, text/event-stream",
        "accept-language": "*",
        "sec-fetch-mode": "cors",
        "user-agent": "node",
        "accept-encoding": "gzip, deflate",
    }
    async with client(make_app()) as http:
        response = await http.post(PATH, headers={**BEARER, **node_fetch}, content="{}")
    assert response.status_code == 200


@pytest.mark.parametrize("desktop", [False, True])
async def test_the_token_changes_nothing_on_any_other_path(desktop: bool) -> None:
    app = make_app(desktop=desktop)
    requests: list[tuple[str, str, dict[str, str]]] = [
        ("GET", "/v1/owner", {}),
        ("GET", "/v1/owner", {"sec-fetch-site": "none"}),
        ("POST", "/v1/body", {}),
        ("POST", "/v1/body", {"x-animama-csrf": "1", "sec-fetch-site": "none"}),
        ("POST", "/v1/body", BROWSER),
        ("GET", "/_desktop/health", {}),
        ("GET", "/some/asset.js", {}),
    ]
    async with client(app, ORIGIN) as http:
        for method, path, headers in requests:
            without = await http.request(method, path, headers=headers)
            with_token = await http.request(method, path, headers={**headers, **BEARER})
            assert (with_token.status_code, with_token.text) == (without.status_code, without.text), (method, path)
        if desktop:
            # An outside process holding only a token reaches no product route of the desktop app.
            assert (await http.get("/v1/owner", headers={**BEARER, "sec-fetch-site": "none"})).status_code == 401
            assert (await http.get("/v1/owner", headers=BEARER)).status_code == 403
            assert (await http.post("/v1/body", headers=BEARER)).status_code == 403


async def test_the_desktop_cookie_is_neither_needed_nor_accepted_on_the_connector_path() -> None:
    async with client(make_app(desktop=True)) as http:
        with_cookie_only = await http.post(PATH, headers=COOKIE, content="{}")
        with_token_only = await http.post(PATH, headers=BEARER, content="{}")
    assert with_cookie_only.status_code == 401
    assert with_token_only.status_code == 200


@pytest.mark.parametrize(
    "host",
    ["localhost:8200", "animama-task.localhost:8200", "evil.test", "127.0.0.1:9999", "127.0.0.1", "[::1]:8200"],
)
async def test_only_the_loopback_address_is_a_connector_host(host: str) -> None:
    verified: list[str] = []
    async with client(make_app(verified=verified)) as http:
        response = await http.post(PATH, headers={**BEARER, "host": host}, content="{}")
    assert response.status_code == 421
    assert response.json() == {"error": "gateway_request_rejected"}
    assert verified == []


@pytest.mark.parametrize("method", ["GET", "PUT", "DELETE", "PATCH", "OPTIONS", "HEAD"])
async def test_only_post_is_a_connector_method(method: str) -> None:
    verified: list[str] = []
    async with client(make_app(verified=verified)) as http:
        response = await http.request(method, PATH, headers=BEARER)
        preflight = await http.options(
            PATH, headers={"origin": "http://evil.test", "access-control-request-method": "POST"}
        )
    assert response.status_code == 405
    assert response.headers["allow"] == "POST"
    assert verified == []
    assert preflight.status_code == 403
    for answer in (response, preflight):
        assert not any(name.lower().startswith("access-control-") for name in answer.headers)


async def test_a_websocket_upgrade_is_closed() -> None:
    sent: list[Message] = []

    async def receive() -> Message:
        return {"type": "websocket.connect"}

    async def send(message: Message) -> None:
        sent.append(message)

    scope = {
        "type": "websocket",
        "path": PATH,
        "headers": [(b"host", b"127.0.0.1:8200"), (b"authorization", f"Bearer {TOKEN}".encode())],
        "state": {},
    }
    # The middleware stack is built on first use; call the app as a server would.
    await make_app()(scope, receive, send)
    assert [message["type"] for message in sent] == ["websocket.close"]


async def test_a_body_over_the_connector_limit_is_refused() -> None:
    async def chunks() -> Any:
        for _ in range(5):
            yield b"x" * (1024 * 1024)

    async with client(make_app()) as http:
        declared = await http.post(PATH, headers={**BEARER, "content-length": str(CONNECTOR_BODY_LIMIT + 1)})
        streamed = await http.post(PATH, headers=BEARER, content=chunks())
        at_limit = await http.post(PATH, headers=BEARER, content=b"x" * 1024)
    assert declared.status_code == 413
    assert streamed.status_code == 413
    assert at_limit.status_code == 200


@pytest.mark.parametrize(
    ("origin", "offered"),
    [
        ("https://animama.example", True),
        ("http://192.168.1.20:8200", True),
        ("https://localhost:8200", True),
        (ORIGIN, False),
    ],
)
async def test_without_a_loopback_origin_or_an_offer_the_path_does_not_exist(origin: str, offered: bool) -> None:
    verified: list[str] = []
    authority = httpx.URL(origin).netloc.decode()
    async with client(make_app(origin=origin, offered=offered, verified=verified), origin) as http:
        for host in (authority, "127.0.0.1:8200"):
            response = await http.post(PATH, headers={**BEARER, "host": host}, content="{}")
            assert response.status_code == 404
            assert response.json() == {"error": "not_found"}
    assert verified == []


@pytest.mark.parametrize(
    "path", ["/connector", "/connector/", "/connector/mcp/", "/connector/mcp/x", "/connector/other"]
)
async def test_no_other_path_under_the_connector_prefix_exists(path: str) -> None:
    async with client(make_app()) as http:
        for method in ("GET", "POST"):
            response = await http.request(method, path, headers=BEARER)
            assert response.status_code == 404
            assert response.json() == {"error": "not_found"}


async def test_the_runtime_must_be_ready_and_not_quiescing() -> None:
    verified: list[str] = []
    async with client(make_app(ready=False, verified=verified)) as http:
        response = await http.post(PATH, headers=BEARER, content="{}")
    assert response.status_code == 503
    assert response.json() == {"error": "local_runtime_unavailable"}

    app = make_app(verified=verified)
    assert await app.state.local_http_lifecycle.quiesce(timeout=1)
    async with client(app) as http:
        response = await http.post(PATH, headers=BEARER, content="{}")
    assert response.status_code == 503
    assert response.json() == {"error": "runtime_quiescing"}
    assert verified == []


async def test_a_refused_token_leaves_no_request_counted() -> None:
    app = make_app()
    async with client(app) as http:
        assert (await http.post(PATH, headers={"authorization": f"Bearer {REVOKED}"}, content="{}")).status_code == 401
        assert (await http.post(PATH, headers=BEARER, content="{}")).status_code == 200
    assert app.state.local_http_lifecycle.active_requests == 0


async def test_a_route_reached_without_connector_admission_has_no_connection() -> None:
    """The page's own requests never look like a connection, whatever path they reach."""

    app = make_app()

    @app.get("/v1/probe")
    async def probe(request: Request) -> dict[str, Any]:
        return {"connection": connector_connection(request.scope)}

    async with client(app, ORIGIN) as http:
        response = await http.get("/v1/probe", headers=BEARER)
    assert response.json() == {"connection": None}
