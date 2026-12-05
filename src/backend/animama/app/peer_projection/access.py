"""Owner-grant provenance shared by projection HTTP and the in-process prompt helper."""

from __future__ import annotations

import hmac
from dataclasses import dataclass
from hashlib import sha256

from fastapi import Request

from .store import ProjectionBinding, ProjectionBindingError

OWNER_COOKIE_NAME = "animama_projection_owner"


class ProjectionAuthenticationError(PermissionError):
    """The request did not prove the owner projection principal."""


class _OwnerProof:
    """Only the successful request authenticator creates this process-local marker."""


@dataclass(frozen=True, slots=True)
class OwnerProjectionGrant:
    """A verified cookie-only owner/peer grant; ``via_cookie`` is a structural guarantee, always true."""

    binding: ProjectionBinding
    via_cookie: bool
    _proof: _OwnerProof

    def verified_binding(self, expected: ProjectionBinding) -> ProjectionBinding:
        if not isinstance(self._proof, _OwnerProof):
            raise ProjectionAuthenticationError("unverified owner projection grant")
        if self.binding != expected:
            raise ProjectionBindingError("unknown peer/room binding")
        return self.binding


def _secret_matches(actual: str, expected: str) -> bool:
    return hmac.compare_digest(sha256(actual.encode()).digest(), sha256(expected.encode()).digest())


def _bearer_token(request: Request) -> str | None:
    values = request.headers.getlist("authorization")
    if len(values) != 1:
        return None
    scheme, separator, token = values[0].partition(" ")
    if not separator or scheme.lower() != "bearer" or not token or token != token.strip():
        return None
    return token


def _cookie_token(request: Request) -> str | None:
    values: list[str] = []
    for header in request.headers.getlist("cookie"):
        for part in header.split(";"):
            name, separator, value = part.strip().partition("=")
            if separator and name == OWNER_COOKIE_NAME:
                values.append(value)
    return values[0] if len(values) == 1 else None


def publisher_request_authorized(request: Request, expected_token: str) -> bool:
    """Only the exact publisher bearer can replace; the owner cookie never suffices."""

    actual = _bearer_token(request)
    return actual is not None and _secret_matches(actual, expected_token)


def owner_projection_grant(
    request: Request,
    *,
    expected_token: str,
    binding: ProjectionBinding,
    peer_id: str,
) -> OwnerProjectionGrant:
    """Authenticate with the owner cookie over https only (no bearer), then resolve the peer.

    The projection owner session cookie is the only reader/ask credential; no unauthenticated oracle.
    """

    cookie = _cookie_token(request) if request.scope.get("scheme") == "https" else None
    if cookie is None or not _secret_matches(cookie, expected_token):
        raise ProjectionAuthenticationError("owner authentication failed")
    if peer_id != binding.peer_id:
        raise ProjectionBindingError("unknown peer/room binding")
    return OwnerProjectionGrant(binding=binding, via_cookie=True, _proof=_OwnerProof())


__all__ = [
    "OWNER_COOKIE_NAME",
    "OwnerProjectionGrant",
    "ProjectionAuthenticationError",
    "owner_projection_grant",
    "publisher_request_authorized",
]
