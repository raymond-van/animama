"""Owner-scoped storage for the content assistant's conversations, messages, drafts and paired connections."""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from datetime import datetime
from typing import Any, Protocol

from animama.domain.generation import (
    GenerationConnection,
    GenerationConversation,
    GenerationDraft,
    GenerationDraftOutline,
    GenerationMessage,
)


@dataclass(frozen=True, slots=True)
class GenerationCheckState:
    """Which version a draft's stored check report is for, read without the draft's project.

    ``report`` is set only when that version is the one asked for.
    """

    checked_version: int | None
    report: dict[str, Any] | None


class GenerationRepository(Protocol):
    """Every method is scoped to ``owner_user_id``; none commits.

    A row of another owner behaves exactly as a missing one: reads return
    ``None`` or nothing, and writes change nothing.
    """

    async def add_conversation(
        self, *, conversation_id: str, owner_user_id: str, scope: Mapping[str, Any]
    ) -> GenerationConversation:
        """Store a new, untitled conversation."""
        ...

    async def list_conversations(self, *, owner_user_id: str) -> list[GenerationConversation]:
        """Return the owner's conversations, the most recently written to first."""
        ...

    async def get_conversation(self, *, owner_user_id: str, conversation_id: str) -> GenerationConversation | None: ...

    async def delete_conversation(self, *, owner_user_id: str, conversation_id: str) -> bool:
        """Delete a conversation with its messages, drafts and image links; ``False`` when there was none."""
        ...

    async def set_style_preset(
        self, *, owner_user_id: str, conversation_id: str, style_preset: str | None
    ) -> GenerationConversation | None:
        """Store the conversation's style preset id, or clear it; ``None`` without the conversation.

        Choosing a style is not writing to the conversation: ``updated_at``
        stays as it was.
        """
        ...

    async def link_reference_images(self, *, owner_user_id: str, conversation_id: str, file_ids: Sequence[str]) -> bool:
        """Make the owner's image files the conversation's reference images; ``False`` without the conversation.

        Only an id that names an image file of this owner that is not deleted
        is linked. An image already linked stays linked once.
        """
        ...

    async def image_file_ids_only_in_conversation(self, *, owner_user_id: str, conversation_id: str) -> list[str]:
        """Return the conversation's reference images that nothing else uses, sorted.

        An image is used elsewhere when another conversation links it, or a
        message of one of the owner's chats attaches it. Read this before
        deleting the conversation: its links go with it.
        """
        ...

    async def add_message(
        self,
        *,
        message_id: str,
        owner_user_id: str,
        conversation_id: str,
        role: str,
        text: str,
        data: Mapping[str, Any],
        title: str | None = None,
    ) -> GenerationMessage | None:
        """Append a message and mark its conversation as just written to; ``None`` without the conversation.

        Messages of one conversation are stored one at a time with increasing
        times, so reading them back keeps the order they were added in. A
        non-empty ``title`` names the conversation in the same transaction
        when it has no title yet, and is ignored once it has one.
        """
        ...

    async def mark_images_sent(self, *, owner_user_id: str, message_id: str) -> bool:
        """Record on the person's turn that a model request carried its images; ``False`` without the message.

        Sets ``data.images_sent`` to true and leaves the rest of the turn as
        it is.
        """
        ...

    async def list_messages(self, *, owner_user_id: str, conversation_id: str) -> list[GenerationMessage]:
        """Return a conversation's messages in the order they were added."""
        ...

    async def add_draft(
        self, *, draft_id: str, owner_user_id: str, conversation_id: str, intent: str, status: str
    ) -> GenerationDraft | None:
        """Store an empty draft at the conversation's next position; ``None`` without the conversation.

        The next position is one after the highest in the conversation, so a
        gap left by a deleted draft is not filled, while deleting the last
        draft frees its position for the next one.
        """
        ...

    async def list_drafts(self, *, owner_user_id: str, conversation_id: str) -> list[GenerationDraft]:
        """Return a conversation's drafts in position order."""
        ...

    async def get_draft(self, *, owner_user_id: str, draft_id: str, for_update: bool = False) -> GenerationDraft | None:
        """Return a draft; ``for_update`` holds its row until the transaction ends, for a read then a write."""
        ...

    async def save_draft(self, draft: GenerationDraft) -> GenerationDraft | None:
        """Store the draft's changeable fields and return the stored row; ``None`` when it is gone.

        Identity, conversation, owner, intent and position never change.
        """
        ...

    async def delete_draft(self, *, owner_user_id: str, draft_id: str) -> bool: ...

    async def check_state(self, *, owner_user_id: str, draft_id: str, version: int) -> GenerationCheckState | None:
        """Return what the draft's stored check report covers, with the report when it is for ``version``.

        Always reads the database, never state an earlier read left in memory.
        """
        ...

    # --- Paired connections and what they author (spec R9) -------------------------------------

    async def add_connection(
        self, *, connection_id: str, owner_user_id: str, name: str, token_hash: str
    ) -> GenerationConnection:
        """Store a new connection with the hash of its token."""
        ...

    async def list_connections(self, *, owner_user_id: str) -> list[GenerationConnection]:
        """Return the owner's connections, the oldest first."""
        ...

    async def get_connection(
        self, *, owner_user_id: str, connection_id: str, for_update: bool = False
    ) -> GenerationConnection | None:
        """Return a connection. ``for_update`` holds its row until the transaction ends."""
        ...

    async def delete_connection(self, *, owner_user_id: str, connection_id: str) -> bool:
        """Delete a connection; ``False`` when there was none. Its conversations and drafts stay."""
        ...

    async def connection_token_hashes(self) -> list[tuple[str, str]]:
        """Return every connection's id with its token hash, for admission to compare a presented token against.

        The one read that is not scoped to an owner: it runs before a request
        has one. The caller compares hashes and gives out neither.
        """
        ...

    async def record_connection_use(self, *, connection_id: str, unless_used_since: datetime) -> None:
        """Set the connection's last use to now, unless it was already used after ``unless_used_since``."""
        ...

    async def touch_conversation(self, *, owner_user_id: str, conversation_id: str, title: str | None = None) -> bool:
        """Mark a conversation as just written to; ``False`` without it.

        A non-empty ``title`` names the conversation when it has no title
        yet, and is ignored once it has one.
        """
        ...

    async def count_conversation_drafts(self, *, owner_user_id: str, conversation_id: str) -> int: ...

    async def count_unsaved_connector_drafts(self, *, owner_user_id: str, connection_id: str) -> int:
        """How many drafts in the connection's conversations were not saved as a Library item."""
        ...

    async def list_connector_draft_outlines(
        self, *, owner_user_id: str, connection_id: str
    ) -> list[GenerationDraftOutline]:
        """The drafts in the connection's conversations without their projects, the newest conversation first.

        Each draft left with warnings comes with its check report, and no other does.
        """
        ...

    async def list_connector_drafts_awaiting_checks(self, *, owner_user_id: str, limit: int) -> list[GenerationDraft]:
        """Drafts in the owner's connector conversations whose current version the page has not checked.

        The newest change first, at most ``limit``: a draft with a project,
        waiting in ``checking`` at a version no report covers.
        """
        ...


__all__ = ["GenerationCheckState", "GenerationRepository"]
