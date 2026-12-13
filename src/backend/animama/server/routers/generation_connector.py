"""The connector's one route: mounted only by the local composition (spec #942, R9).

A paired outside client posts Model Context Protocol messages here. The local
HTTP boundary admits such a request by its paired token alone, on this path
alone (``local/http/admission.py``); the page's own requests never reach it.
The route is not part of the page's API, so it is left out of the schema.
"""

from __future__ import annotations

from typing import Annotated

from fastapi import APIRouter, Depends, Request, Response

from animama.domain.request_principal import RequestPrincipal
from animama.server.deps import get_current_principal
from animama.server.generation_connector import CONNECTOR_PATH, answer_connector_request

router = APIRouter(tags=["generation"])


@router.post(CONNECTOR_PATH, include_in_schema=False)
async def call_generation_connector(
    request: Request, principal: Annotated[RequestPrincipal, Depends(get_current_principal)]
) -> Response:
    """Answer one message of a paired client: the handshake, the tool list or one authoring tool call."""

    return await answer_connector_request(request, principal)


__all__ = ["router"]
