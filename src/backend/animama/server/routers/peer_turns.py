"""Local adapter chat turns addressed by configured peer identities."""

from __future__ import annotations

import logging
import secrets
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import StreamingResponse
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer

from animama.app.contracts.chat import PyPeerAnimaChatRequest
from animama.domain.request_principal import RequestPrincipal
from animama.product_http.chat.active_turns import ActiveTurns
from animama.product_http.ports import Ports, WriteSession
from animama.product_http.principal import get_current_principal
from animama.product_http.routes.chat_turns import ChatTurnHold, chat_anima_direct_sse
from animama.server.runtime_capabilities import get_runtime_settings

logger = logging.getLogger(__name__)
router = APIRouter(include_in_schema=False)
_bearer = HTTPBearer(auto_error=False)


async def peer_anima_id(
    request: Request,
    peer_id: str,
    credentials: Annotated[HTTPAuthorizationCredentials | None, Depends(_bearer)],
) -> str:
    """Authenticate the adapter before resolving its peer to an owner Anima."""

    settings = get_runtime_settings(request)
    expected = settings.animama_peer_token
    reason = None
    if credentials is None:
        reason = "missing_or_malformed_bearer_token"
    elif not expected:
        reason = "peer_token_not_configured"
    elif not secrets.compare_digest(expected.encode(), credentials.credentials.encode()):
        reason = "invalid_bearer_token"
    if reason is not None:
        # Log only stable request metadata, never either bearer credential.
        logger.warning("Peer turn authorization failed path=%s reason=%s", request.url.path, reason)
        raise HTTPException(status_code=401, detail="Unauthorized", headers={"WWW-Authenticate": "Bearer"})

    anima_id = settings.animama_peer_animas.get(peer_id)
    if anima_id is None:
        raise HTTPException(status_code=404, detail="Peer not found")
    return anima_id


@router.post("/v1/peers/{peer_id}/turn:sse")
async def chat_peer_direct_sse(
    anima_id: Annotated[str, Depends(peer_anima_id)],
    req: PyPeerAnimaChatRequest,
    ports: Ports,
    hold: ChatTurnHold,
    session: WriteSession,
    user: Annotated[RequestPrincipal, Depends(get_current_principal)],
    turns: ActiveTurns,
) -> StreamingResponse:
    """Run the normal direct chat turn after peer authentication and mapping."""

    return await chat_anima_direct_sse(
        anima_id=anima_id,
        req=req,
        ports=ports,
        hold=hold,
        session=session,
        user=user,
        turns=turns,
    )


__all__ = ["router"]
