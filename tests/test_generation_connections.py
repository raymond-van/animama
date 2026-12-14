"""Paired connections and what they may reach: tokens, revoking, and a connection's own drafts (spec #942, R9.3)."""

from __future__ import annotations

import hashlib
from collections.abc import AsyncIterator
from datetime import UTC, datetime, timedelta
from typing import Any
from uuid import uuid4

import pytest
import pytest_asyncio
from sqlalchemy import delete, select
from sqlalchemy.ext.asyncio import AsyncSession

from animama.adapters.repositories.sqlalchemy.generation_repo import SQLAlchemyGenerationRepository
from animama.adapters.repositories.sqlalchemy.uow import SQLAlchemyUnitOfWork
from animama.app.generation import connector
from animama.app.generation.connections import (
    MAX_CONNECTION_NAME_LENGTH,
    MAX_CONNECTIONS,
    TOKEN_PREFIX,
    ConnectionService,
    GenerationConnectionLimitError,
    GenerationConnectionNameError,
    GenerationConversationFullError,
    GenerationUnsavedDraftLimitError,
)
from animama.app.generation.connector_work import MAX_CALLS_PER_MINUTE
from animama.app.generation.service import GenerationService
from animama.domain.generation import (
    GenerationConnection,
    GenerationConversation,
    GenerationNotFoundError,
    connector_generation_scope,
)
from animama.local.http.config import CONNECTOR_BODY_LIMIT
from animama.orm.generation import ORMGenerationConnection, ORMGenerationConversation


def _project(name: str) -> dict[str, Any]:
    return {
        "schema": "animamaActionProject/1.0",
        "intent": "gesture",
        "name": name,
        "sequence": {"format": "animaPoseClip/2.0", "beats": [{"duration": 0.4}]},
        "dependencies": [],
    }


def _services(session: AsyncSession) -> tuple[ConnectionService, GenerationService]:
    repository, uow = SQLAlchemyGenerationRepository(session), SQLAlchemyUnitOfWork(session)
    return ConnectionService(repository, uow), GenerationService(repository, uow)


def _owner() -> str:
    return f"owner-{uuid4().hex}"


async def _conversation(session: AsyncSession, owner: str, connection: GenerationConnection) -> GenerationConversation:
    """An empty conversation of the connection, put into storage directly.

    The service starts one only together with its first draft; these tests
    also need drafts in states a client's call never leaves behind.
    """

    conversation = await SQLAlchemyGenerationRepository(session).add_conversation(
        conversation_id=str(uuid4()),
        owner_user_id=owner,
        scope=connector_generation_scope(connection.id, connection.name),
    )
    await session.commit()
    return conversation


@pytest_asyncio.fixture(autouse=True)
async def _clean_tables(async_session: AsyncSession) -> AsyncIterator[None]:
    yield
    await async_session.rollback()
    await async_session.execute(delete(ORMGenerationConversation))
    await async_session.execute(delete(ORMGenerationConnection))
    await async_session.commit()


def test_the_limits_are_the_ones_decided() -> None:
    """Decision D30, as the API page states it. A changed limit is a decision, not a refactoring."""

    assert MAX_CONNECTIONS == 5
    assert (connector.MAX_CONVERSATION_DRAFTS, connector.MAX_UNSAVED_DRAFTS) == (10, 50)
    assert MAX_CALLS_PER_MINUTE == 120
    assert (connector.CHECK_WAIT_SECONDS, connector.FRAMES_WAIT_SECONDS) == (20.0, 20.0)
    assert CONNECTOR_BODY_LIMIT == 4 * 1024 * 1024


# ----------------------------------------------------------------- pairing


async def test_a_new_connection_has_a_token_that_is_stored_only_as_its_hash(async_session: AsyncSession) -> None:
    connections, _ = _services(async_session)
    owner = _owner()

    connection, token = await connections.create(owner, "  Claude   Code\n")

    assert connection.name == "Claude Code"
    assert connection.last_used_at is None
    assert token.startswith(TOKEN_PREFIX) and len(token) >= 43
    row = (await async_session.execute(select(ORMGenerationConnection))).scalar_one()
    assert row.token_hash == hashlib.sha256(token.encode()).hexdigest()
    assert token not in (row.id, row.name, row.token_hash)
    assert [item.id for item in await connections.list_connections(owner)] == [connection.id]
    assert await connections.connection_for_token(token) == connection.id


async def test_tokens_differ_and_only_the_exact_token_is_known(async_session: AsyncSession) -> None:
    connections, _ = _services(async_session)
    owner = _owner()

    first, first_token = await connections.create(owner, "One")
    second, second_token = await connections.create(owner, "Two")

    assert first_token != second_token
    assert await connections.connection_for_token(first_token) == first.id
    assert await connections.connection_for_token(second_token) == second.id
    for wrong in ("", first_token[:-1], first_token + "x", first_token.upper(), hashlib.sha256(b"x").hexdigest()):
        assert await connections.connection_for_token(wrong) is None
    # The stored hash is not itself a token.
    row = (await async_session.execute(select(ORMGenerationConnection).limit(1))).scalar_one()
    assert await connections.connection_for_token(row.token_hash) is None


async def test_revoking_ends_the_token_and_keeps_the_drafts(async_session: AsyncSession) -> None:
    connections, drafts = _services(async_session)
    owner = _owner()
    connection, token = await connections.create(owner, "Claude Code")
    conversation = await _conversation(async_session, owner, connection)
    draft = await drafts.create_draft(owner, conversation.id, "gesture")
    await drafts.store_project(owner, draft.id, _project("Wave"), "checking")

    await connections.revoke(owner, connection.id)

    assert await connections.connection_for_token(token) is None
    assert await connections.list_connections(owner) == []
    kept = await drafts.get_conversation(owner, conversation.id)
    assert [item.id for item in kept.drafts] == [draft.id]
    assert kept.conversation.scope["connection_name"] == "Claude Code"
    with pytest.raises(GenerationNotFoundError):
        await connections.revoke(owner, connection.id)


async def test_another_owners_connection_reads_as_missing(async_session: AsyncSession) -> None:
    connections, _ = _services(async_session)
    owner, other = _owner(), _owner()
    connection, _ = await connections.create(owner, "Claude Code")

    assert await connections.list_connections(other) == []
    with pytest.raises(GenerationNotFoundError):
        await connections.get(other, connection.id)
    with pytest.raises(GenerationNotFoundError):
        await connections.revoke(other, connection.id)
    assert [item.id for item in await connections.list_connections(owner)] == [connection.id]


async def test_an_owner_has_at_most_five_connections(async_session: AsyncSession) -> None:
    connections, _ = _services(async_session)
    owner = _owner()
    made = [await connections.create(owner, f"Client {number}") for number in range(MAX_CONNECTIONS)]

    with pytest.raises(GenerationConnectionLimitError):
        await connections.create(owner, "One too many")

    await connections.revoke(owner, made[0][0].id)
    await connections.create(owner, "Fits again")


@pytest.mark.parametrize("name", ["", "   ", "\n\t", "x" * (MAX_CONNECTION_NAME_LENGTH + 1), "bad\x00name"])
async def test_a_connection_needs_a_short_name(async_session: AsyncSession, name: str) -> None:
    connections, _ = _services(async_session)
    with pytest.raises(GenerationConnectionNameError):
        await connections.create(_owner(), name)


async def test_use_is_recorded_at_most_once_a_minute(async_session: AsyncSession) -> None:
    connections, _ = _services(async_session)
    owner = _owner()
    connection, _ = await connections.create(owner, "Claude Code")

    await connections.record_use(connection.id)
    first = (await connections.get(owner, connection.id)).last_used_at
    assert first is not None
    await connections.record_use(connection.id)
    assert (await connections.get(owner, connection.id)).last_used_at == first

    # A use more than a minute after the last one is recorded again.
    await connections.record_use(connection.id, now=datetime.now(UTC) + timedelta(minutes=2))
    later = (await connections.get(owner, connection.id)).last_used_at
    assert later is not None and later >= first


# --------------------------------------------- a connection's conversations and drafts


async def test_a_connection_reaches_only_its_own_conversations_and_drafts(async_session: AsyncSession) -> None:
    connections, drafts = _services(async_session)
    owner = _owner()
    mine, _ = await connections.create(owner, "Claude Code")
    other, _ = await connections.create(owner, "Another client")
    conversation = await _conversation(async_session, owner, mine)
    draft = await drafts.create_draft(owner, conversation.id, "gesture")
    await drafts.store_project(owner, draft.id, _project("Wave"), "checking")
    page = await drafts.create_conversation(owner, {"kind": "page"})
    page_draft = await drafts.create_draft(owner, page.id, "gesture")
    theirs = await _conversation(async_session, owner, other)
    their_draft = await drafts.create_draft(owner, theirs.id, "gesture")

    assert conversation.scope == {"kind": "connector", "connection_id": mine.id, "connection_name": "Claude Code"}
    assert (await connections.conversation(owner, mine.id, conversation.id)).id == conversation.id
    assert (await connections.draft(owner, mine.id, draft.id)).id == draft.id
    for conversation_id in (page.id, theirs.id, "missing"):
        with pytest.raises(GenerationNotFoundError):
            await connections.conversation(owner, mine.id, conversation_id)
    for draft_id in (page_draft.id, their_draft.id, "missing"):
        with pytest.raises(GenerationNotFoundError):
            await connections.draft(owner, mine.id, draft_id)
    # Another owner's connection id opens nothing either.
    with pytest.raises(GenerationNotFoundError):
        await connections.draft(_owner(), mine.id, draft.id)


async def test_a_new_draft_is_stored_whole_or_not_at_all(async_session: AsyncSession) -> None:
    connections, drafts = _services(async_session)
    owner = _owner()
    mine, _ = await connections.create(owner, "Claude Code")
    other, _ = await connections.create(owner, "Another client")
    limits = {"conversation_limit": 2, "unsaved_limit": 3}

    first = await connections.add_draft(owner, mine.id, "gesture", _project("Shy Wave"), conversation_id=None, **limits)
    second = await connections.add_draft(
        owner, mine.id, "gesture", _project("Big Wave"), conversation_id=first.conversation_id, **limits
    )

    # A draft arrives with its first version, waiting for the page, in a conversation named after the first one.
    assert (first.status, first.project and first.project["name"]) == ("checking", "Shy Wave")
    assert second.conversation_id == first.conversation_id and second.version == first.version
    kept = await drafts.get_conversation(owner, first.conversation_id)
    assert kept.conversation.title == "Shy Wave"
    assert kept.conversation.scope == {"kind": "connector", "connection_id": mine.id, "connection_name": "Claude Code"}
    assert [draft.id for draft in kept.drafts] == [first.id, second.id]

    with pytest.raises(GenerationConversationFullError):
        await connections.add_draft(
            owner, mine.id, "gesture", _project("Third"), conversation_id=first.conversation_id, **limits
        )
    # Another connection's conversation, and a conversation of the page, read as missing.
    page = await drafts.create_conversation(owner, {"kind": "page"})
    for conversation_id in (first.conversation_id, page.id):
        with pytest.raises(GenerationNotFoundError):
            await connections.add_draft(
                owner, other.id, "gesture", _project("Theirs"), conversation_id=conversation_id, **limits
            )
    await connections.add_draft(owner, mine.id, "gesture", _project("Third"), conversation_id=None, **limits)
    with pytest.raises(GenerationUnsavedDraftLimitError):
        await connections.add_draft(owner, mine.id, "gesture", _project("Fourth"), conversation_id=None, **limits)
    await connections.revoke(owner, other.id)
    with pytest.raises(GenerationNotFoundError):
        await connections.add_draft(owner, other.id, "gesture", _project("Late"), conversation_id=None, **limits)
    # Every refusal stored nothing: no draft and no conversation started for one.
    assert len(await connections.outline(owner, mine.id)) == 3
    listed = [conversation.id for conversation in await drafts.list_conversations(owner)]
    assert len(listed) == 3 and page.id in listed


async def test_an_outline_lists_a_connections_drafts_without_their_projects(async_session: AsyncSession) -> None:
    connections, drafts = _services(async_session)
    owner = _owner()
    connection, _ = await connections.create(owner, "Claude Code")
    conversation = await _conversation(async_session, owner, connection)
    first = await drafts.create_draft(owner, conversation.id, "gesture")
    await drafts.store_project(owner, first.id, _project("Shy Wave"), "checking")
    await connections.wrote(owner, conversation.id, title="Shy Wave")
    second = await drafts.create_draft(owner, conversation.id, "reaction")
    await drafts.store_project(owner, second.id, {**_project("Big Laugh"), "intent": "reaction"}, "checking")
    await drafts.mark_saved(owner, second.id, "library-item")
    # A later write does not rename the conversation.
    await connections.wrote(owner, conversation.id, title="Big Laugh")
    page = await drafts.create_conversation(owner, {"kind": "page"})
    await drafts.create_draft(owner, page.id, "gesture")

    outline = await connections.outline(owner, connection.id)

    assert [(item.id, item.name, item.intent, item.status, item.version, item.saved) for item in outline] == [
        (first.id, "Shy Wave", "gesture", "checking", 2, False),
        (second.id, "Big Laugh", "reaction", "checking", 2, True),
    ]
    assert {item.conversation_title for item in outline} == {"Shy Wave"}
    assert await connections.unsaved_draft_count(owner, connection.id) == 1
    assert await connections.conversation_draft_count(owner, conversation.id) == 2


async def test_drafts_awaiting_checks_are_the_unchecked_connector_drafts_newest_first(
    async_session: AsyncSession,
) -> None:
    connections, drafts = _services(async_session)
    owner = _owner()
    connection, _ = await connections.create(owner, "Claude Code")
    conversation = await _conversation(async_session, owner, connection)
    waiting = []
    for name in ("One", "Two", "Three"):
        draft = await drafts.create_draft(owner, conversation.id, "gesture")
        waiting.append(await drafts.store_project(owner, draft.id, _project(name), "checking"))
    checked = await drafts.create_draft(owner, conversation.id, "gesture")
    checked = await drafts.store_project(owner, checked.id, _project("Checked"), "checking")
    await drafts.record_check_report(owner, checked.id, checked.version, {"loadable": True, "findings": []})
    empty = await drafts.create_draft(owner, conversation.id, "gesture")
    page = await drafts.create_conversation(owner, {"kind": "page"})
    in_app = await drafts.create_draft(owner, page.id, "gesture")
    await drafts.store_project(owner, in_app.id, _project("In app"), "checking")

    found = await connections.drafts_awaiting_checks(owner, limit=10)

    newest_first = [draft.id for draft in reversed(waiting)]
    assert [draft.id for draft in found] == newest_first
    assert empty.id not in {draft.id for draft in found}
    # A draft whose check keeps failing sinks: the ones written after it are always handed over first.
    assert [draft.id for draft in await connections.drafts_awaiting_checks(owner, limit=2)] == newest_first[:2]
    assert await connections.drafts_awaiting_checks(_owner(), limit=10) == []
    # A revision of a checked draft waits again.
    revised = await drafts.store_revision(owner, checked.id, _project("Checked again"))
    assert revised.id in {draft.id for draft in await connections.drafts_awaiting_checks(owner, limit=10)}
