"""The connector in the local composition: pairing, the connector's one route and the page's poll (spec #942, R9).

Only the local composition has this module, and only where its origin is
loopback ``http`` (decision D31). It joins three things:

- Pairing, for the page: creating, listing and revoking connections. A
  connection's token is returned once, when it is made.
- The connector's own route, for a paired client. Admission has already
  recognised the token (``local/http/admission.py``); this module runs the
  call as that connection and nothing else.
- The page's long poll, through which the open Generate page learns of
  connector drafts to check and review frames to draw.

No model client is reached from here: a connector call makes no model request
(threat T3).
"""

from __future__ import annotations

import json
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from typing import Any, Final, cast

from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse, Response
from sqlalchemy.ext.asyncio import AsyncSession

from animama.adapters.repositories.sqlalchemy.generation_repo import SQLAlchemyGenerationRepository
from animama.adapters.repositories.sqlalchemy.uow import SQLAlchemyUnitOfWork
from animama.app.generation import connector_protocol
from animama.app.generation.connections import MAX_CONNECTIONS, ConnectionService
from animama.app.generation.connector import AuthoringLibrary, ConnectorStorage, ConnectorTools
from animama.app.generation.draft_validation import Intent
from animama.domain.generation import GenerationConnection, GenerationDraft
from animama.domain.request_principal import RequestPrincipal
from animama.local.http.admission import ConnectorVerifier, connector_connection
from animama.local.http.config import LocalHTTPConfig
from animama.local.http.lifecycle import LocalHTTPLifecycle
from animama.logging import get_logger
from animama.server.deps import get_async_session_factory
from animama.server.generation import authoring_library, generation_runtime, generation_service, refusal

_log = get_logger("server.generation_connector")

CONNECTOR_PATH: Final = "/connector/mcp"
"""The one path a paired client calls. Admission admits a token on it and on nothing else."""
CONNECTOR_UNAVAILABLE: Final = "generation_connector_unavailable"
"""This installation offers no connector: it is not opened on its own computer."""
WORK_POLL_SECONDS: Final = 10.0
"""How long the page's poll is held with nothing to report. Under the runtime's 15-second quiesce, so a held
poll never delays a restart."""
MAX_WORK_CHECKS: Final = 3
"""Drafts awaiting checks that one poll hands the page; the rest come with its next polls."""
_POLL_SLICE_SECONDS: Final = 1.0


def connection_service(session: AsyncSession) -> ConnectionService:
    """The owner's connections on ``session``."""

    return ConnectionService(SQLAlchemyGenerationRepository(session), SQLAlchemyUnitOfWork(session))


def connector_address(app: FastAPI) -> str | None:
    """Where a client reaches the connector, or ``None`` where this installation offers none."""

    config = getattr(app.state, "local_http_config", None)
    authority = config.connector_authority if isinstance(config, LocalHTTPConfig) else None
    return None if authority is None else f"http://{authority}{CONNECTOR_PATH}"


def connector_token_verifier(app: FastAPI) -> ConnectorVerifier:
    """What admission asks about a presented token: the paired connection it belongs to, or ``None``.

    Each question opens a short session of its own. The token is hashed and
    compared there; it is never logged and never stored.
    """

    async def verify(token: str) -> str | None:
        async with get_async_session_factory(app)() as session:
            return await connection_service(session).connection_for_token(token)

    return verify


def _stopping(app: FastAPI) -> bool:
    lifecycle = getattr(app.state, "local_http_lifecycle", None)
    return isinstance(lifecycle, LocalHTTPLifecycle) and lifecycle.quiescing


# --- Pairing, for the page -----------------------------------------------------------------------


async def create_connection(
    app: FastAPI, session: AsyncSession, principal: RequestPrincipal, name: str
) -> tuple[GenerationConnection, str, str]:
    """Pair a new client: its connection, its token and the connector's address.

    Refused with 409 ``generation_connector_unavailable`` where no connector
    is offered, so no token is ever made that could not be used.
    """

    address = connector_address(app)
    if address is None:
        raise refusal(CONNECTOR_UNAVAILABLE, 409)
    connection, token = await connection_service(session).create(principal.id, name)
    _log.info("Generation connection paired", connection_id=connection.id)
    return connection, token, address


async def revoke_connection(
    app: FastAPI, session: AsyncSession, principal: RequestPrincipal, connection_id: str
) -> None:
    """End a connection. Its token opens nothing from the next request on; its drafts stay."""

    await connection_service(session).revoke(principal.id, connection_id)
    generation_runtime(app).connector.forget_connection(connection_id)
    _log.info("Generation connection revoked", connection_id=connection_id)


# --- The connector's own route -------------------------------------------------------------------


def _tools(app: FastAPI, principal: RequestPrincipal, connection_id: str) -> ConnectorTools:
    runtime = generation_runtime(app)

    @asynccontextmanager
    async def storage() -> AsyncIterator[ConnectorStorage]:
        async with get_async_session_factory(app)() as session:
            yield ConnectorStorage(drafts=generation_service(app, session), connections=connection_service(session))

    async def library(intent: Intent, saved_item_id: str | None) -> AuthoringLibrary:
        # No effects: a connector draft holds no events, and no Library text reaches a client (threat T13).
        async with get_async_session_factory(app)() as session:
            return await authoring_library(
                app, session, principal, saved_item_id=saved_item_id, intent=intent, effects=False
            )

    return ConnectorTools(
        owner_user_id=principal.id,
        connection_id=connection_id,
        storage=storage,
        library=library,
        frames=runtime.frames,
        check_reports=runtime.check_reports,
        work=runtime.connector,
        stopping=lambda: _stopping(app),
    )


def _json(status: int, body: dict[str, Any]) -> Response:
    return JSONResponse(body, status_code=status, headers={"cache-control": "no-store"})


def _not_json(constant: str) -> None:
    """Refuse ``NaN`` and the infinities, which Python reads and JSON does not have: no answer could carry one."""

    raise ValueError(f"not JSON: {constant}")


async def answer_connector_request(request: Request, principal: RequestPrincipal) -> Response:
    """Answer one message of a paired client.

    The request must carry connector admission: a request that reached this
    route any other way is answered as if the route did not exist. A
    connection is held to its calls a minute. The body is one JSON-RPC
    message; admission has already bounded it.
    """

    app = cast(FastAPI, request.app)
    connection_id = connector_connection(request.scope)
    if connection_id is None:
        return _json(404, {"error": "not_found"})
    runtime = generation_runtime(app)
    if not runtime.connector.allow_call(connection_id):
        return JSONResponse(
            {"error": "connector_rate_limited"},
            status_code=429,
            headers={"cache-control": "no-store", "retry-after": "10"},
        )
    try:
        message = json.loads(await request.body(), parse_constant=_not_json)
    except (ValueError, RecursionError):
        refused = connector_protocol.parse_error()
        return _json(refused.status, refused.body or {})
    async with get_async_session_factory(app)() as session:
        await connection_service(session).record_use(connection_id)
    answer = await connector_protocol.answer(
        message,
        headers={name.lower(): value for name, value in request.headers.items()},
        server_version=app.version,
        call_tool=_tools(app, principal, connection_id).call,
    )
    if answer.body is None:
        return Response(status_code=answer.status, headers={"cache-control": "no-store"})
    try:
        return _json(answer.status, answer.body)
    except ValueError:
        # The answer quotes the message (a tool's name, a version, an example's name), and what it quotes
        # cannot be written: half of a surrogate pair. Such a message is refused as one that is not JSON.
        refused = connector_protocol.parse_error()
        return _json(refused.status, refused.body or {})


# --- The page's long poll ------------------------------------------------------------------------


async def connector_work(
    request: Request, principal: RequestPrincipal, revision: int
) -> tuple[int, list[GenerationDraft], list[tuple[str, int, str]], list[str]]:
    """What paired clients need of the page now, after waiting for a change when there is none yet.

    Returns the revision for the page's next poll, the connector drafts
    awaiting checks, the review sheets wanted (draft, version, conversation)
    and the connector conversations changed since ``revision``. While this
    waits, the page counts as open. The wait ends early when something
    changes, when the page goes away or when the runtime is stopping, and
    holds no database session.
    """

    app = cast(FastAPI, request.app)
    work = generation_runtime(app).connector
    with work.page_waiting():
        waited = 0.0
        while work.revision == revision and waited < WORK_POLL_SECONDS:
            if _stopping(app) or await request.is_disconnected():
                break
            if await work.wait_for_change(revision, _POLL_SLICE_SECONDS):
                break
            waited += _POLL_SLICE_SECONDS
        # Read once the wait is over, so the answer holds what woke it.
        current = work.revision
        async with get_async_session_factory(app)() as session:
            checks = await connection_service(session).drafts_awaiting_checks(principal.id, limit=MAX_WORK_CHECKS)
        frames = [(wanted.draft_id, wanted.version, wanted.conversation_id) for wanted in work.frames_wanted()]
        return current, checks, frames, work.conversations_changed_since(revision)


__all__ = [
    "CONNECTOR_PATH",
    "CONNECTOR_UNAVAILABLE",
    "MAX_CONNECTIONS",
    "MAX_WORK_CHECKS",
    "WORK_POLL_SECONDS",
    "answer_connector_request",
    "connection_service",
    "connector_address",
    "connector_token_verifier",
    "connector_work",
    "create_connection",
    "revoke_connection",
]
