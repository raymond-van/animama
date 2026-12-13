"""Offline tests for the effect generation probe (scripts/effect_generation_probe.py).

A person runs the probe inside a signed-in stack. These tests script the model
client, so nothing here reaches a provider. The session, the scripted client
and the model responses are the Gesture probe's test doubles.
"""

from __future__ import annotations

import contextlib
import copy
import json
import shutil
from collections.abc import AsyncIterator, Callable, Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, cast

import pytest

from animama.app.generation.tools import TOOL_FAILED, ToolReply
from animama.app.model_clients import (
    ModelClient,
    ModelClientFinal,
    ModelClientProviderError,
    ModelClientRequest,
    ModelClientToolCall,
)
from animama.app.model_clients.image_parts import is_image_part
from animama.app.ports.chatgpt_plan_port import ChatGPTPlanTokenSource
from animama.app.services.content_kind_registry import handler_for_kind
from animama.domain.content_catalog import ContentKind
from scripts import effect_generation_probe as probe, generation_probe as gesture_probe
from tests.test_chatgpt_plan_client import _completed, _Route
from tests.test_generation_probe import (
    MODEL,
    TOKEN,
    _call,
    _messages,
    _plan_call,
    _plan_client_factory,
    _png,
    _ScriptedModelClient,
    _Session,
)

REPOSITORY = Path(__file__).parents[1]
INCLUDED_VFX = REPOSITORY / "content/included/vfx"
# Read before any fixture replaces it: the file the trial's real count lives in.
REAL_BUDGET_FILE = probe.DEFAULT_BUDGET_FILE

NOTE = "NOTE-SENTINEL kept the drop small."
ART_PROMPT = "PROMPT-SENTINEL Use case: anime comedy symbol drawn over a 3D anime avatar"
FINDINGS = "FAIL budget sweat_drop_ink_flipbook.png FINDINGS-SENTINEL"
CLEAN_SVG = (
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><circle cx="32" cy="32" r="20" fill="#ffd6e7"/></svg>'
)
SCRIPT_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><script>alert(1)</script></svg>'
NO_FOLDER = {"folder": None, "svg": None, "art_plan": None}


def _included(kind: str, name: str, file: str | None = None) -> dict[str, Any]:
    """One file of an Included effect: its descriptor unless ``file`` names another."""

    folder = {"avatar": "avatar", "particle": "particle/quark", "scene": "scene"}[kind]
    loaded: dict[str, Any] = json.loads((INCLUDED_VFX / folder / name / (file or f"{name}.json")).read_text())
    return loaded


def _image_slot(name: str, use: str, style: str) -> dict[str, Any]:
    return {"name": name, "use": use, "route": "image_model", "prompt": ART_PROMPT, "style": style}


def _avatar_effect(**changes: Any) -> dict[str, Any]:
    """``submit_effect`` arguments for the Included Sweat Drop, without the sound a draft cannot carry."""

    descriptor = _included("avatar", "sweat_drop")
    definition = {key: value for key, value in descriptor["definition"].items() if key != "soundAlias"}
    return {
        "name": "Sweat Drop",
        "description": descriptor["description"],
        "definition": definition,
        "art": [_image_slot("sweat_drop_ink_flipbook.png", "flipbook", "ink")],
        "note": NOTE,
        **changes,
    }


def _scene_effect(**changes: Any) -> dict[str, Any]:
    """``submit_effect`` arguments for the Included confidence Scene, whose glint is a built-in sticker."""

    descriptor = _included("scene", "scene-vfx-emotion-confidence")
    return {
        "name": "Proud_Radiance",
        "description": descriptor["description"],
        "definition": descriptor["definition"],
        "art": [{"name": "glint-gold.png", "use": "scene-sticker", "route": "included"}],
        "note": NOTE,
        **changes,
    }


def _particle_effect(**changes: Any) -> dict[str, Any]:
    """``submit_effect`` arguments for the Included Heart Burst, each texture an image model's to draw."""

    descriptor = _included("particle", "heart-burst")
    manifest = _included("particle", "heart-burst", "particle.json")
    return {
        "name": "Heart Burst",
        "description": descriptor["description"],
        "settings": descriptor["runtime_defaults"]["slots"]["particle_vfx"],
        "manifest": manifest,
        "art": [_image_slot(image["url"], "particle-texture", "glossy") for image in manifest["images"]],
        "note": NOTE,
        **changes,
    }


EFFECTS: dict[str, Callable[..., dict[str, Any]]] = {
    "avatar": _avatar_effect,
    "particle": _particle_effect,
    "scene": _scene_effect,
}
STEMS = {"avatar": "sweat-drop", "particle": "heart-burst", "scene": "proud-radiance"}
CONTENT_KINDS = {
    "avatar": ContentKind.AVATAR_EFFECT,
    "particle": ContentKind.PARTICLE_EFFECT,
    "scene": ContentKind.SCENE_EFFECT,
}


def _submit(kind: str = "avatar", call_id: str = "call_1", **changes: Any) -> ModelClientFinal:
    return _call("submit_effect", EFFECTS[kind](**changes), call_id)


def _edit(*operations: dict[str, Any], call_id: str = "call_1") -> ModelClientFinal:
    return _call("edit_effect", {"operations": list(operations), "note": NOTE}, call_id)


def _svg(svg: str, call_id: str = "call_1") -> ModelClientFinal:
    return _call("submit_svg", {"name": "cherry-blossom.svg", "svg": svg, "note": NOTE}, call_id)


def _tools(request: ModelClientRequest) -> dict[str, dict[str, Any]]:
    """The tools a request offers, by name, in the order it sends them."""

    return {tool["function"]["name"]: tool["function"] for tool in cast(Any, request.prompt.tools)}


@dataclass
class _Workspace:
    """A scratch folder outside any repository, and the probe's seams filled."""

    root: Path
    budget: Path
    session: _Session = field(default_factory=_Session)
    client: _ScriptedModelClient = field(default_factory=lambda: _ScriptedModelClient([]))

    def __post_init__(self) -> None:
        self.out = self.root / "out"

    def write(self, name: str, content: str | bytes) -> Path:
        path = self.root / name
        if isinstance(content, bytes):
            path.write_bytes(content)
        else:
            path.write_text(content, encoding="utf-8")
        return path

    def run(self, command: str, *argv: str, finals: Sequence[ModelClientFinal | Exception] = ()) -> int:
        """Run one pass against a scripted model."""

        self.client = _ScriptedModelClient(finals)
        return self.run_with(lambda session, timeout: self.client, command, *argv)

    def run_with(self, client_factory: gesture_probe.ClientFactory, command: str, *argv: str) -> int:
        @contextlib.asynccontextmanager
        async def session_factory() -> AsyncIterator[gesture_probe.PlanSession]:
            yield self.session

        return probe.run(
            [command, "--model", MODEL, "--out", str(self.out), *argv],
            session_factory=session_factory,
            client_factory=client_factory,
        )

    def saved(self, name: str) -> Any:
        return json.loads((self.out / name).read_text(encoding="utf-8"))

    def requests_used(self) -> int:
        used: int = json.loads(self.budget.read_text(encoding="utf-8"))["requests"]
        return used


@pytest.fixture(autouse=True)
def budget_file(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    """Every test counts in a file of its own, so none can touch the trial's real count."""

    path = tmp_path / "drafts" / "effect-probe-budget.json"
    monkeypatch.setattr(probe, "DEFAULT_BUDGET_FILE", path)
    return path


@pytest.fixture
def workspace(tmp_path: Path, budget_file: Path) -> _Workspace:
    return _Workspace(tmp_path, budget_file)


def _report(capsys: pytest.CaptureFixture[str]) -> dict[str, Any]:
    report: dict[str, Any] = json.loads(capsys.readouterr().out)
    return report


def _run_tool(draft: probe.Draft, tool: str, arguments: dict[str, Any]) -> ToolReply:
    call = ModelClientToolCall(id="call_1", name=tool, arguments=json.dumps(arguments))
    return probe.run_tool((tool,), draft, call)


# --- A write pass ---------------------------------------------------------------


@pytest.mark.parametrize("kind", ["avatar", "particle", "scene"])
def test_a_valid_submission_writes_an_effect_folder_the_checker_can_read(
    workspace: _Workspace, capsys: pytest.CaptureFixture[str], kind: str
) -> None:
    effect = EFFECTS[kind]()
    stem = STEMS[kind]

    assert workspace.run("write", "--kind", kind, "--request", "1", finals=[_submit(kind)]) == 0

    report = _report(capsys)
    assert report["subcommand"] == "write" and report["kind"] == kind and report["model"] == MODEL
    assert report["outcome"] == "submitted" and report["effect_valid"] is True and report["approach"] == "whole"
    assert report["rounds"] == 1 and report["tools"] == ["submit_effect"] and report["problem_count"] == 0
    assert report["requests_used"] == 1 and report["max_requests"] == 30 and report["seconds"] >= 0
    assert report["tokens"] == {"input": 900, "cached_input": 600, "output": 120, "reasoning": 40}
    assert report["per_round"][0]["tokens"] == report["tokens"] and report["per_round"][0]["problems"] == []
    folder = workspace.out / stem
    assert report["saved"] == {
        "folder": str(folder),
        "svg": None,
        "art_plan": str(folder / "art-plan.json"),
        "pass": str(workspace.out / f"{stem}.pass.json"),
        "details": str(workspace.out / f"{stem}.details.json"),
    }
    descriptor = workspace.saved(f"{stem}/{stem}.json")
    # The server's own reader of a content folder takes the descriptor as this kind of effect.
    parsed = handler_for_kind(CONTENT_KINDS[kind]).parse_document(
        descriptor, fallback_path=Path(f"{stem}.json"), descriptor_backed=True
    )
    assert parsed.document.name == effect["name"] and parsed.document.kind is CONTENT_KINDS[kind]
    names = [slot["name"] for slot in effect["art"]]
    if kind == "avatar":
        assert descriptor == {
            "content_type": "avatar_effect",
            "name": "Sweat Drop",
            "description": effect["description"],
            "definition": effect["definition"],
        }
        assert sorted(path.name for path in folder.iterdir()) == ["art-plan.json", "sweat-drop.json"]
    elif kind == "scene":
        assert descriptor == {
            "schema_version": 1,
            "content_type": "scene_effect",
            "name": "Proud_Radiance",
            "description": effect["description"],
            "definition": effect["definition"],
            "files": [{"path": "glint-gold.png", "role": "image"}],
        }
    else:
        assert descriptor == {
            "schema_version": 1,
            "content_type": "particle_effect",
            "name": "Heart Burst",
            "description": effect["description"],
            "runtime_defaults": {
                "schema_version": 1,
                "runtime_id": "heart-burst",
                "slots": {"particle_vfx": effect["settings"]},
            },
            "files": [
                {"path": "particle.json", "role": "manifest"},
                *({"path": name, "role": "texture"} for name in names),
            ],
        }
        assert workspace.saved(f"{stem}/particle.json") == effect["manifest"]
    # No image is made here: the art plan says which a later step still owes.
    plan = workspace.saved(f"{stem}/art-plan.json")
    assert plan["kind"] == kind and plan["missing"] == names == report["missing_art"]
    assert [slot["route"] for slot in plan["slots"]] == [slot["route"] for slot in effect["art"]]
    if kind == "scene":
        assert plan["slots"][0]["source"] == "content/included/resources/scene-vfx/stickers/glint-gold.png"
    else:
        assert plan["slots"][0]["prompt"] == ART_PROMPT and "source" not in plan["slots"][0]
    assert workspace.saved(f"{stem}.pass.json") == report
    details = workspace.saved(f"{stem}.details.json")
    assert details["note"] == NOTE and details["request"] == probe.KINDS[kind].requests["1"][0]
    assert json.loads(details["rounds"][0]["arguments"]) == effect
    assert details["system"] == probe.system_message(kind)
    assert workspace.requests_used() == 1 and workspace.client.closed


@pytest.mark.parametrize("kind", ["avatar", "particle", "scene"])
def test_a_write_request_holds_the_kind_s_guidance_the_task_and_the_write_tools(
    workspace: _Workspace, kind: str
) -> None:
    workspace.run("write", "--kind", kind, "--request", "REQUEST-SENTINEL a slow swirl", finals=[_submit(kind)])

    [request] = workspace.client.seen
    system, user = _messages(request)
    known = probe.KINDS[kind]
    assert system["role"] == "system" and system["content"].startswith("You author effects for Animama")
    assert f"one {known.label}" in system["content"] and "at most four responses" in system["content"]
    assert system["content"].endswith(probe.effect_guidance(kind))
    assert user["role"] == "user" and "REQUEST-SENTINEL a slow swirl" in user["content"]
    tools = _tools(request)
    assert list(tools) == ["submit_effect", "read_effect_example"]
    assert tools["submit_effect"]["strict"] is False
    assert tools["submit_effect"]["parameters"]["required"] == [*known.fields, "note"]
    slot = tools["submit_effect"]["parameters"]["properties"]["art"]["items"]["properties"]
    assert slot["use"]["enum"] == list(probe.ART_USES) and slot["route"]["enum"] == ["image_model", "svg", "included"]
    assert slot["style"]["enum"] == ["ink", "marker", "glossy", "flat"]
    # A request in the maintainer's own words has no reference to hold back.
    assert tools["read_effect_example"]["parameters"]["properties"]["name"]["enum"] == list(known.examples)
    assert request.prompt.tool_choice == "auto" and request.prompt.parallel_tool_calls is False
    assert request.model_provider.model == MODEL and request.model_provider.connection_id == "chatgpt_plan"
    assert request.limits is not None and request.limits.timeout_seconds == gesture_probe.DEFAULT_TIMEOUT_SECONDS
    assert request.prompt.prompt_cache_key == probe.PROMPT_CACHE_KEY and not request.images


def _wrong_region(effect: dict[str, Any]) -> None:
    effect["definition"]["region"] = "nowhere"


def _too_many_rays(effect: dict[str, Any]) -> None:
    effect["definition"]["screen"]["count"] = 9999


def _no_emitters(effect: dict[str, Any]) -> None:
    effect["manifest"]["object"]["children"] = []


@pytest.mark.parametrize(
    ("kind", "spoil", "problem"),
    [
        ("avatar", _wrong_region, "definition.region: Input should be 'eyes'"),
        ("scene", _too_many_rays, "definition: screen.count must be between 4 and 48 in whole steps"),
        ("particle", _no_emitters, "manifest.object.children must hold 1 to 16 ParticleEmitter nodes; it holds 0"),
    ],
)
def test_an_invalid_effect_gets_its_problems_and_another_round(
    workspace: _Workspace,
    capsys: pytest.CaptureFixture[str],
    kind: str,
    spoil: Callable[[dict[str, Any]], None],
    problem: str,
) -> None:
    broken = copy.deepcopy(EFFECTS[kind]())
    spoil(broken)
    finals = [_call("submit_effect", broken), _submit(kind, call_id="call_2")]

    assert workspace.run("write", "--kind", kind, "--request", "2", finals=finals) == 0

    report = _report(capsys)
    first, second = report["per_round"]
    assert len(first["problems"]) == 1 and first["problems"][0].startswith(problem) and second["problems"] == []
    assert report["outcome"] == "submitted" and report["rounds"] == 2 and report["problem_count"] == 1
    assert report["requests_used"] == 2 and workspace.requests_used() == 2
    sent_first, sent_second = workspace.client.seen
    # The second request is the first plus the model's call and what the tool answered.
    assert _messages(sent_second)[:2] == _messages(sent_first)
    call, result = _messages(sent_second)[2:]
    assert call["role"] == "assistant" and call["tool_calls"][0]["function"]["name"] == "submit_effect"
    assert result["role"] == "tool" and result["tool_call_id"] == "call_1" and problem in result["content"]
    assert result["content"].startswith("Nothing was changed. Problems:")
    assert (workspace.out / STEMS[kind] / f"{STEMS[kind]}.json").exists()


def test_a_pass_stops_after_four_rounds_and_keeps_what_the_model_wrote(
    workspace: _Workspace, capsys: pytest.CaptureFixture[str]
) -> None:
    finals = [_submit(call_id=f"call_{number}", name="") for number in range(5)]

    assert workspace.run("write", "--kind", "avatar", "--request", "1", finals=finals) == 1

    report = _report(capsys)
    assert report["outcome"] == "round_limit" and report["rounds"] == 4 and len(workspace.client.seen) == 4
    assert report["problem_count"] == 4 and workspace.requests_used() == 4
    assert {key: report["saved"][key] for key in NO_FOLDER} == NO_FOLDER
    # The refused submissions are kept for reading, since each cost a plan request.
    assert sorted(path.name for path in workspace.out.iterdir()) == [
        "avatar-write.details.json",
        "avatar-write.pass.json",
    ]
    details = workspace.saved("avatar-write.details.json")
    assert [entry["tool"] for entry in details["rounds"]] == ["submit_effect"] * 4


def test_an_answer_without_a_tool_call_ends_the_pass(workspace: _Workspace, capsys: pytest.CaptureFixture[str]) -> None:
    prose = ModelClientFinal(text="Here is the definition: PROSE-SENTINEL")

    assert workspace.run("write", "--kind", "scene", "--request", "1", finals=[prose]) == 1

    captured = capsys.readouterr()
    assert json.loads(captured.out)["outcome"] == "no_tool_call" and "PROSE-SENTINEL" not in captured.out
    assert workspace.saved("scene-write.details.json")["rounds"][0]["text"] == prose.text


def test_a_second_effect_of_the_same_name_does_not_overwrite_the_first(workspace: _Workspace) -> None:
    workspace.run("write", "--kind", "avatar", "--request", "1", finals=[_submit()])
    workspace.run("write", "--kind", "avatar", "--request", "1", finals=[_submit(description="A second drop.")])

    assert workspace.saved("sweat-drop/sweat-drop.json")["description"] != "A second drop."
    # The folder and its descriptor share a name, which is how the checker finds the descriptor.
    assert workspace.saved("sweat-drop-2/sweat-drop-2.json")["description"] == "A second drop."
    assert (workspace.out / "sweat-drop-2.pass.json").exists()


def test_a_tool_that_fails_unexpectedly_is_a_refused_call_with_fixed_wording(
    workspace: _Workspace, capsys: pytest.CaptureFixture[str], monkeypatch: pytest.MonkeyPatch
) -> None:
    run_tool = probe.run_tool
    calls: list[str] = []

    def failing_once(offered: Sequence[str], draft: probe.Draft, call: ModelClientToolCall) -> ToolReply:
        calls.append(call.id)
        if len(calls) == 1:
            raise RuntimeError(f"unexpected: MODEL-TEXT-SENTINEL {call.arguments[:40]}")
        return run_tool(offered, draft, call)

    monkeypatch.setattr(probe, "run_tool", failing_once)

    assert workspace.run("write", "--kind", "avatar", "--request", "1", finals=[_submit(), _submit()]) == 0

    captured = capsys.readouterr()
    report = json.loads(captured.out)
    assert [entry["problems"] for entry in report["per_round"]] == [[TOOL_FAILED], []]
    assert report["requests_used"] == 2 and "MODEL-TEXT-SENTINEL" not in captured.out + captured.err


def test_only_the_first_tool_call_of_a_response_is_run(workspace: _Workspace) -> None:
    both = ModelClientFinal(
        text="",
        tool_calls=(
            ModelClientToolCall(id="call_1", name="read_effect_example", arguments='{"name": "blush"}'),
            ModelClientToolCall(id="call_2", name="submit_effect", arguments=json.dumps(_avatar_effect())),
        ),
    )

    assert workspace.run("write", "--kind", "avatar", "--request", "1", finals=[both, _submit(call_id="call_3")]) == 0

    call, example, ignored = _messages(workspace.client.seen[1])[2:]
    assert [entry["id"] for entry in call["tool_calls"]] == ["call_1", "call_2"]
    assert json.loads(example["content"])["name"] == "Blush"
    assert ignored["tool_call_id"] == "call_2" and "only one tool call" in ignored["content"]


def test_a_problem_that_quotes_an_unpaired_surrogate_can_still_be_sent_and_saved(
    workspace: _Workspace, capsys: pytest.CaptureFixture[str]
) -> None:
    """A model can cut an escaped emoji in half; the half it wrote must not stop the pass it cost a request for."""

    odd = _avatar_effect()
    odd["definition"]["\ud83d glow"] = 1
    finals = [_call("submit\ud83d", {}), _call("submit_effect", odd, "call_2"), _submit(call_id="call_3")]

    assert workspace.run("write", "--kind", "avatar", "--request", "1", finals=finals) == 0

    wrong_tool, unstorable, _ = (entry["problems"] for entry in _report(capsys)["per_round"])
    assert unstorable == ["the effect holds a character that cannot be stored (an unpaired surrogate)"]
    assert wrong_tool == ["this task has no tool named submit\ud83d; use submit_effect or read_effect_example"]
    result = _messages(workspace.client.seen[1])[-1]["content"]
    assert result.encode("utf-8") and "no tool named submit\\ud83d;" in result
    assert workspace.saved("sweat-drop.details.json")["rounds"][0]["result"] == result


def test_a_failed_request_is_reported_by_code_and_category_and_still_counts(
    workspace: _Workspace, capsys: pytest.CaptureFixture[str]
) -> None:
    refusal = ModelClientProviderError(
        f"The plan refused {TOKEN}", code="chatgpt_plan_usage_limit", raw_metadata={"detail": TOKEN}
    )

    assert workspace.run("write", "--kind", "avatar", "--request", "1", finals=[refusal]) == 1

    captured = capsys.readouterr()
    report = json.loads(captured.out)
    assert report["outcome"] == "model_error" and report["requests_used"] == 1 and workspace.requests_used() == 1
    assert report["error"]["code"] == "chatgpt_plan_usage_limit" and report["error"]["category"] == "usage_limit"
    assert "chatgpt_plan_usage_limit (usage_limit)" in captured.err
    assert TOKEN not in captured.out + captured.err and workspace.client.closed


# --- What a definition may hold ---------------------------------------------------


@pytest.mark.parametrize(
    ("area", "part", "region", "layout"),
    [("full", "face_skin", "full_face", {}), ("eyes", "eye_iris", "eyes", {"layout": "single"})],
)
def test_whole_part_face_art_is_refused_with_a_plain_reason(
    tmp_path: Path, area: str, part: str, region: str, layout: dict[str, str]
) -> None:
    draft = probe.Draft(kind="avatar", scratch=tmp_path)
    definition = {
        "schema": "animama/avatar-effect/2",
        "region": region,
        "attachment": {"kind": "face_surface", "part": part, "area": area, **layout},
        "art": {"image": "tint.png"},
    }
    art = [_image_slot("tint.png", "surface", "ink")]

    reply = _run_tool(draft, "submit_effect", _avatar_effect(definition=definition, art=art))

    # The app's contract admits this definition; only the assistant's own rule refuses it.
    assert reply.problems == [probe.WHOLE_PART_REFUSAL] and draft.project is None and draft.outcome is None
    assert "the assistant does not write whole-part face effects" in reply.output
    assert f"cannot use the area {' or '.join(probe.WHOLE_PART_AREAS)}" in reply.output


def test_a_face_decal_is_not_a_whole_part_effect(tmp_path: Path) -> None:
    draft = probe.Draft(kind="avatar", scratch=tmp_path)
    blush = _included("avatar", "blush")["definition"]
    assert blush["attachment"]["kind"] == "face_surface" and blush["attachment"]["area"] == "blush"

    reply = _run_tool(
        draft, "submit_effect", _avatar_effect(definition=blush, art=[_image_slot("blush.png", "surface", "marker")])
    )

    assert reply.problems == [] and draft.outcome == "submitted"


def test_a_sound_is_refused_in_a_draft_that_declares_none(tmp_path: Path) -> None:
    draft = probe.Draft(kind="avatar", scratch=tmp_path)
    with_sound = {**_avatar_effect()["definition"], "soundAlias": "on-apply"}

    assert _run_tool(draft, "submit_effect", _avatar_effect(definition=with_sound)).problems == [probe.SOUND_REFUSAL]
    scene = probe.new_draft("scene", tmp_path)
    scene_sound = {**_scene_effect()["definition"], "soundAlias": "on-apply"}
    assert _run_tool(scene, "submit_effect", _scene_effect(definition=scene_sound)).problems == [
        "definition: Sound alias must name a bundled Sound Effect dependency"
    ]


@pytest.mark.parametrize(
    ("changes", "problem"),
    [
        ({"name": "[Sweat]"}, "name must be 1 to 80 letters, digits, spaces, '.', '_' or '-', starting with a letter"),
        ({"name": "../escaped"}, "name must be 1 to 80 letters"),
        ({"description": "  "}, "description must be a non-empty string of at most 1000 characters"),
        ({"definition": ["not", "an", "object"]}, "definition must be a JSON object"),
    ],
)
def test_a_name_description_or_definition_of_the_wrong_shape_is_refused(
    tmp_path: Path, changes: dict[str, Any], problem: str
) -> None:
    draft = probe.Draft(kind="avatar", scratch=tmp_path)

    reply = _run_tool(draft, "submit_effect", _avatar_effect(**changes))

    assert reply.problems[0].startswith(problem) and draft.project is None


def test_malformed_tool_arguments_are_refused(tmp_path: Path) -> None:
    draft = probe.Draft(kind="avatar", scratch=tmp_path)
    for arguments, problem in (
        ("{not json", "the tool arguments are not valid JSON"),
        ('["definition"]', "the tool arguments must be a JSON object"),
        (" " * (probe.MAX_ARGUMENTS_LENGTH + 1), "the tool arguments are too large"),
    ):
        call = ModelClientToolCall(id="call_1", name="submit_effect", arguments=arguments)
        assert probe.run_tool(("submit_effect",), draft, call).problems == [problem]
    assert draft.project is None and draft.outcome is None


# --- Art slots --------------------------------------------------------------------


def test_art_must_list_exactly_the_images_the_definition_names(tmp_path: Path) -> None:
    draft = probe.Draft(kind="avatar", scratch=tmp_path)
    extra = _image_slot("extra.png", "sticker", "ink")
    listed = _avatar_effect()["art"]

    assert _run_tool(draft, "submit_effect", _avatar_effect(art=[])).problems == [
        'art has no slot for "sweat_drop_ink_flipbook.png", which the definition names'
    ]
    assert _run_tool(draft, "submit_effect", _avatar_effect(art=[*listed, extra])).problems == [
        'art lists "extra.png", which the definition does not name'
    ]
    assert _run_tool(draft, "submit_effect", _avatar_effect(art=[*listed, *listed])).problems == [
        'art[1].name repeats "sweat_drop_ink_flipbook.png"; give each image one slot'
    ]
    assert _run_tool(draft, "submit_effect", _avatar_effect(art="none")).problems == [
        "art must be an array of art slots, empty when the effect names no image"
    ]
    assert draft.project is None


@pytest.mark.parametrize(
    ("slot", "problem"),
    [
        ({"use": "poster"}, "art[0].use must be one of: landmark, surface, body, sticker"),
        ({"route": "supplied"}, "art[0].route must be one of: image_model, svg, included"),
        ({"style": "oil"}, "art[0].style must be one of: ink, marker, glossy, flat"),
        ({"prompt": ""}, "art[0].prompt must be the art prompt, at most 4000 characters"),
        ({"route": "included"}, 'art[0]: the app has no image named "sweat_drop_ink_flipbook.png" for this effect'),
        ({"svg": CLEAN_SVG}, "art[0].svg applies only to the svg route"),
        ({"path": "x"}, 'art[0] has no field named "path"'),
    ],
)
def test_an_art_slot_with_a_field_out_of_bounds_is_refused(tmp_path: Path, slot: dict[str, Any], problem: str) -> None:
    draft = probe.Draft(kind="avatar", scratch=tmp_path)
    art = [{**_avatar_effect()["art"][0], **slot}]

    [found] = _run_tool(draft, "submit_effect", _avatar_effect(art=art)).problems

    assert found.startswith(problem)


@pytest.mark.parametrize("name", ["../sweat.png", "art/sweat.png", "sweat.gif", "sweat", ".hidden.png", ""])
def test_an_art_name_is_a_plain_file_name(tmp_path: Path, name: str) -> None:
    draft = probe.Draft(kind="avatar", scratch=tmp_path)
    effect = _avatar_effect()
    effect["definition"]["art"]["image"] = name
    effect["art"][0]["name"] = name

    problems = _run_tool(draft, "submit_effect", effect).problems

    assert "art[0].name must be the plain file name the definition names, ending .png" in problems
    assert draft.project is None and not list(tmp_path.iterdir())


def test_a_particle_manifest_may_name_a_built_in_texture_without_an_art_slot(tmp_path: Path) -> None:
    draft = probe.new_draft("particle", tmp_path)
    assert "textures/heart.png" in draft.builtin_textures
    effect = _particle_effect()
    effect["manifest"]["images"][0]["url"] = "textures/heart.png"
    own = effect["art"][1:]

    # The built-in texture needs no slot, and the art it replaced no longer has anything naming it.
    assert _run_tool(draft, "submit_effect", {**effect, "art": effect["art"]}).problems == [
        'art lists "textures/glossy-heart.png", which the manifest does not name'
    ]
    claimed = [_image_slot("textures/heart.png", "particle-texture", "glossy"), *own]
    [problem] = _run_tool(draft, "submit_effect", {**effect, "art": claimed}).problems
    assert problem.startswith('art[0]: "textures/heart.png" is a built-in creator texture')
    assert _run_tool(draft, "submit_effect", {**effect, "art": own}).problems == []
    assert draft.outcome == "submitted"


def test_a_particle_art_name_is_a_png_in_the_textures_folder(tmp_path: Path) -> None:
    draft = probe.new_draft("particle", tmp_path)
    effect = _particle_effect()
    effect["manifest"]["images"][0]["url"] = "glossy-heart.png"
    effect["art"][0]["name"] = "glossy-heart.png"

    assert "art[0].name must be the manifest's image url, textures/<name>.png" in (
        _run_tool(draft, "submit_effect", effect).problems
    )


def test_a_scene_may_use_a_built_in_sticker_and_no_other_included_image(tmp_path: Path) -> None:
    draft = probe.new_draft("scene", tmp_path)
    effect = _scene_effect()
    effect["definition"]["scatters"][0]["items"][0]["image"] = "glint-platinum.png"
    effect["art"][0]["name"] = "glint-platinum.png"

    [problem] = _run_tool(draft, "submit_effect", effect).problems

    assert problem.startswith('art[0]: the app has no image named "glint-platinum.png" for this effect')
    assert _run_tool(draft, "submit_effect", _scene_effect()).problems == []


def test_a_scene_without_images_needs_no_art(workspace: _Workspace, capsys: pytest.CaptureFixture[str]) -> None:
    descriptor = _included("scene", "scene-vfx-emotion-fear-b")
    lines = _scene_effect(name="Shock Lines", definition=descriptor["definition"], art=[])

    code = workspace.run("write", "--kind", "scene", "--request", "2", finals=[_call("submit_effect", lines)])

    assert code == 0 and _report(capsys)["missing_art"] == []
    assert workspace.saved("shock-lines/shock-lines.json")["files"] == []


# --- SVG art ----------------------------------------------------------------------


def test_an_svg_with_a_script_is_refused_and_a_clean_one_is_saved(
    workspace: _Workspace, capsys: pytest.CaptureFixture[str]
) -> None:
    finals = [_svg(SCRIPT_SVG), _svg(CLEAN_SVG, "call_2")]

    assert workspace.run("svg", "--request", "1", finals=finals) == 0

    report = _report(capsys)
    refusal = "svg: Only static SVG shapes, groups, gradients and local references are supported"
    assert [entry["problems"] for entry in report["per_round"]] == [[refusal], []]
    assert report["kind"] == "svg" and report["outcome"] == "submitted" and report["tools"] == ["submit_svg"] * 2
    assert report["saved"]["svg"] == str(workspace.out / "cherry-blossom.svg") and report["saved"]["folder"] is None
    assert (workspace.out / "cherry-blossom.svg").read_text(encoding="utf-8") == CLEAN_SVG
    first, second = workspace.client.seen
    system, user = _messages(first)
    # The refusal went back to the model as the tool's result, so it could fix the image within the pass.
    assert refusal in _messages(second)[-1]["content"] and _messages(second)[-1]["role"] == "tool"
    assert system["content"] == probe.svg_system_message() and "linearGradient" in system["content"]
    assert probe.SVG_REQUESTS["1"] in user["content"] and list(_tools(first)) == ["submit_svg"]
    # Nothing the validator read is left behind.
    assert sorted(path.name for path in workspace.out.iterdir()) == [
        "cherry-blossom.details.json",
        "cherry-blossom.pass.json",
        "cherry-blossom.svg",
    ]
    assert workspace.requests_used() == 2


@pytest.mark.parametrize(
    ("svg", "problem"),
    [
        (CLEAN_SVG.replace("<circle", '<circle onclick="go()"'), "svg: SVG attribute onclick is unsupported"),
        (CLEAN_SVG.replace("<circle", '<circle style="fill:red"'), "svg: SVG attribute style is unsupported"),
        (CLEAN_SVG.replace('fill="#ffd6e7"', 'fill="url(https://example.test/p)"'), "svg: SVG paint references"),
        ('<!DOCTYPE svg [<!ENTITY a "b">]>' + CLEAN_SVG, "svg: XML declarations and processing instructions"),
        ("<svg><circle r='2'/></svg>", "svg: The root must be an SVG element with the SVG namespace"),
        ("not xml", "svg: "),
        ("", "svg must be the SVG document as a string"),
        (None, "svg must be the SVG document as a string"),
        ("\ud800", "svg holds a character that cannot be stored"),
        (f"<!--{'x' * probe.MAX_SVG_BYTES}-->", "svg must be at most 256 KiB"),
    ],
)
def test_svg_that_is_not_restricted_static_svg_is_refused(tmp_path: Path, svg: Any, problem: str) -> None:
    draft = probe.Draft(kind="svg", scratch=tmp_path)

    reply = _run_tool(draft, "submit_svg", {"name": "glint.svg", "svg": svg, "note": NOTE})

    assert len(reply.problems) == 1 and reply.problems[0].startswith(problem)
    assert draft.outcome is None and not list(tmp_path.iterdir())


@pytest.mark.parametrize("name", ["../glint.svg", "glint.png", "a/glint.svg", "glint", None])
def test_an_svg_name_that_is_not_a_plain_svg_file_name_is_refused(tmp_path: Path, name: Any) -> None:
    draft = probe.Draft(kind="svg", scratch=tmp_path)

    reply = _run_tool(draft, "submit_svg", {"name": name, "svg": CLEAN_SVG, "note": NOTE})

    assert reply.problems == ["name must be a plain file name ending .svg: letters, digits, '.', '_' and '-'"]


def test_art_drawn_as_svg_is_validated_and_written_into_the_folder(
    workspace: _Workspace, capsys: pytest.CaptureFixture[str]
) -> None:
    def petals(svg: str) -> dict[str, Any]:
        effect = _scene_effect(name="Petal Drift")
        effect["definition"]["scatters"][0]["items"][0]["image"] = "petal.svg"
        effect["art"] = [{"name": "petal.svg", "use": "scene-sticker", "route": "svg", "style": "flat", "svg": svg}]
        return effect

    finals = [_call("submit_effect", petals(SCRIPT_SVG)), _call("submit_effect", petals(CLEAN_SVG), "call_2")]

    assert workspace.run("write", "--kind", "scene", "--request", "1", finals=finals) == 0

    report = _report(capsys)
    assert report["per_round"][0]["problems"] == [
        "art[0].svg: Only static SVG shapes, groups, gradients and local references are supported"
    ]
    folder = workspace.out / "petal-drift"
    assert (folder / "petal.svg").read_text(encoding="utf-8") == CLEAN_SVG and report["missing_art"] == []
    assert workspace.saved("petal-drift/petal-drift.json")["files"] == [{"path": "petal.svg", "role": "image"}]
    [slot] = workspace.saved("petal-drift/art-plan.json")["slots"]
    assert slot["route"] == "svg" and slot["file"] == "petal.svg" and slot["svg"] == CLEAN_SVG


def test_svg_art_for_an_image_that_must_be_a_png_is_kept_as_its_source(
    workspace: _Workspace, capsys: pytest.CaptureFixture[str]
) -> None:
    art = [{"name": "sweat_drop_ink_flipbook.png", "use": "landmark", "route": "svg", "svg": CLEAN_SVG}]

    assert workspace.run("write", "--kind", "avatar", "--request", "1", finals=[_submit(art=art)]) == 0

    # The effect still names a PNG, which a later step rasterizes from the SVG beside it.
    assert _report(capsys)["missing_art"] == ["sweat_drop_ink_flipbook.png"]
    folder = workspace.out / "sweat-drop"
    assert (folder / "sweat_drop_ink_flipbook.svg").read_text(encoding="utf-8") == CLEAN_SVG
    assert workspace.saved("sweat-drop/art-plan.json")["slots"][0]["file"] == "sweat_drop_ink_flipbook.svg"


# --- Repair and review ------------------------------------------------------------


def _written_effect(workspace: _Workspace, capsys: pytest.CaptureFixture[str], kind: str = "avatar") -> Path:
    """An effect folder an earlier write pass of this probe saved."""

    assert workspace.run("write", "--kind", kind, "--request", "1", finals=[_submit(kind)]) == 0
    capsys.readouterr()
    return workspace.out / STEMS[kind]


def test_a_repair_edit_sets_and_removes_by_json_pointer(
    workspace: _Workspace, capsys: pytest.CaptureFixture[str]
) -> None:
    folder = _written_effect(workspace, capsys)
    before = (folder / "sweat-drop.json").read_bytes()
    findings = workspace.write("findings.txt", FINDINGS)
    edits: list[dict[str, Any]] = [
        {"op": "set", "path": "/definition/attachment/scale/x", "value": 0.5},
        {"op": "remove", "path": "/definition/motion"},
        {"op": "set", "path": "/art/0/style", "value": "marker"},
        {"op": "set", "path": "/description", "value": "A smaller drop."},
    ]

    code = workspace.run(
        "repair", "--kind", "avatar", "--folder", str(folder), "--findings", str(findings), finals=[_edit(*edits)]
    )

    report = _report(capsys)
    assert code == 0 and report["outcome"] == "edited" and report["tools"] == ["edit_effect"]
    expected = copy.deepcopy(_avatar_effect()["definition"])
    expected["attachment"]["scale"]["x"] = 0.5
    del expected["motion"]
    repaired = workspace.saved("sweat-drop-2/sweat-drop-2.json")
    assert repaired["definition"] == expected and repaired["description"] == "A smaller drop."
    assert repaired["name"] == "Sweat Drop" and repaired["content_type"] == "avatar_effect"
    # The art plan came from the folder's own, with the prompt the write pass gave.
    [slot] = workspace.saved("sweat-drop-2/art-plan.json")["slots"]
    assert slot["style"] == "marker" and slot["prompt"] == ART_PROMPT and slot["route"] == "image_model"
    # The folder the maintainer gave is input only.
    assert (folder / "sweat-drop.json").read_bytes() == before
    [request] = workspace.client.seen
    user = _messages(request)[1]["content"]
    assert FINDINGS in user and json.dumps(_avatar_effect()["definition"], separators=(",", ":")) in user
    assert list(_tools(request)) == ["edit_effect", "submit_effect"]
    assert workspace.saved("sweat-drop-2.details.json")["source_folder"] == str(folder)


def test_an_edit_that_breaks_the_effect_is_refused_and_leaves_it_as_it_was(
    workspace: _Workspace, capsys: pytest.CaptureFixture[str]
) -> None:
    folder = _written_effect(workspace, capsys)
    findings = workspace.write("findings.txt", FINDINGS)
    finals = [
        _edit({"op": "set", "path": "/definition/region", "value": "nowhere"}),
        _edit({"op": "remove", "path": "/art/0"}, call_id="call_2"),
        _edit({"op": "set", "path": "/definition/glow/x", "value": 1}, call_id="call_3"),
        _edit({"op": "set", "path": "/brief", "value": "A drop."}, call_id="call_4"),
    ]

    code = workspace.run(
        "repair", "--kind", "avatar", "--folder", str(folder), "--findings", str(findings), finals=finals
    )

    report = _report(capsys)
    assert code == 1 and report["outcome"] == "round_limit" and report["saved"]["folder"] is None
    region, art, pointer, field_name = ([*entry["problems"]] for entry in report["per_round"])
    assert len(region) == 1 and region[0].startswith("definition.region: Input should be")
    # Each refused edit left the effect as it was, so the next one met the same effect.
    assert art == ['art has no slot for "sweat_drop_ink_flipbook.png", which the definition names']
    assert pointer == ["operations[0] (set /definition/glow/x): 'glow' does not exist"]
    assert field_name == ['the effect has no field named "brief"; its fields are name, description, definition, art']
    assert not (workspace.out / "sweat-drop-2").exists()


def test_a_repair_of_a_folder_without_an_art_plan_keeps_its_library_fields(
    workspace: _Workspace, capsys: pytest.CaptureFixture[str]
) -> None:
    """A copy of an Included effect: its image is in the folder, and it declares the sound its definition plays."""

    folder = workspace.root / "sweat_drop"
    shutil.copytree(INCLUDED_VFX / "avatar" / "sweat_drop", folder)
    source = _included("avatar", "sweat_drop")
    findings = workspace.write("findings.txt", FINDINGS)
    smaller = {"op": "set", "path": "/definition/attachment/scale", "value": {"x": 0.6, "y": 0.6}}

    code = workspace.run(
        "repair", "--kind", "avatar", "--folder", str(folder), "--findings", str(findings), finals=[_edit(smaller)]
    )

    assert code == 0 and _report(capsys)["missing_art"] == ["sweat_drop_ink_flipbook.png"]
    repaired = workspace.saved("sweat-drop/sweat-drop.json")
    assert repaired["definition"]["attachment"]["scale"] == {"x": 0.6, "y": 0.6}
    # The sound the source declares is one the definition may keep playing.
    assert repaired["definition"]["soundAlias"] == "on-apply" and repaired["dependencies"] == source["dependencies"]
    assert repaired["content_id"] == source["content_id"] and repaired["files"] == source["files"]
    [slot] = workspace.saved("sweat-drop/art-plan.json")["slots"]
    assert slot == {
        "name": "sweat_drop_ink_flipbook.png",
        "use": "flipbook",
        "route": "included",
        "source": str(folder / "sweat_drop_ink_flipbook.png"),
    }


def test_a_repair_stops_before_any_request_when_the_folder_holds_another_kind(
    workspace: _Workspace, capsys: pytest.CaptureFixture[str]
) -> None:
    folder = _written_effect(workspace, capsys)
    findings = workspace.write("findings.txt", FINDINGS)

    code = workspace.run(
        "repair", "--kind", "scene", "--folder", str(folder), "--findings", str(findings), finals=[_submit()]
    )

    assert code == 1 and workspace.client.seen == [] and workspace.requests_used() == 1
    assert "does not hold a Scene Effect" in capsys.readouterr().err


def test_a_review_sends_the_sheets_as_images_and_offers_accept_and_edit(
    workspace: _Workspace, capsys: pytest.CaptureFixture[str]
) -> None:
    folder = _written_effect(workspace, capsys, "particle")
    first, second = _png(8, 4), _png(6, 6)
    sheets = [workspace.write("andrew.png", first), workspace.write("annie.png", second)]
    accept = _call("accept_effect", {"note": NOTE})

    code = workspace.run(
        "review",
        "--kind",
        "particle",
        "--folder",
        str(folder),
        "--sheet",
        str(sheets[0]),
        "--sheet",
        str(sheets[1]),
        finals=[accept],
    )

    report = _report(capsys)
    assert code == 0 and report["outcome"] == "accepted" and report["sheets"] == 2
    assert report["tools"] == ["accept_effect"] and report["effect_valid"] is True
    [request] = workspace.client.seen
    assert {key: (image.media_type, image.content) for key, image in request.images.items()} == {
        "sheet-1": ("image/png", first),
        "sheet-2": ("image/png", second),
    }
    system, user = _messages(request)
    assert isinstance(system["content"], str) and all(is_image_part(part) for part in user["content"][:2])
    assert [(part["file_id"], part["width"], part["height"]) for part in user["content"][:2]] == [
        ("sheet-1", 8, 4),
        ("sheet-2", 6, 6),
    ]
    assert user["content"][2]["type"] == "text" and "contact sheets" in user["content"][2]["text"]
    assert len(user["content"]) == 3 and list(_tools(request)) == ["accept_effect", "edit_effect"]
    # The accepted effect is saved again as it came, manifest and all.
    assert workspace.saved("heart-burst-2/particle.json") == _particle_effect()["manifest"]
    assert workspace.saved("heart-burst-2/heart-burst-2.json")["runtime_defaults"]["runtime_id"] == "heart-burst"


def test_a_review_takes_at_most_two_sheets(workspace: _Workspace, capsys: pytest.CaptureFixture[str]) -> None:
    folder = _written_effect(workspace, capsys)
    sheet = str(workspace.write("sheet.png", _png(4, 4)))
    sheets = ["--sheet", sheet, "--sheet", sheet, "--sheet", sheet]

    code = workspace.run("review", "--kind", "avatar", "--folder", str(folder), *sheets, finals=[_submit()])

    assert code == 1 and workspace.client.seen == [] and workspace.requests_used() == 1
    assert "At most 2 sheets can be sent." in capsys.readouterr().err


# --- Examples ---------------------------------------------------------------------


@pytest.mark.parametrize(
    ("kind", "number", "reference"),
    [
        ("avatar", "1", "sweat_drop"),
        ("avatar", "2", "idea_bulb"),
        ("particle", "1", "heart-burst"),
        ("particle", "2", "twinkle-shimmer"),
        ("scene", "1", "scene-vfx-emotion-confidence"),
        ("scene", "2", "scene-vfx-emotion-fear-b"),
    ],
)
def test_a_built_in_request_does_not_offer_the_example_that_answers_it(
    workspace: _Workspace, capsys: pytest.CaptureFixture[str], kind: str, number: str, reference: str
) -> None:
    others = [name for name in probe.KINDS[kind].examples if name != reference]
    assert others and len(others) == len(probe.KINDS[kind].examples) - 1
    finals = [
        _call("read_effect_example", {"name": reference}),
        _call("read_effect_example", {"name": others[0]}, "call_2"),
        _submit(kind, call_id="call_3"),
    ]

    assert workspace.run("write", "--kind", kind, "--request", number, finals=finals) == 0

    report = _report(capsys)
    held_back, shown, _ = (entry["problems"] for entry in report["per_round"])
    assert held_back == [f"name must be one of: {', '.join(others)}"] and shown == []
    first, second, third = workspace.client.seen
    assert _tools(first)["read_effect_example"]["parameters"]["properties"]["name"]["enum"] == others
    assert reference not in _messages(first)[1]["content"]
    # The refused read answered with no part of the example; the allowed one with the whole of it.
    assert "schema" not in _messages(second)[-1]["content"]
    example = json.loads(_messages(third)[-1]["content"])
    descriptor = example["descriptor"] if kind == "particle" else example
    assert descriptor["name"] == _included(kind, others[0])["name"]
    assert not {"content_id", "version", "dependencies"} & set(descriptor)
    if kind == "particle":
        assert example["particle.json"] == _included(kind, others[0], "particle.json")
    else:
        assert "soundAlias" not in descriptor["definition"]


def test_an_example_name_is_a_key_into_the_list_and_never_a_path(tmp_path: Path) -> None:
    draft = probe.new_draft("avatar", tmp_path)
    draft.examples = probe.KINDS["avatar"].examples

    for refused in ("angry", "../../../pyproject", "sweat_drop/../blush", "", None, ["blush"]):
        reply = _run_tool(draft, "read_effect_example", {"name": refused})
        assert reply.problems == ["name must be one of: sweat_drop, idea_bulb, blush, heart_eyes"]
    for name in draft.examples:
        shown = json.loads(_run_tool(draft, "read_effect_example", {"name": name}).output)
        assert shown["content_type"] == "avatar_effect" and "soundAlias" not in shown["definition"]
    assert draft.outcome is None and draft.project is None


def test_start_from_example_is_offered_only_with_the_example_approach(
    workspace: _Workspace, capsys: pytest.CaptureFixture[str]
) -> None:
    start = _call("start_from_example", {"name": "twinkle-shimmer"})

    code = workspace.run(
        "write", "--kind", "particle", "--request", "1", finals=[start, _submit("particle", call_id="call_2")]
    )

    report = _report(capsys)
    assert code == 0 and report["approach"] == "whole"
    assert report["per_round"][0]["problems"] == [
        "this task has no tool named start_from_example; use submit_effect or read_effect_example"
    ]
    assert list(_tools(workspace.client.seen[0])) == ["submit_effect", "read_effect_example"]
    assert "start_from_example" not in _messages(workspace.client.seen[0])[1]["content"]


def test_the_example_approach_copies_an_example_into_the_draft_for_editing(
    workspace: _Workspace, capsys: pytest.CaptureFixture[str]
) -> None:
    source = _included("particle", "twinkle-shimmer")
    manifest = _included("particle", "twinkle-shimmer", "particle.json")
    finals = [
        _call("start_from_example", {"name": "heart-burst"}),
        _call("start_from_example", {"name": "twinkle-shimmer"}, "call_2"),
        # The copy has no name yet, so an edit that leaves it out is not the end of the pass.
        _edit({"op": "set", "path": "/settings/max_particles", "value": 20}, call_id="call_3"),
        _edit(
            {"op": "set", "path": "/name", "value": "Gold Glints"},
            {"op": "set", "path": "/description", "value": "A few gold glints twinkle around the head."},
            {"op": "set", "path": "/settings/max_particles", "value": 20},
            call_id="call_4",
        ),
    ]

    code = workspace.run("write", "--kind", "particle", "--request", "1", "--approach", "example", finals=finals)

    report = _report(capsys)
    assert code == 0 and report["outcome"] == "edited" and report["approach"] == "example"
    assert report["tools"] == ["start_from_example", "start_from_example", "edit_effect", "edit_effect"]
    held_back, copied, unnamed, named = (entry["problems"] for entry in report["per_round"])
    assert held_back == ["name must be one of: twinkle-shimmer"] and copied == [] and named == []
    assert len(unnamed) == 2 and unnamed[0].startswith("name must be") and unnamed[1].startswith("description must be")
    first, _, third, _ = workspace.client.seen
    tools = _tools(first)
    assert list(tools) == ["start_from_example", "edit_effect", "submit_effect", "read_effect_example"]
    assert tools["start_from_example"]["parameters"]["properties"]["name"]["enum"] == ["twinkle-shimmer"]
    assert "start_from_example" in _messages(first)[1]["content"]
    # Starting from the example did not end the pass: the model was shown the copy it now edits.
    shown = _messages(third)[-1]["content"]
    copy_shown = json.loads(shown[shown.index("{") :])
    assert copy_shown["manifest"] == manifest and copy_shown["name"] == "" and "edit_effect" in shown
    settings = {**source["runtime_defaults"]["slots"]["particle_vfx"], "max_particles": 20}
    saved = workspace.saved("gold-glints/gold-glints.json")
    assert saved["runtime_defaults"]["slots"]["particle_vfx"] == settings and saved["name"] == "Gold Glints"
    assert workspace.saved("gold-glints/particle.json") == manifest
    # The example's own textures stand in, named with where a later step finds them.
    plan = workspace.saved("gold-glints/art-plan.json")
    assert plan["missing"] == ["textures/shimmer-glow.png", "textures/shimmer-glint.png"]
    assert [slot["source"] for slot in plan["slots"]] == [
        f"content/included/vfx/particle/quark/twinkle-shimmer/{name}" for name in plan["missing"]
    ]


def test_the_example_approach_is_for_particle_effects_only(
    workspace: _Workspace, capsys: pytest.CaptureFixture[str]
) -> None:
    code = workspace.run("write", "--kind", "avatar", "--request", "1", "--approach", "example", finals=[_submit()])

    assert code == 1 and workspace.client.seen == [] and not workspace.budget.exists()
    assert "--approach example applies to --kind particle only." in capsys.readouterr().err


# --- Guidance ---------------------------------------------------------------------


@pytest.mark.parametrize(
    ("kind", "whole_files", "titles"),
    [
        (
            "avatar",
            ["animama-avatar-vfx/references/effect-folder.md"],
            ["# What an Avatar Effect is", "## Attachments", "## Brief template"],
        ),
        (
            "particle",
            [],
            ["# three.quarks mechanics", "## Manifest (`particle.json`)", "## Mechanics"],
        ),
        (
            "scene",
            ["animama-scene-vfx/references/layers.md", "animama-scene-vfx/references/focus-lines.md"],
            ["# Focus lines", "## Descriptor", "## Brief template"],
        ),
    ],
)
def test_the_guidance_is_the_skills_references_without_their_procedure(
    kind: str, whole_files: list[str], titles: list[str]
) -> None:
    guidance = probe.effect_guidance(kind)
    system = probe.system_message(kind)

    for file in whole_files:
        assert (probe.SKILLS_DIR / file).read_text(encoding="utf-8").strip() in guidance
    for title in (*titles, "## Decision rules", "## House styles", "## Budgets", "## Prompt template"):
        assert f"\n{title}\n" in f"\n{guidance}\n", title
    # The skills' workflows, interviews and source maps are procedure for an author at a command line.
    for dropped in (
        "## Workflow",
        "## Interview",
        "## Pipeline",
        "## Failures",
        "## Source navigation",
        "## Start from something that works",
        "## Verify library-sensitive details",
        "## Verification and currency",
    ):
        assert dropped not in guidance, dropped
    assert not guidance.startswith("---") and "\nname: animama-" not in guidance
    assert "Commands in it" in system and "do not apply to you" in system
    assert ("whole-part painted face effects" in system) == (kind == "avatar")
    # Small enough to sit in one request beside the task: a guard against a skill growing unnoticed.
    assert 15_000 < len(guidance.encode()) < 60_000


def test_a_guidance_section_that_was_renamed_is_noticed(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    skill = tmp_path / "animama-avatar-vfx"
    skill.mkdir()
    (skill / "SKILL.md").write_text("# Skill\n\n## Rules\n\nOnly one.\n\n```text\n## Decision rules\n```\n")
    monkeypatch.setattr(probe, "SKILLS_DIR", tmp_path)

    # A heading inside a code fence is not a section.
    with pytest.raises(probe.ProbeError, match='SKILL.md has no section named "Decision rules"'):
        probe.guidance_text(probe.GuidanceSource("animama-avatar-vfx/SKILL.md", only=("Decision rules",)))
    with pytest.raises(probe.ProbeError, match="could not be read"):
        probe.guidance_text(probe.GuidanceSource("animama-avatar-vfx/references/what.md"))
    kept = probe.guidance_text(probe.GuidanceSource("animama-avatar-vfx/SKILL.md", only=("Rules",)))
    assert kept.startswith("# From the animama-avatar-vfx skill\n\n## Rules") and kept.endswith("```")


# --- The request budget -----------------------------------------------------------


def test_a_used_up_budget_sends_nothing(workspace: _Workspace, capsys: pytest.CaptureFixture[str]) -> None:
    assert REAL_BUDGET_FILE == REPOSITORY / ".animama-drafts" / "effect-probe-budget.json"
    assert probe.MAX_REQUESTS == 30
    workspace.budget.parent.mkdir()
    workspace.budget.write_text(json.dumps({"requests": 30}))

    assert workspace.run("write", "--kind", "avatar", "--request", "1", finals=[_submit()]) == 1

    captured = capsys.readouterr()
    report = json.loads(captured.out)
    assert workspace.client.seen == [] and report["outcome"] == "budget_exhausted" and report["rounds"] == 0
    assert report["requests_used"] == 30 and "budget is used up (30 of 30)" in captured.err
    assert workspace.requests_used() == 30 and not list(workspace.out.iterdir())


def test_the_count_persists_across_invocations_and_stops_a_pass_midway(
    workspace: _Workspace, capsys: pytest.CaptureFixture[str]
) -> None:
    limit = ("--max-requests", "3")
    # Every subcommand and every out folder counts in the one file.
    assert workspace.run("svg", "--request", "5", *limit, finals=[_svg(CLEAN_SVG)]) == 0
    workspace.out = workspace.root / "another-out"
    assert workspace.run("write", "--kind", "scene", "--request", "1", *limit, finals=[_submit("scene")]) == 0
    assert workspace.requests_used() == 2 and not list(workspace.root.glob("*out/*budget*"))
    capsys.readouterr()

    refused = [_submit(name=""), _submit(call_id="call_2")]
    assert workspace.run("write", "--kind", "avatar", "--request", "2", *limit, finals=refused) == 1

    report = _report(capsys)
    # The third request was sent; the round after it would have been the fourth.
    assert len(workspace.client.seen) == 1 and workspace.requests_used() == 3
    assert report["outcome"] == "budget_exhausted" and report["rounds"] == 1 and report["requests_used"] == 3


@pytest.mark.parametrize(
    ("option", "value", "reason"),
    [
        ("--max-requests", "31", "must be between 0 and 30"),
        ("--max-requests", "-1", "must be between 0 and 30"),
        ("--max-requests", "many", "must be a whole number"),
        ("--timeout", "0", "must be a positive number of seconds"),
        ("--effort", "xhigh", "invalid choice"),
        ("--kind", "sound", "invalid choice"),
        ("--approach", "emitters", "invalid choice"),
    ],
)
def test_an_option_outside_its_bounds_is_a_usage_error(
    workspace: _Workspace, capsys: pytest.CaptureFixture[str], option: str, value: str, reason: str
) -> None:
    with pytest.raises(SystemExit) as stopped:
        workspace.run("write", "--kind", "avatar", "--request", "1", option, value, finals=[_submit()])

    assert stopped.value.code == 2 and reason in capsys.readouterr().err
    assert workspace.client.seen == [] and not workspace.budget.exists() and not workspace.out.exists()


# --- The output folder and the session ---------------------------------------------


def test_an_out_directory_in_the_repository_stops_the_run_before_the_session(
    workspace: _Workspace, capsys: pytest.CaptureFixture[str]
) -> None:
    for inside in (REPOSITORY / "scripts" / "effect-probe-output", REPOSITORY / "content" / "local" / "probe"):
        workspace.out = inside

        assert workspace.run("write", "--kind", "avatar", "--request", "1", finals=[_submit()]) == 1

        assert workspace.client.seen == [] and "is inside the repository" in capsys.readouterr().err
        assert not workspace.out.exists() and not workspace.budget.exists()


def test_nothing_is_sent_without_a_signed_in_plan(workspace: _Workspace, capsys: pytest.CaptureFixture[str]) -> None:
    workspace.session = _Session("signed_out")

    assert workspace.run("svg", "--request", "1", finals=[_svg(CLEAN_SVG)]) == 1

    captured = capsys.readouterr()
    assert workspace.client.seen == [] and "is not signed in" in captured.err and captured.out == ""
    assert not workspace.budget.exists()


# --- Through the real plan client ---------------------------------------------------


def test_the_plan_client_sends_the_probe_s_tools_and_replays_a_tool_round(
    workspace: _Workspace, capsys: pytest.CaptureFixture[str]
) -> None:
    """The requests as they would leave the machine, with OpenAI answered by a mock transport."""

    route = _Route(
        _completed([_plan_call("call_1", "submit_effect", _particle_effect(name=""))]),
        _completed([_plan_call("call_2", "submit_effect", _particle_effect())]),
    )
    argv = ("--kind", "particle", "--request", "1", "--approach", "example", "--effort", "low")

    assert workspace.run_with(_plan_client_factory(route), "write", *argv) == 0

    captured = capsys.readouterr()
    report = json.loads(captured.out)
    assert report["outcome"] == "submitted" and report["rounds"] == 2 and report["effort"] == "low"
    assert report["requests_used"] == 2 and workspace.requests_used() == 2 and len(route.requests) == 2
    first, second = route.body(0), route.body(1)
    assert first["instructions"] == probe.system_message("particle") and first["reasoning"] == {"effort": "low"}
    assert first["store"] is False and first["prompt_cache_key"] == probe.PROMPT_CACHE_KEY
    assert first["tool_choice"] == "auto" and first["parallel_tool_calls"] is False
    # The request's limits stop retries and set the timeout; the plan's route is sent none of them.
    assert not {"max_output_tokens", "max_tool_calls", "timeout", "max_retries"} & set(first)
    [namespace] = first["tools"]
    assert namespace["type"] == "namespace"
    assert [(tool["name"], tool["strict"]) for tool in namespace["tools"]] == [
        ("start_from_example", False),
        ("edit_effect", False),
        ("submit_effect", False),
        ("read_effect_example", False),
    ]
    submit = namespace["tools"][2]["parameters"]
    assert submit["properties"]["manifest"]["type"] == "object" and submit["properties"]["art"]["type"] == "array"
    assert [item.get("type", item.get("role")) for item in second["input"]] == [
        "user",
        "function_call",
        "function_call_output",
    ]
    assert second["input"][1]["call_id"] == second["input"][2]["call_id"] == "call_1"
    assert "name must be 1 to 80 letters" in second["input"][2]["output"]
    assert [request.headers["authorization"] for request in route.requests] == [f"Bearer {TOKEN}"] * 2
    assert TOKEN not in captured.out + captured.err
    assert workspace.saved("heart-burst/particle.json") == _particle_effect()["manifest"]


def test_the_plan_client_sends_review_sheets_as_images(
    workspace: _Workspace, capsys: pytest.CaptureFixture[str]
) -> None:
    folder = _written_effect(workspace, capsys, "scene")
    sheet = workspace.write("andrew.png", _png(4, 4))
    route = _Route(_completed([_plan_call("call_1", "accept_effect", {"note": NOTE})]))
    argv = ("--kind", "scene", "--folder", str(folder), "--sheet", str(sheet))

    assert workspace.run_with(_plan_client_factory(route), "review", *argv) == 0

    [user] = route.body()["input"]
    image, text = user["content"]
    assert image["type"] == "input_image" and image["image_url"].startswith("data:image/png;base64,")
    assert text["type"] == "input_text" and "contact sheets" in text["text"]
    [namespace] = route.body()["tools"]
    assert [tool["name"] for tool in namespace["tools"]] == ["accept_effect", "edit_effect"]


# --- What reaches the terminal -----------------------------------------------------


def test_the_terminal_gets_no_prompt_text_or_tool_arguments(
    workspace: _Workspace, capsys: pytest.CaptureFixture[str]
) -> None:
    effect = _avatar_effect()
    workspace.run("write", "--kind", "avatar", "--request", "1", finals=[_submit(name=""), _submit(call_id="call_2")])
    folder = workspace.out / "sweat-drop"
    findings = workspace.write("findings.txt", FINDINGS)
    sheet = workspace.write("andrew.png", _png(4, 4))
    lower = {"op": "set", "path": "/definition/attachment/offset/y", "value": 0.01}
    workspace.run(
        "repair", "--kind", "avatar", "--folder", str(folder), "--findings", str(findings), finals=[_edit(lower)]
    )
    workspace.run(
        "review",
        "--kind",
        "avatar",
        "--folder",
        str(folder),
        "--sheet",
        str(sheet),
        finals=[_call("accept_effect", {"note": NOTE})],
    )
    workspace.run("svg", "--request", "5", finals=[_svg(SCRIPT_SVG), _svg(CLEAN_SVG, "call_2")])

    captured = capsys.readouterr()
    printed = captured.out + captured.err
    lines = captured.out.splitlines()
    assert len(lines) == 4 and [json.loads(line)["outcome"] for line in lines] == [
        "submitted",
        "edited",
        "accepted",
        "submitted",
    ]
    # What the terminal is for: rounds, tools, problems, tokens, seconds, the folder and the art still owed.
    first = json.loads(lines[0])
    assert first["rounds"] == 2 and first["tools"] == ["submit_effect"] * 2 and first["problem_count"] == 1
    assert first["saved"]["folder"] == str(folder) and first["missing_art"] == ["sweat_drop_ink_flipbook.png"]
    for secret in (
        TOKEN,
        # The prompts: the role statements, the guidance by its titles, the requests and the findings.
        probe.ROLE_STATEMENT[:40],
        probe.SVG_ROLE_STATEMENT[:40],
        "What an Avatar Effect is",
        "House styles",
        "Decision rules",
        probe.KINDS["avatar"].requests["1"][0],
        probe.SVG_REQUESTS["5"],
        "FINDINGS-SENTINEL",
        # The tool arguments: the note, the description, the art prompt, the SVG and the definition.
        "NOTE-SENTINEL",
        effect["description"],
        "PROMPT-SENTINEL",
        CLEAN_SVG,
        "alert(1)",
        json.dumps(effect["definition"]),
        json.dumps(effect["definition"], separators=(",", ":")),
        "face_landmark",
        "pingpong",
        "/definition/attachment/offset/y",
    ):
        assert secret not in printed, secret


def test_list_names_the_requests_examples_and_tools_and_sends_nothing(capsys: pytest.CaptureFixture[str]) -> None:
    def no_client(session: ChatGPTPlanTokenSource, timeout: float) -> ModelClient:
        raise AssertionError("list must not build a client")

    assert probe.run(["list"], client_factory=no_client) == 0

    printed = capsys.readouterr().out
    for known in probe.KINDS.values():
        for text, _ in known.requests.values():
            assert text in printed
        for name in known.examples:
            assert name in printed
    for expected in (
        *probe.SVG_REQUESTS.values(),
        "submit_effect",
        "edit_effect",
        "accept_effect",
        "read_effect_example",
        "start_from_example",
        "submit_svg",
    ):
        assert expected in printed
    assert probe.KINDS["avatar"].requests["1"][0] == "a big sweat drop at the temple for a caught-out moment"
    assert probe.SVG_REQUESTS["5"] == "a simple anime sweat drop" and len(probe.SVG_REQUESTS) == 5
