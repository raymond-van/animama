"""Pocket speech text, against the case file the browser also runs.

Every expected value is the browser's ``pocketSpeechText`` output, so the text
Pocket speaks on the owner's audio.cpp server, and the ``part_text`` lip-sync
plans from, match the browser engine's.
"""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from animama.domain.audio_tags import SpeechTextPreparer
from animama.domain.pocket_speech_text import PocketSpeechText, pocket_speech_text

FIXTURE = Path(__file__).parent / "fixtures" / "pocket-speech-text-cases.json"
CASES: list[dict[str, str]] = json.loads(FIXTURE.read_text(encoding="utf-8"))["cases"]


@pytest.mark.parametrize("case", CASES, ids=lambda case: case["name"])
def test_pocket_speech_text(case: dict[str, str]) -> None:
    assert pocket_speech_text(case["input"]) == case["expected"]


def test_one_preparer_serves_a_whole_reply_segment_by_segment() -> None:
    preparer: SpeechTextPreparer = PocketSpeechText()
    assert [preparer.prepare(case["input"]) for case in CASES] == [case["expected"] for case in CASES]
