"""Opt-in Moon Den owner/publisher routes and a bindings-only offline fixture app."""

from __future__ import annotations

import asyncio
import html
import json
import logging
import secrets
import threading
import time
from collections.abc import AsyncGenerator, Awaitable, Callable, Mapping
from hashlib import sha256
from typing import Annotated, Any

from fastapi import APIRouter, Depends, FastAPI, Request, Response
from fastapi.responses import HTMLResponse, JSONResponse, StreamingResponse
from pydantic import ValidationError

from animama.app.peer_projection.access import (
    OWNER_COOKIE_NAME,
    OwnerProjectionGrant,
    ProjectionAuthenticationError,
    owner_projection_grant,
    publisher_request_authorized,
)
from animama.app.peer_projection.prompt import ProjectionPromptContext, projection_context_for_owner
from animama.app.peer_projection.store import (
    PeerProjectionSnapshot,
    ProjectionBinding,
    ProjectionBindingError,
    ProjectionOrderError,
    ProjectionStore,
    ProjectionValidationError,
    snapshot_json,
)
from animama.app.peer_projection.view import (
    ProjectionModelView,
    ProjectionTurnRequest,
    ProjectionViewError,
    ProjectionViewResult,
)
from animama.domain.model_provider import ModelProvider
from animama.domain.request_principal import RequestPrincipal
from animama.local.http.config import canonical_origin
from animama.product_http.ports import Ports, ProductPorts
from animama.product_http.principal import get_current_principal
from animama.server.config import Settings
from animama.server.model_clients import get_model_client_registry
from animama.server.runtime_capabilities import get_runtime_settings

logger = logging.getLogger(__name__)
_MAX_BODY_BYTES = 1024 * 1024
_MAX_TURN_BODY_BYTES = 16 * 1024
_BOOTSTRAP_TTL_SECONDS = 60.0
_PROJECTION_METHODS = ["GET", "HEAD", "PUT", "POST", "PATCH", "DELETE", "OPTIONS", "TRACE"]
_BOOTSTRAP_METHODS = ["GET", "HEAD", "PUT", "POST", "PATCH", "DELETE", "OPTIONS", "TRACE"]
_SECURITY_HEADERS = {
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    "Referrer-Policy": "no-referrer",
}
_PROJECTION_PEER_ID = "moony"


class ProjectionBootstrapTokens:
    """Short-lived SHA-256 records; raw one-shot tokens exist only at issue/consume boundaries."""

    def __init__(self, *, clock: Callable[[], float]) -> None:
        self._clock = clock
        self._lock = threading.Lock()
        self._records: dict[str, float] = {}

    def _digest(self, token: str) -> str:
        return sha256(token.encode()).hexdigest()

    def issue(self) -> str:
        """The future owner-operated activation hook returns this exact value once, out of band."""

        self._prune()
        token = secrets.token_urlsafe(32)
        with self._lock:
            self._records[self._digest(token)] = self._clock() + _BOOTSTRAP_TTL_SECONDS
        return token

    def consume(self, token: str) -> bool:
        self._prune()
        with self._lock:
            # Pop atomically before any redirect/cookie work so parallel replay cannot both succeed.
            expires_at = self._records.pop(self._digest(token), None)
        return expires_at is not None and expires_at > self._clock()

    def _prune(self) -> None:
        now = self._clock()
        with self._lock:
            expired = [digest for digest, expires_at in self._records.items() if expires_at <= now]
            for digest in expired:
                del self._records[digest]


class _ProjectionBodyTooLarge(ValueError):
    """The streaming reader crossed the route's absolute body ceiling."""


class _ProjectionTurnGuard:
    """One non-blocking owner-view hold for this process-local binding."""

    def __init__(self) -> None:
        self._lock = threading.Lock()

    def acquire(self) -> bool:
        return self._lock.acquire(blocking=False)

    def release(self) -> None:
        if self._lock.locked():
            self._lock.release()


class _ProjectionStreamingResponse(StreamingResponse):
    """Release the binding's hold after normal completion, disconnect, or a body that never ran."""

    def __init__(self, *args: Any, release: Callable[[], None], **kwargs: Any) -> None:
        super().__init__(*args, **kwargs)
        self._release = release

    async def __call__(self, scope: Any, receive: Any, send: Any) -> None:
        try:
            await super().__call__(scope, receive, send)
        finally:
            self._release()


def _error(
    status_code: int,
    detail: str,
    *,
    headers: Mapping[str, str] | None = None,
) -> JSONResponse:
    return JSONResponse(
        {"detail": detail},
        status_code=status_code,
        headers={**_SECURITY_HEADERS, **dict(headers or {})},
    )


async def _bounded_body(request: Request, limit: int) -> bytes:
    """Read at most limit+1 bytes; never buffer an unbounded publisher or owner body."""

    declared_values = request.headers.getlist("content-length")
    if len(declared_values) > 1:
        raise ValueError("duplicate content length")
    if declared_values:
        declared = declared_values[0]
        if not declared.isascii() or not declared.isdecimal():
            raise ValueError("invalid content length")
        if len(declared) > 20 or int(declared) > limit:
            raise _ProjectionBodyTooLarge
    chunks = bytearray()
    async for chunk in request.stream():
        if len(chunks) + len(chunk) > limit:
            raise _ProjectionBodyTooLarge
        chunks.extend(chunk)
    return bytes(chunks)


def _owner_page(snapshot: PeerProjectionSnapshot | None) -> str:
    if snapshot is None:
        return (
            "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><title>Moon Den</title></head>"
            "<body data-available=\"false\"><p>Moon Den projection is unavailable.</p></body></html>"
        )
    bounded_json = html.escape(snapshot_json(snapshot), quote=True)
    return (
        "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><title>Moon Den</title></head>"
        f"<body data-available=\"true\"><pre id=\"projection\">{bounded_json}</pre></body></html>"
    )


def _snapshot_matches(store: ProjectionStore, expected: PeerProjectionSnapshot) -> bool:
    """Compare all public freshness coordinates against a newly detached current read."""

    current = store.current(store.binding.peer_id, store.binding.room_id)
    return (
        current is not None
        and current.status == "current"
        and bool(current.messages or current.report_cards)
        and current.revision == expected.revision
        and current.content_sha256 == expected.content_sha256
        and current.source_generated_at == expected.source_generated_at
    )


def _current_owner_context(
    store: ProjectionStore,
    grant: OwnerProjectionGrant,
) -> ProjectionPromptContext | None:
    context = projection_context_for_owner(store, grant)
    if context is None or not (context.snapshot.messages or context.snapshot.report_cards):
        return None
    return context


def _projection_event(result: ProjectionViewResult) -> str:
    payload = {
        "type": "projection-view",
        "label": "# Moon Den Projection",
        "text": result.text,
        "source_generated_at": result.source_generated_at,
        "content_sha256": result.content_sha256,
        "revision": result.revision,
    }
    return f"event: projection-view\ndata: {json.dumps(payload, ensure_ascii=False, separators=(',', ':'))}\n\n"


def _projection_error(detail: str = "not_ready") -> str:
    payload = {"detail": detail}
    return f"event: projection-error\ndata: {json.dumps(payload, separators=(',', ':'))}\n\n"


async def _stream_projection_view(
    *,
    view: ProjectionModelView,
    store: ProjectionStore,
    snapshot: PeerProjectionSnapshot,
) -> AsyncGenerator[str, None]:
    """Fence both ends of one model call and expose only the final sanitized text event."""

    if not _snapshot_matches(store, snapshot):
        yield _projection_error("snapshot_not_current")
        return
    try:
        result = await view.result()
    except (asyncio.CancelledError, GeneratorExit):
        raise
    except ProjectionViewError:
        yield _projection_error()
        return
    if not _snapshot_matches(store, snapshot):
        yield _projection_error("snapshot_not_current")
        return
    yield _projection_event(result)


async def _configured_projection_provider(
    *,
    ports: ProductPorts,
    user: RequestPrincipal,
    settings: Settings,
) -> ModelProvider | None:
    """Read only moony's existing Anima default; the request has no provider override."""

    anima_id = settings.animama_peer_animas.get(_PROJECTION_PEER_ID)
    if anima_id is None:
        return None
    async with ports.read_session(user) as session:
        repositories = ports.repositories(session)
        if not await repositories.animas.is_owned_by_user(user_id=user.id, anima_id=anima_id):
            return None
        profile = await repositories.anima_chat_profiles.get(anima_id)
        if profile is None:
            return None
        provider = await repositories.model_providers.get(profile.default_model_provider_id)
    if (
        provider is None
        or not provider.active
        or provider.model_kind != "chat"
        or not provider.capabilities.supports_streaming
        or (provider.connection is not None and not provider.connection.active)
    ):
        return None
    return provider


def create_peer_projection_router(
    *,
    binding: ProjectionBinding,
    store: ProjectionStore,
    publisher_token: str | None,
    owner_token: str | None,
    clock: Callable[[], float] = time.monotonic,
    bootstrap_tokens: ProjectionBootstrapTokens | None = None,
) -> APIRouter:
    """Build ordinary routes for one explicit binding; no second FastAPI app is mounted."""

    router = APIRouter(include_in_schema=False)
    bootstrap_tokens = bootstrap_tokens or ProjectionBootstrapTokens(clock=clock)
    turn_guard = _ProjectionTurnGuard()

    @router.api_route(
        "/v1/peers/{peer_id}/projection",
        methods=_PROJECTION_METHODS,
        include_in_schema=False,
    )
    async def projection(peer_id: str, request: Request) -> Response:
        if publisher_token is None and owner_token is None:
            return _error(404, "not_found")
        if request.method not in {"GET", "HEAD", "PUT"}:
            return _error(405, "method_not_allowed", headers={"Allow": "GET, HEAD, PUT"})

        if request.method == "PUT":
            if publisher_token is None:
                return _error(404, "not_found")
            if not publisher_request_authorized(request, publisher_token):
                return _error(401, "unauthorized", headers={"WWW-Authenticate": "Bearer"})
            if peer_id != binding.peer_id:
                return _error(404, "not_found")
            try:
                raw = await _bounded_body(request, _MAX_BODY_BYTES)
            except _ProjectionBodyTooLarge:
                return _error(413, "projection_too_large")
            except ValueError:
                return _error(400, "invalid_projection")
            try:
                payload = json.loads(raw)
            except (json.JSONDecodeError, UnicodeDecodeError, RecursionError):
                return _error(422, "invalid_projection")
            if not isinstance(payload, dict):
                return _error(422, "invalid_projection")
            try:
                store.replace(peer_id, str(payload.get("room_id")), payload)
            except ProjectionBindingError:
                return _error(404, "not_found")
            except ProjectionValidationError:
                logger.info("Peer projection validation failed path=%s bytes=%d", request.url.path, len(raw))
                return _error(422, "invalid_projection")
            except ProjectionOrderError:
                logger.info("Peer projection order conflict path=%s bytes=%d", request.url.path, len(raw))
                return _error(409, "projection_conflict")
            return Response(status_code=204, headers=_SECURITY_HEADERS)

        if owner_token is None:
            return _error(404, "not_found")
        if request.headers.getlist("authorization"):
            return _error(403, "request_rejected")
        try:
            owner_projection_grant(
                request,
                expected_token=owner_token,
                binding=binding,
                peer_id=peer_id,
            )
            current = store.current(peer_id, binding.room_id)
        except ProjectionAuthenticationError:
            return _error(401, "unauthorized", headers={"WWW-Authenticate": "Bearer"})
        except ProjectionBindingError:
            return _error(404, "not_found")

        page = _owner_page(current).encode("utf-8")
        if request.method == "HEAD":
            return Response(
                status_code=200,
                headers={
                    **_SECURITY_HEADERS,
                    "Content-Type": "text/html; charset=utf-8",
                    "Content-Length": str(len(page)),
                },
            )
        return HTMLResponse(page, status_code=200, headers=_SECURITY_HEADERS)

    @router.api_route(
        "/v1/peers/{peer_id}/projection/bootstrap",
        methods=_BOOTSTRAP_METHODS,
        include_in_schema=False,
    )
    async def bootstrap(peer_id: str, request: Request) -> Response:
        if owner_token is None:
            return _error(404, "not_found")
        if request.method != "GET":
            return _error(405, "method_not_allowed", headers={"Allow": "GET"})
        if request.scope.get("scheme") != "https":
            return _error(404, "not_found")
        if "next" in request.query_params:
            return _error(400, "redirect_not_allowed")
        supplied = request.query_params.getlist("t")
        if set(request.query_params.keys()) != {"t"} or len(supplied) != 1:
            return _error(401, "unauthorized")

        # Authentication precedes peer resolution so unknown IDs cannot be enumerated with bad tokens.
        if not bootstrap_tokens.consume(supplied[0]):
            return _error(401, "unauthorized")
        if peer_id != binding.peer_id:
            return _error(404, "not_found")
        location = f"/v1/peers/{binding.peer_id}/projection"
        response = Response(status_code=303, headers={**_SECURITY_HEADERS, "Location": location})
        response.set_cookie(
            OWNER_COOKIE_NAME,
            owner_token,
            path=location,
            secure=True,
            httponly=True,
            samesite="strict",
        )
        return response

    @router.api_route(
        "/v1/peers/moony/projection/turn:sse",
        methods=_PROJECTION_METHODS,
        include_in_schema=False,
    )
    async def projection_turn(
        request: Request,
        ports: Ports,
        user: Annotated[RequestPrincipal, Depends(get_current_principal)],
    ) -> Response:
        """Answer one explicit owner question from one fresh snapshot without ordinary-chat machinery."""

        if owner_token is None:
            return _error(404, "not_found")
        if request.method != "POST":
            return _error(405, "method_not_allowed", headers={"Allow": "POST"})
        if request.headers.getlist("authorization"):
            return _error(403, "request_rejected")
        if request.query_params:
            return _error(400, "request_rejected")

        unique_headers = {}
        for name in ("origin", "sec-fetch-site", "x-animama-csrf", "content-type"):
            values = request.headers.getlist(name)
            if len(values) != 1:
                return _error(403, "request_rejected")
            unique_headers[name] = values[0]
        settings = get_runtime_settings(request)
        expected_origin = canonical_origin(settings.animama_public_origin)
        if (
            unique_headers["origin"] != expected_origin
            or unique_headers["sec-fetch-site"] != "same-origin"
            or unique_headers["x-animama-csrf"] != "1"
            or unique_headers["content-type"].partition(";")[0].strip().lower() != "application/json"
        ):
            return _error(403, "request_rejected")

        try:
            grant = owner_projection_grant(
                request,
                expected_token=owner_token,
                binding=binding,
                peer_id=_PROJECTION_PEER_ID,
            )
            if not grant.via_cookie:
                raise ProjectionAuthenticationError("cookie required")
            context = _current_owner_context(store, grant)
        except ProjectionAuthenticationError:
            return _error(401, "unauthorized")
        except ProjectionBindingError:
            return _error(404, "not_found")
        if context is None:
            return _error(503, "not_ready")

        try:
            raw = await _bounded_body(request, _MAX_TURN_BODY_BYTES)
        except _ProjectionBodyTooLarge:
            return _error(413, "request_too_large")
        except ValueError:
            return _error(400, "request_rejected")
        try:
            turn = ProjectionTurnRequest.model_validate(json.loads(raw))
        except (json.JSONDecodeError, UnicodeDecodeError, RecursionError, ValidationError, ValueError, TypeError):
            return _error(422, "invalid_request")
        expected_revision = turn.expected_revision
        if expected_revision is not None and expected_revision != context.snapshot.revision:
            return _error(409, "snapshot_not_current")
        if not turn_guard.acquire():
            return _error(409, "projection_busy")

        response_owned = False
        try:
            try:
                provider = await _configured_projection_provider(ports=ports, user=user, settings=settings)
            except (asyncio.CancelledError, GeneratorExit):
                raise
            except Exception:
                provider = None
            registry = get_model_client_registry(request.app)
            client = registry.get(provider.provider_type) if provider is not None and registry is not None else None
            if client is None:
                return _error(503, "not_ready")
            if not _snapshot_matches(store, context.snapshot):
                return _error(409, "snapshot_not_current")
            view = ProjectionModelView(
                client=client,
                model_provider=provider,
                context=context,
                question=turn.text,
            )
            response = _ProjectionStreamingResponse(
                _stream_projection_view(view=view, store=store, snapshot=context.snapshot),
                release=turn_guard.release,
                media_type="text/event-stream",
                headers={**_SECURITY_HEADERS, "X-Accel-Buffering": "no"},
            )
            response_owned = True
            return response
        finally:
            if not response_owned:
                turn_guard.release()

    return router


def create_peer_projection_app(
    *,
    binding: ProjectionBinding,
    store: ProjectionStore,
    publisher_token: str | None,
    owner_token: str | None,
    clock: Callable[[], float] = time.monotonic,
    access_writer: Callable[[str], None] | None = None,
) -> FastAPI:
    """Create the offline isolated fixture by including the same opt-in route factory."""

    application = FastAPI(docs_url=None, redoc_url=None, openapi_url=None, redirect_slashes=False)
    bootstrap_tokens = ProjectionBootstrapTokens(clock=clock)
    application.state.projection_bootstrap = bootstrap_tokens
    application.include_router(
        create_peer_projection_router(
            binding=binding,
            store=store,
            publisher_token=publisher_token,
            owner_token=owner_token,
            clock=clock,
            bootstrap_tokens=bootstrap_tokens,
        )
    )

    def record_access(line: str) -> None:
        if access_writer is not None:
            access_writer(line)
        else:
            logger.info("Peer projection access %s", line)

    @application.middleware("http")
    async def sanitize_access_and_security_headers(
        request: Request,
        call_next: Callable[[Request], Awaitable[Response]],
    ) -> Response:
        path = request.url.path
        response = await call_next(request)
        is_projection = path.startswith("/v1/peers/") and (
            path.endswith("/projection")
            or path.endswith("/projection/bootstrap")
            or path.endswith("/projection/turn:sse")
        )
        if is_projection:
            for name, value in _SECURITY_HEADERS.items():
                response.headers[name] = value
            # Deliberately use decoded path only: never raw_path, query_string, URL, or credentials.
            record_access(f"{request.method} {path} {response.status_code}")
        return response

    return application


def install_peer_projection(application: FastAPI, settings: Settings) -> ProjectionStore | None:
    """Mount only a complete explicit moony binding; default construction mounts and creates nothing."""

    room_id = settings.animama_moon_den_room_id
    owner_token = settings.animama_moon_den_owner_token
    publisher_token = settings.animama_moon_den_publisher_token
    if room_id is None and owner_token is None and publisher_token is None:
        return None
    if room_id is None or owner_token is None or publisher_token is None:
        raise ValueError("Moon Den projection requires its complete explicit binding")
    binding = ProjectionBinding(peer_id=_PROJECTION_PEER_ID, room_id=room_id)
    store = ProjectionStore(binding)
    bootstrap_tokens = ProjectionBootstrapTokens(clock=time.monotonic)
    application.state.peer_projection_store = store
    application.state.projection_bootstrap = bootstrap_tokens
    application.include_router(
        create_peer_projection_router(
            binding=binding,
            store=store,
            publisher_token=publisher_token,
            owner_token=owner_token,
            bootstrap_tokens=bootstrap_tokens,
        )
    )
    return store


__all__ = [
    "ProjectionBootstrapTokens",
    "create_peer_projection_app",
    "create_peer_projection_router",
    "install_peer_projection",
]
