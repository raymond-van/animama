"""Paired connections: the outside clients a person lets author through the connector (spec #942, R9.3).

A connection is created by the person on the Generate page and named by them.
Its token is made here, returned once and never stored: storage holds the
token's SHA-256 hash, which is enough to recognise the token and useless for
presenting it. Revoking deletes the connection, so its token opens nothing
from the next request on.

A connection reaches only the conversations it started and the drafts in
them. Every read here that takes a connection answers a conversation or draft
of the page, of a creator or of another connection exactly as a missing one,
and answers a connection that was revoked the same way. A call admitted just
before the revocation is refused at its next read here, and a new draft is
never stored after it (``add_draft`` holds the connection's row). A revision
whose last read came just before the revocation is still stored.
"""

from __future__ import annotations

import hashlib
import hmac
import secrets
from collections.abc import Mapping
from dataclasses import dataclass, replace
from datetime import UTC, datetime, timedelta
from typing import Any, Final
from uuid import uuid4

from animama.app.ports.generation_port import GenerationRepository
from animama.app.ports.uow_port import UnitOfWork
from animama.domain.generation import (
    GENERATION_INTENTS,
    GenerationConnection,
    GenerationConversation,
    GenerationDraft,
    GenerationDraftOutline,
    GenerationError,
    GenerationNotFoundError,
    connector_generation_scope,
    is_connector_scope,
)

from .draft_validation import is_storable_text

TOKEN_PREFIX: Final = "amc_"
"""Marks a string as an Animama connector token, for the person and for secret scanners."""
_TOKEN_BYTES: Final = 32
MAX_CONNECTIONS: Final = 5
"""Connections one owner may have at a time (decision D30)."""
MAX_CONNECTION_NAME_LENGTH: Final = 60
USE_RECORD_INTERVAL: Final = timedelta(minutes=1)
"""A connection's last use is stored at most this often, so a client's calls do not each write a row."""


class GenerationConnectionLimitError(GenerationError):
    """The owner already has ``MAX_CONNECTIONS`` connections."""

    code = "generation_connection_limit"


class GenerationConnectionNameError(GenerationError):
    """A connection's name is empty, too long or holds a character that cannot be stored."""

    code = "generation_connection_name_invalid"


class GenerationConversationFullError(GenerationError):
    """The conversation already holds as many drafts as a connection may put in one."""

    code = "generation_connector_conversation_full"


class GenerationUnsavedDraftLimitError(GenerationError):
    """The connection already has as many unsaved drafts as it may have."""

    code = "generation_connector_unsaved_limit"


@dataclass(frozen=True, slots=True)
class ConnectionSetup:
    """What a person gives their agent client to use a new connection (decision D29).

    Three forms of the same address and token, each ready to copy: the
    request header any client sends, the command that adds the connector to
    Claude Code, and the connection code the desktop extension takes as its
    one setting. They are built here, not in the page: browser code holds no
    credential header, even as text to show.
    """

    header: str
    claude_code_command: str
    connection_code: str


def connection_setup(address: str, token: str, *, server_name: str) -> ConnectionSetup:
    """The setup strings for a connection's ``address`` and ``token``; ``server_name`` is what a client lists it as."""

    header = f"Authorization: Bearer {token}"
    return ConnectionSetup(
        header=header,
        claude_code_command=(
            f'claude mcp add --transport http {server_name} {address} --header "{header}" --scope user'
        ),
        connection_code=f"{address}#{token}",
    )


def token_hash(token: str) -> str:
    """The hash a token is stored and compared as."""

    return hashlib.sha256(token.encode("utf-8", "surrogatepass")).hexdigest()


def _connection_name(name: str) -> str:
    """A name as one line with single spaces, or ``GenerationConnectionNameError``."""

    if not isinstance(name, str) or not is_storable_text(name):
        raise GenerationConnectionNameError
    line = " ".join(name.split())
    if not 0 < len(line) <= MAX_CONNECTION_NAME_LENGTH:
        raise GenerationConnectionNameError
    return line


class ConnectionService:
    """Create, list, recognise and revoke one owner's connections, and read what a connection authored.

    Methods that take an owner raise ``GenerationNotFoundError`` for a row
    that is missing or another owner's. Each change is committed before the
    method returns.
    """

    def __init__(self, repository: GenerationRepository, uow: UnitOfWork) -> None:
        self._repository = repository
        self._uow = uow

    # ------------------------------------------------------------------ pairing

    async def create(self, owner_user_id: str, name: str) -> tuple[GenerationConnection, str]:
        """Pair a new client and return its connection with the token, which exists nowhere else.

        Raises ``GenerationConnectionNameError`` for a name that is not one
        short line and ``GenerationConnectionLimitError`` at the limit.
        """

        line = _connection_name(name)
        if len(await self._repository.list_connections(owner_user_id=owner_user_id)) >= MAX_CONNECTIONS:
            raise GenerationConnectionLimitError
        token = TOKEN_PREFIX + secrets.token_urlsafe(_TOKEN_BYTES)
        connection = await self._repository.add_connection(
            connection_id=str(uuid4()), owner_user_id=owner_user_id, name=line, token_hash=token_hash(token)
        )
        await self._uow.commit()
        return connection, token

    async def list_connections(self, owner_user_id: str) -> list[GenerationConnection]:
        """Return the owner's connections, the oldest first."""

        return await self._repository.list_connections(owner_user_id=owner_user_id)

    async def get(self, owner_user_id: str, connection_id: str) -> GenerationConnection:
        connection = await self._repository.get_connection(owner_user_id=owner_user_id, connection_id=connection_id)
        if connection is None:
            raise GenerationNotFoundError
        return connection

    async def revoke(self, owner_user_id: str, connection_id: str) -> None:
        """Delete a connection, which ends its token. The conversations and drafts it made stay."""

        if not await self._repository.delete_connection(owner_user_id=owner_user_id, connection_id=connection_id):
            raise GenerationNotFoundError
        await self._uow.commit()

    async def connection_for_token(self, token: str) -> str | None:
        """Return the id of the connection whose token this is, or ``None``.

        The presented token is hashed and the hash compared with every stored
        one in constant time, so neither which connection matched nor how
        much of a hash matched shows in how long the answer takes.
        """

        presented = token_hash(token) if isinstance(token, str) else ""
        found: str | None = None
        for connection_id, stored in await self._repository.connection_token_hashes():
            if hmac.compare_digest(stored, presented):
                found = connection_id
        return found

    async def record_use(self, connection_id: str, *, now: datetime | None = None) -> None:
        """Note that the connection was just used, at most once per ``USE_RECORD_INTERVAL``."""

        moment = now or datetime.now(UTC)
        await self._repository.record_connection_use(
            connection_id=connection_id, unless_used_since=moment - USE_RECORD_INTERVAL
        )
        await self._uow.commit()

    # ----------------------------------------- a connection's conversations and drafts

    async def add_draft(
        self,
        owner_user_id: str,
        connection_id: str,
        intent: str,
        project: Mapping[str, Any],
        *,
        conversation_id: str | None,
        conversation_limit: int,
        unsaved_limit: int,
    ) -> GenerationDraft:
        """Store a new draft with its first version, awaiting the page's checks, in one transaction.

        The draft goes into ``conversation_id``, one of the connection's own,
        or into a conversation started for it and named from the project. The
        caller has already validated ``project``.

        The connection's row is held from the first read to the commit. Two
        calls of one connection therefore cannot both pass a limit, and the
        draft is never stored without its project: a read of the conversation
        deletes a draft without one that no run is writing, and a connector
        conversation never has a run.

        Raises ``GenerationNotFoundError`` when the connection was revoked or
        the conversation is not its own, ``GenerationConversationFullError``
        at ``conversation_limit`` drafts in the conversation, and
        ``GenerationUnsavedDraftLimitError`` at ``unsaved_limit`` unsaved
        drafts of the connection. Nothing is stored then.
        """

        if intent not in GENERATION_INTENTS:
            raise ValueError(f"Unknown intent: {intent!r}")
        try:
            connection = await self._repository.get_connection(
                owner_user_id=owner_user_id, connection_id=connection_id, for_update=True
            )
            if connection is None:
                raise GenerationNotFoundError
            if conversation_id is not None:
                await self.conversation(owner_user_id, connection_id, conversation_id)
                if await self.conversation_draft_count(owner_user_id, conversation_id) >= conversation_limit:
                    raise GenerationConversationFullError
            if await self.unsaved_draft_count(owner_user_id, connection_id) >= unsaved_limit:
                raise GenerationUnsavedDraftLimitError
            if conversation_id is None:
                conversation_id = (
                    await self._repository.add_conversation(
                        conversation_id=str(uuid4()),
                        owner_user_id=owner_user_id,
                        scope=connector_generation_scope(connection.id, connection.name),
                    )
                ).id
            added = await self._repository.add_draft(
                draft_id=str(uuid4()),
                owner_user_id=owner_user_id,
                conversation_id=conversation_id,
                intent=intent,
                status="writing",
            )
            if added is None:
                raise GenerationNotFoundError
            stored = await self._repository.save_draft(
                replace(added, project=dict(project), version=added.version + 1, status="checking")
            )
            name = project.get("name")
            if stored is None or not await self._repository.touch_conversation(
                owner_user_id=owner_user_id,
                conversation_id=conversation_id,
                title=name if isinstance(name, str) else None,
            ):
                raise GenerationNotFoundError
        except BaseException:
            # End the transaction that holds the connection's row, and with it anything half stored.
            await self._uow.rollback()
            raise
        await self._uow.commit()
        return stored

    async def conversation(
        self, owner_user_id: str, connection_id: str, conversation_id: str
    ) -> GenerationConversation:
        """Return one of the connection's own conversations; a revoked connection has none."""

        await self.get(owner_user_id, connection_id)
        conversation = await self._repository.get_conversation(
            owner_user_id=owner_user_id, conversation_id=conversation_id
        )
        if conversation is None or not is_connector_scope(conversation.scope, connection_id):
            raise GenerationNotFoundError
        return conversation

    async def draft(self, owner_user_id: str, connection_id: str, draft_id: str) -> GenerationDraft:
        """Return a draft in one of the connection's own conversations, as it is stored now."""

        draft = await self._repository.get_draft(owner_user_id=owner_user_id, draft_id=draft_id)
        if draft is None:
            raise GenerationNotFoundError
        await self.conversation(owner_user_id, connection_id, draft.conversation_id)
        return draft

    async def wrote(self, owner_user_id: str, conversation_id: str, *, title: str | None = None) -> None:
        """Mark a conversation as just written to, naming it from ``title`` while it has no name."""

        if not await self._repository.touch_conversation(
            owner_user_id=owner_user_id, conversation_id=conversation_id, title=title
        ):
            raise GenerationNotFoundError
        await self._uow.commit()

    async def outline(self, owner_user_id: str, connection_id: str) -> list[GenerationDraftOutline]:
        """The connection's drafts without their projects, the newest conversation first."""

        await self.get(owner_user_id, connection_id)
        return await self._repository.list_connector_draft_outlines(
            owner_user_id=owner_user_id, connection_id=connection_id
        )

    async def unsaved_draft_count(self, owner_user_id: str, connection_id: str) -> int:
        return await self._repository.count_unsaved_connector_drafts(
            owner_user_id=owner_user_id, connection_id=connection_id
        )

    async def conversation_draft_count(self, owner_user_id: str, conversation_id: str) -> int:
        return await self._repository.count_conversation_drafts(
            owner_user_id=owner_user_id, conversation_id=conversation_id
        )

    async def drafts_awaiting_checks(self, owner_user_id: str, *, limit: int) -> list[GenerationDraft]:
        """Connector drafts whose current version the page has not checked, the newest change first."""

        return await self._repository.list_connector_drafts_awaiting_checks(owner_user_id=owner_user_id, limit=limit)


__all__ = [
    "MAX_CONNECTIONS",
    "MAX_CONNECTION_NAME_LENGTH",
    "TOKEN_PREFIX",
    "USE_RECORD_INTERVAL",
    "ConnectionService",
    "ConnectionSetup",
    "GenerationConnectionLimitError",
    "GenerationConnectionNameError",
    "GenerationConversationFullError",
    "GenerationUnsavedDraftLimitError",
    "connection_setup",
    "token_hash",
]
