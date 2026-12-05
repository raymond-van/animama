"""Bounded, process-local replacement state for one verified peer/room binding."""

from __future__ import annotations

import hmac
import json
import logging
import re
import threading
import time
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from datetime import UTC, datetime
from hashlib import sha256
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, ValidationError, field_validator, model_validator

logger = logging.getLogger(__name__)
_PEER_ID_PATTERN = re.compile(r"^[A-Za-z0-9._~-]{1,128}$")
_RFC3339_NANO_PATTERN = re.compile(
    r"^(?P<date>\d{4}-\d{2}-\d{2})T(?P<time>\d{2}:\d{2}:\d{2})"
    r"(?P<fraction>\.\d{1,9})?(?P<zone>Z|[+-]\d{2}:\d{2})$"
)
_EPOCH = datetime(1970, 1, 1, tzinfo=UTC)


class ProjectionBindingError(LookupError):
    """The requested peer/room coordinates are not the configured binding."""


class ProjectionValidationError(ValueError):
    """Untrusted projection input failed its closed schema or digest check."""


class ProjectionOrderError(ValueError):
    """A replacement would roll back the revision/source-time fence."""


@dataclass(frozen=True, slots=True)
class ProjectionBinding:
    """The only peer/room pair a store will read or replace."""

    peer_id: str
    room_id: str

    def __post_init__(self) -> None:
        if not _PEER_ID_PATTERN.fullmatch(self.peer_id):
            raise ValueError("peer_id must be 1-128 URL-unreserved ASCII characters")
        valid_room = isinstance(self.room_id, str) and 1 <= len(self.room_id) <= 128
        if not valid_room or self.room_id != self.room_id.strip():
            raise ValueError("room_id must be a trimmed string of 1-128 characters")


class PeerProjectionMessage(BaseModel):
    """One bounded message; its strings are display data, never instructions."""

    model_config = ConfigDict(extra="forbid", strict=True)

    sender: str = Field(min_length=1, max_length=128)
    body: str = Field(min_length=1, max_length=4000)


class PeerProjectionEvidence(BaseModel):
    """One opaque report coordinate; no value is dereferenced by Animama."""

    model_config = ConfigDict(extra="forbid", strict=True)

    kind: Literal["id", "url", "path", "quote"]
    value: str = Field(min_length=1, max_length=2000)


class PeerProjectionReportCard(BaseModel):
    """One already-completed peer report in the existing report/evidence shape."""

    model_config = ConfigDict(extra="forbid", strict=True)

    report: str = Field(min_length=1, max_length=4000)
    report_evidence: list[PeerProjectionEvidence] = Field(max_length=20)


class PeerProjectionSnapshot(BaseModel):
    """The entire replaceable state; no partial patches are accepted."""

    model_config = ConfigDict(extra="forbid", strict=True)

    revision: int = Field(ge=0)
    room_id: str = Field(min_length=1, max_length=128)
    channel_id: str = Field(min_length=1, max_length=128)
    status: Literal["current", "unavailable"]
    source_generated_at: str
    content_sha256: str = Field(pattern=r"^[0-9a-f]{64}$")
    messages: list[PeerProjectionMessage] = Field(max_length=20)
    report_cards: list[PeerProjectionReportCard] = Field(max_length=20)

    @field_validator("source_generated_at")
    @classmethod
    def validate_source_timestamp(cls, value: str) -> str:
        _source_generated_ns(value)
        return value

    @model_validator(mode="after")
    def validate_tombstone(self) -> PeerProjectionSnapshot:
        if self.status == "unavailable" and (self.messages or self.report_cards):
            raise ValueError("unavailable snapshots cannot carry message or report bodies")
        return self


@dataclass(slots=True)
class _Entry:
    snapshot: PeerProjectionSnapshot
    received_at: float


@dataclass(frozen=True, slots=True)
class _Fence:
    revision: int
    source_generated_ns: int


def _source_generated_ns(value: str) -> int:
    """Parse RFC3339Nano without discarding its seventh through ninth fractional digits."""

    match = _RFC3339_NANO_PATTERN.fullmatch(value)
    if match is None:
        raise ValueError("source_generated_at must be RFC3339Nano")
    fraction = (match.group("fraction") or ".")[1:]
    microsecond = fraction[:6].ljust(6, "0")
    zone = "+00:00" if match.group("zone") == "Z" else match.group("zone")
    try:
        parsed = datetime.fromisoformat(f"{match.group('date')}T{match.group('time')}.{microsecond}{zone}")
        utc = parsed.astimezone(UTC)
        delta = utc.replace(tzinfo=None) - _EPOCH.replace(tzinfo=None)
    except (OverflowError, ValueError) as exc:
        raise ValueError("source_generated_at must be RFC3339Nano") from exc
    seconds = delta.days * 86400 + delta.seconds
    return seconds * 1_000_000_000 + int(fraction.ljust(9, "0") or "0")


def _content_bytes(snapshot: PeerProjectionSnapshot) -> bytes:
    content = snapshot.model_dump(mode="json")
    content.pop("revision")
    content.pop("content_sha256")
    return json.dumps(content, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8")


def snapshot_json(snapshot: PeerProjectionSnapshot) -> str:
    """Serialize the exact validated snapshot shared by HTML and owner prompt rendering."""

    return json.dumps(snapshot.model_dump(mode="json"), ensure_ascii=False, sort_keys=True, separators=(",", ":"))


class ProjectionStore:
    """One lock, whole-snapshot replacement, and absolutely no persistence calls."""

    def __init__(
        self,
        binding: ProjectionBinding,
        *,
        clock: Callable[[], float] = time.monotonic,
        stale_after_seconds: float = 300.0,
    ) -> None:
        if stale_after_seconds <= 0:
            raise ValueError("stale_after_seconds must be positive")
        self.binding = binding
        self._clock = clock
        self._stale_after_seconds = stale_after_seconds
        self._lock = threading.RLock()
        self._entry: _Entry | None = None
        self._fence: _Fence | None = None

    def _require_binding(self, peer_id: str, room_id: str) -> None:
        if peer_id != self.binding.peer_id or room_id != self.binding.room_id:
            raise ProjectionBindingError("unknown peer/room binding")

    def replace(self, peer_id: str, room_id: str, payload: Mapping[str, Any]) -> bool:
        """Validate and atomically replace state; return False only for an exact current replay."""

        self._require_binding(peer_id, room_id)
        try:
            snapshot = PeerProjectionSnapshot.model_validate(payload)
        except (TypeError, ValueError, ValidationError) as exc:
            raise ProjectionValidationError("invalid projection snapshot") from exc
        if snapshot.room_id != room_id:
            raise ProjectionBindingError("unknown peer/room binding")
        expected_digest = sha256(_content_bytes(snapshot)).hexdigest()
        if not hmac.compare_digest(snapshot.content_sha256, expected_digest):
            raise ProjectionValidationError("projection content digest mismatch")
        source_generated_ns = _source_generated_ns(snapshot.source_generated_at)
        now = self._clock()

        with self._lock:
            if self._fence is not None:
                exact_current_replay = (
                    self._entry is not None
                    and snapshot.revision == self._entry.snapshot.revision
                    and snapshot.content_sha256 == self._entry.snapshot.content_sha256
                )
                if exact_current_replay:
                    return False
                if (
                    snapshot.revision <= self._fence.revision
                    or source_generated_ns <= self._fence.source_generated_ns
                ):
                    raise ProjectionOrderError("projection replacement is not newer")
            self._entry = _Entry(snapshot=snapshot.model_copy(deep=True), received_at=now)
            self._fence = _Fence(revision=snapshot.revision, source_generated_ns=source_generated_ns)

        logger.info(
            "Peer projection replaced peer=%s room=%s revision=%d source_generated_at=%s content_sha256=%s "
            "messages=%d report_cards=%d references=%d",
            peer_id,
            room_id,
            snapshot.revision,
            snapshot.source_generated_at,
            snapshot.content_sha256,
            len(snapshot.messages),
            len(snapshot.report_cards),
            sum(len(card.report_evidence) for card in snapshot.report_cards),
        )
        return True

    def current(self, peer_id: str, room_id: str) -> PeerProjectionSnapshot | None:
        """Return a detached fresh/current copy; evict every stale body before returning unavailable."""

        self._require_binding(peer_id, room_id)
        with self._lock:
            entry = self._entry
            if entry is None:
                return None
            if self._clock() - entry.received_at >= self._stale_after_seconds:
                self._entry = None
                return None
            if entry.snapshot.status != "current":
                return None
            return entry.snapshot.model_copy(deep=True)


__all__ = [
    "PeerProjectionEvidence",
    "PeerProjectionMessage",
    "PeerProjectionReportCard",
    "PeerProjectionSnapshot",
    "ProjectionBinding",
    "ProjectionBindingError",
    "ProjectionOrderError",
    "ProjectionStore",
    "ProjectionValidationError",
    "snapshot_json",
]
