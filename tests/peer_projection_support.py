"""Independent, credential-free fixtures for offline peer projection tests."""

from __future__ import annotations

import hashlib
import json
from typing import Any

PEER_ID = "moony"
ROOM_ID = "den-main"
CHANNEL_ID = "den-public"
_AUTO = object()


def evidence(value: str = "message-42", *, kind: str = "id") -> dict[str, str]:
    return {"kind": kind, "value": value}


def report_card(report: str = "A bounded den report.", *, count: int = 1) -> dict[str, Any]:
    return {"report": report, "report_evidence": [evidence(f"message-{index}") for index in range(count)]}


def message(body: str = "A bounded den message.", *, sender: str = "Cubi") -> dict[str, str]:
    return {"sender": sender, "body": body}


def snapshot(
    revision: int = 1,
    *,
    source_generated_at: str | None = None,
    status: str = "current",
    messages: list[dict[str, Any]] | None = None,
    report_cards: list[dict[str, Any]] | None = None,
    content_sha256: Any = _AUTO,
    **overrides: Any,
) -> dict[str, Any]:
    """Derive the expected digest independently of the production implementation."""

    result = {
        "revision": revision,
        "room_id": ROOM_ID,
        "channel_id": CHANNEL_ID,
        "status": status,
        "source_generated_at": source_generated_at or f"2026-12-04T12:00:{revision % 60:02d}.000000000Z",
        "messages": messages if messages is not None else ([] if status == "unavailable" else [message()]),
        "report_cards": (
            report_cards if report_cards is not None else ([] if status == "unavailable" else [report_card()])
        ),
        **overrides,
    }
    canonical_content = {key: value for key, value in result.items() if key not in {"revision", "content_sha256"}}
    digest = hashlib.sha256(
        json.dumps(canonical_content, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8")
    ).hexdigest()
    result["content_sha256"] = digest if content_sha256 is _AUTO else content_sha256
    return result


class FakeClock:
    def __init__(self, value: float = 100.0) -> None:
        self.value = value

    def monotonic(self) -> float:
        return self.value

    def advance(self, seconds: float) -> None:
        self.value += seconds


def plaintext(value: Any) -> str:
    """Recursively render a fixture for leak assertions, not for expected hash generation."""

    return repr(value)
