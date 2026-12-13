"""Offline tests for the image model probe (scripts/image_model_probe.py).

A person runs the probe against OpenAI in a live trial. These tests answer for
the Images API with a fake client, or with a mock transport under the real SDK
client, and refuse every socket connection, so nothing here reaches a provider.
"""

from __future__ import annotations

import base64
import contextlib
import io
import json
import socket
from collections.abc import AsyncIterator, Callable
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, cast

import httpx2
import openai
import pytest
from openai.types import ImagesResponse
from PIL import Image

from animama.app.model_clients.credential_store import OPENAI_CREDENTIAL_ENV
from animama.app.model_clients.credentials import static_credential_resolver
from scripts import generation_probe, image_model_probe as probe

REPOSITORY = Path(__file__).parents[1]
# Read before any fixture replaces it: the file the trial's real count lives in.
REAL_BUDGET_FILE = probe.DEFAULT_BUDGET_FILE
MODEL = "gpt-image-2"
# Built from parts and low in entropy, so no secret scanner takes it for a key.
FAKE_KEY = "sk-" + "image-probe-sentinel-" * 2 + "end"
USAGE = {
    "input_tokens": 50,
    "output_tokens": 1056,
    "total_tokens": 1106,
    "input_tokens_details": {"text_tokens": 10, "image_tokens": 40},
    "output_tokens_details": {"image_tokens": 1056, "text_tokens": 0},
}
USAGE_COUNTS = {
    "input_tokens": 50,
    "output_tokens": 1056,
    "total_tokens": 1106,
    "input_text_tokens": 10,
    "input_image_tokens": 40,
    "output_text_tokens": 0,
    "output_image_tokens": 1056,
}
MODERATION_BLOCK = {
    "type": "image_generation_user_error",
    "code": "moderation_blocked",
    "message": "MESSAGE-SENTINEL: the prompt was blocked",
    "moderation_details": {"moderation_stage": "input", "categories": ["harassment"]},
}


def _png(mode: str = "RGBA", colour: Any = (255, 0, 0, 0), size: tuple[int, int] = (4, 4)) -> bytes:
    """A tiny PNG; by default every pixel is fully transparent."""

    buffer = io.BytesIO()
    Image.new(mode, size, colour).save(buffer, format="PNG")
    return buffer.getvalue()


TRANSPARENT_PNG = _png()
OPAQUE_PNG = _png("RGB", (255, 0, 0))


def _payload(**item: Any) -> dict[str, Any]:
    """An Images API response body with one data item, as the reference documents it."""

    return {
        "created": 1,
        "data": [item],
        "usage": USAGE,
        "background": "transparent",
        "output_format": "png",
        "quality": "low",
        "size": "1024x1024",
        "model": "gpt-image-2-2026-04-21",
    }


def _image(png: bytes = TRANSPARENT_PNG) -> ImagesResponse:
    return ImagesResponse.model_validate(_payload(b64_json=base64.b64encode(png).decode()))


def _api_error(status: int, error: dict[str, Any]) -> openai.APIStatusError:
    """The SDK's exception for an error body, as it raises one for a 400 or a 500."""

    response = httpx2.Response(status, request=httpx2.Request("POST", "https://api.openai.com/v1/images/generations"))
    kind = openai.BadRequestError if status == 400 else openai.InternalServerError
    return kind(str(error.get("message", "failed")), response=response, body=error)


class _FakeImages:
    """Answers each call with the next scripted response, or raises the next scripted error."""

    def __init__(self, budget: Path, answers: tuple[Any, ...]) -> None:
        self.budget = budget
        self.answers = list(answers)
        self.calls: list[tuple[str, dict[str, Any]]] = []
        self.counted_before: list[int] = []
        """The budget file's count at the moment each call arrived."""

    def _answer(self, method: str, fields: dict[str, Any]) -> Any:
        self.calls.append((method, fields))
        self.counted_before.append(json.loads(self.budget.read_text(encoding="utf-8"))["requests"])
        answer = self.answers.pop(0)
        if isinstance(answer, Exception):
            raise answer
        return answer

    async def generate(self, **fields: Any) -> Any:
        return self._answer("generate", fields)

    async def edit(self, **fields: Any) -> Any:
        return self._answer("edit", fields)


@dataclass
class _Workspace:
    """A scratch folder outside any repository, and the probe's client seam filled."""

    root: Path
    budget: Path
    images: _FakeImages = field(init=False)
    opened: int = 0
    """How many times the client factory was entered."""

    def __post_init__(self) -> None:
        self.out = self.root / "out"
        self.images = _FakeImages(self.budget, ())

    def write(self, name: str, content: bytes) -> Path:
        path = self.root / name
        path.write_bytes(content)
        return path

    def run(self, command: str, *argv: str, answers: tuple[Any, ...] = ()) -> int:
        """Run one invocation against scripted answers."""

        self.images = _FakeImages(self.budget, answers)

        @contextlib.asynccontextmanager
        async def factory(timeout: float) -> AsyncIterator[probe.ImagesClient]:
            self.opened += 1
            yield self.images

        return self.run_with(factory, command, *argv)

    def run_with(self, factory: probe.ImagesClientFactory, command: str, *argv: str) -> int:
        return probe.run([command, "--model", MODEL, "--out", str(self.out), *argv], client_factory=factory)

    def requests_used(self) -> int:
        used: int = json.loads(self.budget.read_text(encoding="utf-8"))["requests"]
        return used

    def saved(self) -> list[str]:
        return sorted(path.name for path in self.out.iterdir()) if self.out.exists() else []


@pytest.fixture(autouse=True)
def no_network(monkeypatch: pytest.MonkeyPatch) -> None:
    """Fail any test that opens a connection: the probe's tests answer for the provider themselves."""

    def refuse(self: socket.socket, address: Any) -> None:
        raise AssertionError(f"a test tried to connect to {address!r}")

    monkeypatch.setattr(socket.socket, "connect", refuse)


@pytest.fixture(autouse=True)
def budget_file(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    """Every test counts in a file of its own, so none can touch the trial's real count."""

    path = tmp_path / "drafts" / "image-probe-budget.json"
    monkeypatch.setattr(probe, "DEFAULT_BUDGET_FILE", path)
    return path


@pytest.fixture
def workspace(tmp_path: Path, budget_file: Path) -> _Workspace:
    return _Workspace(tmp_path, budget_file)


def _reports(capsys: pytest.CaptureFixture[str]) -> list[dict[str, Any]]:
    return [json.loads(line) for line in capsys.readouterr().out.splitlines()]


def _report(capsys: pytest.CaptureFixture[str]) -> dict[str, Any]:
    [report] = _reports(capsys)
    return report


# --- generate -------------------------------------------------------------------


def test_generate_sends_the_documented_fields_and_saves_the_image(
    workspace: _Workspace, capsys: pytest.CaptureFixture[str]
) -> None:
    assert workspace.run("generate", "--brief", "1", answers=(_image(),)) == 0

    [(method, fields)] = workspace.images.calls
    assert method == "generate"
    assert fields == {
        "model": MODEL,
        "prompt": fields["prompt"],
        "n": 1,
        "size": "1024x1024",
        "output_format": "png",
        "background": "transparent",
    }
    assert workspace.saved() == ["brief-1-ink.png", "brief-1-ink.prompt.txt"]
    image = workspace.out / "brief-1-ink.png"
    assert image.read_bytes() == TRANSPARENT_PNG
    assert (workspace.out / "brief-1-ink.prompt.txt").read_text(encoding="utf-8") == fields["prompt"] + "\n"
    report = _report(capsys)
    assert report.pop("seconds") >= 0
    assert report == {
        "subcommand": "generate",
        "endpoint": "generations",
        "model": MODEL,
        "size": "1024x1024",
        "quality": None,
        "transparent_requested": True,
        "reference_images": 0,
        "outcome": "saved",
        "usage": USAGE_COUNTS,
        "reported": {
            "model": "gpt-image-2-2026-04-21",
            "size": "1024x1024",
            "quality": "low",
            "background": "transparent",
            "output_format": "png",
        },
        "file": str(image.resolve()),
        "bytes": len(TRANSPARENT_PNG),
        "png": {"width": 4, "height": 4, "alpha_channel": True, "alpha_below_255": True},
        "requests_used": 1,
        "max_requests": 24,
    }


def test_a_named_size_and_quality_are_sent(workspace: _Workspace, capsys: pytest.CaptureFixture[str]) -> None:
    assert (
        workspace.run("generate", "--brief", "2", "--size", "1536x1024", "--quality", "low", answers=(_image(),)) == 0
    )

    [(_, fields)] = workspace.images.calls
    assert fields["size"] == "1536x1024" and fields["quality"] == "low"
    report = _report(capsys)
    assert report["size"] == "1536x1024" and report["quality"] == "low"


def test_opaque_asks_for_no_transparency(workspace: _Workspace, capsys: pytest.CaptureFixture[str]) -> None:
    assert workspace.run("generate", "--brief", "1", "--opaque", answers=(_image(OPAQUE_PNG),)) == 0

    [(method, fields)] = workspace.images.calls
    assert method == "generate" and fields["background"] == "opaque" and fields["output_format"] == "png"
    assert "transparent" not in json.dumps(fields)
    assert f"Background: {probe.OPAQUE_BACKGROUND}" in fields["prompt"]
    report = _report(capsys)
    assert report["transparent_requested"] is False
    assert report["png"] == {"width": 4, "height": 4, "alpha_channel": False, "alpha_below_255": False}


def test_the_prompt_is_the_skill_template_filled_in(workspace: _Workspace) -> None:
    workspace.run("generate", "--brief", "1", answers=(_image(),))
    [(_, ink)] = workspace.images.calls
    workspace.run("generate", "--brief", "a tiny storm cloud", "--style", "flat", answers=(_image(),))
    [(_, flat)] = workspace.images.calls

    assert ink["prompt"].splitlines() == [
        "Use case: anime comedy symbol (manpu) drawn over a 3D anime avatar",
        "Subject: a single big anime sweat drop",
        f"Style/medium: {probe.STYLE_LINES['ink']}",
        "Composition: the subject centred and filling most of a square canvas, nothing cropped",
        "Background: fully transparent (real alpha channel), no checkerboard, no backdrop, no shadow",
        "Text (verbatim): none",
        "Avoid: faces, extra objects, frames, borders, watermarks, clip-art or vector-icon look, perfectly smooth "
        "geometric curves, glossy plastic shading",
    ]
    assert flat["prompt"].splitlines()[:3] == [
        "Use case: a flat background motif for a Scene backdrop",
        "Subject: a tiny storm cloud",
        f"Style/medium: {probe.STYLE_LINES['flat']}",
    ]
    assert flat["prompt"].splitlines()[-1] == "Avoid: faces, extra objects, frames, borders, watermarks"
    assert probe.REFERENCE_SENTENCE not in ink["prompt"] + flat["prompt"]


def test_the_copied_style_lines_still_match_the_skills() -> None:
    def skill(name: str) -> str:
        text = (REPOSITORY / ".agents" / "skills" / name / "SKILL.md").read_text(encoding="utf-8")
        return " ".join(text.split())

    assets = skill("animama-effect-assets")
    assert f"Ink: {probe.STYLE_LINES['ink']} {probe.REFERENCE_SENTENCE}" in assets
    assert f"Marker: {probe.STYLE_LINES['marker']} {probe.REFERENCE_SENTENCE}" in assets
    glossy = "glossy, soft gradients, a glow or glint"
    assert glossy in assets and probe.STYLE_LINES["glossy"].startswith(glossy)
    flat = "bold clean silhouettes, flat colour with at most one cel-shade step, thin tinted outlines"
    assert flat in skill("animama-scene-vfx") and flat in probe.STYLE_LINES["flat"]
    assert "soft gradients, a glow, a glint" in skill("animama-particle-vfx")
    for copied in (
        f"Use case: {probe.USE_CASES['ink']}",
        f"Use case: {probe.USE_CASES['flat']}",
        f"Composition: {probe.COMPOSITION}",
        f"Background: {probe.TRANSPARENT_BACKGROUND}",
        f"Avoid: {probe.AVOID_HAND_DRAWN}",
        "keep the canvas, framing, line weight and colours of the reference",
    ):
        assert copied in assets, copied
    assert [(brief, style) for brief, style in probe.BUILT_IN_BRIEFS.values()] == [
        ("a single big anime sweat drop", "ink"),
        ("a red heart with a soft white highlight", "marker"),
        ("a small four-point glint with a soft glow", "glossy"),
        ("a single flat cherry blossom petal", "flat"),
    ]
    assert all(path.read_bytes().startswith(probe.PNG_SIGNATURE) for path in probe.STYLE_REFERENCES.values())


def test_a_built_in_brief_has_a_style_and_a_brief_of_your_own_needs_one(
    workspace: _Workspace, capsys: pytest.CaptureFixture[str]
) -> None:
    workspace.run("generate", "--brief", "2", answers=(_image(),))
    [(_, marker)] = workspace.images.calls
    workspace.run("generate", "--brief", "3", "--style", "ink", answers=(_image(),))
    [(_, restyled)] = workspace.images.calls
    capsys.readouterr()

    assert probe.STYLE_LINES["marker"] in marker["prompt"] and probe.STYLE_LINES["ink"] in restyled["prompt"]
    assert workspace.run("generate", "--brief", "a tiny storm cloud", answers=(_image(),)) == 1
    assert "--style is required" in capsys.readouterr().err
    assert workspace.images.calls == [] and workspace.requests_used() == 2


def test_a_second_image_under_the_same_name_does_not_overwrite_the_first(workspace: _Workspace) -> None:
    workspace.run("generate", "--brief", "1", "--name", "drop", answers=(_image(),))
    workspace.run("generate", "--brief", "1", "--name", "drop", answers=(_image(OPAQUE_PNG),))

    assert workspace.saved() == ["drop-2.png", "drop-2.prompt.txt", "drop.png", "drop.prompt.txt"]
    assert (workspace.out / "drop.png").read_bytes() == TRANSPARENT_PNG
    assert (workspace.out / "drop-2.png").read_bytes() == OPAQUE_PNG


# --- A style reference ------------------------------------------------------------


def test_a_style_reference_uses_the_edit_call_and_attaches_the_file(
    workspace: _Workspace, capsys: pytest.CaptureFixture[str]
) -> None:
    reference = workspace.write("my-style.png", OPAQUE_PNG)

    assert workspace.run("generate", "--brief", "1", "--style-ref", str(reference), answers=(_image(),)) == 0

    [(method, fields)] = workspace.images.calls
    assert method == "edit"
    assert fields["image"] == [("my-style.png", OPAQUE_PNG, "image/png")]
    assert f"Style/medium: {probe.STYLE_LINES['ink']} {probe.REFERENCE_SENTENCE}" in fields["prompt"].splitlines()
    assert {key: value for key, value in fields.items() if key not in {"image", "prompt"}} == {
        "model": MODEL,
        "n": 1,
        "size": "1024x1024",
        "output_format": "png",
        "background": "transparent",
    }
    report = _report(capsys)
    assert report["endpoint"] == "edits" and report["reference_images"] == 1 and report["outcome"] == "saved"


def test_the_default_style_reference_is_the_house_style_s_own_image(
    workspace: _Workspace, capsys: pytest.CaptureFixture[str]
) -> None:
    assert workspace.run("generate", "--brief", "2", "--style-ref", "default", answers=(_image(),)) == 0

    [(method, fields)] = workspace.images.calls
    marker = REPOSITORY / ".agents/skills/animama-effect-assets/references/style/marker.png"
    assert method == "edit" and fields["image"] == [("marker.png", marker.read_bytes(), "image/png")]

    assert workspace.run("generate", "--brief", "3", "--style-ref", "default", answers=(_image(),)) == 1
    assert "exists only for ink and marker" in capsys.readouterr().err
    assert workspace.images.calls == [] and workspace.requests_used() == 1


@pytest.mark.parametrize("content", [b"GIF89a not a png", b""])
def test_a_reference_that_is_not_a_png_is_refused_before_any_request(
    workspace: _Workspace, capsys: pytest.CaptureFixture[str], content: bytes
) -> None:
    reference = workspace.write("style.png", content)

    assert workspace.run("generate", "--brief", "1", "--style-ref", str(reference), answers=(_image(),)) == 1
    assert workspace.run("frames", "--key", str(reference), "--change", "it swells", answers=(_image(),)) == 1
    assert workspace.run("frames", "--key", str(workspace.root / "missing.png"), "--change", "it swells") == 1

    errors = capsys.readouterr().err.splitlines()
    assert ["is not a PNG image" in errors[0], "is not a PNG image" in errors[1], "could not be read" in errors[2]] == [
        True,
        True,
        True,
    ]
    assert workspace.opened == 0 and not workspace.budget.exists() and workspace.saved() == []


# --- frames ---------------------------------------------------------------------


def test_frames_chain_each_edit_from_the_frame_before_with_the_key_as_reference(
    workspace: _Workspace, capsys: pytest.CaptureFixture[str]
) -> None:
    key_png, second, third, fourth = _png(size=(8, 8)), _png(size=(5, 5)), _png(size=(6, 6)), _png(size=(7, 7))
    key = workspace.write("drop.png", key_png)
    changes = ("the drop swells", "the drop starts to slide", "the drop falls away")

    code = workspace.run(
        "frames",
        "--key",
        str(key),
        *(part for change in changes for part in ("--change", change)),
        answers=(_image(second), _image(third), _image(fourth)),
    )

    assert code == 0 and [method for method, _ in workspace.images.calls] == ["edit", "edit", "edit"]
    first_call, second_call, third_call = (fields for _, fields in workspace.images.calls)
    the_key = ("key.png", key_png, "image/png")
    assert first_call["image"] == [the_key]
    assert second_call["image"] == [("frame-2.png", second, "image/png"), the_key]
    assert third_call["image"] == [("frame-3.png", third, "image/png"), the_key]
    for number, (fields, change) in enumerate(zip((first_call, second_call, third_call), changes, strict=True), 2):
        line = f"Frame {number} of 4: {change}; keep the canvas, framing, line weight and colours of the reference"
        assert line in fields["prompt"].splitlines()
        assert fields["background"] == "transparent" and fields["output_format"] == "png" and fields["n"] == 1
        assert (workspace.out / f"frames-f{number}.prompt.txt").read_text(encoding="utf-8") == fields["prompt"] + "\n"
    assert "previous frame" not in first_call["prompt"] and "previous frame" in second_call["prompt"]
    assert [(workspace.out / f"frames-f{number}.png").read_bytes() for number in (2, 3, 4)] == [second, third, fourth]
    reports = _reports(capsys)
    assert [(report["frame"], report["endpoint"], report["outcome"]) for report in reports] == [
        (2, "edits", "saved"),
        (3, "edits", "saved"),
        (4, "edits", "saved"),
    ]
    assert [report["reference_images"] for report in reports] == [1, 2, 2]
    assert workspace.images.counted_before == [1, 2, 3] and reports[-1]["requests_used"] == 3


def test_a_failed_frame_ends_the_chain(workspace: _Workspace, capsys: pytest.CaptureFixture[str]) -> None:
    key = workspace.write("drop.png", TRANSPARENT_PNG)

    code = workspace.run(
        "frames",
        "--key",
        str(key),
        "--change",
        "it swells",
        "--change",
        "it slides",
        "--change",
        "it falls",
        answers=(_image(), _api_error(400, MODERATION_BLOCK), _image()),
    )

    assert code == 1 and len(workspace.images.calls) == 2 and workspace.requests_used() == 2
    assert [report["outcome"] for report in _reports(capsys)] == ["saved", "refused"]
    assert workspace.saved() == ["frames-f2.png", "frames-f2.prompt.txt"]


def test_more_than_four_changes_send_nothing(workspace: _Workspace, capsys: pytest.CaptureFixture[str]) -> None:
    key = workspace.write("drop.png", TRANSPARENT_PNG)
    changes = [part for number in range(5) for part in ("--change", f"change {number}")]

    assert workspace.run("frames", "--key", str(key), *changes, answers=(_image(),) * 5) == 1

    assert "At most 4 changes" in capsys.readouterr().err
    assert workspace.opened == 0 and not workspace.budget.exists()


# --- The request budget -----------------------------------------------------------


def test_a_request_is_counted_before_it_is_sent_even_when_it_fails(
    workspace: _Workspace, capsys: pytest.CaptureFixture[str]
) -> None:
    assert not workspace.budget.exists()

    assert workspace.run("generate", "--brief", "1", answers=(_api_error(500, {"code": "server_error"}),)) == 1
    assert workspace.run("generate", "--brief", "1", answers=(_image(),)) == 0

    # The fake read the count as each call arrived: it already included that call.
    assert workspace.images.counted_before == [2] and workspace.requests_used() == 2
    failed, saved = _reports(capsys)
    assert failed["requests_used"] == 1 and saved["requests_used"] == 2


def test_a_used_up_budget_sends_nothing(workspace: _Workspace, capsys: pytest.CaptureFixture[str]) -> None:
    workspace.budget.parent.mkdir(parents=True)
    workspace.budget.write_text('{"requests": 24}\n', encoding="utf-8")

    assert workspace.run("generate", "--brief", "1", answers=(_image(),)) == 1

    captured = capsys.readouterr()
    report = json.loads(captured.out)
    assert report["outcome"] == "budget_exhausted" and report["requests_used"] == 24 and report["max_requests"] == 24
    assert "budget is used up (24 of 24)" in captured.err
    # The client was never built, so no key was resolved either.
    assert workspace.opened == 0 and workspace.images.calls == [] and workspace.saved() == []
    assert workspace.requests_used() == 24


def test_the_count_persists_and_stops_a_chain_midway(workspace: _Workspace, capsys: pytest.CaptureFixture[str]) -> None:
    key = workspace.write("drop.png", TRANSPARENT_PNG)
    workspace.run("generate", "--brief", "1", "--max-requests", "2", answers=(_image(),))

    code = workspace.run(
        "frames",
        "--key",
        str(key),
        "--max-requests",
        "2",
        "--change",
        "it swells",
        "--change",
        "it slides",
        answers=(_image(), _image()),
    )

    assert code == 1 and len(workspace.images.calls) == 1 and workspace.requests_used() == 2
    assert [report["outcome"] for report in _reports(capsys)] == ["saved", "saved", "budget_exhausted"]


def test_twenty_four_is_the_most_a_trial_can_send(workspace: _Workspace, capsys: pytest.CaptureFixture[str]) -> None:
    assert probe.MAX_REQUESTS == 24
    assert REAL_BUDGET_FILE == REPOSITORY / ".animama-drafts" / "image-probe-budget.json"
    for beyond in ("25", "-1", "many"):
        with pytest.raises(SystemExit) as usage:
            workspace.run("generate", "--brief", "1", "--max-requests", beyond, answers=(_image(),))
        assert usage.value.code == 2
    assert workspace.opened == 0 and not workspace.budget.exists()
    capsys.readouterr()


@pytest.mark.parametrize(
    "option",
    [
        ("--size", "huge"),
        ("--size", "1024x"),
        ("--quality", "max"),
        ("--name", "../escape"),
        ("--name", "a.b"),
        ("--timeout", "0"),
        ("--output-price-per-million", "-1"),
        ("--brief", "   "),
        ("--style", "oil"),
    ],
)
def test_an_option_outside_its_bounds_is_a_usage_error(
    workspace: _Workspace, capsys: pytest.CaptureFixture[str], option: tuple[str, str]
) -> None:
    with pytest.raises(SystemExit) as usage:
        workspace.run("generate", "--brief", "1", *option, answers=(_image(),))

    assert usage.value.code == 2 and option[0] in capsys.readouterr().err
    assert workspace.opened == 0 and not workspace.budget.exists()


def test_a_model_id_is_one_plain_word(workspace: _Workspace, capsys: pytest.CaptureFixture[str]) -> None:
    with pytest.raises(SystemExit) as usage:
        probe.run(["generate", "--brief", "1", "--model", "gpt image\nX", "--out", str(workspace.out)])

    assert usage.value.code == 2 and "--model" in capsys.readouterr().err and not workspace.budget.exists()


def test_a_damaged_budget_file_is_not_reset(workspace: _Workspace, capsys: pytest.CaptureFixture[str]) -> None:
    elsewhere = workspace.root / "elsewhere.json"
    elsewhere.write_text("not a count", encoding="utf-8")

    assert workspace.run("generate", "--brief", "1", "--budget-file", str(elsewhere), answers=(_image(),)) == 1

    assert "could not be read as a request count" in capsys.readouterr().err
    assert workspace.opened == 0 and elsewhere.read_text(encoding="utf-8") == "not a count"


# --- What a response may hold -----------------------------------------------------


def test_a_response_with_only_a_url_fails_and_nothing_is_fetched_or_written(
    workspace: _Workspace, capsys: pytest.CaptureFixture[str]
) -> None:
    """The autouse ``no_network`` fixture fails this test if the URL is fetched."""

    answer = ImagesResponse.model_validate(_payload(url="https://images.example/generated.png"))

    assert workspace.run("generate", "--brief", "1", answers=(answer,)) == 1

    captured = capsys.readouterr()
    report = json.loads(captured.out)
    assert report["outcome"] == "rejected" and report["error"] == {"code": "no_inline_image"}
    assert "file" not in report and report["usage"] == USAGE_COUNTS and report["requests_used"] == 1
    assert "nothing was fetched or saved" in captured.err and "images.example" not in captured.out + captured.err
    assert workspace.saved() == [] and len(workspace.images.calls) == 1


@pytest.mark.parametrize(
    ("b64_json", "reason"),
    [
        (base64.b64encode(b"\xff\xd8\xff\xe0 a JPEG, not a PNG").decode(), "not_png"),
        ("this is not base64!", "not_base64"),
        (base64.b64encode(probe.PNG_SIGNATURE + b"no chunks follow").decode(), "unreadable_png"),
        (base64.b64encode(_png(size=(40, 40))).decode(), "too_many_pixels"),
        ("", "no_inline_image"),
    ],
)
def test_a_payload_that_is_not_a_readable_png_is_refused(
    workspace: _Workspace,
    capsys: pytest.CaptureFixture[str],
    monkeypatch: pytest.MonkeyPatch,
    b64_json: str,
    reason: str,
) -> None:
    monkeypatch.setattr(probe, "MAX_PIXELS", 1000)
    answer = ImagesResponse.model_validate(_payload(b64_json=b64_json))

    assert workspace.run("generate", "--brief", "1", answers=(answer,)) == 1

    report = _report(capsys)
    assert report["outcome"] == "rejected" and report["error"] == {"code": reason}
    assert workspace.saved() == [] and len(workspace.images.calls) == 1


def test_an_oversized_payload_is_refused_undecoded(
    workspace: _Workspace, capsys: pytest.CaptureFixture[str], monkeypatch: pytest.MonkeyPatch
) -> None:
    assert probe.MAX_IMAGE_BYTES == 16 * 1024 * 1024
    assert probe.MAX_BASE64_CHARACTERS == len(base64.b64encode(bytes(probe.MAX_IMAGE_BYTES)))
    big = _png(size=(64, 64), colour=(1, 2, 3, 4))
    monkeypatch.setattr(probe, "MAX_IMAGE_BYTES", len(big) - 1)
    monkeypatch.setattr(probe, "MAX_BASE64_CHARACTERS", len(base64.b64encode(big)) - 1)
    monkeypatch.setattr(base64, "b64decode", lambda *args, **kwargs: pytest.fail("an oversized payload was decoded"))

    assert workspace.run("generate", "--brief", "1", answers=(_image(big),)) == 1

    assert _report(capsys)["error"] == {"code": "too_large"} and workspace.saved() == []


def test_a_payload_just_over_the_cap_after_decoding_is_refused(monkeypatch: pytest.MonkeyPatch) -> None:
    """Base64 rounds up to whole groups, so the text bound alone admits up to two bytes too many."""

    monkeypatch.setattr(probe, "MAX_IMAGE_BYTES", len(TRANSPARENT_PNG) - 1)
    monkeypatch.setattr(probe, "MAX_BASE64_CHARACTERS", len(base64.b64encode(TRANSPARENT_PNG)))

    with pytest.raises(probe.RejectedImage, match="too_large"):
        probe.inline_png(_image())


def test_a_response_without_usage_is_reported_as_such(
    workspace: _Workspace, capsys: pytest.CaptureFixture[str]
) -> None:
    payload = {"created": 1, "data": [{"b64_json": base64.b64encode(TRANSPARENT_PNG).decode()}]}

    command = ("generate", "--brief", "1", "--output-price-per-million", "30")
    assert workspace.run(*command, answers=(ImagesResponse.model_validate(payload),)) == 0

    report = _report(capsys)
    assert report["usage"] is None and report["reported"] == {} and "estimated_cost" not in report


# --- Refusals and other failures --------------------------------------------------


@pytest.mark.parametrize(
    ("error", "code"),
    [
        (MODERATION_BLOCK, "moderation_blocked"),
        ({"type": "image_generation_user_error", "message": "MESSAGE-SENTINEL"}, "image_generation_user_error"),
        ({"type": "invalid_request_error", "code": "content_policy_violation"}, "content_policy_violation"),
    ],
)
def test_a_refusal_is_reported_once_by_its_code_and_not_retried(
    workspace: _Workspace, capsys: pytest.CaptureFixture[str], error: dict[str, Any], code: str
) -> None:
    assert workspace.run("generate", "--brief", "1", answers=(_api_error(400, error), _image())) == 1

    captured = capsys.readouterr()
    report = json.loads(captured.out)
    assert report["outcome"] == "refused" and report["error"] == {"code": code}
    assert f"was refused ({code}); it was not retried" in captured.err
    assert len(workspace.images.calls) == 1 and workspace.requests_used() == 1 and workspace.saved() == []
    for unprinted in ("MESSAGE-SENTINEL", "harassment", "moderation_details"):
        assert unprinted not in captured.out + captured.err


@pytest.mark.parametrize(
    ("failure", "error"),
    [
        (
            _api_error(500, {"type": "server_error", "message": "MESSAGE-SENTINEL"}),
            {"code": "server_error", "status": 500},
        ),
        (_api_error(400, {"code": "a code\nwith odd text", "type": None}), {"code": "unknown", "status": 400}),
        (
            openai.APITimeoutError(httpx2.Request("POST", "https://api.openai.com/v1/images/generations")),
            {"code": "timeout"},
        ),
        (
            openai.APIConnectionError(request=httpx2.Request("POST", "https://api.openai.com/v1/images/generations")),
            {"code": "connection_error"},
        ),
    ],
)
def test_another_failure_is_reported_by_code_and_is_not_retried(
    workspace: _Workspace, capsys: pytest.CaptureFixture[str], failure: Exception, error: dict[str, Any]
) -> None:
    assert workspace.run("generate", "--brief", "1", answers=(failure, _image())) == 1

    captured = capsys.readouterr()
    report = json.loads(captured.out)
    assert report["outcome"] == "error" and report["error"] == error and report["seconds"] >= 0
    assert len(workspace.images.calls) == 1 and workspace.requests_used() == 1 and workspace.saved() == []
    assert "MESSAGE-SENTINEL" not in captured.out + captured.err


# --- Cost -------------------------------------------------------------------------


def test_a_cost_is_estimated_only_from_prices_on_the_command_line(
    workspace: _Workspace, capsys: pytest.CaptureFixture[str]
) -> None:
    workspace.run("generate", "--brief", "1", answers=(_image(),))
    workspace.run("generate", "--brief", "1", "--output-price-per-million", "30", answers=(_image(),))
    workspace.run(
        "generate",
        "--brief",
        "1",
        "--output-price-per-million",
        "30",
        "--input-price-per-million",
        "5",
        "--image-input-price-per-million",
        "8",
        answers=(_image(),),
    )

    unpriced, output_only, priced = _reports(capsys)
    assert "estimated_cost" not in unpriced
    assert output_only["estimated_cost"] == {"amount": round(1056 * 30 / 1e6, 6), "covers": ["output"]}
    assert priced["estimated_cost"] == {
        "amount": round((1056 * 30 + 10 * 5 + 40 * 8) / 1e6, 6),
        "covers": ["image_input", "output", "text_input"],
    }
    with pytest.raises(SystemExit) as usage:
        workspace.run("generate", "--brief", "1", "--input-price-per-million", "5", answers=(_image(),))
    assert usage.value.code == 2 and "needs --output-price-per-million" in capsys.readouterr().err


# --- The alpha report -------------------------------------------------------------


@pytest.mark.parametrize(
    ("png", "alpha_channel", "alpha_below_255"),
    [
        (TRANSPARENT_PNG, True, True),
        (_png("RGBA", (10, 20, 30, 254)), True, True),
        (_png("RGBA", (10, 20, 30, 255)), True, False),
        (_png("LA", (10, 0)), True, True),
        (OPAQUE_PNG, False, False),
        (_png("L", 10), False, False),
    ],
)
def test_the_alpha_report_reads_the_decoded_pixels(png: bytes, alpha_channel: bool, alpha_below_255: bool) -> None:
    assert probe.png_facts(png) == {
        "width": 4,
        "height": 4,
        "alpha_channel": alpha_channel,
        "alpha_below_255": alpha_below_255,
    }


def test_one_see_through_pixel_is_enough_and_a_palette_s_transparency_counts() -> None:
    one_hole = Image.new("RGBA", (4, 4), (10, 20, 30, 255))
    one_hole.putpixel((3, 3), (10, 20, 30, 0))
    palette = Image.new("P", (4, 4), 0)
    palette.putpalette([0, 0, 0, 255, 255, 255])
    buffers = (io.BytesIO(), io.BytesIO())
    one_hole.save(buffers[0], format="PNG")
    palette.save(buffers[1], format="PNG", transparency=0)

    assert probe.png_facts(buffers[0].getvalue())["alpha_below_255"] is True
    assert probe.png_facts(buffers[1].getvalue()) == {
        "width": 4,
        "height": 4,
        "alpha_channel": True,
        "alpha_below_255": True,
    }


# --- The out folder ---------------------------------------------------------------


def test_an_out_folder_in_the_repository_is_refused_before_anything_is_sent(
    workspace: _Workspace, capsys: pytest.CaptureFixture[str]
) -> None:
    workspace.out = REPOSITORY / "scripts" / "image-probe-output"

    assert workspace.run("generate", "--brief", "1", answers=(_image(),)) == 1

    assert "is inside the repository" in capsys.readouterr().err
    assert workspace.opened == 0 and not workspace.out.exists() and not workspace.budget.exists()


def test_inside_the_repository_only_the_drafts_folder_takes_output(
    workspace: _Workspace, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    """The rule is the chat probe's own ``prepare_out_dir``; a stand-in repository keeps the real one clean."""

    app = tmp_path / "app"
    monkeypatch.setattr(generation_probe, "REPO_ROOT", app)
    monkeypatch.setattr(generation_probe, "DRAFTS_DIR", app / ".animama-drafts")
    for refused in (app / "content" / "local", app / ".animama-drafts", app / ".animama-drafts-too" / "probe"):
        workspace.out = refused
        assert workspace.run("generate", "--brief", "1", answers=(_image(),)) == 1
        assert not refused.exists()
    assert capsys.readouterr().err.count("is inside the repository") == 3 and workspace.opened == 0

    workspace.out = app / ".animama-drafts" / "image-probe"
    assert workspace.run("generate", "--brief", "1", answers=(_image(),)) == 0
    assert workspace.saved() == ["brief-1-ink.png", "brief-1-ink.prompt.txt"]


# --- What the terminal and the files may hold -------------------------------------


def test_the_terminal_gets_no_prompt_and_nothing_holds_the_key(
    workspace: _Workspace,
    capsys: pytest.CaptureFixture[str],
    monkeypatch: pytest.MonkeyPatch,
    set_runtime_credentials: Callable[..., None],
) -> None:
    monkeypatch.setenv(OPENAI_CREDENTIAL_ENV, FAKE_KEY)
    monkeypatch.setenv("OPENAI_ORG_ID", "org-PROBE-SENTINEL")
    set_runtime_credentials(**{OPENAI_CREDENTIAL_ENV: FAKE_KEY})
    key = workspace.write("drop.png", TRANSPARENT_PNG)
    echo = {**MODERATION_BLOCK, "message": f"Blocked: a single big anime sweat drop. Authorization: Bearer {FAKE_KEY}"}

    workspace.run("generate", "--brief", "1", "--style-ref", "default", answers=(_image(),))
    workspace.run("generate", "--brief", "OWN-BRIEF-SENTINEL", "--style", "glossy", answers=(_image(),))
    workspace.run("generate", "--brief", "1", answers=(_api_error(400, echo),))
    workspace.run("frames", "--key", str(key), "--change", "CHANGE-SENTINEL swells", answers=(_image(),))

    captured = capsys.readouterr()
    printed = captured.out + captured.err
    assert len(captured.out.splitlines()) == 4 and all(json.loads(line) for line in captured.out.splitlines())
    for unprinted in (
        FAKE_KEY,
        "Bearer",
        "Authorization",
        "org-PROBE-SENTINEL",
        probe.BUILT_IN_BRIEFS["1"][0],
        "OWN-BRIEF-SENTINEL",
        "CHANGE-SENTINEL",
        probe.STYLE_LINES["ink"][:40],
        probe.STYLE_LINES["glossy"][:40],
        probe.REFERENCE_SENTENCE,
        "Use case:",
        "Subject:",
        "keep the canvas",
        "Blocked:",
    ):
        assert unprinted not in printed, unprinted
    written = [path for path in workspace.root.rglob("*") if path.is_file()]
    assert len(written) > 6
    for path in written:
        content = path.read_bytes()
        assert FAKE_KEY.encode() not in content and b"Bearer" not in content and b"org-PROBE" not in content, path
    # The prompt text is in the prompt files beside the images, and nowhere else.
    holding_prompt = sorted(
        path.name for path in written if b"Subject:" in path.read_bytes() or b"Frame 2" in path.read_bytes()
    )
    assert holding_prompt == ["brief-1-ink.prompt.txt", "custom-glossy.prompt.txt", "frames-f2.prompt.txt"]
    assert "OWN-BRIEF-SENTINEL" in (workspace.out / "custom-glossy.prompt.txt").read_text(encoding="utf-8")


def test_list_prints_the_briefs_and_style_lines_and_sends_nothing(
    workspace: _Workspace, capsys: pytest.CaptureFixture[str]
) -> None:
    @contextlib.asynccontextmanager
    async def no_client(timeout: float) -> AsyncIterator[probe.ImagesClient]:
        raise AssertionError("list must not build a client")
        yield

    assert probe.run(["list"], client_factory=no_client) == 0

    printed = capsys.readouterr().out
    for expected in (
        *(brief for brief, _ in probe.BUILT_IN_BRIEFS.values()),
        *probe.STYLE_LINES.values(),
        probe.REFERENCE_SENTENCE,
        ".agents/skills/animama-effect-assets/references/style/ink.png",
        ".agents/skills/animama-effect-assets/references/style/marker.png",
    ):
        assert expected in printed
    assert not workspace.budget.exists()


# --- Through the real SDK client --------------------------------------------------


class _Route:
    """OpenAI's side under the SDK: answers in order, and every request it saw."""

    def __init__(self, *answers: httpx2.Response) -> None:
        self.answers = list(answers)
        self.requests: list[httpx2.Request] = []

    def __call__(self, request: httpx2.Request) -> httpx2.Response:
        self.requests.append(request)
        return self.answers.pop(0)


def _sdk_factory(route: _Route) -> probe.ImagesClientFactory:
    """The probe's own SDK client, keyed by the app's resolver, with OpenAI answered by ``route``."""

    @contextlib.asynccontextmanager
    async def factory(timeout: float) -> AsyncIterator[probe.ImagesClient]:
        resolver = static_credential_resolver({OPENAI_CREDENTIAL_ENV: FAKE_KEY})
        client = probe.openai_sdk_client(timeout, resolver=resolver)
        transport = httpx2.AsyncClient(transport=httpx2.MockTransport(route))
        async with client.with_options(http_client=transport) as mocked:
            yield cast(probe.ImagesClient, mocked.images)

    return factory


def _ok(png: bytes = TRANSPARENT_PNG) -> httpx2.Response:
    return httpx2.Response(200, json=_payload(b64_json=base64.b64encode(png).decode()))


def test_the_sdk_sends_a_generation_as_the_reference_documents_it(
    workspace: _Workspace, capsys: pytest.CaptureFixture[str]
) -> None:
    route = _Route(_ok())

    assert workspace.run_with(_sdk_factory(route), "generate", "--brief", "1", "--quality", "medium") == 0

    [request] = route.requests
    assert request.method == "POST" and str(request.url) == "https://api.openai.com/v1/images/generations"
    assert request.headers["authorization"] == f"Bearer {FAKE_KEY}"
    body = json.loads(request.content)
    assert body == {
        "model": MODEL,
        "prompt": body["prompt"],
        "n": 1,
        "size": "1024x1024",
        "output_format": "png",
        "background": "transparent",
        "quality": "medium",
    }
    captured = capsys.readouterr()
    report = json.loads(captured.out)
    assert report["outcome"] == "saved" and report["usage"] == USAGE_COUNTS
    assert report["reported"]["model"] == "gpt-image-2-2026-04-21"
    assert FAKE_KEY not in captured.out + captured.err
    assert (workspace.out / "brief-1-ink.png").read_bytes() == TRANSPARENT_PNG


def test_the_sdk_sends_an_edit_as_multipart_files(workspace: _Workspace, capsys: pytest.CaptureFixture[str]) -> None:
    key_png, second = _png(size=(8, 8)), _png(size=(5, 5))
    key = workspace.write("drop.png", key_png)
    route = _Route(_ok(second), _ok())

    code = workspace.run_with(
        _sdk_factory(route), "frames", "--key", str(key), "--change", "it swells", "--change", "it slides"
    )

    assert code == 0 and [str(request.url) for request in route.requests] == [
        "https://api.openai.com/v1/images/edits",
        "https://api.openai.com/v1/images/edits",
    ]
    first, chained = (request.content for request in route.requests)
    assert route.requests[0].headers["content-type"].startswith("multipart/form-data; boundary=")
    assert first.count(b'name="image[]"') == 1 and b'filename="key.png"' in first and key_png in first
    assert chained.count(b'name="image[]"') == 2 and chained.index(b'filename="frame-2.png"') < chained.index(
        b'filename="key.png"'
    )
    assert second in chained and key_png in chained
    for field_name, value in (("background", b"transparent"), ("output_format", b"png"), ("n", b"1")):
        assert f'name="{field_name}"\r\n\r\n'.encode() + value + b"\r\n" in first, field_name
    assert b"Frame 2 of 3: it swells; keep the canvas" in first and b"Frame 3 of 3: it slides" in chained
    assert [report["outcome"] for report in _reports(capsys)] == ["saved", "saved"]


def test_the_sdk_client_sends_a_failing_request_once(workspace: _Workspace, capsys: pytest.CaptureFixture[str]) -> None:
    """With the SDK's default of two retries this would be three requests."""

    busy = httpx2.Response(500, json={"error": {"type": "server_error", "message": "MESSAGE-SENTINEL"}})
    route = _Route(busy, busy, busy)

    assert workspace.run_with(_sdk_factory(route), "generate", "--brief", "1") == 1

    report = _report(capsys)
    assert len(route.requests) == 1 and workspace.requests_used() == 1
    assert report["outcome"] == "error" and report["error"] == {"code": "server_error", "status": 500}


def test_the_sdk_raises_a_moderation_block_the_probe_reports_as_refused(
    workspace: _Workspace, capsys: pytest.CaptureFixture[str]
) -> None:
    blocked = httpx2.Response(400, json={"error": MODERATION_BLOCK})
    route = _Route(blocked, _ok())

    assert workspace.run_with(_sdk_factory(route), "generate", "--brief", "1") == 1

    captured = capsys.readouterr()
    report = json.loads(captured.out)
    assert report["outcome"] == "refused" and report["error"] == {"code": "moderation_blocked"}
    assert len(route.requests) == 1 and "MESSAGE-SENTINEL" not in captured.out + captured.err


def test_the_default_client_is_the_built_in_connection_s_and_never_retries(
    set_runtime_credentials: Callable[..., None], monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.delenv("OPENAI_BASE_URL", raising=False)
    set_runtime_credentials(**{OPENAI_CREDENTIAL_ENV: FAKE_KEY, "ANTHROPIC_API_KEY": "another-connection-s-key"})

    client = probe.openai_sdk_client(30.0)

    assert client.max_retries == 0 and client.api_key == FAKE_KEY
    assert str(client.base_url) == "https://api.openai.com/v1/"
    assert isinstance(client.timeout, httpx2.Timeout) and client.timeout.read == 30.0


def test_without_a_key_nothing_is_sent_or_counted(
    workspace: _Workspace, capsys: pytest.CaptureFixture[str], set_runtime_credentials: Callable[..., None]
) -> None:
    set_runtime_credentials(ANTHROPIC_API_KEY="another-connection-s-key")

    assert probe.run(["generate", "--brief", "1", "--model", MODEL, "--out", str(workspace.out)]) == 1

    captured = capsys.readouterr()
    assert "No key is set for the built-in OpenAI connection" in captured.err and "--env-file" in captured.err
    assert captured.out == "" and not workspace.budget.exists() and workspace.saved() == []
