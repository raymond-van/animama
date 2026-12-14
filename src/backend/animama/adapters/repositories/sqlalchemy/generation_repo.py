"""SQLAlchemy storage for the content assistant's conversations, messages, drafts and paired connections."""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from datetime import datetime
from typing import Any, cast as type_cast

from sqlalchemy import ColumnElement, case, cast, delete, func, or_, select, text, update
from sqlalchemy.dialects.postgresql import JSONB, insert
from sqlalchemy.ext.asyncio import AsyncSession

from animama.adapters.mappers.generation_map import (
    generation_connection_orm_to_domain,
    generation_conversation_orm_to_domain,
    generation_draft_orm_to_domain,
    generation_message_orm_to_domain,
)
from animama.app.ports.generation_port import GenerationCheckState, GenerationRepository
from animama.domain.generation import (
    GENERATION_SCOPE_CONNECTOR,
    GenerationConnection,
    GenerationConversation,
    GenerationDraft,
    GenerationDraftOutline,
    GenerationDraftStatus,
    GenerationIntent,
    GenerationMessage,
)
from animama.domain.user_file import STATUS_DELETED
from animama.orm.generation import (
    ORMGenerationConnection,
    ORMGenerationConversation,
    ORMGenerationDraft,
    ORMGenerationMessage,
    ORMGenerationReferenceImage,
)
from animama.orm.user_file import ORMUserFile


class SQLAlchemyGenerationRepository(GenerationRepository):
    """Always filters by the owner; the caller owns the transaction.

    Sessions are short: a request's, or one step of a run. A session may
    still read a row twice while other requests' sessions write it (a
    conversation read again after its drafts were settled), so every read
    refreshes rows this session already holds instead of returning what it
    read earlier.
    """

    def __init__(self, session: AsyncSession) -> None:
        self._s = session

    async def _conversation(
        self, *, owner_user_id: str, conversation_id: str, for_update: bool = False
    ) -> ORMGenerationConversation | None:
        statement = select(ORMGenerationConversation).where(
            ORMGenerationConversation.id == conversation_id,
            ORMGenerationConversation.owner_user_id == owner_user_id,
        )
        if for_update:
            statement = statement.with_for_update()
        return (await self._s.execute(statement.execution_options(populate_existing=True))).scalar_one_or_none()

    async def _draft(self, *, owner_user_id: str, draft_id: str, for_update: bool = False) -> ORMGenerationDraft | None:
        statement = select(ORMGenerationDraft).where(
            ORMGenerationDraft.id == draft_id,
            ORMGenerationDraft.owner_user_id == owner_user_id,
        )
        if for_update:
            statement = statement.with_for_update()
        return (await self._s.execute(statement.execution_options(populate_existing=True))).scalar_one_or_none()

    async def add_conversation(
        self, *, conversation_id: str, owner_user_id: str, scope: Mapping[str, Any]
    ) -> GenerationConversation:
        orm = ORMGenerationConversation(id=conversation_id, owner_user_id=owner_user_id, scope=dict(scope))
        self._s.add(orm)
        await self._s.flush()
        await self._s.refresh(orm)
        return generation_conversation_orm_to_domain(orm)

    async def list_conversations(self, *, owner_user_id: str) -> list[GenerationConversation]:
        statement = (
            select(ORMGenerationConversation)
            .where(ORMGenerationConversation.owner_user_id == owner_user_id)
            .order_by(
                ORMGenerationConversation.updated_at.desc(),
                ORMGenerationConversation.created_at.desc(),
                ORMGenerationConversation.id.desc(),
            )
            .execution_options(populate_existing=True)
        )
        return [generation_conversation_orm_to_domain(orm) for orm in (await self._s.execute(statement)).scalars()]

    async def get_conversation(self, *, owner_user_id: str, conversation_id: str) -> GenerationConversation | None:
        orm = await self._conversation(owner_user_id=owner_user_id, conversation_id=conversation_id)
        return generation_conversation_orm_to_domain(orm) if orm is not None else None

    async def delete_conversation(self, *, owner_user_id: str, conversation_id: str) -> bool:
        # The foreign keys remove the conversation's messages, drafts and image links.
        deleted = await self._s.execute(
            delete(ORMGenerationConversation)
            .where(
                ORMGenerationConversation.id == conversation_id,
                ORMGenerationConversation.owner_user_id == owner_user_id,
            )
            .returning(ORMGenerationConversation.id)
        )
        return deleted.scalar_one_or_none() is not None

    async def set_style_preset(
        self, *, owner_user_id: str, conversation_id: str, style_preset: str | None
    ) -> GenerationConversation | None:
        await self._s.execute(
            update(ORMGenerationConversation)
            .where(
                ORMGenerationConversation.id == conversation_id,
                ORMGenerationConversation.owner_user_id == owner_user_id,
            )
            # Named so the column's own ``onupdate`` does not move the conversation up the list.
            .values(style_preset=style_preset, updated_at=ORMGenerationConversation.updated_at)
            .execution_options(synchronize_session=False)
        )
        return await self.get_conversation(owner_user_id=owner_user_id, conversation_id=conversation_id)

    async def link_reference_images(self, *, owner_user_id: str, conversation_id: str, file_ids: Sequence[str]) -> bool:
        conversation = await self._conversation(owner_user_id=owner_user_id, conversation_id=conversation_id)
        if conversation is None:
            return False
        named = list(dict.fromkeys(file_ids))
        if not named:
            return True
        # Only the owner's own image files, whatever ids the caller names. ``metadata`` is a JSON column.
        images = (
            select(ORMUserFile.id)
            .where(
                ORMUserFile.id.in_(named),
                ORMUserFile.user_id == owner_user_id,
                ORMUserFile.status != STATUS_DELETED,
                ORMUserFile.metadata_["kind"].as_string() == "image",
            )
            .order_by(ORMUserFile.id)
        )
        owned = list((await self._s.execute(images)).scalars())
        if owned:
            await self._s.execute(
                insert(ORMGenerationReferenceImage)
                .values(
                    [
                        {"conversation_id": conversation.id, "file_id": file_id, "owner_user_id": owner_user_id}
                        for file_id in owned
                    ]
                )
                .on_conflict_do_nothing(index_elements=["conversation_id", "file_id"])
            )
        return True

    async def image_file_ids_only_in_conversation(self, *, owner_user_id: str, conversation_id: str) -> list[str]:
        # The mirror of the chat rule (``image_file_ids_only_in_chat`` in the user file repository): saved
        # user messages list their images in message_data.images. Other uses are searched only for this
        # conversation's image ids.
        result = await self._s.execute(
            text(
                """
                SELECT reference.file_id AS file_id
                FROM generation_reference_images AS reference
                JOIN generation_conversations AS conversation ON conversation.id = reference.conversation_id
                WHERE reference.conversation_id = :conversation_id
                  AND conversation.owner_user_id = :owner_user_id
                  AND NOT EXISTS (
                      SELECT 1
                      FROM generation_reference_images AS other
                      WHERE other.file_id = reference.file_id
                        AND other.conversation_id <> :conversation_id
                  )
                  AND NOT EXISTS (
                      SELECT 1
                      FROM chat_messages AS message
                      JOIN chats AS chat ON chat.id = message.chat_id
                      WHERE message.role = 'user'
                        AND chat.user_id = :owner_user_id
                        AND message.message_data -> 'images'
                            @> jsonb_build_array(jsonb_build_object('file_id', reference.file_id))
                  )
                """
            ),
            {"conversation_id": conversation_id, "owner_user_id": owner_user_id},
        )
        return sorted(str(row.file_id) for row in result)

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
        # Holding the conversation's row makes its messages arrive one at a time.
        conversation = await self._conversation(
            owner_user_id=owner_user_id, conversation_id=conversation_id, for_update=True
        )
        if conversation is None:
            return None
        # CURRENT_TIMESTAMP is the transaction's start, the same for every row of one
        # transaction, and ids are random. The wall clock keeps the order rows were added in.
        now = func.clock_timestamp()
        changes: dict[str, Any] = {"updated_at": now}
        if title and not conversation.title:
            # The row is held, so two first messages cannot both name the conversation.
            changes["title"] = title
        await self._s.execute(
            update(ORMGenerationConversation)
            .where(ORMGenerationConversation.id == conversation.id)
            .values(**changes)
            .execution_options(synchronize_session=False)
        )
        orm = ORMGenerationMessage(
            id=message_id, conversation_id=conversation.id, role=role, text=text, data=dict(data), created_at=now
        )
        self._s.add(orm)
        await self._s.flush()
        await self._s.refresh(orm)
        return generation_message_orm_to_domain(orm)

    async def mark_images_sent(self, *, owner_user_id: str, message_id: str) -> bool:
        owned = select(ORMGenerationConversation.id).where(ORMGenerationConversation.owner_user_id == owner_user_id)
        marked = await self._s.execute(
            update(ORMGenerationMessage)
            .where(
                ORMGenerationMessage.id == message_id,
                ORMGenerationMessage.role == "user",
                ORMGenerationMessage.conversation_id.in_(owned),
            )
            # One key of the turn's data; everything else it carried stays.
            .values(data=ORMGenerationMessage.data.concat(cast({"images_sent": True}, JSONB)))
            .returning(ORMGenerationMessage.id)
            .execution_options(synchronize_session=False)
        )
        return marked.scalar_one_or_none() is not None

    async def list_messages(self, *, owner_user_id: str, conversation_id: str) -> list[GenerationMessage]:
        statement = (
            select(ORMGenerationMessage)
            .join(ORMGenerationConversation, ORMGenerationConversation.id == ORMGenerationMessage.conversation_id)
            .where(
                ORMGenerationMessage.conversation_id == conversation_id,
                ORMGenerationConversation.owner_user_id == owner_user_id,
            )
            .order_by(ORMGenerationMessage.created_at, ORMGenerationMessage.id)
            .execution_options(populate_existing=True)
        )
        return [generation_message_orm_to_domain(orm) for orm in (await self._s.execute(statement)).scalars()]

    async def add_draft(
        self, *, draft_id: str, owner_user_id: str, conversation_id: str, intent: str, status: str
    ) -> GenerationDraft | None:
        # Holding the conversation's row keeps two new drafts from taking one position.
        conversation = await self._conversation(
            owner_user_id=owner_user_id, conversation_id=conversation_id, for_update=True
        )
        if conversation is None:
            return None
        position = (
            await self._s.execute(
                select(func.coalesce(func.max(ORMGenerationDraft.position), -1) + 1).where(
                    ORMGenerationDraft.conversation_id == conversation.id
                )
            )
        ).scalar_one()
        orm = ORMGenerationDraft(
            id=draft_id,
            conversation_id=conversation.id,
            owner_user_id=owner_user_id,
            intent=intent,
            position=position,
            status=status,
        )
        self._s.add(orm)
        await self._s.flush()
        await self._s.refresh(orm)
        return generation_draft_orm_to_domain(orm)

    async def list_drafts(self, *, owner_user_id: str, conversation_id: str) -> list[GenerationDraft]:
        statement = (
            select(ORMGenerationDraft)
            .where(
                ORMGenerationDraft.conversation_id == conversation_id,
                ORMGenerationDraft.owner_user_id == owner_user_id,
            )
            .order_by(ORMGenerationDraft.position, ORMGenerationDraft.id)
            .execution_options(populate_existing=True)
        )
        return [generation_draft_orm_to_domain(orm) for orm in (await self._s.execute(statement)).scalars()]

    async def get_draft(self, *, owner_user_id: str, draft_id: str, for_update: bool = False) -> GenerationDraft | None:
        orm = await self._draft(owner_user_id=owner_user_id, draft_id=draft_id, for_update=for_update)
        return generation_draft_orm_to_domain(orm) if orm is not None else None

    async def save_draft(self, draft: GenerationDraft) -> GenerationDraft | None:
        orm = await self._draft(owner_user_id=draft.owner_user_id, draft_id=draft.id, for_update=True)
        if orm is None:
            return None
        orm.status = draft.status
        orm.version = draft.version
        orm.project = draft.project
        orm.previous_project = draft.previous_project
        orm.check_report = draft.check_report
        orm.checked_version = draft.checked_version
        orm.repair_count = draft.repair_count
        orm.failure_reason = draft.failure_reason
        orm.saved_item_id = draft.saved_item_id
        await self._s.flush()
        await self._s.refresh(orm)
        return generation_draft_orm_to_domain(orm)

    async def delete_draft(self, *, owner_user_id: str, draft_id: str) -> bool:
        deleted = await self._s.execute(
            delete(ORMGenerationDraft)
            .where(ORMGenerationDraft.id == draft_id, ORMGenerationDraft.owner_user_id == owner_user_id)
            .returning(ORMGenerationDraft.id)
        )
        return deleted.scalar_one_or_none() is not None

    async def check_state(self, *, owner_user_id: str, draft_id: str, version: int) -> GenerationCheckState | None:
        # Plain columns, so a waiting run reads again and again without loading the draft's
        # project, and never sees a row this session read earlier.
        row = (
            await self._s.execute(
                select(
                    ORMGenerationDraft.checked_version,
                    case(
                        (ORMGenerationDraft.checked_version == version, ORMGenerationDraft.check_report),
                        else_=None,
                    ).label("report"),
                ).where(ORMGenerationDraft.id == draft_id, ORMGenerationDraft.owner_user_id == owner_user_id)
            )
        ).one_or_none()
        if row is None:
            return None
        return GenerationCheckState(checked_version=row.checked_version, report=row.report)

    # --- Paired connections and what they author (spec R9) -------------------------------------

    async def add_connection(
        self, *, connection_id: str, owner_user_id: str, name: str, token_hash: str
    ) -> GenerationConnection:
        orm = ORMGenerationConnection(id=connection_id, owner_user_id=owner_user_id, name=name, token_hash=token_hash)
        self._s.add(orm)
        await self._s.flush()
        await self._s.refresh(orm)
        return generation_connection_orm_to_domain(orm)

    async def list_connections(self, *, owner_user_id: str) -> list[GenerationConnection]:
        statement = (
            select(ORMGenerationConnection)
            .where(ORMGenerationConnection.owner_user_id == owner_user_id)
            .order_by(ORMGenerationConnection.created_at, ORMGenerationConnection.id)
            .execution_options(populate_existing=True)
        )
        return [generation_connection_orm_to_domain(orm) for orm in (await self._s.execute(statement)).scalars()]

    async def get_connection(
        self, *, owner_user_id: str, connection_id: str, for_update: bool = False
    ) -> GenerationConnection | None:
        statement = (
            select(ORMGenerationConnection)
            .where(
                ORMGenerationConnection.id == connection_id,
                ORMGenerationConnection.owner_user_id == owner_user_id,
            )
            .execution_options(populate_existing=True)
        )
        if for_update:
            statement = statement.with_for_update()
        orm = (await self._s.execute(statement)).scalar_one_or_none()
        return generation_connection_orm_to_domain(orm) if orm is not None else None

    async def delete_connection(self, *, owner_user_id: str, connection_id: str) -> bool:
        deleted = await self._s.execute(
            delete(ORMGenerationConnection)
            .where(
                ORMGenerationConnection.id == connection_id,
                ORMGenerationConnection.owner_user_id == owner_user_id,
            )
            .returning(ORMGenerationConnection.id)
        )
        return deleted.scalar_one_or_none() is not None

    async def connection_token_hashes(self) -> list[tuple[str, str]]:
        # Not scoped to an owner: admission compares a presented token before the request has one.
        rows = await self._s.execute(
            select(ORMGenerationConnection.id, ORMGenerationConnection.token_hash).order_by(ORMGenerationConnection.id)
        )
        return [(str(row.id), str(row.token_hash)) for row in rows]

    async def record_connection_use(self, *, connection_id: str, unless_used_since: datetime) -> None:
        await self._s.execute(
            update(ORMGenerationConnection)
            .where(
                ORMGenerationConnection.id == connection_id,
                or_(
                    ORMGenerationConnection.last_used_at.is_(None),
                    ORMGenerationConnection.last_used_at < unless_used_since,
                ),
            )
            .values(last_used_at=func.clock_timestamp())
            .execution_options(synchronize_session=False)
        )

    async def touch_conversation(self, *, owner_user_id: str, conversation_id: str, title: str | None = None) -> bool:
        # Holding the row keeps two first writes from both naming the conversation.
        conversation = await self._conversation(
            owner_user_id=owner_user_id, conversation_id=conversation_id, for_update=True
        )
        if conversation is None:
            return False
        changes: dict[str, Any] = {"updated_at": func.clock_timestamp()}
        if title and not conversation.title:
            changes["title"] = title
        await self._s.execute(
            update(ORMGenerationConversation)
            .where(ORMGenerationConversation.id == conversation.id)
            .values(**changes)
            .execution_options(synchronize_session=False)
        )
        return True

    async def count_conversation_drafts(self, *, owner_user_id: str, conversation_id: str) -> int:
        counted = await self._s.execute(
            select(func.count())
            .select_from(ORMGenerationDraft)
            .where(
                ORMGenerationDraft.conversation_id == conversation_id,
                ORMGenerationDraft.owner_user_id == owner_user_id,
            )
        )
        return int(counted.scalar_one())

    @staticmethod
    def _in_connector_conversation(owner_user_id: str, connection_id: str | None) -> list[ColumnElement[bool]]:
        """The conditions that keep a joined draft to the owner's connector conversations, or one connection's."""

        conditions: list[ColumnElement[bool]] = [
            ORMGenerationConversation.owner_user_id == owner_user_id,
            ORMGenerationDraft.owner_user_id == owner_user_id,
            ORMGenerationConversation.scope["kind"].as_string() == GENERATION_SCOPE_CONNECTOR,
        ]
        if connection_id is not None:
            conditions.append(ORMGenerationConversation.scope["connection_id"].as_string() == connection_id)
        return conditions

    async def count_unsaved_connector_drafts(self, *, owner_user_id: str, connection_id: str) -> int:
        counted = await self._s.execute(
            select(func.count())
            .select_from(ORMGenerationDraft)
            .join(ORMGenerationConversation, ORMGenerationConversation.id == ORMGenerationDraft.conversation_id)
            .where(
                *self._in_connector_conversation(owner_user_id, connection_id),
                ORMGenerationDraft.saved_item_id.is_(None),
            )
        )
        return int(counted.scalar_one())

    async def list_connector_draft_outlines(
        self, *, owner_user_id: str, connection_id: str
    ) -> list[GenerationDraftOutline]:
        # Plain columns and one key of the project: a listing never loads a clip. The report is read only
        # for a draft left with warnings, whose listing has to tell what warned.
        rows = await self._s.execute(
            select(
                ORMGenerationDraft.id,
                ORMGenerationDraft.conversation_id,
                ORMGenerationConversation.title,
                ORMGenerationDraft.intent,
                ORMGenerationDraft.status,
                ORMGenerationDraft.version,
                ORMGenerationDraft.project["name"].as_string().label("name"),
                ORMGenerationDraft.saved_item_id,
                case((ORMGenerationDraft.status == "warnings", ORMGenerationDraft.check_report), else_=None).label(
                    "check_report"
                ),
            )
            .join(ORMGenerationConversation, ORMGenerationConversation.id == ORMGenerationDraft.conversation_id)
            .where(*self._in_connector_conversation(owner_user_id, connection_id))
            .order_by(
                ORMGenerationConversation.updated_at.desc(),
                ORMGenerationConversation.id,
                ORMGenerationDraft.position,
                ORMGenerationDraft.id,
            )
        )
        return [
            GenerationDraftOutline(
                id=str(row.id),
                conversation_id=str(row.conversation_id),
                conversation_title=str(row.title),
                # The table's CHECK constraints admit no other intent or status.
                intent=type_cast(GenerationIntent, row.intent),
                status=type_cast(GenerationDraftStatus, row.status),
                version=int(row.version),
                name=row.name if isinstance(row.name, str) else None,
                saved=row.saved_item_id is not None,
                check_report=row.check_report if isinstance(row.check_report, Mapping) else None,
            )
            for row in rows
        ]

    async def list_connector_drafts_awaiting_checks(self, *, owner_user_id: str, limit: int) -> list[GenerationDraft]:
        statement = (
            select(ORMGenerationDraft)
            .join(ORMGenerationConversation, ORMGenerationConversation.id == ORMGenerationDraft.conversation_id)
            .where(
                *self._in_connector_conversation(owner_user_id, None),
                ORMGenerationDraft.project.is_not(None),
                ORMGenerationDraft.status == "checking",
                or_(
                    ORMGenerationDraft.checked_version.is_(None),
                    ORMGenerationDraft.checked_version != ORMGenerationDraft.version,
                ),
            )
            # The newest first: a client is usually waiting on the draft it just wrote, and a draft whose
            # check failed cannot hold back the ones written after it. As many such drafts as the limit do
            # hold back older ones, until the page is reloaded or the person tries their checks again.
            .order_by(ORMGenerationDraft.updated_at.desc(), ORMGenerationDraft.id)
            .limit(limit)
            .execution_options(populate_existing=True)
        )
        return [generation_draft_orm_to_domain(orm) for orm in (await self._s.execute(statement)).scalars()]


__all__ = ["SQLAlchemyGenerationRepository"]
