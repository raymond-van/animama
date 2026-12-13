#!/usr/bin/env python3
"""Probe whether a ChatGPT plan model can write an effect definition through function tools.

Developer tooling for in-app effect generation (docs/plans/in-app-effect-generation,
Phase 0 step 2). One invocation runs one authoring pass: a fresh request
holding the effect skills' guidance and a small fixed tool set, with at most
four tool rounds. It prints token use, time and validation problems, and saves
what the model wrote as an effect folder that `pnpm -s effects check` can read.

Run it inside a signed-in development stack's server container, from the
repository root (mounted at /app):

    python scripts/effect_generation_probe.py list
    python scripts/effect_generation_probe.py write --kind avatar --model SLUG --out DIR --request 1
    python scripts/effect_generation_probe.py write --kind particle --model SLUG --out DIR \
        --request "a slow drift of petals" --approach example --effort low
    python scripts/effect_generation_probe.py repair --kind scene --model SLUG --out DIR \
        --folder EFFECT_FOLDER --findings FILE
    python scripts/effect_generation_probe.py review --kind avatar --model SLUG --out DIR \
        --folder EFFECT_FOLDER --sheet PNG --sheet PNG
    python scripts/effect_generation_probe.py svg --model SLUG --out DIR --request 2

The guidance is read from the effect skills under .agents/skills/ when the
probe runs: each kind's references and its skill's decision rules, then the
art sections of the effect-assets skill. The skills' workflows are not sent.

The session, the model client, the request budget and the output folder rule
are the Gesture probe's (scripts/generation_probe.py); read its docstring for
how the probe shares the installation's session with the server. This probe
counts in a file of its own (.animama-drafts/effect-probe-budget.json unless
--budget-file names another) and sends at most 30 requests across all
invocations; --max-requests can only lower that.

A pass that ends well writes, under --out:

    <stem>/<stem>.json      the descriptor, in the shape the skills' effect-folder references give
    <stem>/particle.json    a Particle Effect's three.quarks manifest
    <stem>/<art>.svg        each art slot the model drew as SVG
    <stem>/art-plan.json    every art slot, and the art files a later step still has to make
    <stem>.pass.json        rounds, tool names, problems, token counts and seconds
    <stem>.details.json     the prompts, and each round's tool arguments and result

`<stem>` is the effect's name in lower case with spaces and `_` as `-`. A pass
that stored no effect writes only the last two, named after the pass. The `svg`
subcommand writes `<name>.svg` in place of the folder.

The terminal gets tool names, counts, times, validation problems and the
names of saved files. A problem can quote a short name the model wrote; it is
bounded in length and printed JSON-escaped. Prompts, definitions and whole
tool arguments are written only under --out.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import re
import sys
import tempfile
import time
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass, field
from pathlib import Path, PurePosixPath
from typing import Any, Final, cast

from pydantic import ValidationError

from animama.app.contracts.avatar_effect import MAX_DEFINITION_BYTES, AvatarEffectDefinitionV2
from animama.app.generation.clip_edits import apply_operations
from animama.app.generation.tools import TOOL_FAILED, ToolReply, ignored_call_reply, refused
from animama.app.model_clients import (
    DirectChatPrompt,
    ModelClient,
    ModelClientError,
    ModelClientRequest,
    ModelClientToolCall,
)
from animama.app.model_clients.error_categories import model_error_category
from animama.app.model_clients.image_parts import ModelClientImage
from animama.app.model_clients.limits import ModelCallLimits
from animama.app.model_clients.prompt import ChatCompletionReasoningEffort
from animama.app.services import content_svg
from animama.app.services.avatar_effect_conversion import avatar_effect_error_path, avatar_effect_value_error
from animama.app.services.content_package_capabilities import validate_scene_effect_definition
from animama.app.services.effect_art_validation import particle_grid_issue
from animama.domain.content_catalog import ContentKind
from animama.domain.content_documents import ContentDependencyV1, ContentFileDeclarationV1, SceneEffectDocumentV1

try:
    from scripts import generation_probe as gesture_probe
except ImportError:
    # Run as `python scripts/effect_generation_probe.py`: this folder is on the path, the repository root is not.
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
    from scripts import generation_probe as gesture_probe

JsonObject = dict[str, Any]
ProbeError = gesture_probe.ProbeError

REPO_ROOT = gesture_probe.REPO_ROOT
SKILLS_DIR = REPO_ROOT / ".agents/skills"
INCLUDED_VFX_DIR = REPO_ROOT / "content/included/vfx"
# The creator's own particle textures: a manifest may name one without the effect carrying it.
BUILTIN_TEXTURES_DIR = INCLUDED_VFX_DIR / "particle/particle-vfx/textures"
STICKERS_DIR = REPO_ROOT / "content/included/resources/scene-vfx/stickers"
# One count for every out directory, so the bound holds across the whole trial.
DEFAULT_BUDGET_FILE = gesture_probe.DRAFTS_DIR / "effect-probe-budget.json"

MAX_ROUNDS: Final = 4
# The trial's bound on plan requests; --max-requests can only lower it.
MAX_REQUESTS: Final = 30
MAX_REVIEW_SHEETS: Final = 2
# A fixed key, so OpenAI can serve the guidance, which every pass of a kind repeats, from its prompt cache.
PROMPT_CACHE_KEY: Final = "animama-effect-generation-probe"

MAX_MANIFEST_BYTES: Final = 256 * 1024
MAX_EMITTERS: Final = 16
MAX_SVG_BYTES: Final = 256 * 1024
MAX_ART_SLOTS: Final = 16
MAX_NAME_LENGTH: Final = 80
MAX_DESCRIPTION_LENGTH: Final = 1000
MAX_PROMPT_LENGTH: Final = 4000
MAX_NOTE_LENGTH: Final = 1000
# The largest manifest with SVG art beside it, and room for JSON escapes.
MAX_ARGUMENTS_LENGTH: Final = 1024 * 1024
MAX_QUOTED_LENGTH: Final = 64

ART_PLAN_FILE: Final = "art-plan.json"
# The budget names of the effect-assets skill, without the full Scene background no layer draws.
ART_USES: Final = (
    "landmark",
    "surface",
    "body",
    "sticker",
    "silhouette",
    "flipbook",
    "particle-texture",
    "particle-sheet",
    "scene-sticker",
    "scene-tile",
)
ART_ROUTES: Final = ("image_model", "svg", "included")
ART_STYLES: Final = ("ink", "marker", "glossy", "flat")
ART_FIELDS: Final = frozenset({"name", "use", "route", "prompt", "style", "svg"})

WHOLE_PART_AREAS: Final = ("full", "eyes")
WHOLE_PART_REFUSAL: Final = (
    "definition.attachment.area: the assistant does not write whole-part face effects, so a face_surface "
    "attachment cannot use the area full or eyes; use a decal area (undereye, blush or mouth) or floating face "
    "art (face_landmark)"
)
SOUND_REFUSAL: Final = (
    "definition.soundAlias: this effect has no sound by that name, and sounds are not part of this task; leave "
    "soundAlias out"
)

# Local content naming; a name does not end in a space, so its folder does not end in "-".
_EFFECT_NAME = re.compile(r"[A-Za-z0-9](?:[A-Za-z0-9 ._-]*[A-Za-z0-9._-])?")
_FILE_NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,95}")
_SECTION_HEADING = re.compile(r"## +(.+?)\s*")


# --- The three kinds of effect ---------------------------------------------------


@dataclass(frozen=True)
class GuidanceSource:
    """One skill file the model is sent: whole, by named level-two sections, or without some of them."""

    path: str
    """Relative to the skills folder."""
    only: tuple[str, ...] = ()
    without: tuple[str, ...] = ()


@dataclass(frozen=True)
class EffectKind:
    """What the probe knows about one kind of effect."""

    label: str
    content_type: str
    writes: str
    """What the model writes, for the role statement."""
    fields: tuple[str, ...]
    """The fields of the effect as the tools take and edit it, in order."""
    art_names: str
    """How an art slot of this kind is named, for the model."""
    examples_dir: Path
    examples: tuple[str, ...]
    requests: Mapping[str, tuple[str, str]]
    """Each built-in request and the Included example that answers it, which that pass does not offer."""
    guidance: tuple[GuidanceSource, ...]


# The art guidance every kind ends with, so the model can declare art slots sensibly.
_ART_GUIDANCE = GuidanceSource("animama-effect-assets/SKILL.md", only=("House styles", "Budgets", "Prompt template"))
_DEFINITION_FIELDS = ("name", "description", "definition", "art")

KINDS: Final[Mapping[str, EffectKind]] = {
    "avatar": EffectKind(
        label="Avatar Effect",
        content_type="avatar_effect",
        writes="an `animama/avatar-effect/2` definition, with the effect's name, description and art slots",
        fields=_DEFINITION_FIELDS,
        art_names="the plain file name the definition names, ending .png",
        examples_dir=INCLUDED_VFX_DIR / "avatar",
        examples=("sweat_drop", "idea_bulb", "blush", "heart_eyes"),
        requests={
            "1": ("a big sweat drop at the temple for a caught-out moment", "sweat_drop"),
            "2": ("a light bulb that pops on beside the head for a sudden idea", "idea_bulb"),
        },
        guidance=(
            GuidanceSource("animama-avatar-vfx/references/what.md", without=("Source navigation",)),
            GuidanceSource("animama-avatar-vfx/references/effect-folder.md"),
            GuidanceSource("animama-avatar-vfx/references/brief.md", without=("Interview",)),
            GuidanceSource("animama-avatar-vfx/SKILL.md", only=("Decision rules",)),
            _ART_GUIDANCE,
        ),
    ),
    "particle": EffectKind(
        label="Particle Effect",
        content_type="particle_effect",
        writes=(
            "the `runtime_defaults.slots.particle_vfx` settings and the three.quarks manifest (`particle.json`), "
            "with the effect's name, description and art slots"
        ),
        fields=("name", "description", "settings", "manifest", "art"),
        art_names="the manifest's image url, textures/<name>.png",
        examples_dir=INCLUDED_VFX_DIR / "particle/quark",
        examples=("heart-burst", "twinkle-shimmer"),
        requests={
            "1": ("a glossy heart that swells, beats and bursts into little hearts", "heart-burst"),
            "2": ("a few gold glints twinkling around the head", "twinkle-shimmer"),
        },
        guidance=(
            GuidanceSource(
                "animama-particle-vfx/references/effect-folder.md", without=("Start from something that works",)
            ),
            GuidanceSource(
                "animama-particle-vfx/references/three-quarks.md", without=("Verify library-sensitive details",)
            ),
            GuidanceSource("animama-particle-vfx/references/brief.md", without=("Interview",)),
            GuidanceSource("animama-particle-vfx/SKILL.md", only=("Decision rules",)),
            _ART_GUIDANCE,
        ),
    ),
    "scene": EffectKind(
        label="Scene Effect",
        content_type="scene_effect",
        writes="an `animama/scene-effect/1` definition, with the effect's name, description and art slots",
        fields=_DEFINITION_FIELDS,
        art_names="the plain file name the definition names, ending .png or .svg",
        examples_dir=INCLUDED_VFX_DIR / "scene",
        examples=("scene-vfx-emotion-confidence", "scene-vfx-emotion-fear-b"),
        requests={
            "1": ("a confident glow with slowly turning rays and a few glints", "scene-vfx-emotion-confidence"),
            "2": ("dense shock lines flickering in from every edge", "scene-vfx-emotion-fear-b"),
        },
        guidance=(
            GuidanceSource("animama-scene-vfx/references/layers.md"),
            GuidanceSource("animama-scene-vfx/references/focus-lines.md"),
            GuidanceSource(
                "animama-scene-vfx/references/effect-folder.md", without=("Start from something that works",)
            ),
            GuidanceSource("animama-scene-vfx/references/brief.md", without=("Interview",)),
            GuidanceSource("animama-scene-vfx/SKILL.md", only=("Decision rules",)),
            _ART_GUIDANCE,
        ),
    ),
}

SVG_REQUESTS: Final[Mapping[str, str]] = {
    "1": "a flat five-petal cherry blossom for a Scene scatter",
    "2": "a small four-point glint for a Scene scatter",
    "3": "a flat falling raindrop for a Scene scatter",
    "4": "a soft round glow sprite for a particle",
    "5": "a simple anime sweat drop",
}

# Library metadata a draft leaves out, so an example does not show it.
_EXAMPLE_HIDDEN_FIELDS: Final = frozenset({"content_id", "version", "dependencies"})

PASS_TOOLS: Final[Mapping[str, tuple[str, ...]]] = {
    "write": ("submit_effect", "read_effect_example"),
    "write-example": ("start_from_example", "edit_effect", "submit_effect", "read_effect_example"),
    "repair": ("edit_effect", "submit_effect"),
    "review": ("accept_effect", "edit_effect"),
    "svg": ("submit_svg",),
}


# --- Guidance ----------------------------------------------------------------------


ROLE_STATEMENT = """\
You author effects for Animama, an AI Avatar companion app. In this task you work on one {label}: {writes}. You have \
no persona and you are not chatting: do the authoring task in the user message and nothing else.

Rules:
- Work only through the function tools you are given, one tool call per response. Do not answer in prose, and never \
put a definition, a manifest or an SVG in message text.
- Never invent a field, an enum value or a file name the guidance does not give, and keep every value within the \
limits it states.
- You do not make raster images. Declare each image the effect names as an art slot; a later step makes it.
- Sounds are not part of this task: never add or change a `soundAlias`.
{extra_rule}\
- When a tool result lists problems, fix exactly those and call the tool again. A pass has at most four responses.

The guidance below was written for an author who works at a command line with image tools and can ask the owner. You \
have neither. Commands in it (`pnpm …`, `effects check`, `effects:render`, `effects:assets`, `effects save`), \
repository paths, and steps that copy folders, render, preview, save or promote do not apply to you: the checks and \
renders are run on what you submit. Where it says to ask, to confirm or to write a brief, decide yourself and submit \
only the effect."""

_AVATAR_RULE = (
    "- You do not write whole-part painted face effects: a `face_surface` attachment whose `area` is `full` or "
    "`eyes` is refused. Use a decal area (`undereye`, `blush`, `mouth`) or floating face art.\n"
)

SVG_ROLE_STATEMENT = """\
You draw small pieces of art for Animama, an AI Avatar companion app, as restricted static SVG. You have no persona \
and you are not chatting: do the drawing task in the user message and nothing else.

Rules:
- Work only through the `submit_svg` tool, one tool call per response. Do not answer in prose, and never put an SVG \
in message text.
- The SVG is one self-contained static image: its root is `<svg xmlns="http://www.w3.org/2000/svg">` with a \
`viewBox`, the background is transparent, and the subject is centred and fills most of a square canvas.
- Use only these elements: {elements}.
- Use only these attributes: {attributes}.
- No `style` attribute or `<style>` element, no script, text, embedded image, filter, animation or event handler, \
and no DOCTYPE, entity or processing instruction. An `href` or a `url(...)` may only name an element of the same \
image (`#id`). Write colours in the paint attributes.
- When the tool result lists problems, fix exactly those and call the tool again. A pass has at most four responses."""


def _sections(text: str) -> list[tuple[str | None, str]]:
    """Split Markdown at its level-two headings: each title and its text, the part before the first under ``None``.

    A heading inside a code fence is text, not a heading.
    """

    parts: list[tuple[str | None, list[str]]] = [(None, [])]
    fenced = False
    for line in text.splitlines():
        if line.lstrip().startswith("```"):
            fenced = not fenced
        heading = None if fenced else _SECTION_HEADING.fullmatch(line)
        if heading:
            parts.append((heading.group(1), [line]))
        else:
            parts[-1][1].append(line)
    return [(title, "\n".join(lines).strip()) for title, lines in parts]


def guidance_text(source: GuidanceSource) -> str:
    """One guidance source as it is sent. A section the source names must exist, so a renamed one is noticed."""

    try:
        text = (SKILLS_DIR / source.path).read_text(encoding="utf-8")
    except (OSError, UnicodeError) as error:
        raise ProbeError(f"The guidance file {source.path} could not be read.") from error
    named = (*source.only, *source.without)
    if not named:
        return text.strip()
    sections = _sections(text)
    titles = {title for title, _ in sections}
    missing = [title for title in named if title not in titles]
    if missing:
        raise ProbeError(f'The guidance file {source.path} has no section named "{missing[0]}".')
    if source.only:
        # Sections lifted out of a skill lose its title, so say where they are from.
        kept = [body for title, body in sections if title in source.only]
        return "\n\n".join([f"# From the {Path(source.path).parent.name} skill", *kept])
    return "\n\n".join(body for title, body in sections if title not in source.without and body)


def effect_guidance(kind: str) -> str:
    """The guidance for one kind of effect: its skill's references and decision rules, then the art sections."""

    return "\n\n".join(guidance_text(source) for source in KINDS[kind].guidance)


def system_message(kind: str) -> str:
    """The role statement for one kind of effect, then that kind's guidance."""

    known = KINDS[kind]
    role = ROLE_STATEMENT.format(
        label=known.label, writes=known.writes, extra_rule=_AVATAR_RULE if kind == "avatar" else ""
    )
    return f"{role}\n\n{effect_guidance(kind)}"


def svg_system_message() -> str:
    """The SVG pass's whole system text: the validator's own lists of elements and attributes."""

    # Read from the validator, so the model is told exactly what it admits.
    return SVG_ROLE_STATEMENT.format(
        elements=", ".join(sorted(content_svg._ELEMENTS)), attributes=", ".join(sorted(content_svg._ATTRIBUTES))
    )


# --- Included content the model may read or name ------------------------------------


def _read_json_object(path: Path, label: str) -> JsonObject:
    return gesture_probe._read_json_object(path, label)


def _files_in(folder: Path, prefix: str) -> dict[str, Path]:
    """The PNG files of an Included folder, by the name an effect gives them."""

    files = {f"{prefix}{path.name}": path for path in sorted(folder.glob("*.png")) if path.is_file()}
    if not files:
        raise ProbeError(f"No built-in images were found in {folder}.")
    return files


def _particle_settings(descriptor: Mapping[str, Any]) -> object:
    """A Particle Effect descriptor's ``runtime_defaults.slots.particle_vfx``, or ``None`` when it has none."""

    value: object = descriptor
    for key in ("runtime_defaults", "slots", "particle_vfx"):
        value = value.get(key) if isinstance(value, dict) else None
    return value


def read_example(kind: str, name: str) -> JsonObject:
    """One Included effect as a worked example: its descriptor without Library metadata.

    A Particle Effect's example also holds its manifest. ``name`` is one of
    the kind's listed examples, never a path the model chose.
    """

    folder = KINDS[kind].examples_dir / name
    descriptor = _read_json_object(folder / f"{name}.json", "example")
    shown = {key: value for key, value in descriptor.items() if key not in _EXAMPLE_HIDDEN_FIELDS}
    definition = shown.get("definition")
    if isinstance(definition, dict):
        # The alias names a sound dependency, which is not shown: a draft that copied it would be refused.
        shown["definition"] = {key: value for key, value in definition.items() if key != "soundAlias"}
    if kind != "particle":
        return shown
    return {"descriptor": shown, "particle.json": _read_json_object(folder / "particle.json", "example manifest")}


# --- The tools the model is offered -------------------------------------------------


def _function_tool(name: str, description: str, properties: JsonObject, required: Sequence[str]) -> JsonObject:
    """One function tool in the shape ``animama.app.generation.tools`` sends; not strict, as values are free JSON."""

    return {
        "type": "function",
        "function": {
            "name": name,
            "description": description,
            "strict": False,
            "parameters": {
                "type": "object",
                "properties": properties,
                "required": list(required),
                "additionalProperties": False,
            },
        },
    }


def _string(description: str) -> JsonObject:
    return {"type": "string", "description": description}


def _art_property(kind: str) -> JsonObject:
    return {
        "type": "array",
        "maxItems": MAX_ART_SLOTS,
        "description": "One art slot for each image the effect names; empty when it names none.",
        "items": {
            "type": "object",
            "properties": {
                "name": _string(f"The image's name: {KINDS[kind].art_names}."),
                "use": {
                    "type": "string",
                    "enum": list(ART_USES),
                    "description": "What the image is for; it sets the art budget.",
                },
                "route": {
                    "type": "string",
                    "enum": list(ART_ROUTES),
                    "description": (
                        "image_model: an image model draws it from `prompt`. svg: you draw it now, in `svg`. "
                        "included: an image the app already has, when the task lists any."
                    ),
                },
                "prompt": _string("For image_model: the whole art prompt, following the prompt template."),
                "style": {
                    "type": "string",
                    "enum": list(ART_STYLES),
                    "description": "The house style: ink or marker for drawn symbols, glossy for particle art, "
                    "flat for Scene motifs.",
                },
                "svg": _string("For svg: the whole restricted static SVG document."),
            },
            "required": ["name", "use", "route"],
            "additionalProperties": False,
        },
    }


def tool_definitions(kind: str, offered: Sequence[str], examples: Sequence[str]) -> tuple[JsonObject, ...]:
    """The definitions a pass sends: the tools it offers, for its kind, naming the examples it may read."""

    if kind == "svg":
        submit_svg = _function_tool(
            "submit_svg",
            "Submit the SVG image. It is validated: a valid image ends the task, and an invalid one returns the "
            "problems to fix.",
            {
                "name": _string("A plain file name ending .svg, for example cherry-blossom.svg."),
                "svg": _string("The whole SVG document."),
                "note": _string("What you drew and anything you are unsure of, in one or two sentences."),
            },
            ("name", "svg", "note"),
        )
        return (submit_svg,)
    known = KINDS[kind]
    content: JsonObject = (
        {
            "settings": {"type": "object", "description": "The `runtime_defaults.slots.particle_vfx` settings."},
            "manifest": {"type": "object", "description": "The whole three.quarks manifest (`particle.json`)."},
        }
        if kind == "particle"
        else {"definition": {"type": "object", "description": f"The whole {known.label} definition."}}
    )
    example = {"name": {"type": "string", "enum": list(examples)}}
    definitions = {
        "submit_effect": _function_tool(
            "submit_effect",
            "Submit the whole effect. It is validated: a valid submission ends the task, and an invalid one changes "
            "nothing and returns the problems to fix.",
            {
                "name": _string('The display name, for example "Sweat Drop": letters, digits, spaces, ., _ and -.'),
                "description": _string("What the effect shows and when it fits, in one or two sentences."),
                **content,
                "art": _art_property(kind),
                "note": _string("What you made and anything you are unsure of, in one or two sentences."),
            },
            (*known.fields, "note"),
        ),
        "edit_effect": _function_tool(
            "edit_effect",
            "Change the current effect, then validate it. A valid result ends the task; otherwise the effect is "
            "left as it was and the problems are returned. To insert into the middle of an array, set the whole "
            "array. A parent object must exist before a value is set inside it.",
            {
                "operations": {
                    "type": "array",
                    "minItems": 1,
                    "description": "Changes to the effect, applied in order.",
                    "items": {
                        "type": "object",
                        "properties": {
                            "op": {"type": "string", "enum": ["set", "remove"]},
                            "path": _string(
                                f"A JSON Pointer (RFC 6901) into the effect, whose fields are "
                                f"{', '.join(known.fields)}: for example /description or /art/0/prompt. A last token "
                                "of - appends to an array."
                            ),
                            "value": {"description": 'The JSON value to store; required for "set".'},
                        },
                        "required": ["op", "path"],
                        "additionalProperties": False,
                    },
                },
                "note": _string("What you changed and why, in one or two sentences."),
            },
            ("operations", "note"),
        ),
        "accept_effect": _function_tool(
            "accept_effect",
            "Accept the current effect unchanged. This ends the task.",
            {"note": _string("What you saw in the frames, in one or two sentences.")},
            ("note",),
        ),
        "read_effect_example": _function_tool(
            "read_effect_example",
            f"Read one Included {known.label} as a worked example.",
            example,
            ("name",),
        ),
        "start_from_example": _function_tool(
            "start_from_example",
            f"Copy one Included {known.label}'s settings and manifest into the draft and read the copy. The task "
            "goes on: change the copy with edit_effect.",
            example,
            ("name",),
        ),
    }
    return tuple(definitions[name] for name in offered)


@dataclass
class Draft:
    """What a pass has so far, and what its tools may read while they validate a call."""

    kind: str
    """``avatar``, ``particle`` or ``scene``; ``svg`` for the pass that draws one image."""
    scratch: Path
    """The out folder: SVG text is written here for as long as the validator reads it."""
    examples: tuple[str, ...] = ()
    """The Included examples this pass may read."""
    project: JsonObject | None = None
    """The effect with the fields the tools take. Only a call that validated, or ``start_from_example``, sets it."""
    included_art: dict[str, Path] = field(default_factory=dict)
    """Images an ``included`` art slot may name, and where each is."""
    builtin_textures: frozenset[str] = frozenset()
    """The creator's own particle textures, which a manifest may name without an art slot."""
    sound_aliases: frozenset[str] = frozenset()
    """The sounds the source effect of a repair or a review declares."""
    descriptor: JsonObject = field(default_factory=dict)
    """The source effect's descriptor, whose other fields the saved effect keeps."""
    svg_name: str = ""
    svg_text: str = ""
    note: str = ""
    outcome: str | None = None
    """Set by the tool call that ends the pass: ``submitted``, ``edited`` or ``accepted``."""


def _quoted(value: object) -> str:
    """A name the model wrote, cut short and quoted for a problem, with anything outside ASCII escaped."""

    return json.dumps(str(value)[:MAX_QUOTED_LENGTH])


def _note(arguments: Mapping[str, Any]) -> str:
    """The call's note, cut to its limit. A note is never a reason to refuse a call."""

    note = arguments.get("note")
    return note.strip()[:MAX_NOTE_LENGTH] if isinstance(note, str) else ""


def _compact(value: object) -> str:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def _sendable(text: str) -> str:
    """``text`` as a request can carry it: an unpaired surrogate the model wrote becomes its escape."""

    return text.encode("utf-8", "backslashreplace").decode("utf-8")


# --- Validation ----------------------------------------------------------------------


def svg_problems(text: object, scratch: Path) -> list[str]:
    """Why ``text`` is not restricted static SVG, as the app's validator judges a file holding it."""

    if not isinstance(text, str) or not text.strip():
        return ["svg must be the SVG document as a string"]
    try:
        data = text.encode("utf-8")
    except UnicodeError:
        return ["svg holds a character that cannot be stored (an unpaired surrogate)"]
    if len(data) > MAX_SVG_BYTES:
        return [f"svg must be at most {MAX_SVG_BYTES // 1024} KiB"]
    handle, name = tempfile.mkstemp(dir=scratch, prefix=".svg-check-", suffix=".svg")
    path = Path(name)
    try:
        with os.fdopen(handle, "wb") as file:
            file.write(data)
        return [f"svg: {diagnostic.message}" for diagnostic in content_svg.validate_svg_file(path)]
    finally:
        path.unlink(missing_ok=True)


def named_images(kind: str, project: Mapping[str, Any]) -> list[str]:
    """Every image file the effect names, in order and once each.

    Reads defensively: a part that is not shaped as the format says names
    none, and its own validation reports it.
    """

    found: list[object] = []
    if kind == "particle":
        manifest = project.get("manifest")
        images = manifest.get("images") if isinstance(manifest, dict) else None
        if isinstance(images, list):
            found = [image.get("url") for image in images if isinstance(image, dict)]
    else:
        definition = project.get("definition")
        if not isinstance(definition, dict):
            return []
        if kind == "avatar":
            art = definition.get("art")
            if isinstance(art, dict):
                found = [art.get("image"), art.get("otherEyeImage")]
        else:
            tile, scatters = definition.get("tile"), definition.get("scatters")
            if isinstance(tile, dict):
                found.append(tile.get("image"))
            for layer in (definition.get("marquee"), *(scatters if isinstance(scatters, list) else ())):
                items = layer.get("items") if isinstance(layer, dict) else None
                if isinstance(items, list):
                    found.extend(item.get("image") for item in items if isinstance(item, dict))
    return list(dict.fromkeys(name for name in found if isinstance(name, str)))


def avatar_problems(definition: object, sound_aliases: frozenset[str]) -> list[str]:
    """Why an Avatar Effect definition is refused: the app's contract, the whole-part rule and its sound."""

    if not isinstance(definition, dict):
        return ["definition must be a JSON object"]
    problems: list[str] = []
    attachment = definition.get("attachment")
    if (
        isinstance(attachment, dict)
        and attachment.get("kind") == "face_surface"
        and attachment.get("area") in WHOLE_PART_AREAS
    ):
        problems.append(WHOLE_PART_REFUSAL)
    if len(_compact(definition).encode("utf-8", "backslashreplace")) > MAX_DEFINITION_BYTES:
        problems.append(f"definition must be at most {MAX_DEFINITION_BYTES // 1024} KiB")
    try:
        AvatarEffectDefinitionV2.model_validate(definition)
    except ValidationError as error:
        for entry in error.errors(include_url=False, include_input=False):
            path = avatar_effect_error_path(tuple(entry["loc"]))
            message = str(entry["msg"]).removeprefix("Value error, ")
            if entry["type"] == "value_error":
                path, message = avatar_effect_value_error(path, message)
            problems.append(f"{path}: {message}")
    alias = definition.get("soundAlias")
    if alias is not None and not (isinstance(alias, str) and alias in sound_aliases):
        problems.append(SOUND_REFUSAL)
    return problems


def scene_problems(name: str, definition: object, images: Sequence[str], sound_aliases: frozenset[str]) -> list[str]:
    """Why a Scene Effect definition is refused, as Save's own check reports it.

    The check reads the definition in a Scene Effect document, which lists the
    effect's image files and its sounds. Every image the definition names is
    listed here, so that the art slots are compared with them in one place.
    """

    if not isinstance(definition, dict):
        return ["definition must be a JSON object"]
    document = SceneEffectDocumentV1(
        kind=ContentKind.SCENE_EFFECT,
        name=name,
        files=tuple(ContentFileDeclarationV1(path=image, role="image") for image in images),
        dependencies=tuple(
            ContentDependencyV1(ref=alias, kind=ContentKind.SOUND_EFFECT, alias=alias)
            for alias in sorted(sound_aliases)
        ),
        definition=definition,
    )
    return [f"definition: {diagnostic.message}" for diagnostic in validate_scene_effect_definition(document)]


def particle_problems(settings: object, manifest: object) -> list[str]:
    """Why a Particle Effect's settings and manifest are refused: their shape, size, emitters and sheet grids."""

    problems: list[str] = []
    if not isinstance(settings, dict):
        problems.append("settings must be a JSON object: the runtime_defaults.slots.particle_vfx settings")
    if not isinstance(manifest, dict):
        return [*problems, "manifest must be a JSON object: the three.quarks particle.json"]
    if len(_compact(manifest).encode("utf-8", "backslashreplace")) > MAX_MANIFEST_BYTES:
        problems.append(f"manifest must be at most {MAX_MANIFEST_BYTES // 1024} KiB of JSON")
    root = manifest.get("object")
    children = root.get("children") if isinstance(root, dict) else None
    emitters = [
        child
        for child in (children if isinstance(children, list) else ())
        if isinstance(child, dict) and child.get("type") == "ParticleEmitter"
    ]
    if not 1 <= len(emitters) <= MAX_EMITTERS:
        problems.append(
            f"manifest.object.children must hold 1 to {MAX_EMITTERS} ParticleEmitter nodes; it holds {len(emitters)}"
        )
    grid_issue = particle_grid_issue(manifest)
    if grid_issue:
        problems.append(f"manifest: {grid_issue}")
    return problems


def _is_art_name(kind: str, name: str) -> bool:
    """Whether ``name`` is a file an effect of this kind may name: a plain name, in ``textures/`` for a particle."""

    folder, _, file = name.rpartition("/")
    suffixes = (".png", ".svg") if kind == "scene" else (".png",)
    in_place = folder == ("textures" if kind == "particle" else "")
    return in_place and bool(_FILE_NAME.fullmatch(file)) and file.endswith(suffixes)


def art_problems(draft: Draft, art: object, images: Sequence[str]) -> list[str]:
    """Why the art slots are refused: each slot's own fields, then slots against the images the effect names."""

    if not isinstance(art, list):
        return ["art must be an array of art slots, empty when the effect names no image"]
    if len(art) > MAX_ART_SLOTS:
        return [f"art must hold at most {MAX_ART_SLOTS} slots"]
    problems: list[str] = []
    names: list[str] = []
    for index, slot in enumerate(art):
        where = f"art[{index}]"
        if not isinstance(slot, dict):
            problems.append(f"{where} must be an object")
            continue
        unknown = sorted(set(slot) - ART_FIELDS)
        if unknown:
            problems.append(f"{where} has no field named {_quoted(unknown[0])}")
        name, route = slot.get("name"), slot.get("route")
        if not isinstance(name, str) or not _is_art_name(draft.kind, name):
            problems.append(f"{where}.name must be {KINDS[draft.kind].art_names}")
            continue
        if name in names:
            problems.append(f"{where}.name repeats {_quoted(name)}; give each image one slot")
        names.append(name)
        if slot.get("use") not in ART_USES:
            problems.append(f"{where}.use must be one of: {', '.join(ART_USES)}")
        if slot.get("style") is not None and slot.get("style") not in ART_STYLES:
            problems.append(f"{where}.style must be one of: {', '.join(ART_STYLES)}")
        if route != "svg" and slot.get("svg") is not None:
            problems.append(f"{where}.svg applies only to the svg route")
        prompt = slot.get("prompt")
        if name in draft.builtin_textures and route != "included":
            problems.append(
                f"{where}: {_quoted(name)} is a built-in creator texture; give your own art a name of its own, or "
                "use the included route"
            )
        elif route == "image_model":
            if not isinstance(prompt, str) or not prompt.strip() or len(prompt) > MAX_PROMPT_LENGTH:
                problems.append(f"{where}.prompt must be the art prompt, at most {MAX_PROMPT_LENGTH} characters")
        elif route == "svg":
            problems.extend(f"{where}.{problem}" for problem in svg_problems(slot.get("svg"), draft.scratch))
        elif route == "included":
            if name not in draft.included_art:
                problems.append(
                    f"{where}: the app has no image named {_quoted(name)} for this effect; use the image_model or "
                    "svg route"
                )
        else:
            problems.append(f"{where}.route must be one of: {', '.join(ART_ROUTES)}")
    source = "manifest" if draft.kind == "particle" else "definition"
    for image in images:
        if image not in names and image not in draft.builtin_textures:
            problems.append(f"art has no slot for {_quoted(image)}, which the {source} names")
    for name in names:
        if name not in images:
            problems.append(f"art lists {_quoted(name)}, which the {source} does not name")
    return problems


def project_problems(draft: Draft, project: object) -> list[str]:
    """Every reason the effect cannot be stored; empty when it is valid."""

    if not isinstance(project, dict):
        return ["the effect must be a JSON object"]
    fields = KINDS[draft.kind].fields
    unknown = sorted(set(project) - set(fields))
    if unknown:
        return [f"the effect has no field named {_quoted(unknown[0])}; its fields are {', '.join(fields)}"]
    try:
        _compact(project).encode("utf-8")
    except UnicodeError:
        return ["the effect holds a character that cannot be stored (an unpaired surrogate)"]
    problems: list[str] = []
    name, description = project.get("name"), project.get("description")
    if not isinstance(name, str) or not _EFFECT_NAME.fullmatch(name) or len(name) > MAX_NAME_LENGTH:
        problems.append(
            f"name must be 1 to {MAX_NAME_LENGTH} letters, digits, spaces, '.', '_' or '-', starting with a letter "
            "or digit"
        )
    if not isinstance(description, str) or not description.strip() or len(description) > MAX_DESCRIPTION_LENGTH:
        problems.append(f"description must be a non-empty string of at most {MAX_DESCRIPTION_LENGTH} characters")
    images = named_images(draft.kind, project)
    if draft.kind == "avatar":
        problems.extend(avatar_problems(project.get("definition"), draft.sound_aliases))
    elif draft.kind == "scene":
        problems.extend(scene_problems(str(name), project.get("definition"), images, draft.sound_aliases))
    else:
        problems.extend(particle_problems(project.get("settings"), project.get("manifest")))
    problems.extend(art_problems(draft, project.get("art"), images))
    return problems


# --- Tool handlers -------------------------------------------------------------------


def _submit_effect(draft: Draft, arguments: Mapping[str, Any]) -> ToolReply:
    project: JsonObject = {key: arguments.get(key) for key in KINDS[draft.kind].fields}
    for key in ("name", "description"):
        if isinstance(project[key], str):
            project[key] = project[key].strip()
    problems = project_problems(draft, project)
    if problems:
        return refused(problems)
    draft.project, draft.note, draft.outcome = project, _note(arguments), "submitted"
    return ToolReply("The effect is valid and was stored. The task is complete.")


def _edit_effect(draft: Draft, arguments: Mapping[str, Any]) -> ToolReply:
    if draft.project is None:
        return refused(["there is no effect to edit yet"])
    edited, problems = apply_operations(draft.project, arguments.get("operations"))
    problems = problems or project_problems(draft, edited)
    if problems:
        return refused(problems)
    draft.project, draft.note, draft.outcome = edited, _note(arguments), "edited"
    return ToolReply("The edit was applied and the effect is valid. The task is complete.")


def _accept_effect(draft: Draft, arguments: Mapping[str, Any]) -> ToolReply:
    if draft.project is None:
        return refused(["there is no effect to accept"])
    draft.note, draft.outcome = _note(arguments), "accepted"
    return ToolReply("The effect was accepted. The task is complete.")


def _example_name(draft: Draft, arguments: Mapping[str, Any]) -> str | None:
    """The example a call names, when this pass offers it. The name is a key into a fixed list, never a path."""

    name = arguments.get("name")
    return name if isinstance(name, str) and name in draft.examples else None


def _example_refusal(draft: Draft) -> ToolReply:
    return refused([f"name must be one of: {', '.join(draft.examples)}"])


def _read_effect_example(draft: Draft, arguments: Mapping[str, Any]) -> ToolReply:
    name = _example_name(draft, arguments)
    if name is None:
        return _example_refusal(draft)
    try:
        return ToolReply(_compact(read_example(draft.kind, name)))
    except ProbeError:
        return refused([f"the example {name} could not be read"])


def _start_from_example(draft: Draft, arguments: Mapping[str, Any]) -> ToolReply:
    """Make a copy of an Included Particle Effect the draft, unfinished: it has no name or description yet."""

    name = _example_name(draft, arguments)
    if name is None:
        return _example_refusal(draft)
    try:
        example = read_example(draft.kind, name)
    except ProbeError:
        return refused([f"the example {name} could not be read"])
    project: JsonObject = {
        "name": "",
        "description": "",
        "settings": _particle_settings(example["descriptor"]),
        "manifest": example["particle.json"],
    }
    # The example's own textures stand in until the model replaces them with art of its own.
    own = [image for image in named_images(draft.kind, project) if image not in draft.builtin_textures]
    project["art"] = [{"name": image, "use": "particle-texture", "route": "included"} for image in own]
    draft.included_art.update({image: KINDS[draft.kind].examples_dir / name / image for image in own})
    draft.project = project
    return ToolReply(
        f"The draft now holds this copy of {name}. It is not finished: set /name and /description, and change "
        "/settings, /manifest and /art to fit the request, with one edit_effect call. Each path is a JSON Pointer "
        f"into this object:\n{_compact(project)}"
    )


def _submit_svg(draft: Draft, arguments: Mapping[str, Any]) -> ToolReply:
    name, svg = arguments.get("name"), arguments.get("svg")
    problems: list[str] = []
    if not isinstance(name, str) or not _FILE_NAME.fullmatch(name) or not name.endswith(".svg"):
        problems.append("name must be a plain file name ending .svg: letters, digits, '.', '_' and '-'")
    problems.extend(svg_problems(svg, draft.scratch))
    if problems:
        return refused(problems)
    draft.svg_name, draft.svg_text = cast(str, name), cast(str, svg)
    draft.note, draft.outcome = _note(arguments), "submitted"
    return ToolReply("The SVG is valid and was stored. The task is complete.")


_TOOL_HANDLERS: Final[Mapping[str, Callable[[Draft, Mapping[str, Any]], ToolReply]]] = {
    "submit_effect": _submit_effect,
    "edit_effect": _edit_effect,
    "accept_effect": _accept_effect,
    "read_effect_example": _read_effect_example,
    "start_from_example": _start_from_example,
    "submit_svg": _submit_svg,
}


def run_tool(offered: Sequence[str], draft: Draft, call: ModelClientToolCall) -> ToolReply:
    """Run one tool call of a pass. A tool the pass does not offer, or malformed arguments, is refused."""

    if call.name not in offered:
        return refused([f"this task has no tool named {call.name[:MAX_QUOTED_LENGTH]}; use {' or '.join(offered)}"])
    if len(call.arguments) > MAX_ARGUMENTS_LENGTH:
        return refused(["the tool arguments are too large"])
    try:
        # A call without arguments is an empty object.
        arguments = json.loads(call.arguments) if call.arguments.strip() else {}
    except (ValueError, RecursionError):
        return refused(["the tool arguments are not valid JSON"])
    if not isinstance(arguments, dict):
        return refused(["the tool arguments must be a JSON object"])
    return _TOOL_HANDLERS[call.name](draft, arguments)


# --- Prompts -------------------------------------------------------------------------


def _art_instructions(draft: Draft) -> str:
    known = KINDS[draft.kind]
    source = "manifest" if draft.kind == "particle" else "definition"
    lines = [
        f"`art` holds one slot for each image the {source} names, named exactly as it is named there "
        f"({known.art_names}), and nothing else. Each slot has its `use` (the art budget), its `route` and a "
        "`style`: with `image_model` write the whole `prompt` from the prompt template; with `svg` write the "
        "image yourself as restricted static SVG in `svg` (flat shapes and gradients only)."
    ]
    if draft.builtin_textures:
        lines.append(
            "The manifest may name a built-in creator texture without an art slot: "
            f"{', '.join(sorted(draft.builtin_textures))}."
        )
    # Built-in Scene stickers, and the art a repaired or reviewed effect already has.
    others = sorted(set(draft.included_art) - draft.builtin_textures)
    if others:
        lines.append(f"With the `included` route a slot may name an image the app already has: {', '.join(others)}.")
    return " ".join(lines)


def write_message(draft: Draft, request: str, approach: str) -> str:
    known = KINDS[draft.kind]
    content = (
        "`settings` (the `runtime_defaults.slots.particle_vfx` object) and `manifest` (the whole `particle.json`)"
        if draft.kind == "particle"
        else "`definition` (the whole definition)"
    )
    examples = ", ".join(draft.examples)
    parts = [f"Author one {known.label} for this request:\n\n{request}"]
    if approach == "example":
        parts.append(
            f"Start from an Included {known.label}: call `start_from_example` ({examples}) to copy its settings and "
            "manifest into the draft and read the copy, then make it fit the request with one `edit_effect` call "
            "that sets `/name` and `/description` and changes whatever else must change. You may instead submit a "
            f"whole effect with `submit_effect`: `name`, `description`, {content}, `art` and a `note`."
        )
    else:
        parts.append(
            f"Submit the whole effect with `submit_effect`: `name`, `description`, {content}, `art` and a `note`. "
            f"You may first read one Included {known.label} with `read_effect_example` ({examples})."
        )
    parts.append(_art_instructions(draft))
    parts.append("Each tool call uses one of your four responses.")
    return "\n\n".join(parts)


def repair_message(draft: Draft, findings: str) -> str:
    known = KINDS[draft.kind]
    return (
        f"The {known.label} below was checked on both Included Avatars, and the findings follow it. Fix every FAIL "
        "finding. Fix a WARN finding only where that does not change what the effect shows. Change nothing else.\n\n"
        "Make the correction with one `edit_effect` call that holds every operation needed, or submit the whole "
        "corrected effect with `submit_effect`. Each `path` is a JSON Pointer into the effect below; array indexes "
        "count from 0. Either way, say in `note` what you changed.\n\n"
        f"{_art_instructions(draft)}\n\nEffect:\n{_compact(draft.project)}\n\nFindings:\n{findings.strip()}"
    )


def review_message(draft: Draft, sheet_count: int) -> str:
    known = KINDS[draft.kind]
    return (
        f"The {sheet_count} image(s) above are contact sheets of the {known.label} below, rendered on the Included "
        "Avatars: each tile is one view at one time. Look for what reads wrong: art that is missing, misplaced, the "
        "wrong size, hidden behind the Avatar or covering the face, colours that do not read, or motion and timing "
        "that do not show what the description says. If the effect reads well, call `accept_effect`. Otherwise make "
        "one correction with a single `edit_effect` call; each `path` is a JSON Pointer into the effect, and array "
        "indexes count from 0. Either way, say in `note` what you saw.\n\n"
        f"Effect:\n{_compact(draft.project)}"
    )


def svg_message(request: str) -> str:
    return (
        f"Draw this as one restricted static SVG image:\n\n{request}\n\n"
        "Submit it with `submit_svg`: a `name` ending .svg, the whole document in `svg` and a `note`. Each tool call "
        "uses one of your four responses."
    )


# --- A pass, ready to send -------------------------------------------------------------


@dataclass(frozen=True)
class EffectPass:
    """One pass, ready to send: its prompts, its tools, the draft it starts from and its inputs."""

    label: str
    """Names the pass's files when it stores no effect, such as ``avatar-write``."""
    system: str
    content: str | list[JsonObject]
    offered: tuple[str, ...]
    draft: Draft
    images: Mapping[str, ModelClientImage] = field(default_factory=dict)
    inputs: JsonObject = field(default_factory=dict)
    """What the details file records about the pass's inputs; never prompt text for the terminal."""


def new_draft(kind: str, out: Path) -> Draft:
    """An empty draft of one kind, knowing the built-in images an effect of that kind may name."""

    draft = Draft(kind=kind, scratch=out)
    if kind == "scene":
        draft.included_art = _files_in(STICKERS_DIR, "")
    elif kind == "particle":
        draft.included_art = _files_in(BUILTIN_TEXTURES_DIR, "textures/")
        draft.builtin_textures = frozenset(draft.included_art)
    return draft


def _default_use(kind: str, project: Mapping[str, Any], image: str) -> str:
    """The art budget of an image a source folder holds without an art plan, from where the effect uses it."""

    if kind == "particle":
        return "particle-texture"
    definition = project.get("definition")
    definition = definition if isinstance(definition, dict) else {}
    if kind == "scene":
        tile = definition.get("tile")
        return "scene-tile" if isinstance(tile, dict) and tile.get("image") == image else "scene-sticker"
    art, attachment = definition.get("art"), definition.get("attachment")
    if isinstance(art, dict) and art.get("flipbook") is not None:
        return "flipbook"
    attached = attachment.get("kind") if isinstance(attachment, dict) else None
    return {"face_surface": "surface", "body": "body", "sticker": "sticker", "silhouette": "silhouette"}.get(
        attached if isinstance(attached, str) else "", "landmark"
    )


def load_effect_folder(draft: Draft, folder: Path) -> None:
    """Fill the draft of a repair or a review from an effect folder.

    The effect's art slots come from the folder's art plan when an earlier
    pass wrote one; otherwise each image the effect names is a slot for the
    file the folder already holds.
    """

    known = KINDS[draft.kind]
    folder = folder.resolve()
    descriptor = _read_json_object(folder / f"{folder.name}.json", "effect descriptor")
    if descriptor.get("content_type") != known.content_type:
        raise ProbeError(f"The folder {folder} does not hold a {known.label}.")
    project: JsonObject = {"name": descriptor.get("name"), "description": descriptor.get("description")}
    if draft.kind == "particle":
        project["settings"] = _particle_settings(descriptor)
        project["manifest"] = _read_json_object(folder / "particle.json", "particle manifest")
    else:
        project["definition"] = descriptor.get("definition")
    images = named_images(draft.kind, project)
    plan_file = folder / ART_PLAN_FILE
    if plan_file.exists():
        slots = _read_json_object(plan_file, "art plan").get("slots")
        if not isinstance(slots, list) or not all(isinstance(slot, dict) for slot in slots):
            raise ProbeError(f"The art plan {plan_file} does not hold a list of art slots.")
        project["art"] = [{key: value for key, value in slot.items() if key in ART_FIELDS} for slot in slots]
    else:
        project["art"] = [
            {"name": image, "use": _default_use(draft.kind, project, image), "route": "included"}
            for image in images
            if image not in draft.builtin_textures
        ]
    # Art the folder already holds can stay under the included route.
    draft.included_art.update(
        {image: folder / image for image in images if _is_art_name(draft.kind, image) and (folder / image).is_file()}
    )
    dependencies = descriptor.get("dependencies")
    draft.sound_aliases = frozenset(
        alias
        for dependency in (dependencies if isinstance(dependencies, list) else ())
        if isinstance(dependency, dict) and dependency.get("content_type") == "sound_effect"
        for alias in (dependency.get("alias") or dependency.get("ref"),)
        if isinstance(alias, str)
    )
    draft.descriptor, draft.project = descriptor, project


def plan_pass(args: argparse.Namespace, out: Path) -> EffectPass:
    """Read a subcommand's input files and build its prompts."""

    if args.command == "svg":
        request = SVG_REQUESTS.get(args.request, args.request)
        return EffectPass(
            label="svg",
            system=svg_system_message(),
            content=svg_message(request),
            offered=PASS_TOOLS["svg"],
            draft=Draft(kind="svg", scratch=out),
            inputs={"request": request},
        )
    kind: str = args.kind
    draft = new_draft(kind, out)
    if args.command == "write":
        if args.approach == "example" and kind != "particle":
            raise ProbeError("--approach example applies to --kind particle only.")
        request, reference = KINDS[kind].requests.get(args.request, (args.request, None))
        # A built-in request does not offer the Included effect that answers it.
        draft.examples = tuple(name for name in KINDS[kind].examples if name != reference)
        return EffectPass(
            label=f"{kind}-write",
            system=system_message(kind),
            content=write_message(draft, request, args.approach),
            offered=PASS_TOOLS["write-example" if args.approach == "example" else "write"],
            draft=draft,
            inputs={"request": request, "approach": args.approach},
        )
    load_effect_folder(draft, args.folder)
    inputs: JsonObject = {"source_folder": str(args.folder)}
    if args.command == "repair":
        findings = gesture_probe._read_text(args.findings, "findings file")
        return EffectPass(
            label=f"{kind}-repair",
            system=system_message(kind),
            content=repair_message(draft, findings),
            offered=PASS_TOOLS["repair"],
            draft=draft,
            inputs=inputs,
        )
    if len(args.sheet) > MAX_REVIEW_SHEETS:
        raise ProbeError(f"At most {MAX_REVIEW_SHEETS} sheets can be sent.")
    parts, images = gesture_probe._read_sheets(args.sheet)
    return EffectPass(
        label=f"{kind}-review",
        system=system_message(kind),
        content=[*parts, {"type": "text", "text": review_message(draft, len(parts))}],
        offered=PASS_TOOLS["review"],
        draft=draft,
        images=images,
        inputs={**inputs, "sheets": len(parts)},
    )


def first_request(model: str, plan: EffectPass, *, effort: str | None, timeout: float) -> ModelClientRequest:
    """The pass's fresh request: guidance as the system message, the task as the one user message.

    Built as the Gesture probe builds its own: the limits stop the client
    retrying a request, which keeps one counted request to one sent.
    """

    tools = tool_definitions(plan.draft.kind, plan.offered, plan.draft.examples)
    return ModelClientRequest(
        model_provider=gesture_probe.model_row(model, effort),
        prompt=DirectChatPrompt(
            messages=({"role": "system", "content": plan.system}, {"role": "user", "content": plan.content}),
            tools=cast(Any, tools),
            tool_choice="auto",
            parallel_tool_calls=False,
            prompt_cache_key=PROMPT_CACHE_KEY,
            reasoning_effort=cast(ChatCompletionReasoningEffort | None, effort),
        ),
        limits=ModelCallLimits(max_output_tokens=gesture_probe.UNSENT_MAX_OUTPUT_TOKENS, timeout_seconds=timeout),
        images=plan.images,
    )


# --- Running a pass ----------------------------------------------------------------------


async def run_rounds(
    client: ModelClient, request: ModelClientRequest, plan: EffectPass, budget: gesture_probe.RequestBudget
) -> gesture_probe.PassResult:
    """Run a pass: at most four rounds, each answered by one tool call, until a call ends it.

    The Gesture probe's loop with this probe's tools and round limit: a round
    is one request, counted against the budget before it is sent, and only the
    first tool call of a response is run.
    """

    result = gesture_probe.PassResult()
    draft = plan.draft
    for _ in range(MAX_ROUNDS):
        try:
            budget.spend()
        except gesture_probe.BudgetExhausted:
            result.outcome = "budget_exhausted"
            return result
        started = time.monotonic()
        try:
            final = await gesture_probe.final_of(client, request)
        except ModelClientError as error:
            if budget.refused:
                # The client would have sent again after a refused token, and no request was left for it.
                result.outcome = "budget_exhausted"
                return result
            result.outcome = "model_error"
            result.error = {
                "code": error.code or "unknown",
                "category": model_error_category(error.code, error.raw_metadata),
                "seconds": round(time.monotonic() - started, 2),
            }
            result.error_detail = {"message": str(error), "metadata": dict(error.raw_metadata or {})}
            return result
        record = gesture_probe.RoundRecord(
            seconds=round(time.monotonic() - started, 2),
            tokens=gesture_probe._tokens(final),
            usage_reported=final.usage_reported,
            text=final.text,
        )
        result.rounds.append(record)
        if not final.tool_calls:
            result.outcome = "no_tool_call"
            return result
        call, *others = final.tool_calls
        try:
            reply = run_tool(plan.offered, draft, call)
        except Exception:
            # The request is already counted, so a defect met on odd arguments must not lose the round.
            # The text is fixed: an exception's own wording could quote the model.
            reply = refused([TOOL_FAILED])
        # A problem can quote what the model wrote, which a request must still be able to carry.
        output = _sendable(reply.output)
        record.tool, record.arguments, record.result, record.problems = (
            call.name,
            call.arguments,
            output,
            reply.problems,
        )
        if draft.outcome is not None:
            result.outcome = draft.outcome
            return result
        ignored = ignored_call_reply().output
        request = gesture_probe.next_round_request(
            request, final, [(call, output), *((other, ignored) for other in others)]
        )
    return result


# --- Output ------------------------------------------------------------------------------


def _write_json(path: Path, value: object) -> None:
    """Write pretty JSON. An unpaired surrogate in recorded model text is written as its escape, not refused."""

    text = json.dumps(value, ensure_ascii=False, indent=2, default=str) + "\n"
    path.write_bytes(text.encode("utf-8", "backslashreplace"))


def _free_stem(out: Path, stem: str) -> str:
    """``stem``, or ``stem-2``, ``stem-3`` and so on when an earlier pass saved under it, so nothing is overwritten."""

    candidate, number = stem, 1
    while any((out / f"{candidate}{suffix}").exists() for suffix in ("", ".svg", ".pass.json", ".details.json")):
        number += 1
        candidate = f"{stem}-{number}"
    return candidate


def _shown_path(path: Path) -> str:
    """A source file's path for the art plan: from the repository root when it is inside the repository."""

    return str(path.relative_to(REPO_ROOT)) if path.is_relative_to(REPO_ROOT) else str(path)


def effect_descriptor(draft: Draft, project: Mapping[str, Any], stem: str) -> JsonObject:
    """The descriptor of a valid effect, in the shape its skill's effect-folder reference gives.

    A repaired or reviewed effect keeps the other fields its source descriptor had.
    """

    known = KINDS[draft.kind]
    role = "texture" if draft.kind == "particle" else "image"
    # A built-in creator texture is the creator's own file, not one of the effect's.
    art_files = [
        {"path": slot["name"], "role": role} for slot in project["art"] if slot["name"] not in draft.builtin_textures
    ]
    descriptor: JsonObject = {
        **({} if draft.kind == "avatar" else {"schema_version": 1}),
        **draft.descriptor,
        "content_type": known.content_type,
        "name": project["name"],
        "description": project["description"],
    }
    if draft.kind == "particle":
        defaults = descriptor.get("runtime_defaults")
        defaults = defaults if isinstance(defaults, dict) else {}
        slots = defaults.get("slots")
        descriptor["runtime_defaults"] = {
            "schema_version": 1,
            "runtime_id": stem,
            **defaults,
            "slots": {**(slots if isinstance(slots, dict) else {}), "particle_vfx": project["settings"]},
        }
        descriptor["files"] = [{"path": "particle.json", "role": "manifest"}, *art_files]
        return descriptor
    descriptor["definition"] = project["definition"]
    # An Avatar Effect draft needs no file list; a source that had one keeps it current.
    if draft.kind == "scene" or "files" in descriptor:
        descriptor["files"] = art_files
    return descriptor


def write_effect_folder(folder: Path, draft: Draft, project: Mapping[str, Any]) -> list[str]:
    """Write a valid effect as an effect folder with its art plan, and return the art files still to be made.

    Art the model drew as SVG is written; when the effect names a PNG, the SVG
    is written beside that name as the source a later step rasterizes. No
    other image is created here.
    """

    folder.mkdir()
    _write_json(folder / f"{folder.name}.json", effect_descriptor(draft, project, folder.name))
    if draft.kind == "particle":
        _write_json(folder / "particle.json", project["manifest"])
    slots: list[JsonObject] = []
    for slot in project["art"]:
        entry = dict(slot)
        if slot["route"] == "svg":
            file = PurePosixPath(slot["name"]).with_suffix(".svg")
            target = folder / file
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(slot["svg"], encoding="utf-8")
            entry["file"] = str(file)
        elif slot["route"] == "included":
            entry["source"] = _shown_path(draft.included_art[slot["name"]])
        slots.append(entry)
    missing = [
        slot["name"]
        for slot in project["art"]
        if slot["name"] not in draft.builtin_textures and not (folder / slot["name"]).is_file()
    ]
    _write_json(folder / ART_PLAN_FILE, {"kind": draft.kind, "slots": slots, "missing": missing})
    return missing


def _output_stem(draft: Draft) -> str:
    """The name a stored result is saved under: the folder Local content would use, or the SVG's own name."""

    if draft.kind == "svg":
        return draft.svg_name.removesuffix(".svg")
    name = str((draft.project or {}).get("name"))
    return name.lower().replace(" ", "-").replace("_", "-")


def save_and_report(
    args: argparse.Namespace,
    out: Path,
    plan: EffectPass,
    result: gesture_probe.PassResult,
    budget: gesture_probe.RequestBudget,
) -> JsonObject:
    """Save the pass's files under ``out`` and return the report for the terminal.

    The effect folder is written only when the pass ended well and the effect
    is valid. The pass and details files are written whenever a response
    arrived or a request failed, so a failed pass's output is not lost with
    its plan requests.
    """

    draft = plan.draft
    tokens: dict[str, int] = {}
    for record in result.rounds:
        for key, count in record.tokens.items():
            tokens[key] = tokens.get(key, 0) + count
    report: JsonObject = {
        "subcommand": args.command,
        "kind": draft.kind,
        "model": args.model,
        "effort": args.effort,
        **{key: value for key, value in plan.inputs.items() if key in {"approach", "sheets"}},
        "outcome": result.outcome,
        "rounds": len(result.rounds),
        "tools": [record.tool for record in result.rounds],
        "problem_count": sum(len(record.problems) for record in result.rounds),
        "per_round": [
            {
                "tool": record.tool,
                "seconds": record.seconds,
                "tokens": record.tokens,
                "usage_reported": record.usage_reported,
                "problems": record.problems,
            }
            for record in result.rounds
        ],
        "tokens": tokens,
        "seconds": round(sum(record.seconds for record in result.rounds), 2),
    }
    if result.error is not None:
        report["error"] = result.error
    saved: dict[str, str | None] = {"folder": None, "svg": None, "art_plan": None, "pass": None, "details": None}
    if result.rounds or result.error is not None:
        succeeded = result.outcome in gesture_probe.SUCCESS_OUTCOMES
        project = draft.project
        if succeeded and project is not None:
            # An accepted effect is stored as it came; one that is not valid cannot be written as a folder.
            report["effect_valid"] = succeeded = not project_problems(draft, project)
        stem = _free_stem(out, _output_stem(draft) if succeeded else plan.label)
        if succeeded and project is not None:
            report["missing_art"] = write_effect_folder(out / stem, draft, project)
            saved["folder"], saved["art_plan"] = str(out / stem), str(out / stem / ART_PLAN_FILE)
        elif succeeded:
            (out / f"{stem}.svg").write_text(draft.svg_text, encoding="utf-8")
            saved["svg"] = str(out / f"{stem}.svg")
        saved["pass"], saved["details"] = str(out / f"{stem}.pass.json"), str(out / f"{stem}.details.json")
    report["saved"] = saved
    report["requests_used"] = budget.used
    report["max_requests"] = budget.maximum
    if saved["pass"] is not None and saved["details"] is not None:
        _write_json(Path(saved["pass"]), report)
        _write_json(
            Path(saved["details"]),
            {
                **plan.inputs,
                "note": draft.note,
                "system": plan.system,
                "user": plan.content,
                "tools": list(plan.offered),
                "error_detail": result.error_detail,
                "rounds": [
                    {"tool": record.tool, "arguments": record.arguments, "result": record.result, "text": record.text}
                    for record in result.rounds
                ],
            },
        )
    return report


# --- Command line ------------------------------------------------------------------------


async def run_pass(
    args: argparse.Namespace,
    session_factory: gesture_probe.SessionFactory,
    client_factory: gesture_probe.ClientFactory,
) -> int:
    """Run one subcommand's pass and print its report. Returns 0 only when the pass stored a valid result."""

    out = gesture_probe.prepare_out_dir(args.out)
    budget = gesture_probe.RequestBudget.load(args.budget_file, args.max_requests)
    plan = plan_pass(args, out)
    request = first_request(args.model, plan, effort=args.effort, timeout=args.timeout)
    if budget.used >= budget.maximum:
        # Nothing can be sent, so the session is not even opened.
        result = gesture_probe.PassResult(outcome="budget_exhausted")
    else:
        async with session_factory() as session:
            await gesture_probe.require_signed_in(session)
            client = client_factory(gesture_probe.CountedSession(session, budget), args.timeout)
            try:
                result = await run_rounds(client, request, plan, budget)
            finally:
                await client.aclose()
    report = save_and_report(args, out, plan, result, budget)
    print(json.dumps(report, separators=(",", ":")))
    if result.outcome == "budget_exhausted":
        print(
            f"error: the request budget is used up ({budget.used} of {budget.maximum}); nothing more was sent.",
            file=sys.stderr,
        )
    elif result.error is not None:
        print(f"error: the model request failed: {result.error['code']} ({result.error['category']}).", file=sys.stderr)
    stored = result.outcome in gesture_probe.SUCCESS_OUTCOMES and report.get("effect_valid", True)
    return 0 if stored else 1


def print_list() -> None:
    """Name the built-in requests, the examples and each pass's tools. Sends nothing."""

    for kind, known in KINDS.items():
        print(f"{known.label} requests (write --kind {kind} --request N):")
        for number, (text, reference) in known.requests.items():
            print(f"  {number}  {text}  (does not offer the example {reference})")
        print(f"  examples: {', '.join(known.examples)}")
    print("SVG requests (svg --request N):")
    for number, text in SVG_REQUESTS.items():
        print(f"  {number}  {text}")
    print("Tools by pass:")
    for name, tools in PASS_TOOLS.items():
        print(f"  {name:<15} {', '.join(tools)}")


def _request_bound(text: str) -> int:
    """``--max-requests``: a whole number that cannot raise the trial's bound."""

    try:
        value = int(text)
    except ValueError:
        raise argparse.ArgumentTypeError("must be a whole number") from None
    if not 0 <= value <= MAX_REQUESTS:
        raise argparse.ArgumentTypeError(f"must be between 0 and {MAX_REQUESTS}")
    return value


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=(__doc__ or "").split("\n\n")[0])
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("list", help="name the built-in requests, the examples and the tools; sends nothing")

    def model_pass(name: str, summary: str, *, of_a_kind: bool = True) -> argparse.ArgumentParser:
        sub = commands.add_parser(name, help=summary)
        if of_a_kind:
            sub.add_argument("--kind", choices=tuple(KINDS), required=True, help="the kind of effect")
        sub.add_argument("--model", required=True, metavar="SLUG", help="ChatGPT plan model slug")
        sub.add_argument("--out", type=Path, required=True, metavar="DIR", help="folder for effect folders and details")
        sub.add_argument("--effort", choices=gesture_probe.EFFORTS, help="reasoning effort (default: the model's own)")
        sub.add_argument(
            "--budget-file",
            type=Path,
            default=DEFAULT_BUDGET_FILE,
            metavar="FILE",
            help="request count, shared by every out folder (default: .animama-drafts/effect-probe-budget.json)",
        )
        sub.add_argument(
            "--max-requests",
            type=_request_bound,
            default=MAX_REQUESTS,
            metavar="N",
            help=f"stop at this many requests in all (at most {MAX_REQUESTS}, the default)",
        )
        sub.add_argument(
            "--timeout",
            type=gesture_probe._timeout_seconds,
            default=gesture_probe.DEFAULT_TIMEOUT_SECONDS,
            metavar="SECONDS",
        )
        return sub

    write = model_pass("write", "one write pass for a request")
    write.add_argument("--request", required=True, help="1 or 2 for the kind's built-in request, or your own text")
    write.add_argument(
        "--approach",
        choices=("whole", "example"),
        default="whole",
        help="whole: submit the whole effect; example (particle only): start from a copy of an Included effect",
    )
    repair = model_pass("repair", "one repair pass from check findings")
    repair.add_argument("--folder", type=Path, required=True, metavar="EFFECT_FOLDER")
    repair.add_argument("--findings", type=Path, required=True, metavar="FILE", help="`pnpm -s effects check` output")
    review = model_pass("review", "one frame-review pass over contact sheets")
    review.add_argument("--folder", type=Path, required=True, metavar="EFFECT_FOLDER")
    review.add_argument("--sheet", type=Path, action="append", required=True, metavar="PNG")
    svg = model_pass("svg", "one piece of art as restricted static SVG", of_a_kind=False)
    svg.add_argument("--request", required=True, help="1 to 5 for a built-in request, or your own text")
    return parser


def run(
    argv: Sequence[str] | None = None,
    *,
    session_factory: gesture_probe.SessionFactory = gesture_probe.plan_session,
    client_factory: gesture_probe.ClientFactory = gesture_probe.plan_client,
) -> int:
    """Run the probe. The factories are the test seam; by default they are the app's own composition."""

    args = build_parser().parse_args(argv)
    if args.command == "list":
        print_list()
        return 0
    try:
        return asyncio.run(run_pass(args, session_factory, client_factory))
    except ProbeError as error:
        print(f"error: {error}", file=sys.stderr)
        return 1


def main() -> int:
    return run()


if __name__ == "__main__":
    raise SystemExit(main())
