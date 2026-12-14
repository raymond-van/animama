"""The connector's tools and the MCP messages that carry them (spec #942, R9.1 and R9.3).

The tools run on real storage with a stand-in for the Generate page, which
stores a check report and hands over review sheets as the page would. No test
here builds a model client: the connector has none to build (threat T3).
"""

from __future__ import annotations

import asyncio
import base64
import copy
import json
import sys
from collections.abc import AsyncIterator, Awaitable, Callable, Mapping
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any
from uuid import uuid4

import pytest
import pytest_asyncio
from sqlalchemy import delete, select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from animama.adapters.repositories.sqlalchemy.generation_repo import SQLAlchemyGenerationRepository
from animama.adapters.repositories.sqlalchemy.uow import SQLAlchemyUnitOfWork
from animama.app.generation import connector, connector_protocol as protocol
from animama.app.generation.connections import ConnectionService
from animama.app.generation.connector import ConnectorStorage, ConnectorTools, ToolResult
from animama.app.generation.connector_work import MAX_CALLS_PER_MINUTE, ConnectorWork
from animama.app.generation.review_frames import ReviewFrameStore, ReviewSheet
from animama.app.generation.service import CheckReportSignal, GenerationService
from animama.orm.generation import ORMGenerationConnection, ORMGenerationConversation, ORMGenerationDraft
from animama.resources.authoring_guidance import GESTURE_GUIDANCE_FILES, REACTION_GUIDANCE_FILES, authoring_guidance

REPOSITORY = Path(__file__).parents[1]
VALID_CLIP: dict[str, Any] = json.loads(
    (
        REPOSITORY / "src/frontend/web/src/lib/avatar/poses/animaPoseClip/fixtures/compatibility-valid-v2.json"
    ).read_text()
)
REACTION_CLIP: dict[str, Any] = {
    "schema": "animaPoseClip/2.0",
    "id": "soft-joy",
    "name": "Soft Joy",
    "duration": 1.2,
    "beats": [
        {"id": "start", "label": "Start", "time": 0},
        {"id": "peak", "label": "Peak", "time": 0.4},
        {"id": "end", "label": "End", "time": 1.1},
    ],
    "expressions": {"happy": [{"beat": "start", "v": 0}, {"beat": "peak", "v": 0.6}, {"beat": "end", "v": 0}]},
}
GESTURE = {
    "kind": "gesture",
    "clip": VALID_CLIP,
    "name": "Shy Wave",
    "ai_description": "Use for a bashful hello. A small wave with a small smile.",
    "selector_id": "shy_wave",
}
REACTION = {"kind": "reaction", "clip": REACTION_CLIP, "name": "Soft Joy", "emotion": "joy", "intensity": 2}
PASSED = {"loadable": True, "issues": [], "findings": []}
FAILED = {
    "loadable": True,
    "issues": [],
    "findings": [
        {
            "category": "intersection",
            "severity": "fail",
            "avatar": "Annie",
            "subject": "rightHand",
            "from": 0.4,
            "to": 0.6,
            "value": 3,
            "limit": 1.5,
            "unit": "cm",
            "detail": "the hand passes through the head",
        },
        {
            "category": "smoothness",
            "severity": "warn",
            "avatar": "Andrew",
            "subject": "rightLowerArm",
            "from": 0.2,
            "to": 0.2,
            "value": 900,
            "limit": 720,
            "unit": "°/s",
            "detail": "the forearm snaps",
        },
    ],
    "expression_names": {"missing": ["OWNER_AVATAR_SECRET_SHAPE"], "avatar_only": ["OWNER_ONLY_SHAPE"]},
}
SHEET = ReviewSheet(media_type="image/jpeg", content=b"\xff\xd8sheet-bytes", width=944, height=2008)


class _Library:
    """The owner's Library as a tool may ask of it: one Selector ID in use, and one example."""

    def selector_in_use(self, selector_id: str) -> bool:
        return selector_id == "taken_id"

    def example(self, name: str) -> Mapping[str, Any] | None:
        return {**VALID_CLIP, "events": [{"type": "avatarEffect"}]} if name == "wave-hello" else None


class _Client:
    """One paired connection calling the tools, with the shared state a page would also touch."""

    def __init__(self, factory: async_sessionmaker[AsyncSession], owner: str, shared: _Shared) -> None:
        self.factory, self.owner, self.shared = factory, owner, shared
        self.connection_id = ""
        self.stopping = False
        # Awaited when a tool reads the Library, which is between a tool's first read and what it stores.
        self.in_library: Callable[[], Awaitable[None]] | None = None

    @asynccontextmanager
    async def storage(self) -> AsyncIterator[ConnectorStorage]:
        async with self.factory() as session:
            repository, uow = SQLAlchemyGenerationRepository(session), SQLAlchemyUnitOfWork(session)
            yield ConnectorStorage(
                drafts=GenerationService(repository, uow, check_reports=self.shared.check_reports),
                connections=ConnectionService(repository, uow),
            )

    async def pair(self, name: str = "Claude Code") -> _Client:
        async with self.storage() as storage:
            self.connection_id = (await storage.connections.create(self.owner, name))[0].id
        return self

    def tools(self) -> ConnectorTools:
        async def library(intent: str, saved_item_id: str | None) -> _Library:
            if self.in_library is not None:
                await self.in_library()
            return _Library()

        return ConnectorTools(
            owner_user_id=self.owner,
            connection_id=self.connection_id,
            storage=self.storage,
            library=library,
            frames=self.shared.frames,
            check_reports=self.shared.check_reports,
            work=self.shared.work,
            stopping=lambda: self.stopping,
        )

    async def call(self, tool: str, /, **arguments: Any) -> ToolResult:
        return await self.tools().call(tool, arguments)

    async def created(self, **overrides: Any) -> dict[str, Any]:
        result = await self.call("create_draft", **{**GESTURE, **overrides})
        assert not result.is_error, result.text
        made: dict[str, Any] = json.loads(result.text.splitlines()[0])
        return made


class _Shared:
    def __init__(self) -> None:
        self.frames = ReviewFrameStore()
        self.check_reports = CheckReportSignal()
        self.clock = 0.0
        self.work = ConnectorWork(clock=lambda: self.clock)


@pytest_asyncio.fixture
async def client(async_session_factory: async_sessionmaker[AsyncSession]) -> AsyncIterator[_Client]:
    paired = await _Client(async_session_factory, f"owner-{uuid4().hex}", _Shared()).pair()
    yield paired
    async with async_session_factory() as session:
        await session.execute(delete(ORMGenerationConversation))
        await session.execute(delete(ORMGenerationConnection))
        await session.commit()


@pytest.fixture(autouse=True)
def _short_waits(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(connector, "CHECK_WAIT_SECONDS", 0.3)
    monkeypatch.setattr(connector, "FRAMES_WAIT_SECONDS", 0.3)
    monkeypatch.setattr(connector, "_WAIT_SLICE_SECONDS", 0.05)


async def _page_reports(client: _Client, draft_id: str, version: int, report: Mapping[str, Any]) -> None:
    async with client.storage() as storage:
        await storage.drafts.record_check_report(client.owner, draft_id, version, report)


# ----------------------------------------------------------------- the tool list


def test_the_tool_list_is_pinned_and_takes_no_path_url_or_command() -> None:
    assert connector.TOOL_NAMES == (
        "get_authoring_guide",
        "read_example",
        "create_draft",
        "revise_draft",
        "read_draft",
        "list_drafts",
        "check_draft",
        "get_review_frames",
    )
    for tool in connector.TOOLS:
        schema = tool["inputSchema"]
        assert schema["type"] == "object" and schema["additionalProperties"] is False
        assert not {"path", "file", "url", "uri", "command", "avatar", "avatar_id", "model"} & set(schema["properties"])
        assert tool["annotations"]["destructiveHint"] is False
        assert tool["annotations"]["openWorldHint"] is False
    reading = {tool["name"] for tool in connector.TOOLS if tool["annotations"]["readOnlyHint"]}
    assert set(connector.TOOL_NAMES) - reading == {"create_draft", "revise_draft"}
    assert len(connector.INSTRUCTIONS) < 4096
    assert all(len(tool["description"]) < 4096 for tool in connector.TOOLS)


async def test_a_name_that_is_not_a_tool_is_never_run(client: _Client) -> None:
    for name in ("save_draft", "delete_draft", "restore_draft", "run_command", "read_file", "__class__"):
        with pytest.raises(KeyError):
            await client.call(name)


def test_no_connector_module_can_reach_a_model_client() -> None:
    """The connector starts no model request: its modules import no model client beyond a tool call's shape (T3)."""

    for module in (
        connector,
        protocol,
        sys.modules[ConnectorWork.__module__],
        sys.modules[ConnectionService.__module__],
    ):
        source = Path(module.__file__ or "").read_text(encoding="utf-8")
        assert "ModelClientRequest" not in source
        assert "model_client_registry" not in source
        assert ".stream(" not in source


# ------------------------------------------------------------------ the guide


@pytest.mark.parametrize(
    ("kind", "files"), [("gesture", GESTURE_GUIDANCE_FILES), ("reaction", REACTION_GUIDANCE_FILES)]
)
async def test_the_guide_hands_out_every_packaged_file_once_in_parts_a_client_shows_whole(
    client: _Client, kind: str, files: tuple[str, ...]
) -> None:
    overview = await client.call("get_authoring_guide", kind=kind)
    assert not overview.is_error
    assert overview.text.startswith("You are authoring content for Animama")
    parts = [part for part in connector.GUIDE_PARTS if f"`{part}`" in overview.text or part == "overview"]
    texts = {part: (await client.call("get_authoring_guide", kind=kind, part=part)).text for part in parts}
    for name in files:
        assert sum(authoring_guidance(name) in text for text in texts.values()) == 1, name
    # Claude Code saves a text result of over 50,000 characters to a file instead of showing it.
    assert all(len(text) < 40_000 for text in texts.values())


async def test_the_guide_refuses_a_kind_or_part_it_does_not_have(client: _Client) -> None:
    assert (await client.call("get_authoring_guide", kind="effect")).is_error
    assert (await client.call("get_authoring_guide", kind="gesture", part="../checks.md")).is_error
    assert (await client.call("get_authoring_guide", kind="reaction", part="movement")).is_error


async def test_an_example_is_a_named_included_clip_without_its_events(client: _Client) -> None:
    example = await client.call("read_example", kind="gesture", name="wave-hello")
    assert not example.is_error
    assert json.loads(example.text) == VALID_CLIP
    for name in ("../../secrets", "joy-1", "a-library-gesture"):
        assert (await client.call("read_example", kind="gesture", name=name)).is_error
    # A named example that could not be read is a refused call, not a broken one.
    assert (await client.call("read_example", kind="gesture", name="mild-laugh")).is_error


# ------------------------------------------------------------------- writing


async def test_a_valid_draft_is_stored_waiting_for_its_checks_in_a_conversation_of_its_own(client: _Client) -> None:
    made = await client.created()

    async with client.storage() as storage:
        draft = await storage.drafts.get_draft(client.owner, made["draft_id"])
        conversation = (await storage.drafts.get_conversation(client.owner, made["conversation_id"])).conversation
    assert (draft.status, draft.version, draft.intent) == ("checking", made["version"], "gesture")
    assert draft.project is not None and draft.project["name"] == "Shy Wave"
    assert draft.project["dependencies"] == []
    assert conversation.scope == {
        "kind": "connector",
        "connection_id": client.connection_id,
        "connection_name": "Claude Code",
    }
    assert conversation.title == "Shy Wave"
    assert client.shared.work.conversations_changed_since(0) == [made["conversation_id"]]


async def test_a_reaction_and_a_second_draft_join_the_conversation_named(client: _Client) -> None:
    first = await client.created()
    second = await client.created(
        **REACTION, conversation_id=first["conversation_id"], ai_description=None, selector_id=None
    )

    assert second["conversation_id"] == first["conversation_id"]
    listed = json.loads((await client.call("list_drafts")).text)
    assert [(item["name"], item["kind"], item["status"], item["saved"]) for item in listed] == [
        ("Shy Wave", "gesture", "checking", False),
        ("Soft Joy", "reaction", "checking", False),
    ]


@pytest.mark.parametrize(
    "overrides",
    [
        {"clip": {"schema": "animaPoseClip/2.0"}},
        {"clip": "not a clip"},
        {"clip": {**VALID_CLIP, "events": [{"type": "sfx", "at": 0, "soundId": "x"}]}},
        {"name": "../../etc/passwd"},
        {"selector_id": "taken_id"},
        {"selector_id": None},
        {"kind": "effect"},
        {"conversation_id": "someone-elses"},
        {"conversation_id": 7},
    ],
)
async def test_a_draft_that_does_not_validate_stores_nothing(client: _Client, overrides: dict[str, Any]) -> None:
    result = await client.call("create_draft", **{**GESTURE, **overrides})

    assert result.is_error
    assert (await client.call("list_drafts")).text == "You have made no drafts through this connection yet."
    assert client.shared.work.revision == 0


async def test_a_revision_keeps_the_version_before_it_and_waits_for_checks_again(client: _Client) -> None:
    made = await client.created()
    await _page_reports(client, made["draft_id"], made["version"], PASSED)

    edited = await client.call(
        "revise_draft",
        draft_id=made["draft_id"],
        operations=[{"op": "set", "path": "/name", "value": "Shy Little Wave"}],
        name="Shy Little Wave",
    )

    assert not edited.is_error, edited.text
    async with client.storage() as storage:
        draft = await storage.drafts.get_draft(client.owner, made["draft_id"])
    assert (draft.version, draft.status) == (made["version"] + 1, "checking")
    assert draft.project is not None and draft.project["name"] == "Shy Little Wave"
    assert draft.previous_project is not None and draft.previous_project["name"] == "Shy Wave"
    # A whole clip replaces it too; operations and a clip together are refused, as is a revision that breaks it.
    replaced = await client.call("revise_draft", draft_id=made["draft_id"], clip=VALID_CLIP, name="Shy Wave")
    assert not replaced.is_error, replaced.text
    for bad in (
        {"operations": [{"op": "remove", "path": "/beats"}]},
        {"operations": [{"op": "set", "path": "/name", "value": "x"}], "clip": VALID_CLIP},
        {},
    ):
        assert (await client.call("revise_draft", draft_id=made["draft_id"], **bad)).is_error
    async with client.storage() as storage:
        assert (await storage.drafts.get_draft(client.owner, made["draft_id"])).version == made["version"] + 2


async def test_a_draft_reads_back_as_its_clip_and_details_only(client: _Client) -> None:
    made = await client.created()

    read = json.loads((await client.call("read_draft", draft_id=made["draft_id"])).text)

    assert read["clip"]["schema"] == "animaPoseClip/2.0"
    assert read["details"] == {
        "name": "Shy Wave",
        "ai_description": GESTURE["ai_description"],
        "selector_id": "shy_wave",
    }
    assert set(read) == {"draft_id", "conversation_id", "kind", "version", "status", "saved", "clip", "details"}


async def test_a_connection_reaches_no_draft_but_its_own(
    client: _Client, async_session_factory: async_sessionmaker[AsyncSession]
) -> None:
    made = await client.created()
    other = await _Client(async_session_factory, client.owner, client.shared).pair("Another client")
    async with client.storage() as storage:
        page = await storage.drafts.create_conversation(client.owner, {"kind": "page"})
        in_app = await storage.drafts.create_draft(client.owner, page.id, "gesture")
        await storage.drafts.store_project(client.owner, in_app.id, copy.deepcopy(dict(GESTURE)), "checking")

    for draft_id in (made["draft_id"], in_app.id):
        for tool in ("read_draft", "check_draft", "get_review_frames"):
            result = await other.call(tool, draft_id=draft_id)
            assert result.is_error and "no such draft" in result.text, (tool, result.text)
        assert (await other.call("revise_draft", draft_id=draft_id, name="Mine now")).is_error
    assert (await other.call("create_draft", **{**GESTURE, "conversation_id": made["conversation_id"]})).is_error
    assert (await other.call("create_draft", **{**GESTURE, "conversation_id": page.id})).is_error
    assert (await client.call("read_draft", draft_id=in_app.id)).is_error
    assert (await other.call("list_drafts")).text == "You have made no drafts through this connection yet."


async def test_a_revoked_connection_writes_nothing_more(client: _Client) -> None:
    made = await client.created()
    await _page_reports(client, made["draft_id"], made["version"], PASSED)
    async with client.storage() as storage:
        await storage.connections.revoke(client.owner, client.connection_id)

    assert (await client.call("create_draft", **GESTURE)).is_error
    # Nor does a call admitted just before the revocation read, revise, check or draw what it made.
    assert (await client.call("revise_draft", draft_id=made["draft_id"], name="Still mine")).is_error
    for tool in ("read_draft", "check_draft", "get_review_frames"):
        assert (await client.call(tool, draft_id=made["draft_id"])).is_error, tool
    assert (await client.call("list_drafts")).is_error
    # The draft it made stays, for the person.
    async with client.storage() as storage:
        assert (await storage.drafts.get_draft(client.owner, made["draft_id"])).project is not None


async def test_a_conversation_holds_ten_drafts_and_a_connection_fifty_unsaved(
    client: _Client, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(connector, "MAX_CONVERSATION_DRAFTS", 2)
    monkeypatch.setattr(connector, "MAX_UNSAVED_DRAFTS", 3)
    first = await client.created()
    await client.created(conversation_id=first["conversation_id"])

    full = await client.call("create_draft", **{**GESTURE, "conversation_id": first["conversation_id"]})
    assert full.is_error and "already holds 2 drafts" in full.text

    third = await client.created()
    too_many = await client.call("create_draft", **GESTURE)
    assert too_many.is_error and "has not saved" in too_many.text
    # A saved draft no longer counts, and the drafts made so far all stay.
    async with client.storage() as storage:
        await storage.drafts.mark_saved(client.owner, third["draft_id"], "library-item")
    await client.created()
    assert len(json.loads((await client.call("list_drafts")).text)) == 4


async def test_a_revision_for_a_connection_revoked_meanwhile_is_not_stored(client: _Client) -> None:
    made = await client.created()

    async def revoke() -> None:
        async with client.storage() as storage:
            await storage.connections.revoke(client.owner, client.connection_id)

    # The revocation lands after the call has read its draft and before it stores the revision.
    client.in_library = revoke
    result = await client.call("revise_draft", draft_id=made["draft_id"], name="Too late")

    assert result.is_error and "no such draft" in result.text
    async with client.storage() as storage:
        kept = await storage.drafts.get_draft(client.owner, made["draft_id"])
    assert kept.version == made["version"] and kept.project is not None and kept.project["name"] == "Shy Wave"


async def test_a_new_draft_is_never_stored_without_its_clip(
    client: _Client, async_session_factory: async_sessionmaker[AsyncSession], monkeypatch: pytest.MonkeyPatch
) -> None:
    """A read of the conversation deletes a draft without a project that no run is writing.

    A connector conversation never has a run, so a draft committed before
    its project could be deleted by the page's next read of the conversation
    (review finding P8-R1-FA4). Every commit of a creation is looked at from
    another session.
    """

    without_a_project: list[int] = []
    commit = SQLAlchemyUnitOfWork.commit

    async def watched(self: SQLAlchemyUnitOfWork) -> None:
        await commit(self)
        async with async_session_factory() as other:
            drafts = await other.execute(
                select(ORMGenerationDraft).where(ORMGenerationDraft.owner_user_id == client.owner)
            )
            without_a_project.append(sum(1 for draft in drafts.scalars() if draft.project is None))

    monkeypatch.setattr(SQLAlchemyUnitOfWork, "commit", watched)

    first = await client.created()
    await client.created(conversation_id=first["conversation_id"])

    assert without_a_project and set(without_a_project) == {0}


async def test_calls_made_at_once_cannot_pass_a_limit_together(
    client: _Client, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Threat T15: the limits hold for calls that overlap, not only for calls made one after another."""

    monkeypatch.setattr(connector, "MAX_UNSAVED_DRAFTS", 3)
    results = await asyncio.gather(*(client.call("create_draft", **GESTURE) for _ in range(8)))

    assert sum(1 for result in results if not result.is_error) == 3
    assert len(json.loads((await client.call("list_drafts")).text)) == 3

    monkeypatch.setattr(connector, "MAX_UNSAVED_DRAFTS", 50)
    monkeypatch.setattr(connector, "MAX_CONVERSATION_DRAFTS", 2)
    conversation_id = json.loads((await client.call("list_drafts")).text)[0]["conversation_id"]
    more = await asyncio.gather(
        *(client.call("create_draft", **{**GESTURE, "conversation_id": conversation_id}) for _ in range(6))
    )
    assert sum(1 for result in more if not result.is_error) == 1


# ---------------------------------------------------------------- the page's part


async def test_without_a_page_the_check_and_frame_tools_say_so_at_once(client: _Client) -> None:
    made = await client.created()

    check = await asyncio.wait_for(client.call("check_draft", draft_id=made["draft_id"]), timeout=0.2)

    assert not check.is_error
    assert "Generate page is not open" in check.text
    # Frames need the version checked first; then, without a page, the same answer.
    assert (await client.call("get_review_frames", draft_id=made["draft_id"])).is_error
    await _page_reports(client, made["draft_id"], made["version"], PASSED)
    frames = await asyncio.wait_for(client.call("get_review_frames", draft_id=made["draft_id"]), timeout=0.2)
    assert "Generate page is not open" in frames.text and frames.images == ()


async def test_a_report_the_page_already_sent_is_returned_without_a_page(client: _Client) -> None:
    made = await client.created()
    await _page_reports(client, made["draft_id"], made["version"], PASSED)

    check = await client.call("check_draft", draft_id=made["draft_id"])

    assert "found nothing to fix" in check.text and f"version {made['version']}" in check.text


async def test_check_draft_waits_for_the_pages_report_and_words_it_as_a_repair_pass_is_told(client: _Client) -> None:
    made = await client.created()

    async def page() -> None:
        with client.shared.work.page_waiting():
            await asyncio.sleep(0.1)
            await _page_reports(client, made["draft_id"], made["version"], FAILED)

    reporting = asyncio.create_task(page())
    await asyncio.sleep(0)
    check = await client.call("check_draft", draft_id=made["draft_id"])
    await reporting

    assert not check.is_error
    assert "FAIL intersection [Annie] rightHand at 0.40–0.60s: the hand passes through the head" in check.text
    assert "WARN smoothness [Andrew] rightLowerArm at 0.20s" in check.text
    assert "1 failure(s), 1 warning(s)" in check.text
    # Nothing of the person's own Avatar goes to the client, not even which of the draft's names it lacks.
    assert "OWNER" not in check.text and "expression" not in check.text.lower()


async def test_check_draft_gives_up_after_its_wait_and_when_the_runtime_stops(client: _Client) -> None:
    made = await client.created()

    with client.shared.work.page_waiting():
        waited = await client.call("check_draft", draft_id=made["draft_id"])
        client.stopping = True
        stopped = await client.call("check_draft", draft_id=made["draft_id"])

    assert "have not finished yet" in waited.text and not waited.is_error
    assert stopped.is_error and "stopping" in stopped.text


async def test_an_unloadable_draft_is_told_to_fix_its_problems_and_has_no_frames(client: _Client) -> None:
    made = await client.created()
    await _page_reports(
        client,
        made["draft_id"],
        made["version"],
        {"loadable": False, "issues": [{"path": "/joints/rightHand", "message": "unknown joint"}], "findings": []},
    )

    check = await client.call("check_draft", draft_id=made["draft_id"])
    frames = await client.call("get_review_frames", draft_id=made["draft_id"])

    assert "could not load this clip" in check.text
    assert "INVALID /joints/rightHand: unknown joint" in check.text
    assert frames.is_error and "cannot load" in frames.text


async def test_frames_are_asked_of_the_page_returned_as_images_and_kept_nowhere(client: _Client) -> None:
    made = await client.created()
    await _page_reports(client, made["draft_id"], made["version"], PASSED)
    work, frames = client.shared.work, client.shared.frames

    async def page() -> None:
        with work.page_waiting():
            while not work.frames_wanted():
                await asyncio.sleep(0.01)
            wanted = work.frames_wanted()[0]
            assert (wanted.draft_id, wanted.version, wanted.conversation_id) == (
                made["draft_id"],
                made["version"],
                made["conversation_id"],
            )
            assert frames.offer(wanted.draft_id, wanted.version, [SHEET, SHEET])

    drawing = asyncio.create_task(page())
    await asyncio.sleep(0)
    result = await client.call("get_review_frames", draft_id=made["draft_id"])
    await drawing

    assert not result.is_error and result.images == (SHEET, SHEET)
    assert "2 image(s), one per Included Avatar" in result.text
    assert work.frames_wanted() == [] and frames.held() == 0
    assert not frames.expects(made["draft_id"], made["version"])


async def test_frames_drawn_for_a_connection_revoked_meanwhile_are_not_handed_over(client: _Client) -> None:
    made = await client.created()
    await _page_reports(client, made["draft_id"], made["version"], PASSED)
    work, frames = client.shared.work, client.shared.frames

    async def page() -> None:
        with work.page_waiting():
            while not work.frames_wanted():
                await asyncio.sleep(0.01)
            wanted = work.frames_wanted()[0]
            # The person revokes the connection while its call waits for the sheets.
            async with client.storage() as storage:
                await storage.connections.revoke(client.owner, client.connection_id)
            assert frames.offer(wanted.draft_id, wanted.version, [SHEET, SHEET])

    drawing = asyncio.create_task(page())
    await asyncio.sleep(0)
    result = await client.call("get_review_frames", draft_id=made["draft_id"])
    await drawing

    assert result.is_error and result.images == () and "no such draft" in result.text
    assert frames.held() == 0


async def test_frames_that_never_come_end_the_wait_and_leave_nothing_wanted(client: _Client) -> None:
    made = await client.created()
    await _page_reports(client, made["draft_id"], made["version"], PASSED)

    with client.shared.work.page_waiting():
        result = await client.call("get_review_frames", draft_id=made["draft_id"])

    assert result.images == () and "were not drawn in time" in result.text
    assert client.shared.work.frames_wanted() == []
    assert not client.shared.frames.expects(made["draft_id"], made["version"])


# ------------------------------------------------------------------ the page's poll


async def test_a_page_counts_as_open_while_it_polls_and_for_a_moment_after() -> None:
    shared = _Shared()
    assert not shared.work.page_open()
    with shared.work.page_waiting():
        assert shared.work.page_open()
    shared.clock += 4
    assert shared.work.page_open()
    shared.clock += 2
    assert not shared.work.page_open()


async def test_a_change_wakes_a_waiting_poll_and_names_its_conversation() -> None:
    work = ConnectorWork()
    assert not await work.wait_for_change(0, timeout=0.01)

    waiting = asyncio.create_task(work.wait_for_change(0, timeout=5))
    await asyncio.sleep(0)
    work.changed("conversation-a")
    assert await asyncio.wait_for(waiting, timeout=1)

    work.changed("conversation-b")
    work.changed("conversation-a")
    assert work.revision == 3
    assert work.conversations_changed_since(0) == ["conversation-b", "conversation-a"]
    assert work.conversations_changed_since(2) == ["conversation-a"]
    assert await work.wait_for_change(1, timeout=5)


async def test_a_connection_is_held_to_its_calls_a_minute() -> None:
    shared = _Shared()
    assert all(shared.work.allow_call("one") for _ in range(MAX_CALLS_PER_MINUTE))
    assert not shared.work.allow_call("one")
    assert shared.work.allow_call("two")
    shared.clock += 61
    assert shared.work.allow_call("one")


# ------------------------------------------------------------------ the protocol


async def _answer(
    message: object, headers: Mapping[str, str] | None = None, calls: list[Any] | None = None
) -> protocol.Answer:
    async def call_tool(name: str, arguments: Mapping[str, Any]) -> ToolResult:
        if calls is not None:
            calls.append((name, dict(arguments)))
        return ToolResult("done", images=(SHEET,), is_error=name == "check_draft")

    return await protocol.answer(message, headers=headers or {}, server_version="1.2.3", call_tool=call_tool)


async def test_the_handshake_settles_a_revision_and_lists_the_tools() -> None:
    hello = await _answer(
        {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-06-18"}}
    )
    newer = await _answer(
        {"jsonrpc": "2.0", "id": 2, "method": "initialize", "params": {"protocolVersion": "2099-01-01"}}
    )
    ready = await _answer({"jsonrpc": "2.0", "method": "notifications/initialized"})
    ping = await _answer({"jsonrpc": "2.0", "id": "p", "method": "ping"})
    listed = await _answer({"jsonrpc": "2.0", "id": 3, "method": "tools/list"}, {"mcp-protocol-version": "2025-06-18"})

    assert hello.status == 200 and hello.body is not None
    assert hello.body["result"] == {
        "protocolVersion": "2025-06-18",
        "capabilities": {"tools": {"listChanged": False}},
        "serverInfo": {"name": "animama", "title": "Animama authoring", "version": "1.2.3"},
        "instructions": connector.INSTRUCTIONS,
    }
    assert newer.body is not None and newer.body["result"]["protocolVersion"] == "2025-11-25"
    assert (ready.status, ready.body) == (202, None)
    assert ping.body == {"jsonrpc": "2.0", "id": "p", "result": {}}
    assert listed.body is not None
    assert [tool["name"] for tool in listed.body["result"]["tools"]] == list(connector.TOOL_NAMES)
    assert "resultType" not in listed.body["result"]


async def test_a_tool_call_returns_text_and_images_and_says_when_it_failed() -> None:
    calls: list[Any] = []
    called = await _answer(
        {
            "jsonrpc": "2.0",
            "id": 7,
            "method": "tools/call",
            "params": {"name": "get_review_frames", "arguments": {"draft_id": "d"}},
        },
        calls=calls,
    )
    failed = await _answer({"jsonrpc": "2.0", "id": 8, "method": "tools/call", "params": {"name": "check_draft"}})

    assert calls == [("get_review_frames", {"draft_id": "d"})]
    assert called.body is not None and called.body["result"] == {
        "content": [
            {"type": "text", "text": "done"},
            {"type": "image", "data": base64.b64encode(SHEET.content).decode(), "mimeType": "image/jpeg"},
        ],
        "isError": False,
    }
    assert failed.body is not None and failed.body["result"]["isError"] is True


@pytest.mark.parametrize(
    "params",
    [
        {"name": "save_draft", "arguments": {}},
        {"name": "../read_draft", "arguments": {}},
        {"name": 7},
        {},
        {"name": "read_draft", "arguments": "draft"},
        {"name": "read_draft", "arguments": ["draft"]},
    ],
)
async def test_a_call_that_names_no_tool_or_no_arguments_object_runs_nothing(params: dict[str, Any]) -> None:
    calls: list[Any] = []
    refused = await _answer({"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": params}, calls=calls)

    assert calls == []
    assert refused.body is not None and refused.body["error"]["code"] == -32602


async def test_the_stateless_form_is_answered_from_the_same_path() -> None:
    meta = {"_meta": {"io.modelcontextprotocol/protocolVersion": "2026-07-28"}}
    headers = {"mcp-protocol-version": "2026-07-28", "mcp-method": "tools/call", "mcp-name": "read_draft"}

    found = await _answer({"jsonrpc": "2.0", "id": "d", "method": "server/discover", "params": meta})
    listed = await _answer({"jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": meta})
    called = await _answer(
        {"jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": {**meta, "name": "read_draft"}}, headers
    )

    assert found.body is not None
    discovered = found.body["result"]
    assert discovered["resultType"] == "complete"
    assert discovered["supportedVersions"] == ["2026-07-28", "2025-11-25", "2025-06-18", "2025-03-26"]
    assert discovered["capabilities"] == {"tools": {}}
    assert discovered["_meta"]["io.modelcontextprotocol/serverInfo"]["name"] == "animama"
    assert discovered["instructions"] == connector.INSTRUCTIONS
    assert (discovered["ttlMs"], discovered["cacheScope"]) == (300_000, "private")
    assert listed.body is not None and listed.body["result"]["resultType"] == "complete"
    assert listed.body["result"]["cacheScope"] == "private"
    assert called.body is not None and called.body["result"]["resultType"] == "complete"


@pytest.mark.parametrize(
    ("message", "headers", "status", "code"),
    [
        # A version this server does not speak, named in the body or only in the header.
        (
            {
                "id": 1,
                "method": "tools/list",
                "params": {"_meta": {"io.modelcontextprotocol/protocolVersion": "2030-01-01"}},
            },
            {},
            400,
            -32022,
        ),
        ({"id": 1, "method": "tools/list"}, {"mcp-protocol-version": "2030-01-01"}, 400, -32600),
        # The header and the body disagree.
        (
            {
                "id": 1,
                "method": "tools/list",
                "params": {"_meta": {"io.modelcontextprotocol/protocolVersion": "2026-07-28"}},
            },
            {"mcp-protocol-version": "2025-11-25"},
            400,
            -32020,
        ),
        (
            {
                "id": 1,
                "method": "tools/list",
                "params": {"_meta": {"io.modelcontextprotocol/protocolVersion": "2026-07-28"}},
            },
            {"mcp-method": "tools/call"},
            400,
            -32020,
        ),
        (
            {
                "id": 1,
                "method": "tools/call",
                "params": {"name": "read_draft", "_meta": {"io.modelcontextprotocol/protocolVersion": "2026-07-28"}},
            },
            {"mcp-name": "create_draft"},
            400,
            -32020,
        ),
        # A method that is not answered: by status in the stateless form, in the body in the handshake form.
        (
            {
                "id": 1,
                "method": "resources/list",
                "params": {"_meta": {"io.modelcontextprotocol/protocolVersion": "2026-07-28"}},
            },
            {},
            404,
            -32601,
        ),
        (
            {"id": 1, "method": "ping", "params": {"_meta": {"io.modelcontextprotocol/protocolVersion": "2026-07-28"}}},
            {},
            404,
            -32601,
        ),
        ({"id": 1, "method": "resources/list"}, {}, 200, -32601),
        ({"id": 1, "method": "sampling/createMessage"}, {}, 200, -32601),
        # Not one request.
        ({"id": 1, "method": "tools/list", "params": []}, {}, 400, -32602),
        ({"id": True, "method": "tools/list"}, {}, 400, -32600),
        ({"id": {"a": 1}, "method": "tools/list"}, {}, 400, -32600),
        ({"id": 1, "method": 7}, {}, 400, -32600),
        ({"id": 1}, {}, 400, -32600),
    ],
)
async def test_what_the_protocol_refuses(
    message: dict[str, Any], headers: dict[str, str], status: int, code: int
) -> None:
    refused = await _answer({"jsonrpc": "2.0", **message}, headers)

    assert refused.status == status
    assert refused.body is not None and refused.body["error"]["code"] == code
    assert "result" not in refused.body


async def test_a_batch_a_bare_value_and_another_jsonrpc_are_refused() -> None:
    for message in ([{"jsonrpc": "2.0", "id": 1, "method": "ping"}], "ping", 7, None, {"id": 1, "method": "ping"}):
        refused = await _answer(message)
        assert refused.status == 400
        assert refused.body is not None and refused.body["error"]["code"] == -32600
    assert protocol.parse_error().body == {
        "jsonrpc": "2.0",
        "id": None,
        "error": {"code": -32700, "message": "Parse error"},
    }
    # A response a client posts back is taken and ignored.
    assert (await _answer({"jsonrpc": "2.0", "id": 1, "result": {}})).status == 202
