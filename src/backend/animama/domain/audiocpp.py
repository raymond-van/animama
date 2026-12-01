"""audio.cpp voices: the owner's server and Animama's table of model families (spec #962).

The owner runs an audio.cpp server on this computer and saves its address;
Animama never ships, starts or downloads anything for it. The family table
(``resources/audiocpp-families.v1.json``, generated from a pinned audio.cpp
release by ``scripts/models/audiocpp_families.py``) adds what the server does
not report: display names, languages, licences, how a family takes a built-in
voice, which variants follow a speaking-style instruction, and memory measured
on an M5 Mac for the exact files measured.
"""

from __future__ import annotations

import json
import re
from collections.abc import Mapping
from dataclasses import dataclass, field
from datetime import datetime
from functools import cache
from importlib.resources import files
from types import MappingProxyType
from typing import Any

AUDIOCPP_FAMILY_TABLE = "audiocpp-families.v1.json"
POCKET_FAMILY = "pocket_tts"
AUDIOCPP_MODEL_ID_PATTERN = r"^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,127}$"
"""A server model ID: ASCII letters, digits, ``_``, ``.`` and ``-``, not starting with ``.``."""
_MODEL_ID = re.compile(AUDIOCPP_MODEL_ID_PATTERN)
_BUILTIN_VOICE_ID = re.compile(r"^[\w.-]{1,128}$")


def is_audiocpp_model_id(value: object) -> bool:
    return isinstance(value, str) and bool(_MODEL_ID.fullmatch(value)) and ".." not in value


def is_builtin_voice_id(value: object) -> bool:
    """A built-in voice ID: a preset key, never a file, so letters of any script are allowed
    (Ming 3.0 Audio Tiny names some voices in Chinese); separators and ``..`` are not."""

    return isinstance(value, str) and bool(_BUILTIN_VOICE_ID.fullmatch(value)) and ".." not in value


@dataclass(frozen=True, slots=True)
class AudiocppServerSettings:
    """The owner's server address and the Pocket model to use on it; never holds the token."""

    base_url: str
    pocket_model_id: str | None = None
    updated_at: datetime | None = None


@dataclass(frozen=True, slots=True)
class AudiocppVariant:
    """Facts about the models whose file name contains ``file_contains``."""

    file_contains: str
    label: str | None = None
    confirmed_style: bool = False
    """Whether the variant treats an instruction as delivery style (spec R6)."""
    voices: bool = True
    """Whether the variant speaks a chosen voice; a VoiceDesign model speaks only from its instruction."""


@dataclass(frozen=True, slots=True)
class AudiocppFamily:
    family: str
    display_name: str
    status: str
    languages: tuple[str, ...]
    streaming: bool
    clone: bool
    reference_text: str
    """``required``, ``optional`` or ``unused`` for a cloning reference's transcript."""
    licence_name: str
    licence_commercial: str
    licence_url: str | None
    builtin_voice_field: str | None
    """``voice`` (Pocket: a voice name), ``voice_id`` (an option) or ``None``."""
    builtin_voice_with: Mapping[str, str] = field(default_factory=dict)
    """Options a built-in voice needs alongside it, such as Ming 3.0's ``template_name=ip``."""
    language_option: Mapping[str, str] | None = None
    """The ``language`` option to send for each UI Locale; ``None`` sends none."""
    variants: tuple[AudiocppVariant, ...] = ()
    measured: Mapping[str, float] = field(default_factory=dict)
    """Memory in GB measured on an M5 Mac, by exact lowercase file name (D15)."""

    def variant(self, file_name: str | None) -> AudiocppVariant | None:
        """The first variant whose marker the model file's name contains, ignoring case."""

        name = (file_name or "").lower()
        return next((v for v in self.variants if v.file_contains.lower() in name), None) if name else None

    def measured_memory_gb(self, file_name: str | None) -> float | None:
        """Memory measured for exactly this file, or ``None``; another quantization is not measured."""

        return self.measured.get((file_name or "").lower())


def _family(name: str, entry: dict[str, Any]) -> AudiocppFamily:
    licence = entry.get("licence") or {}
    voice = entry.get("builtin_voice") or None
    return AudiocppFamily(
        family=name,
        display_name=str(entry["display_name"]),
        status=str(entry["status"]),
        languages=tuple(str(code) for code in entry.get("languages", [])),
        streaming=bool(entry.get("streaming")),
        clone=bool(entry.get("clone")),
        reference_text=str(entry.get("reference_text", "unused")),
        licence_name=str(licence.get("name") or "Not stated"),
        licence_commercial=str(licence.get("commercial") or "unclear"),
        licence_url=licence.get("url"),
        builtin_voice_field=("voice" if voice.get("field") == "voice" else voice.get("option")) if voice else None,
        builtin_voice_with=MappingProxyType(dict(voice.get("with") or {})) if voice else MappingProxyType({}),
        language_option=MappingProxyType(dict(entry["language_option"])) if entry.get("language_option") else None,
        variants=tuple(
            AudiocppVariant(
                file_contains=str(variant["file_contains"]),
                label=variant.get("label"),
                confirmed_style=bool(variant.get("confirmed_style")),
                voices=bool(variant.get("voices", True)),
            )
            for variant in entry.get("variants", [])
        ),
        measured=MappingProxyType(
            {str(item["file_name"]).lower(): float(item["memory_gb"]) for item in entry.get("measured", [])}
        ),
    )


@cache
def load_audiocpp_families() -> Mapping[str, AudiocppFamily]:
    """The tracked family table, read once per process."""

    raw = json.loads(files("animama.resources").joinpath(AUDIOCPP_FAMILY_TABLE).read_text(encoding="utf-8"))
    return MappingProxyType({name: _family(name, entry) for name, entry in raw["families"].items()})


__all__ = [
    "AUDIOCPP_FAMILY_TABLE",
    "AUDIOCPP_MODEL_ID_PATTERN",
    "POCKET_FAMILY",
    "AudiocppFamily",
    "AudiocppServerSettings",
    "AudiocppVariant",
    "is_audiocpp_model_id",
    "is_builtin_voice_id",
    "load_audiocpp_families",
]
