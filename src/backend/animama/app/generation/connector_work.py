"""What the connector and the open Generate page tell each other, in memory only (spec #942, decision D26).

A paired client's drafts are checked, and their review frames drawn, by the
Generate page, because the check code and the renderer are the page's. The
backend cannot push to a page, so the page holds one request open (a long
poll) and this object is what that request waits on: it wakes when a client
stores a draft, when a tool asks for frames, or when nothing happened for the
length of the poll.

The same held request is how the backend knows a page is there. A tool that
needs the page answers at once when none is open, instead of waiting for a
report that cannot come.

One process and one event loop, as the run state beside it. Nothing here is
stored, and nothing here is a draft's content: ids, versions and counts.
"""

from __future__ import annotations

import asyncio
import time
from collections import deque
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from typing import Final

PAGE_GRACE_SECONDS: Final = 5.0
"""How long after its last poll ended a page still counts as open: the gap before it polls again."""
MAX_REMEMBERED_CHANGES: Final = 200
"""Conversations whose last change is remembered for a page that polls with an older revision."""
MAX_CALLS_PER_MINUTE: Final = 120
"""Requests one connection may make in any minute (decision D30)."""
_RATE_WINDOW_SECONDS: Final = 60.0


@dataclass(frozen=True, slots=True)
class FramesWanted:
    """Review sheets a tool call is waiting for: the draft, its version and its conversation."""

    draft_id: str
    version: int
    conversation_id: str


class ConnectorWork:
    """The connector's side of the page's long poll: changes to wake it for, frames wanted, and page presence."""

    def __init__(self, *, clock: Callable[[], float] = time.monotonic) -> None:
        self._clock = clock
        self._revision = 0
        self._changed: dict[str, int] = {}
        self._frames: dict[str, FramesWanted] = {}
        self._wake = asyncio.Event()
        self._pages = 0
        self._page_seen: float | None = None
        self._calls: dict[str, deque[float]] = {}

    # ------------------------------------------------------------------ changes

    @property
    def revision(self) -> int:
        """Grows by one with every change a page should look at. A page polls with the last one it saw."""

        return self._revision

    def changed(self, conversation_id: str | None = None) -> None:
        """Record a change and wake every held poll. ``conversation_id`` names the conversation it was in."""

        self._revision += 1
        if conversation_id is not None:
            # Re-inserted, so the dict stays ordered by each conversation's latest change.
            self._changed.pop(conversation_id, None)
            self._changed[conversation_id] = self._revision
            while len(self._changed) > MAX_REMEMBERED_CHANGES:
                del self._changed[next(iter(self._changed))]
        wake, self._wake = self._wake, asyncio.Event()
        wake.set()

    def conversations_changed_since(self, revision: int) -> list[str]:
        """The conversations with a change newer than ``revision``, the oldest change first."""

        return [conversation_id for conversation_id, at in self._changed.items() if at > revision]

    async def wait_for_change(self, revision: int, timeout: float) -> bool:
        """Wait until the revision is no longer ``revision``, at most ``timeout`` seconds; whether it changed."""

        if self._revision != revision:
            return True
        wake = self._wake
        try:
            await asyncio.wait_for(wake.wait(), timeout=max(0.0, timeout))
        except TimeoutError:
            return False
        return True

    # ------------------------------------------------------------- frames wanted

    @contextmanager
    def wanting_frames(self, draft_id: str, version: int, conversation_id: str) -> Iterator[None]:
        """Tell the page that a tool call waits for this draft version's review sheets, until the block ends."""

        wanted = FramesWanted(draft_id=draft_id, version=version, conversation_id=conversation_id)
        self._frames[draft_id] = wanted
        self.changed()
        try:
            yield
        finally:
            if self._frames.get(draft_id) is wanted:
                del self._frames[draft_id]

    def frames_wanted(self) -> list[FramesWanted]:
        """The review sheets tool calls are waiting for right now, in the order they were asked for."""

        return list(self._frames.values())

    # ------------------------------------------------------------- page presence

    @contextmanager
    def page_waiting(self) -> Iterator[None]:
        """Count a page's held poll for as long as the block runs."""

        self._pages += 1
        try:
            yield
        finally:
            self._pages -= 1
            self._page_seen = self._clock()

    def page_open(self) -> bool:
        """Whether a Generate page is there to check a draft: it holds a poll, or its last one just ended."""

        if self._pages > 0:
            return True
        return self._page_seen is not None and self._clock() - self._page_seen <= PAGE_GRACE_SECONDS

    # ----------------------------------------------------------------- call rate

    def allow_call(self, connection_id: str) -> bool:
        """Count one request of a connection; ``False`` once it has made ``MAX_CALLS_PER_MINUTE`` in the last minute."""

        now = self._clock()
        calls = self._calls.setdefault(connection_id, deque())
        while calls and now - calls[0] >= _RATE_WINDOW_SECONDS:
            calls.popleft()
        if len(calls) >= MAX_CALLS_PER_MINUTE:
            return False
        calls.append(now)
        return True

    def forget_connection(self, connection_id: str) -> None:
        """Drop what is counted for a connection that was revoked."""

        self._calls.pop(connection_id, None)


__all__ = [
    "MAX_CALLS_PER_MINUTE",
    "MAX_REMEMBERED_CHANGES",
    "PAGE_GRACE_SECONDS",
    "ConnectorWork",
    "FramesWanted",
]
