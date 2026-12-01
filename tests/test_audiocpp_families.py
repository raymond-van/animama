"""The tracked audio.cpp family table stays valid and matches what the backend reads (spec #962)."""

from __future__ import annotations

import copy
import importlib.util
import json
from pathlib import Path
from types import ModuleType
from typing import Any

import pytest

from animama.domain.audiocpp import load_audiocpp_families

ROOT = Path(__file__).resolve().parents[1]


def _script() -> ModuleType:
    spec = importlib.util.spec_from_file_location("audiocpp_families", ROOT / "scripts/models/audiocpp_families.py")
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _table(script: ModuleType) -> dict[str, Any]:
    table: dict[str, Any] = json.loads(script.TABLE.read_text(encoding="utf-8"))
    return table


def test_the_tracked_table_is_valid() -> None:
    script = _script()

    script.validate(_table(script))
    assert script.main(["check"]) == 0


def test_the_backend_reads_every_family_in_the_table() -> None:
    script = _script()

    assert set(load_audiocpp_families()) == set(_table(script)["families"])


@pytest.mark.parametrize(
    "change",
    [
        lambda t: t["families"]["qwen3_tts"]["variants"][0].update(confirmed_style=False),
        lambda t: t["families"]["kokoro_tts"].update(variants=[{"file_contains": "kokoro", "confirmed_style": True}]),
        lambda t: t["families"]["kokoro_tts"].update(measured=[{"file_name": "Kokoro.GGUF", "memory_gb": 1.0}]),
        lambda t: t["families"]["kokoro_tts"].update(measured=[{"file_name": "kokoro.gguf", "memory_gb": 0}]),
        lambda t: t["families"]["kokoro_tts"].update(builtin_voice={"option": "speaker"}),
        lambda t: t["families"]["kokoro_tts"].update(reference_text="sometimes"),
        lambda t: t["source"].update(commit="0" * 40),
        lambda t: t["families"]["qwen3_tts"]["variants"][1].update(voices="no"),
    ],
)
def test_validation_refuses_a_changed_rule(change) -> None:
    script = _script()
    table = copy.deepcopy(_table(script))
    change(table)

    with pytest.raises(script.FamilyTableError):
        script.validate(table)


def test_the_table_knows_which_models_take_a_voice() -> None:
    families = load_audiocpp_families()

    design = families["qwen3_tts"].variant("qwen3-tts-12hz-1.7b-voicedesign-q8_0.gguf")
    assert design is not None and design.voices is False
    # XTTS v2 has no clone task but speaks from a speaker reference.
    assert families["xtts_v2"].clone is True
    assert families["kokoro_tts"].clone is False
