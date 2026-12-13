#!/usr/bin/env python3
"""Generate or check Animama's audio.cpp model family table (spec #962).

The audio.cpp voice lists whatever text-to-speech models the owner's server
reports. This table adds what the server does not say: each family's display
name, languages, licence and whether it can clone, taken from a pinned audio.cpp
release, plus a few facts Animama measured or decided:

- how a family takes a built-in voice (Pocket by voice name, most others through
  the ``voice_id`` option, Ming 3.0 only with ``template_name=ip``);
- which language codes to send for the conversation language;
- which model variants follow a speaking-style instruction (spec R6: Qwen3-TTS
  1.7B CustomVoice and BreezeTTS 2, checked in the 2026-11-27 bake-off);
- memory measured on an M5 Mac in that bake-off, for the exact files measured
  (D15: shown only when measured).

Commands (no network; ``--source`` is an audio.cpp checkout at the pinned tag):

    python3 scripts/models/audiocpp_families.py generate --source <audio.cpp checkout>
    python3 scripts/models/audiocpp_families.py check [--source <audio.cpp checkout>]

``check`` validates the tracked table; with ``--source`` it also regenerates it
and fails on any difference.
"""

from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
from pathlib import Path
from typing import Any

REPOSITORY = Path(__file__).resolve().parents[2]
TABLE = REPOSITORY / "src" / "backend" / "animama" / "resources" / "audiocpp-families.v1.json"
SCHEMA = "animama-audiocpp-families/1"
UPSTREAM = "https://github.com/0xShug0/audio.cpp"
PINNED_TAG = "v0.9.6"
PINNED_COMMIT = "04a37f2e80ff2dbcdd84cc67848a970bd02a73e0"

COMMERCIAL = {"yes": "yes", "no": "no", "conditional": "conditional", "unclear": "unclear"}
REFERENCE_TEXT = ("required", "optional", "unused")
CJK_AND_ENGLISH = {"en": "en", "ja": "ja", "ko": "ko", "zh-Hans": "zh", "zh-Hant": "zh"}

# Animama's own facts per family. Keys missing here take the defaults from the spec.
# ``variants`` name model files by a marker for their label, whether they follow a
# speaking-style instruction, and whether they speak a chosen voice at all (a VoiceDesign
# model speaks only from its instruction); ``measured`` gives memory only for the exact
# files measured.
OVERRIDES: dict[str, dict[str, Any]] = {
    "pocket_tts": {
        "builtin_voice": {"field": "voice"},
        "variants": [{"file_contains": "pocket-tts-english", "label": "English"}],
        "measured": [{"file_name": "pocket-tts-english-q8_0.gguf", "memory_gb": 0.46}],
    },
    "qwen3_tts": {
        "language_option": CJK_AND_ENGLISH,
        "variants": [
            {"file_contains": "1.7b-customvoice", "label": "1.7B CustomVoice", "confirmed_style": True},
            {"file_contains": "1.7b-voicedesign", "label": "1.7B VoiceDesign", "voices": False},
            {"file_contains": "1.7b-base", "label": "1.7B Base"},
            {"file_contains": "0.6b-base", "label": "0.6B Base"},
        ],
        "measured": [
            {"file_name": "qwen3-tts-12hz-1.7b-customvoice-q8_0.gguf", "memory_gb": 3.6},
            {"file_name": "qwen3-tts-12hz-0.6b-base-q8_0.gguf", "memory_gb": 2.8},
        ],
    },
    "breeze_tts": {
        "variants": [{"file_contains": "breeze-tts-2", "label": "BreezeTTS 2", "confirmed_style": True}],
        "measured": [{"file_name": "breeze-tts-2-q8_0.gguf", "memory_gb": 6.3}],
    },
    "ming3_tts": {
        "builtin_voice": {"option": "voice_id", "with": {"template_name": "ip"}},
        "language_option": CJK_AND_ENGLISH,
        "variants": [{"file_contains": "ming-3.0-tts-0.5b", "label": "0.5B"}],
        "measured": [{"file_name": "ming-3.0-tts-0.5b-q8_0.gguf", "memory_gb": 2.2}],
    },
    "kokoro_tts": {"measured": [{"file_name": "kokoro-82m-q8_0.gguf", "memory_gb": 0.92}]},
    "gradium_phonon": {"measured": [{"file_name": "phonon-31m-en-q8_0.gguf", "memory_gb": 0.35}]},
    "moss_tts_nano": {"measured": [{"file_name": "moss-tts-nano-100m-q8_0.gguf", "memory_gb": 0.65}]},
}


class FamilyTableError(Exception):
    pass


def _options(spec: dict[str, Any]) -> dict[str, dict[str, Any]]:
    found: dict[str, dict[str, Any]] = {}

    def walk(value: Any) -> None:
        if isinstance(value, dict):
            name = value.get("name")
            if isinstance(name, str) and ("type" in value or "description" in value):
                found.setdefault(name, value)
            for child in value.values():
                walk(child)
        elif isinstance(value, list):
            for child in value:
                walk(child)

    walk(spec.get("options"))
    return found


def _clones(spec: dict[str, Any]) -> bool:
    """Whether the family speaks from a reference recording: a ``clone`` task, or a TTS
    ``speaker_reference`` capability (XTTS v2 has only the latter)."""

    capabilities = spec.get("capabilities")
    tts = capabilities.get("tts") if isinstance(capabilities, dict) else None
    return "clone" in (spec.get("tasks") or []) or (isinstance(tts, list) and "speaker_reference" in tts)


def _reference_text(spec: dict[str, Any], options: dict[str, dict[str, Any]]) -> str:
    if not _clones(spec):
        return "unused"
    option = options.get("reference_text")
    if option is None:
        return "unused"
    description = str(option.get("description") or "").lower()
    return "required" if option.get("required") is True or "required" in description else "optional"


def parse_licences(markdown: str) -> dict[str, dict[str, Any]]:
    """Rows of audio.cpp's ``docs/model_licenses.md`` family table, by family."""

    rows: dict[str, dict[str, Any]] = {}
    for line in markdown.splitlines():
        match = re.match(r"^\| `([a-z0-9_]+)` \|([^|]*)\|([^|]*)\|([^|]*)\|", line)
        if not match:
            continue
        family, _sources, licence, commercial = match.groups()
        url = re.search(r"\((https://[^)\s]+)\)", licence)
        name = re.sub(r"\[([^\]]+)\]\([^)]*\)", r"\1", licence).strip()
        rows[family] = {
            "name": name[:160] or "Not stated",
            "commercial": COMMERCIAL.get(commercial.strip().lower(), "unclear"),
            "url": url.group(1) if url else None,
        }
    return rows


def build(source: Path) -> dict[str, Any]:
    """Build the table from an audio.cpp checkout at the pinned commit."""

    commit = subprocess.run(
        ["git", "-C", str(source), "rev-parse", "HEAD"], check=True, capture_output=True, text=True
    ).stdout.strip()
    if commit != PINNED_COMMIT:
        raise FamilyTableError(f"{source} is at {commit}, not audio.cpp {PINNED_TAG} ({PINNED_COMMIT})")
    licences = parse_licences((source / "docs" / "model_licenses.md").read_text(encoding="utf-8"))
    families: dict[str, Any] = {}
    for path in sorted((source / "model_specs").glob("*.json")):
        spec = json.loads(path.read_text(encoding="utf-8"))
        if "tts" not in (spec.get("tasks") or []):
            continue
        family = spec["family"]
        options = _options(spec)
        override = OVERRIDES.get(family, {})
        builtin = {"option": "voice_id"} if "voice_id" in options else None
        entry = {
            "display_name": str(spec.get("display_name") or family)[:80],
            "status": str(spec.get("status") or "unknown"),
            "languages": [str(code) for code in spec.get("languages") or []][:64],
            "streaming": "streaming" in (spec.get("modes") or []),
            "clone": _clones(spec),
            "reference_text": _reference_text(spec, options),
            "licence": licences.get(family, {"name": "Not stated", "commercial": "unclear", "url": None}),
            "builtin_voice": override.get("builtin_voice", builtin),
            "language_option": override.get("language_option"),
            "variants": [
                {"label": None, "confirmed_style": False, "voices": True, **v} for v in override.get("variants", [])
            ],
            "measured": list(override.get("measured", [])),
        }
        families[family] = entry
    missing = sorted(set(OVERRIDES) - set(families))
    if missing:
        raise FamilyTableError(f"overrides name families the release lacks: {missing}")
    return {
        "schema": SCHEMA,
        "source": {"repository": UPSTREAM, "tag": PINNED_TAG, "commit": PINNED_COMMIT},
        "families": families,
    }


def validate(table: Any) -> None:
    """Check the table's shape and Animama's rules; raise ``FamilyTableError`` on any problem."""

    if not isinstance(table, dict) or table.get("schema") != SCHEMA:
        raise FamilyTableError("not an audio.cpp family table")
    source = table.get("source")
    if source != {"repository": UPSTREAM, "tag": PINNED_TAG, "commit": PINNED_COMMIT}:
        raise FamilyTableError("the table's source is not the pinned audio.cpp release")
    families = table.get("families")
    if not isinstance(families, dict) or not families:
        raise FamilyTableError("the table lists no families")
    confirmed = []
    for family, entry in families.items():
        if not re.fullmatch(r"[a-z0-9_]{1,64}", family) or not isinstance(entry, dict):
            raise FamilyTableError(f"bad family entry: {family!r}")
        if entry.get("reference_text") not in REFERENCE_TEXT:
            raise FamilyTableError(f"{family}: bad reference_text")
        licence = entry.get("licence")
        if not isinstance(licence, dict) or licence.get("commercial") not in {*COMMERCIAL.values()}:
            raise FamilyTableError(f"{family}: bad licence")
        voice = entry.get("builtin_voice")
        if voice is not None and voice not in ({"field": "voice"},) and voice.get("option") != "voice_id":
            raise FamilyTableError(f"{family}: bad builtin_voice")
        for variant in entry.get("variants", []):
            if not isinstance(variant.get("file_contains"), str) or not variant["file_contains"]:
                raise FamilyTableError(f"{family}: a variant needs file_contains")
            if not isinstance(variant.get("voices", True), bool):
                raise FamilyTableError(f"{family}: a variant's voices is true or false")
            if variant.get("confirmed_style"):
                confirmed.append((family, variant["file_contains"]))
        for measured in entry.get("measured", []):
            name, memory = measured.get("file_name"), measured.get("memory_gb")
            if not isinstance(name, str) or not name.endswith(".gguf") or name != name.lower():
                raise FamilyTableError(f"{family}: a measurement names one lowercase .gguf file")
            if not isinstance(memory, int | float) or not 0 < memory < 64:
                raise FamilyTableError(f"{family}: a measurement needs memory_gb")
    # Spec R6: only these two models receive the reply's tone sentence.
    if sorted(confirmed) != [("breeze_tts", "breeze-tts-2"), ("qwen3_tts", "1.7b-customvoice")]:
        raise FamilyTableError(f"the confirmed-style list changed: {confirmed}")


def render(table: dict[str, Any]) -> str:
    """The table as JSON with one family per line, so it stays short and a change is one diff line."""

    lines = ["{"]
    lines += [
        f"  {json.dumps(key)}: {json.dumps(value, ensure_ascii=False)},"
        for key, value in table.items()
        if key != "families"
    ]
    lines.append('  "families": {')
    families = list(table["families"].items())
    lines += [
        f"    {json.dumps(name)}: {json.dumps(entry, ensure_ascii=False)}{',' if index < len(families) - 1 else ''}"
        for index, (name, entry) in enumerate(families)
    ]
    lines += ["  }", "}"]
    return "\n".join(lines) + "\n"


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="command", required=True)
    generate = sub.add_parser("generate", help="write the table from an audio.cpp checkout")
    generate.add_argument("--source", type=Path, required=True)
    check = sub.add_parser("check", help="validate the tracked table")
    check.add_argument("--source", type=Path)
    args = parser.parse_args(argv)
    try:
        if args.command == "generate":
            table = build(args.source)
            validate(table)
            TABLE.write_text(render(table), encoding="utf-8")
            print(f"wrote {TABLE.relative_to(REPOSITORY)} with {len(table['families'])} families")
            return 0
        tracked = TABLE.read_text(encoding="utf-8")
        table = json.loads(tracked)
        validate(table)
        if tracked != render(table):
            raise FamilyTableError("the tracked table is not in the generated layout; run generate")
        if args.source is not None and build(args.source) != table:
            raise FamilyTableError("the tracked table differs from the pinned release; run generate")
        print(f"{TABLE.relative_to(REPOSITORY)}: {len(table['families'])} families, valid")
        return 0
    except FamilyTableError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
