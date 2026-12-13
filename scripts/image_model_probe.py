#!/usr/bin/env python3
"""Probe whether an OpenAI image model can draw Animama effect art: transparency, style, time and cost.

Developer tooling for effect generation in the app. One invocation asks an
image model for one image (or a short chain of flipbook frames), saves it, and
prints what a live trial needs to compare models: seconds, the token counts the
response reports, the file's size and whether its PNG really has transparent
pixels.

Run it on the host from the repository root, with the OpenAI key supplied in
the environment (the probe never opens a secrets file):

    uv run --no-sync python scripts/image_model_probe.py list
    uv run --no-sync --env-file <secrets file> python scripts/image_model_probe.py generate \
        --brief 1 --model ID --out .animama-drafts/image-probe
    uv run --no-sync --env-file <secrets file> python scripts/image_model_probe.py generate \
        --brief "a small storm cloud" --style ink --style-ref default --model ID --out DIR --quality low
    uv run --no-sync --env-file <secrets file> python scripts/image_model_probe.py frames \
        --key PNG --model ID --out DIR --change "the drop swells" --change "the drop slides down"

The probe holds no key code. It builds its SDK client as the app does for the
built-in ``openai`` Model connection: the key comes from the process
environment through the app's credential store and resolver
(``animama.server.model_clients.build_model_credential_resolver``), the base
URL from ``OPENAI_BASE_URL`` or the default, and the client from
``sdk_client_for_connection``. That composition needs no database.

Every request counts against a budget of at most 24 requests across all
invocations, kept in one file (.animama-drafts/image-probe-budget.json unless
--budget-file names another). A request is counted before it is sent and is
sent once: the client is built with ``max_retries=0``. Once the budget is used
up the probe sends nothing; --max-requests can only lower the bound. A refusal
is reported by its error code and never retried.

--out must be a folder under .animama-drafts/ or outside the repository, so art
cannot be committed by accident. Only image data inside the response is saved:
a response that offers a URL instead is a failure and the URL is never fetched.
An image and its ``.prompt.txt`` are written only when the image was accepted.
The terminal gets one JSON line per request with the model id, size, quality,
whether transparency was requested, seconds, token counts, the file and the
alpha check. It never gets prompt text, a provider's error message, the key,
the Authorization header or the organization id.

A cost is estimated only from prices given on the command line
(--output-price-per-million and the optional input prices); none is built in.

OpenAI Images API facts, checked on 2026-12-13
----------------------------------------------

Sources: the image generation guide
(developers.openai.com/api/docs/guides/image-generation), the image prompting
guide, the API reference for "Create image" and "Create image edit", and the
installed ``openai`` package, version 3.39.0 (uv.lock), read by introspection.

Endpoints and SDK methods:

- ``POST /v1/images/generations`` is ``client.images.generate(prompt=, model=,
  background=, moderation=, n=, output_compression=, output_format=,
  partial_images=, quality=, safety_identifier=, size=, stream=, ...)``.
- ``POST /v1/images/edits`` is ``client.images.edit(image=, prompt=,
  background=, input_fidelity=, mask=, model=, n=, output_compression=,
  output_format=, partial_images=, quality=, safety_identifier=, size=,
  stream=, ...)``.

Model ids the reference lists: ``gpt-image-2.6-sunburst`` (the edits default),
``gpt-image-2.6-flare``, ``gpt-image-2.5-sunburst`` and ``gpt-image-2.5-flare``
(each also as a ``-2026-09-08`` snapshot), ``gpt-image-2``,
``gpt-image-2-2026-04-21``, ``gpt-image-1.5``, ``gpt-image-1-mini`` and
``chatgpt-image-latest``. ``gpt-image-1`` was shut down on 2026-10-23. The
SDK's ``ImageModel`` type does not name the 2.6 models; ``model`` also takes
any string, so --model is sent as given.

Request fields this probe sends, on both endpoints:

- ``background``: ``transparent``, ``opaque`` or ``auto`` (the default). With
  ``transparent`` the output format must be ``png`` or ``webp``. The 2.5 models
  support it; for ``gpt-image-2`` it is a preview; the prompting guide says to
  check the decoded alpha channel, which the probe does.
- ``output_format``: ``png`` (the default), ``jpeg`` or ``webp``.
- ``size``: ``auto``, ``1024x1024``, ``1536x1024``, ``1024x1536``, or for the
  ``gpt-image-2`` family and later a custom ``WIDTHxHEIGHT`` (both multiples of
  16, aspect ratio between 1:3 and 3:1).
- ``quality``: ``low``, ``medium``, ``high`` or ``auto`` (the default); the 2.5
  and 2.6 models also take ``xhigh`` and ``max``, which this probe does not
  offer. Without --quality the field is left out.
- ``n``: 1 to 10. The probe always sends 1.

``moderation`` (``auto``, the default, or ``low``) is documented for both
endpoints. The probe never sends it, so filtering stays at ``auto``. The SDK's
``edit`` has no such parameter; it would have to go through ``extra_body``.
The same holds for the documented ``complexity`` and ``markup`` fields, which
the SDK has on neither method and the probe does not use. ``input_fidelity``
is left out, as the guides say to for ``gpt-image-2`` and later.

Reference images for an edit: the REST reference documents a JSON body with
``images: [{"image_url": ...} | {"file_id": ...}]`` (1 to 16 images), and the
guide's examples upload multipart ``image[]`` files. The installed SDK sends
only the multipart form: ``image`` takes one file or a list of files (PNG,
WebP or JPEG, under 50 MB each). The probe passes ``(name, bytes,
"image/png")`` tuples in a list.

Response: ``data[0].b64_json`` holds the image; GPT image models always return
base64 and do not support ``url``. ``usage`` holds ``input_tokens``,
``output_tokens``, ``total_tokens``, ``input_tokens_details`` (``text_tokens``,
``image_tokens``) and, optionally, ``output_tokens_details`` (``image_tokens``,
``text_tokens``). The response also repeats ``background``, ``output_format``,
``quality`` and ``size``, and, in the reference only, ``model`` (the dated id
that served the request), which the SDK keeps as an extra field.

Errors: a user-correctable failure may carry ``error.type =
"image_generation_user_error"``, with ``error.code`` as the stable
discriminator; ``moderation_blocked`` is the content-policy block and may add
``error.moderation_details``. The guide says not to retry these without
changing the request. The SDK raises them as ``openai.BadRequestError`` with
``code`` and ``type`` attributes. Neither name appears in the SDK's own types
for the Images API.
"""

from __future__ import annotations

import argparse
import asyncio
import base64
import binascii
import contextlib
import io
import json
import re
import sys
import time
from collections.abc import AsyncIterator, Callable, Mapping, Sequence
from contextlib import AbstractAsyncContextManager
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Literal, Protocol, cast

import httpx2
from openai import APIConnectionError, APIStatusError, APITimeoutError, AsyncOpenAI, OpenAIError
from PIL import Image

from animama.adapters.model_clients.openai_chat_completions.connection_sdk import (
    connection_base_url,
    connection_timeout,
    sdk_client_for_connection,
)
from animama.app.model_clients.credential_store import OPENAI_CREDENTIAL_ENV
from animama.app.model_clients.credentials import ModelCredentialResolver, builtin_openai_connection
from animama.server.model_clients import build_model_credential_resolver, openai_base_url

REPO_ROOT = Path(__file__).resolve().parents[1]
# Run as a file, Python puts scripts/ on the path, not the repository root that holds the `scripts` package.
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from scripts.generation_probe import (  # noqa: E402
    DRAFTS_DIR,
    BudgetExhausted,
    ProbeError,
    RequestBudget,
    prepare_out_dir,
)

JsonObject = dict[str, Any]
ReferenceImage = tuple[str, bytes, str]
"""A file for the edits endpoint, in the SDK's ``(name, content, media type)`` form."""

# One count for every out directory, so the bound holds across the whole trial.
DEFAULT_BUDGET_FILE = DRAFTS_DIR / "image-probe-budget.json"
# The trial's bound on image requests; --max-requests can only lower it.
MAX_REQUESTS = 24
MAX_CHANGES = 4
MAX_IMAGE_BYTES = 16 * 1024 * 1024
# The longest base64 text that can decode to MAX_IMAGE_BYTES, so an oversized payload is refused undecoded.
MAX_BASE64_CHARACTERS = 4 * ((MAX_IMAGE_BYTES + 2) // 3)
# Above the largest size the API documents (3840x2160), and small enough to decode safely.
MAX_PIXELS = 4096 * 4096
MAX_TEXT_LENGTH = 2000
DEFAULT_SIZE = "1024x1024"
DEFAULT_TIMEOUT_SECONDS = 300.0
QUALITIES = ("low", "medium", "high")
PNG_SIGNATURE = b"\x89PNG\r\n\x1a\n"

Style = Literal["ink", "marker", "glossy", "flat"]
STYLES: tuple[Style, ...] = ("ink", "marker", "glossy", "flat")

BUILT_IN_BRIEFS: Mapping[str, tuple[str, Style]] = {
    "1": ("a single big anime sweat drop", "ink"),
    "2": ("a red heart with a soft white highlight", "marker"),
    "3": ("a small four-point glint with a soft glow", "glossy"),
    "4": ("a single flat cherry blossom petal", "flat"),
}

_SKILLS = REPO_ROOT / ".agents" / "skills"
# The house styles' own reference images, used by `--style-ref default`.
STYLE_REFERENCES: Mapping[str, Path] = {
    "ink": _SKILLS / "animama-effect-assets" / "references" / "style" / "ink.png",
    "marker": _SKILLS / "animama-effect-assets" / "references" / "style" / "marker.png",
}

# The Ink and Marker lines are copied from .agents/skills/animama-effect-assets/SKILL.md, "House styles", without
# their closing sentence about the reference image (REFERENCE_SENTENCE), which belongs only to a request that
# attaches one. Glossy follows that skill's "Prompt template" note and animama-particle-vfx step 2; flat follows
# animama-scene-vfx step 2. tests/test_image_model_probe.py fails when these drift from the skills.
STYLE_LINES: Mapping[Style, str] = {
    "ink": (
        "hand-inked manga symbol drawn with a G-pen nib: confident tapered strokes with real line-weight variation, "
        "slightly uneven hand-drawn edges, small ink flicks, black ink lines with a thin off-white rim outside them "
        "so they read on dark backgrounds, one flat spot colour and a little screentone dot shading, like a symbol "
        "drawn in a printed manga page."
    ),
    "marker": (
        "hand-drawn chibi doodle in coloured markers and crayon: soft wobbly coloured outlines, visible marker "
        "streaks and crayon texture in the fills, a soft white highlight, playful and imperfect like a sticker an "
        "artist doodled in the margin."
    ),
    "glossy": (
        "glossy, soft gradients, a glow or glint, with a highlight and soft shading rather than a flat single colour."
    ),
    "flat": (
        "flat anime background motif: bold clean silhouettes, flat colour with at most one cel-shade step, thin "
        "tinted outlines."
    ),
}
REFERENCE_SENTENCE = "The reference image sets the drawing style only, not the subject."

# The remaining lines follow the "Prompt template" of animama-effect-assets, which swaps the first line for a
# Particle or Scene texture's use and drops the lines that do not apply.
USE_CASES: Mapping[Style, str] = {
    "ink": "anime comedy symbol (manpu) drawn over a 3D anime avatar",
    "marker": "anime comedy symbol (manpu) drawn over a 3D anime avatar",
    "glossy": "a glossy particle sprite for an effect around a 3D anime avatar",
    "flat": "a flat background motif for a Scene backdrop",
}
COMPOSITION = "the subject centred and filling most of a square canvas, nothing cropped"
TRANSPARENT_BACKGROUND = "fully transparent (real alpha channel), no checkerboard, no backdrop, no shadow"
# For --opaque: a backdrop the effect-asset tooling can remove afterwards.
OPAQUE_BACKGROUND = "one flat solid colour that does not appear in the subject, no gradient, no texture, no shadow"
AVOID = "faces, extra objects, frames, borders, watermarks"
# The template's last three items describe hand-drawn art; they would contradict glossy or flat art.
AVOID_HAND_DRAWN = f"{AVOID}, clip-art or vector-icon look, perfectly smooth geometric curves, glossy plastic shading"

REFUSAL_TYPE = "image_generation_user_error"
# `moderation_blocked` is the documented code; the other two are the content-policy codes of other OpenAI routes.
REFUSAL_CODES = frozenset({"moderation_blocked", "content_policy_violation", "image_content_policy_violation"})

_FILE_STEM = re.compile(r"[A-Za-z0-9][A-Za-z0-9_-]{0,63}")
_MODEL_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9._:-]{0,95}")
_SIZE = re.compile(r"auto|[1-9][0-9]{1,3}x[1-9][0-9]{1,3}")
# A provider's word (an error code, a model id, a size) is printed only when it is short and plain.
_PLAIN_WORD = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}")


# --- The SDK client, composed as the app composes it ---------------------------


class ImagesClient(Protocol):
    """The two SDK calls the probe makes; ``AsyncOpenAI().images`` has both."""

    async def generate(self, **fields: Any) -> Any: ...

    async def edit(self, **fields: Any) -> Any: ...


ImagesClientFactory = Callable[[float], AbstractAsyncContextManager[ImagesClient]]


def openai_sdk_client(timeout: float, *, resolver: ModelCredentialResolver | None = None) -> AsyncOpenAI:
    """The SDK client the app would build for its built-in ``openai`` Model connection, told not to retry.

    The key is the one the app's resolver gives that connection: the process's
    ``OPENAI_API_KEY``, read by the credential store. It is handed to the SDK
    and to nothing else. ``max_retries=0`` keeps one counted request to one
    request sent.
    """

    connection = builtin_openai_connection()
    credential = (resolver or build_model_credential_resolver()).resolve(connection)
    if not credential.api_key:
        raise ProbeError(
            f"No key is set for the built-in OpenAI connection. Supply {OPENAI_CREDENTIAL_ENV} in the environment, "
            "for example with `uv run --env-file <secrets file> ...`."
        )
    client = sdk_client_for_connection(
        connection,
        credential=credential,
        base_url=connection_base_url(connection, openai_base_url=openai_base_url()),
        timeout=connection_timeout(timeout),
    )
    return client.with_options(max_retries=0)


@contextlib.asynccontextmanager
async def openai_images(timeout: float) -> AsyncIterator[ImagesClient]:
    """The Images API of the built-in OpenAI connection, closed when the invocation ends."""

    async with openai_sdk_client(timeout) as client:
        # The SDK's methods are overloaded for streaming; the probe calls them with keywords only.
        yield cast(ImagesClient, client.images)


# --- Prompts -------------------------------------------------------------------


def build_prompt(brief: str, style: Style, *, transparent: bool, reference: bool) -> str:
    """The effect-asset prompt template filled in for one subject in one style."""

    style_line = f"{STYLE_LINES[style]} {REFERENCE_SENTENCE}" if reference else STYLE_LINES[style]
    return "\n".join(
        [
            f"Use case: {USE_CASES[style]}",
            f"Subject: {brief}",
            f"Style/medium: {style_line}",
            f"Composition: {COMPOSITION}",
            f"Background: {TRANSPARENT_BACKGROUND if transparent else OPAQUE_BACKGROUND}",
            "Text (verbatim): none",
            f"Avoid: {AVOID_HAND_DRAWN if style in STYLE_REFERENCES else AVOID}",
        ]
    )


def frame_prompt(number: int, total: int, change: str, *, key_is_previous: bool) -> str:
    """The prompt for flipbook frame ``number``: the images' roles, then the template's frame line."""

    roles = (
        "The image is the key frame of a flipbook animation, the reference: redraw it with the change below."
        if key_is_previous
        else "The first image is the previous frame of a flipbook animation: redraw it with the change below. "
        "The second image is the key frame, the reference: it sets the drawing style, the canvas and the framing."
    )
    return "\n".join(
        [
            roles,
            f"Frame {number} of {total}: {change}; keep the canvas, framing, line weight and colours of the reference",
            f"Background: {TRANSPARENT_BACKGROUND}",
            f"Avoid: {AVOID}",
        ]
    )


# --- Requests ------------------------------------------------------------------


@dataclass(frozen=True)
class ImageRequest:
    """One request, ready to send: the endpoint and the SDK keyword arguments for it."""

    endpoint: Literal["generations", "edits"]
    fields: Mapping[str, Any]


def image_request(
    model: str,
    prompt: str,
    *,
    size: str,
    quality: str | None,
    transparent: bool,
    images: Sequence[ReferenceImage] = (),
) -> ImageRequest:
    """Build the documented request fields. With ``images`` the request goes to the edits endpoint.

    The output is always one PNG. ``background`` is always stated, so the model
    never chooses it: ``transparent`` by default, ``opaque`` for --opaque.
    """

    fields: JsonObject = {
        "model": model,
        "prompt": prompt,
        "n": 1,
        "size": size,
        "output_format": "png",
        "background": "transparent" if transparent else "opaque",
    }
    if quality is not None:
        fields["quality"] = quality
    if not images:
        return ImageRequest("generations", fields)
    return ImageRequest("edits", {**fields, "image": list(images)})


def read_png(path: Path, label: str) -> bytes:
    """Read an input image, refusing anything that is not a PNG within the size cap."""

    try:
        if path.stat().st_size > MAX_IMAGE_BYTES:
            raise ProbeError(f"The {label} {path} is larger than {MAX_IMAGE_BYTES} bytes.")
        content = path.read_bytes()
    except OSError as error:
        raise ProbeError(f"The {label} {path} could not be read.") from error
    if not content.startswith(PNG_SIGNATURE):
        raise ProbeError(f"The {label} {path} is not a PNG image.")
    return content


@dataclass(frozen=True)
class Step:
    """One request of an invocation, built from the image the step before it saved (``None`` for the first)."""

    stem: str
    build: Callable[[bytes | None], ImageRequest]
    frame: int | None = None


def _free_base(out: Path, base: str, tails: Sequence[str]) -> str:
    """``base``, or ``base-2``, ``base-3`` and so on, so that no file of this invocation overwrites an earlier one."""

    candidate, number = base, 1
    while any((out / f"{candidate}{tail}{suffix}").exists() for tail in tails for suffix in (".png", ".prompt.txt")):
        number += 1
        candidate = f"{base}-{number}"
    return candidate


def plan_generate(args: argparse.Namespace, out: Path) -> list[Step]:
    """Read the generate subcommand's inputs and plan its one request."""

    built_in = BUILT_IN_BRIEFS.get(args.brief)
    brief = built_in[0] if built_in else args.brief
    style: Style | None = args.style or (built_in[1] if built_in else None)
    if style is None:
        raise ProbeError("--style is required with a brief of your own.")
    images: list[ReferenceImage] = []
    if args.style_ref is not None:
        if args.style_ref == "default" and style not in STYLE_REFERENCES:
            raise ProbeError(f"--style-ref default exists only for {' and '.join(STYLE_REFERENCES)}.")
        path = STYLE_REFERENCES[style] if args.style_ref == "default" else Path(args.style_ref)
        images.append((path.name, read_png(path, "style reference"), "image/png"))
    transparent = not args.opaque
    request = image_request(
        args.model,
        build_prompt(brief, style, transparent=transparent, reference=bool(images)),
        size=args.size,
        quality=args.quality,
        transparent=transparent,
        images=images,
    )
    base = args.name or (f"brief-{args.brief}-{style}" if built_in else f"custom-{style}")
    return [Step(stem=_free_base(out, base, [""]), build=lambda previous: request)]


def plan_frames(args: argparse.Namespace, out: Path) -> list[Step]:
    """Read the frames subcommand's inputs and plan one edit per change.

    The key image is frame 1. Frame k is an edit of frame k-1 with the key as
    the style reference; frame 2 edits the key itself, so it is attached once.
    """

    if len(args.change) > MAX_CHANGES:
        raise ProbeError(f"At most {MAX_CHANGES} changes can be drawn in one invocation.")
    key: ReferenceImage = ("key.png", read_png(args.key, "key image"), "image/png")
    total = len(args.change) + 1

    def frame_step(number: int, change: str, stem: str) -> Step:
        def build(previous: bytes | None) -> ImageRequest:
            images = [key] if previous is None else [(f"frame-{number - 1}.png", previous, "image/png"), key]
            return image_request(
                args.model,
                frame_prompt(number, total, change, key_is_previous=previous is None),
                size=args.size,
                quality=args.quality,
                transparent=True,
                images=images,
            )

        return Step(stem=stem, build=build, frame=number)

    tails = [f"-f{number}" for number in range(2, total + 1)]
    base = _free_base(out, args.name or "frames", tails)
    return [frame_step(number, change, f"{base}-f{number}") for number, change in enumerate(args.change, start=2)]


# --- Responses -----------------------------------------------------------------


class RejectedImage(Exception):
    """The response held no image the probe may save. ``reason`` is a fixed word, safe to print."""

    def __init__(self, reason: str) -> None:
        super().__init__(reason)
        self.reason = reason


def inline_png(response: object) -> bytes:
    """The PNG bytes inside the response.

    Only ``data[0].b64_json`` is read. An item that offers a ``url`` instead is
    refused like one that offers nothing: the probe fetches no URL a response
    names.
    """

    data = getattr(response, "data", None)
    encoded = getattr(data[0], "b64_json", None) if isinstance(data, list) and data else None
    if not isinstance(encoded, str) or not encoded:
        raise RejectedImage("no_inline_image")
    if len(encoded) > MAX_BASE64_CHARACTERS:
        raise RejectedImage("too_large")
    try:
        content = base64.b64decode(encoded, validate=True)
    except (binascii.Error, ValueError) as error:
        raise RejectedImage("not_base64") from error
    if len(content) > MAX_IMAGE_BYTES:
        raise RejectedImage("too_large")
    if not content.startswith(PNG_SIGNATURE):
        raise RejectedImage("not_png")
    return content


def png_facts(content: bytes) -> JsonObject:
    """The decoded PNG's size and whether it has an alpha channel with any pixel below 255."""

    try:
        with Image.open(io.BytesIO(content), formats=["PNG"]) as image:
            if image.width * image.height > MAX_PIXELS:
                raise RejectedImage("too_many_pixels")
            image.load()
            alpha_channel = image.mode in {"RGBA", "LA", "PA"} or "transparency" in image.info
            lowest = 255.0
            if alpha_channel:
                lowest = cast(tuple[float, float], image.convert("RGBA").getchannel("A").getextrema())[0]
            return {
                "width": image.width,
                "height": image.height,
                "alpha_channel": alpha_channel,
                "alpha_below_255": lowest < 255,
            }
    except (OSError, ValueError, SyntaxError, Image.DecompressionBombError) as error:
        raise RejectedImage("unreadable_png") from error


def _count(value: object) -> int | None:
    return value if isinstance(value, int) and not isinstance(value, bool) and value >= 0 else None


def usage_counts(response: object) -> dict[str, int] | None:
    """The token counts the response reports, flattened; ``None`` when it reports no usage."""

    usage = getattr(response, "usage", None)
    if usage is None:
        return None
    found: dict[str, int | None] = {
        name: _count(getattr(usage, name, None)) for name in ("input_tokens", "output_tokens", "total_tokens")
    }
    for side in ("input", "output"):
        details = getattr(usage, f"{side}_tokens_details", None)
        for kind in ("text", "image"):
            found[f"{side}_{kind}_tokens"] = _count(getattr(details, f"{kind}_tokens", None))
    return {name: count for name, count in found.items() if count is not None}


def reported_settings(response: object) -> JsonObject:
    """What the response says it used (the dated model id, size, quality, background), when plainly worded."""

    settings: JsonObject = {}
    for name in ("model", "size", "quality", "background", "output_format"):
        value = getattr(response, name, None)
        if isinstance(value, str) and _PLAIN_WORD.fullmatch(value):
            settings[name] = value
    return settings


@dataclass(frozen=True)
class Prices:
    """Prices per million tokens, as given on the command line. The probe knows none of its own."""

    output: float
    text_input: float | None = None
    image_input: float | None = None


def estimated_cost(usage: Mapping[str, int] | None, prices: Prices | None) -> JsonObject | None:
    """The cost of the reported tokens at the given prices, naming which kinds of token it covers."""

    if prices is None or usage is None or "output_tokens" not in usage:
        return None
    parts = {"output": usage["output_tokens"] * prices.output}
    if prices.text_input is not None and "input_text_tokens" in usage:
        parts["text_input"] = usage["input_text_tokens"] * prices.text_input
    if prices.image_input is not None and "input_image_tokens" in usage:
        parts["image_input"] = usage["input_image_tokens"] * prices.image_input
    return {"amount": round(sum(parts.values()) / 1_000_000, 6), "covers": sorted(parts)}


def _plain(value: object) -> str | None:
    return value if isinstance(value, str) and _PLAIN_WORD.fullmatch(value) else None


def failure_of(error: Exception) -> tuple[str, JsonObject]:
    """How a failed request is reported: ``refused`` or ``error``, with codes only.

    A provider's message can quote the prompt, so it is never kept. A refusal
    carries its error code and nothing else.
    """

    if isinstance(error, TimeoutError | APITimeoutError):
        return "error", {"code": "timeout"}
    if isinstance(error, APIStatusError):
        code, kind = _plain(error.code), _plain(error.type)
        if kind == REFUSAL_TYPE or code in REFUSAL_CODES:
            return "refused", {"code": code or kind or "unknown"}
        return "error", {"code": code or kind or "unknown", "status": error.status_code}
    if isinstance(error, APIConnectionError | httpx2.HTTPError):
        return "error", {"code": "connection_error"}
    return "error", {"code": type(error).__name__}


# --- Running -------------------------------------------------------------------


async def take(
    images: ImagesClient, request: ImageRequest, budget: RequestBudget, *, out: Path, stem: str, timeout: float
) -> tuple[JsonObject, bytes | None]:
    """Send one request and save its image. Returns what to report, and the image when one was saved.

    The request is counted before it is sent and sent once, whatever comes
    back. The image and its prompt are written only after the payload passed
    every check.
    """

    try:
        budget.spend()
    except BudgetExhausted:
        return {"outcome": "budget_exhausted"}, None
    started = time.monotonic()
    send = images.edit if request.endpoint == "edits" else images.generate
    try:
        async with asyncio.timeout(timeout):
            response = await send(**request.fields)
    except (OpenAIError, httpx2.HTTPError, TimeoutError) as error:
        outcome, detail = failure_of(error)
        return {"outcome": outcome, "seconds": round(time.monotonic() - started, 2), "error": detail}, None
    result: JsonObject = {
        "seconds": round(time.monotonic() - started, 2),
        "usage": usage_counts(response),
        "reported": reported_settings(response),
    }
    try:
        content = inline_png(response)
        facts = png_facts(content)
    except RejectedImage as rejected:
        return {"outcome": "rejected", **result, "error": {"code": rejected.reason}}, None
    path = out / f"{stem}.png"
    try:
        path.write_bytes(content)
        (out / f"{stem}.prompt.txt").write_text(f"{request.fields['prompt']}\n", encoding="utf-8")
    except OSError as error:
        raise ProbeError(f"The image {path} could not be written.") from error
    return {"outcome": "saved", **result, "file": str(path), "bytes": len(content), "png": facts}, content


def _report(
    args: argparse.Namespace, step: Step, request: ImageRequest, result: JsonObject, budget: RequestBudget
) -> JsonObject:
    """One request's line for the terminal: its settings, then what came back. It holds no prompt text."""

    report: JsonObject = {
        "subcommand": args.command,
        "endpoint": request.endpoint,
        "model": args.model,
        "size": args.size,
        "quality": args.quality,
        "transparent_requested": request.fields["background"] == "transparent",
        "reference_images": len(request.fields.get("image", ())),
    }
    if step.frame is not None:
        report["frame"] = step.frame
    report.update(result)
    cost = estimated_cost(result.get("usage"), _prices(args))
    if cost is not None:
        report["estimated_cost"] = cost
    report["requests_used"] = budget.used
    report["max_requests"] = budget.maximum
    return report


def _prices(args: argparse.Namespace) -> Prices | None:
    if args.output_price_per_million is None:
        return None
    return Prices(
        output=args.output_price_per_million,
        text_input=args.input_price_per_million,
        image_input=args.image_input_price_per_million,
    )


_FAILURE_NOTES: Mapping[str, str] = {
    "budget_exhausted": "the request budget is used up ({used} of {maximum}); nothing more was sent.",
    "refused": "the request was refused ({code}); it was not retried.",
    "rejected": "the response held no image the probe accepts ({code}); nothing was fetched or saved.",
    "error": "the request failed ({code}); it was not retried.",
}


async def run_steps(args: argparse.Namespace, client_factory: ImagesClientFactory) -> int:
    """Run one subcommand's requests in order and print a line for each. Returns 0 only when every image was saved."""

    out = prepare_out_dir(args.out)
    budget = RequestBudget.load(args.budget_file, args.max_requests)
    steps = plan_generate(args, out) if args.command == "generate" else plan_frames(args, out)

    async def run_with(images: ImagesClient | None) -> str:
        previous: bytes | None = None
        outcome = "saved"
        for step in steps:
            request = step.build(previous)
            if images is None:
                result: JsonObject = {"outcome": "budget_exhausted"}
            else:
                result, previous = await take(images, request, budget, out=out, stem=step.stem, timeout=args.timeout)
            print(json.dumps(_report(args, step, request, result, budget), separators=(",", ":")))
            outcome = result["outcome"]
            if outcome != "saved":
                code = result.get("error", {}).get("code", "")
                note = _FAILURE_NOTES[outcome].format(used=budget.used, maximum=budget.maximum, code=code)
                print(f"error: {note}", file=sys.stderr)
                # A later frame is drawn from this one, so the chain ends here.
                break
        return outcome

    if budget.used >= budget.maximum:
        # Nothing can be sent, so the key is not even resolved.
        outcome = await run_with(None)
    else:
        async with client_factory(args.timeout) as images:
            outcome = await run_with(images)
    return 0 if outcome == "saved" else 1


# --- Command line --------------------------------------------------------------


def print_list() -> None:
    """Name the built-in briefs, the style lines and the limits. Sends nothing."""

    print("Built-in briefs (generate --brief N), each with its default style:")
    for number, (brief, style) in BUILT_IN_BRIEFS.items():
        print(f"  {number}  {brief}  [{style}]")
    print("Style lines (generate --style NAME):")
    for style in STYLES:
        print(f"  {style:<7} {STYLE_LINES[style]}")
    print("Default style references (generate --style-ref default):")
    for name, path in STYLE_REFERENCES.items():
        print(f"  {name:<7} {path.relative_to(REPO_ROOT)}")
    print(f"With a style reference the prompt adds: {REFERENCE_SENTENCE}")
    print(f"Limits: {MAX_REQUESTS} requests in all, {MAX_CHANGES} changes per frames run, images up to 16 MiB.")


def _matching(pattern: re.Pattern[str], what: str) -> Callable[[str], str]:
    """An argparse type for text that must match ``pattern`` in full."""

    def parse(text: str) -> str:
        if not pattern.fullmatch(text):
            raise argparse.ArgumentTypeError(f"is not {what}")
        return text

    return parse


def _text(value: str) -> str:
    """A brief or a change: one line of text for the prompt, bounded in length."""

    text = " ".join(value.split())
    if not 0 < len(text) <= MAX_TEXT_LENGTH:
        raise argparse.ArgumentTypeError(f"must be 1 to {MAX_TEXT_LENGTH} characters")
    return text


def _request_bound(text: str) -> int:
    """``--max-requests``: a whole number that cannot raise the trial's bound."""

    try:
        value = int(text)
    except ValueError:
        raise argparse.ArgumentTypeError("must be a whole number") from None
    if not 0 <= value <= MAX_REQUESTS:
        raise argparse.ArgumentTypeError(f"must be between 0 and {MAX_REQUESTS}")
    return value


def _positive(text: str) -> float:
    """A positive, finite number: a timeout in seconds."""

    value = _price(text)
    if value == 0:
        raise argparse.ArgumentTypeError("must be above zero")
    return value


def _price(text: str) -> float:
    """A finite number that is not negative: a price per million tokens."""

    try:
        value = float(text)
    except ValueError:
        raise argparse.ArgumentTypeError("must be a number") from None
    if not 0 <= value < float("inf"):
        raise argparse.ArgumentTypeError("must be a finite number, zero or above")
    return value


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=(__doc__ or "").split("\n\n")[0])
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("list", help="print the built-in briefs and the style lines; sends nothing")

    def request_command(name: str, summary: str) -> argparse.ArgumentParser:
        sub = commands.add_parser(name, help=summary)
        sub.add_argument(
            "--model", required=True, type=_matching(_MODEL_ID, "a model id"), metavar="ID", help="image model id"
        )
        sub.add_argument("--out", type=Path, required=True, metavar="DIR", help="folder for images and prompts")
        sub.add_argument(
            "--size",
            default=DEFAULT_SIZE,
            type=_matching(_SIZE, "auto or WIDTHxHEIGHT"),
            help=f"default {DEFAULT_SIZE}",
        )
        sub.add_argument("--quality", choices=QUALITIES, help="default: left out, so the model's own")
        sub.add_argument(
            "--name", type=_matching(_FILE_STEM, "a plain file stem"), metavar="STEM", help="stem of the saved files"
        )
        sub.add_argument(
            "--budget-file",
            type=Path,
            default=DEFAULT_BUDGET_FILE,
            metavar="FILE",
            help="request count, shared by every out folder (default: .animama-drafts/image-probe-budget.json)",
        )
        sub.add_argument(
            "--max-requests",
            type=_request_bound,
            default=MAX_REQUESTS,
            metavar="N",
            help=f"stop at this many requests in all (at most {MAX_REQUESTS}, the default)",
        )
        sub.add_argument("--timeout", type=_positive, default=DEFAULT_TIMEOUT_SECONDS, metavar="SECONDS")
        sub.add_argument(
            "--output-price-per-million", type=_price, metavar="PRICE", help="adds an estimated cost to the report"
        )
        sub.add_argument(
            "--input-price-per-million", type=_price, metavar="PRICE", help="text input tokens, for the estimate"
        )
        sub.add_argument(
            "--image-input-price-per-million", type=_price, metavar="PRICE", help="image input tokens, for the estimate"
        )
        return sub

    generate = request_command("generate", "one image for a brief")
    generate.add_argument("--brief", required=True, type=_text, help="1 to 4 for a built-in brief, or your own text")
    generate.add_argument("--style", choices=STYLES, help="required with your own brief; a built-in brief has one")
    generate.add_argument("--opaque", action="store_true", help="ask for an opaque background, not a transparent one")
    generate.add_argument(
        "--style-ref", metavar="PNG", help="a style reference image, or `default` for the ink or marker one"
    )
    frames = request_command("frames", "flipbook frames, each an edit of the one before")
    frames.add_argument("--key", type=Path, required=True, metavar="PNG", help="the key image, frame 1")
    frames.add_argument(
        "--change",
        action="append",
        required=True,
        type=_text,
        metavar="TEXT",
        help=f"what changes in the next frame (up to {MAX_CHANGES} times)",
    )
    return parser


def run(argv: Sequence[str] | None = None, *, client_factory: ImagesClientFactory = openai_images) -> int:
    """Run the probe. The factory is the test seam; by default it is the app's own composition."""

    parser = build_parser()
    args = parser.parse_args(argv)
    if args.command == "list":
        print_list()
        return 0
    if args.output_price_per_million is None and (
        args.input_price_per_million is not None or args.image_input_price_per_million is not None
    ):
        parser.error("an input price needs --output-price-per-million")
    try:
        return asyncio.run(run_steps(args, client_factory))
    except ProbeError as error:
        print(f"error: {error}", file=sys.stderr)
        return 1


def main() -> int:
    return run()


if __name__ == "__main__":
    raise SystemExit(main())
