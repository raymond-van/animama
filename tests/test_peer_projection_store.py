"""Process-local replacement semantics for the bounded Moon Den projection."""

from __future__ import annotations

import importlib
import threading
from concurrent.futures import ThreadPoolExecutor
from typing import Any

import pytest

from tests.peer_projection_support import PEER_ID, ROOM_ID, FakeClock, evidence, message, report_card, snapshot


def _api() -> Any:
    return importlib.import_module("animama.app.peer_projection.store")


def _binding(api: Any, *, peer_id: str = PEER_ID, room_id: str = ROOM_ID) -> Any:
    return api.ProjectionBinding(peer_id=peer_id, room_id=room_id)


def _store(api: Any, clock: FakeClock | None = None) -> Any:
    return api.ProjectionStore(_binding(api), clock=(clock or FakeClock()).monotonic, stale_after_seconds=300.0)


def _model_dump(value: Any) -> dict[str, Any]:
    return value.model_dump(mode="json")


def test_replace_is_whole_snapshot_and_reads_are_deep_copies() -> None:
    """Aliasing internal lists would let a reader corrupt state during a concurrent replacement."""
    api = _api()
    store = _store(api)
    body = snapshot(messages=[message("original")])
    assert store.current(PEER_ID, ROOM_ID) is None

    assert store.replace(PEER_ID, ROOM_ID, body) is True
    first = store.current(PEER_ID, ROOM_ID)
    assert _model_dump(first) == body
    first.messages[0].body = "mutated by caller"

    assert store.current(PEER_ID, ROOM_ID).messages[0].body == "original"
    newer = snapshot(2, messages=[message("replacement")])
    assert store.replace(PEER_ID, ROOM_ID, newer) is True
    assert _model_dump(store.current(PEER_ID, ROOM_ID)) == newer


@pytest.mark.parametrize(
    ("peer_id", "room_id"),
    [("sibling", ROOM_ID), (PEER_ID, "other-room"), ("sibling", "other-room")],
)
def test_bad_bindings_never_read_or_mutate_the_configured_snapshot(peer_id: str, room_id: str) -> None:
    """Using request-selected tenant coordinates directly would cross the binding boundary."""
    api = _api()
    store = _store(api)
    body = snapshot(messages=[message("main-room-only")])
    store.replace(PEER_ID, ROOM_ID, body)

    with pytest.raises(api.ProjectionBindingError):
        store.current(peer_id, room_id)
    with pytest.raises(api.ProjectionBindingError):
        store.replace(peer_id, room_id, snapshot(2))

    assert _model_dump(store.current(PEER_ID, ROOM_ID)) == body


@pytest.mark.parametrize(
    "mutate",
    [
        lambda body: body.update(unexpected=True),
        lambda body: body["messages"][0].update(memory="write"),
        lambda body: body.update(messages=[message()] * 21),
        lambda body: body.update(report_cards=[report_card()] * 21),
        lambda body: body["report_cards"][0].update(report_evidence=[evidence()] * 21),
        lambda body: body["report_cards"][0]["report_evidence"][0].update(kind="command"),
        lambda body: body["report_cards"][0]["report_evidence"][0].update(url="https://forbidden.invalid"),
        lambda body: body.update(messages=[message("x" * 4001)]),
        lambda body: body.update(messages=[message("x", sender="s" * 129)]),
        lambda body: body.update(revision=True),
        lambda body: body.update(source_generated_at="2026-12-04 12:00:00"),
        lambda body: body.update(source_generated_at="2026-12-04T12:00:00.1234567890Z"),
        lambda body: body.update(content_sha256="A" * 64),
        lambda body: body.update(content_sha256="0" * 64),
    ],
    ids=(
        "extra-root",
        "extra-message",
        "too-many-messages",
        "too-many-cards",
        "too-many-references",
        "bad-reference-kind",
        "extra-reference-field",
        "oversize-message",
        "oversize-sender",
        "boolean-revision",
        "not-rfc3339",
        "more-than-nanoseconds",
        "uppercase-digest",
        "wrong-digest",
    ),
)
def test_invalid_shapes_and_hashes_are_closed_validation_failures(mutate: Any) -> None:
    """Dropping strict validation would admit unbounded or command-shaped untrusted input."""
    api = _api()
    store = _store(api)
    body = snapshot()
    mutate(body)

    with pytest.raises(api.ProjectionValidationError):
        store.replace(PEER_ID, ROOM_ID, body)
    assert store.current(PEER_ID, ROOM_ID) is None


def test_unavailable_cannot_smuggle_replacement_bodies() -> None:
    """A tombstone that retained supplied messages would expose content after revocation."""
    api = _api()
    store = _store(api)
    body = snapshot(status="unavailable", messages=[message("must-not-survive")])
    # Deliberately restore a matching digest for the malformed nonempty tombstone shape.
    body = snapshot(status="unavailable", messages=[message("must-not-survive")], report_cards=[report_card()])

    with pytest.raises(api.ProjectionValidationError):
        store.replace(PEER_ID, ROOM_ID, body)


def test_exact_duplicate_is_idempotent_and_order_conflicts_cannot_roll_back() -> None:
    """Accepting lower revision/equal-time replacements would let delayed publisher traffic restore old content."""
    api = _api()
    clock = FakeClock()
    store = _store(api, clock)
    original = snapshot(2, source_generated_at="2026-12-04T12:00:02.000000001Z", messages=[message("current")])
    assert store.replace(PEER_ID, ROOM_ID, original) is True

    clock.advance(10)
    assert store.replace(PEER_ID, ROOM_ID, original) is False
    for conflicting in (
        snapshot(1, source_generated_at="2026-12-04T12:00:01.000000002Z"),
        snapshot(2, source_generated_at="2026-12-04T12:00:02.000000001Z", messages=[message("same-revision-conflict")]),
        snapshot(3, source_generated_at="2026-12-04T12:00:02.000000001Z"),
        snapshot(3, source_generated_at="2026-12-04T12:00:02.000000000Z"),
    ):
        with pytest.raises(api.ProjectionOrderError):
            store.replace(PEER_ID, ROOM_ID, conflicting)
        assert _model_dump(store.current(PEER_ID, ROOM_ID)) == original


def test_nanosecond_order_is_not_collapsed_to_microseconds() -> None:
    """Microsecond-only parsing would falsely accept or reject distinct RFC3339Nano source revisions."""
    api = _api()
    store = _store(api)
    store.replace(PEER_ID, ROOM_ID, snapshot(1, source_generated_at="2026-12-04T12:00:00.000000001Z"))
    newer = snapshot(2, source_generated_at="2026-12-04T12:00:00.000000002Z")
    assert store.replace(PEER_ID, ROOM_ID, newer) is True
    assert _model_dump(store.current(PEER_ID, ROOM_ID)) == newer


def test_tombstone_clears_all_content_and_keeps_revision_fence() -> None:
    """Clearing the fence with content would let pre-revocation snapshots reappear."""
    api = _api()
    store = _store(api)
    secret = "body-that-must-be-erased"
    store.replace(PEER_ID, ROOM_ID, snapshot(1, messages=[message(secret)]))
    store.replace(PEER_ID, ROOM_ID, snapshot(2, status="unavailable"))

    assert store.current(PEER_ID, ROOM_ID) is None
    assert secret not in repr(store.__dict__)
    with pytest.raises(api.ProjectionOrderError):
        store.replace(PEER_ID, ROOM_ID, snapshot(1, messages=[message("revoked-old-body")]))
    assert store.replace(PEER_ID, ROOM_ID, snapshot(3, messages=[message("fresh-after-revocation")])) is True


def test_stale_read_evicts_bodies_and_duplicate_does_not_refresh_ttl() -> None:
    """Refreshing on replay or retaining stale private bodies would violate the fixed availability TTL."""
    api = _api()
    clock = FakeClock()
    store = _store(api, clock)
    body = snapshot(1, messages=[message("stale-private-body")])
    store.replace(PEER_ID, ROOM_ID, body)
    clock.advance(299)
    assert store.replace(PEER_ID, ROOM_ID, body) is False
    clock.advance(2)

    assert store.current(PEER_ID, ROOM_ID) is None
    assert "stale-private-body" not in repr(store.__dict__)
    with pytest.raises(api.ProjectionOrderError):
        store.replace(PEER_ID, ROOM_ID, snapshot(1, messages=[message("late-old-body")]))


def test_new_store_is_empty_instead_of_rebuilding_prior_state() -> None:
    """A persistence/rebuild side effect would make restart retention observable."""
    api = _api()
    first = _store(api)
    first.replace(PEER_ID, ROOM_ID, snapshot(messages=[message("process-local-only")]))
    second = _store(api)

    assert second.current(PEER_ID, ROOM_ID) is None


def test_maximum_bounded_snapshot_is_accepted() -> None:
    """Off-by-one caps would reject the exact documented 20/20/20 boundary."""
    api = _api()
    store = _store(api)
    body = snapshot(
        messages=[message(f"message-{index}") for index in range(20)],
        report_cards=[report_card(f"report-{index}", count=20) for index in range(20)],
    )
    assert store.replace(PEER_ID, ROOM_ID, body) is True
    current = store.current(PEER_ID, ROOM_ID)
    assert len(current.messages) == 20
    assert len(current.report_cards) == 20
    assert all(len(card.report_evidence) == 20 for card in current.report_cards)


def test_concurrent_get_and_replacement_never_expose_torn_snapshots() -> None:
    """Unlocked field updates could combine one version's hash with another version's body."""
    api = _api()
    store = _store(api)
    failures: list[BaseException] = []
    stop = threading.Event()

    def writer() -> None:
        try:
            for revision in range(1, 101):
                store.replace(
                    PEER_ID,
                    ROOM_ID,
                    snapshot(
                        revision,
                        source_generated_at=f"2026-12-04T12:00:00.{revision:09d}Z",
                        messages=[message(f"body-{revision}")],
                    ),
                )
        except BaseException as exc:  # test thread must return the real failure to the caller
            failures.append(exc)
        finally:
            stop.set()

    def reader() -> None:
        try:
            while not stop.is_set():
                current = store.current(PEER_ID, ROOM_ID)
                if current is not None:
                    dumped = _model_dump(current)
                    assert dumped["messages"][0]["body"] == f"body-{dumped['revision']}"
        except BaseException as exc:
            failures.append(exc)

    with ThreadPoolExecutor(max_workers=5) as pool:
        tasks = [pool.submit(writer), *(pool.submit(reader) for _ in range(4))]
        for task in tasks:
            task.result(timeout=10)

    assert failures == []
    assert store.current(PEER_ID, ROOM_ID).revision == 100
