"""The audio.cpp config generator and Pocket voice copy behind the desktop app's Make a config (spec #962 D22)."""

from __future__ import annotations

import hashlib
import json
import os
from dataclasses import replace
from pathlib import Path

import pytest

from animama.domain.audiocpp import AudiocppFamily, AudiocppVariant
from animama.runtime import audiocpp_setup as setup
from animama.runtime.cli import main as runtime_main
from tests.filesystem_links import require_symlinks

POCKET = "PocketTTS-GGUF/english/pocket-tts-english-q8_0.gguf"
QWEN = "Qwen3-TTS-GGUF/qwen3-tts-12hz-1.7b-customvoice-q8_0.gguf"
KOKORO = "Kokoro-82M-GGUF/kokoro-82m-q8_0.gguf"


def touch(root: Path, relative: str, data: bytes = b"gguf") -> Path:
    path = root / relative
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)
    return path


def family(name: str, *, markers: tuple[str, ...] = (), measured: tuple[str, ...] = ()) -> AudiocppFamily:
    return AudiocppFamily(
        family=name,
        display_name=name.title(),
        status="supported",
        languages=("en",),
        streaming=True,
        clone=False,
        reference_text="unused",
        licence_name="MIT",
        licence_commercial="yes",
        licence_url=None,
        builtin_voice_field=None,
        variants=tuple(AudiocppVariant(file_contains=marker, label=marker) for marker in markers),
        measured={name.lower(): 1.0 for name in measured},
    )


# --- Matching and scanning ----------------------------------------------------


def test_files_match_a_family_by_variant_marker_or_measured_name(tmp_path) -> None:
    for relative in (POCKET, QWEN, KOKORO, "Kokoro-82M-GGUF/kokoro-82m-f16.gguf", "mystery-model-q4.gguf"):
        touch(tmp_path, relative)

    result = setup.scan_models(tmp_path)

    by_file = {model.relative: model for model in result.models}
    assert by_file[POCKET].family == "pocket_tts"
    assert by_file[POCKET].pocket_language == "english"
    assert by_file[QWEN].family == "qwen3_tts"
    assert by_file[QWEN].variant == "1.7B CustomVoice"
    # Kokoro has no variant marker, so only the measured file name matches.
    assert by_file[KOKORO].family == "kokoro_tts"
    assert {(item.relative, item.reason) for item in result.skipped} == {
        ("Kokoro-82M-GGUF/kokoro-82m-f16.gguf", "unknown"),
        ("mystery-model-q4.gguf", "unknown"),
    }


def test_a_name_two_families_claim_is_skipped_as_ambiguous() -> None:
    families = {"one": family("one", markers=("shared",)), "two": family("two", measured=("shared-model.gguf",))}

    matches, variant = setup.match_family("Shared-Model.gguf", families)

    assert [name for name, _ in matches] == ["one", "two"]
    assert variant is None


def test_ambiguous_files_are_listed_not_guessed(tmp_path) -> None:
    touch(tmp_path, "shared-model.gguf")
    families = {"one": family("one", markers=("shared",)), "two": family("two", measured=("shared-model.gguf",))}

    result = setup.scan_models(tmp_path, families)

    assert result.models == ()
    assert result.skipped == (setup.SkippedFile("shared-model.gguf", "ambiguous"),)


def test_the_scan_skips_hidden_folders_embeddings_and_links(tmp_path) -> None:
    require_symlinks(tmp_path)
    touch(tmp_path, ".cache/kokoro-82m-q8_0.gguf")
    touch(tmp_path, "PocketTTS-GGUF/english/embeddings/pocket-tts-english-q8_0.gguf")
    real = touch(tmp_path / "elsewhere", KOKORO)
    (tmp_path / "models").mkdir()
    (tmp_path / "models/kokoro-82m-q8_0.gguf").symlink_to(real)
    (tmp_path / "linked").symlink_to(real.parent, target_is_directory=True)

    result = setup.scan_models(tmp_path / "models")

    assert result.models == ()
    assert result.skipped == (setup.SkippedFile("kokoro-82m-q8_0.gguf", "link"),)
    root = setup.scan_models(tmp_path)
    assert [model.relative for model in root.models] == ["elsewhere/" + KOKORO]


def test_a_pocket_model_without_a_language_in_its_name_is_skipped(tmp_path) -> None:
    touch(tmp_path, "PocketTTS-GGUF/pocket-tts-english.gguf")
    touch(tmp_path, "pocket-tts-q8_0.gguf")
    families = {"pocket_tts": family("pocket_tts", markers=("pocket-tts",))}

    result = setup.scan_models(tmp_path, families)

    assert [(model.relative, model.pocket_language) for model in result.models] == [
        ("PocketTTS-GGUF/pocket-tts-english.gguf", "english")
    ]
    assert result.skipped == (setup.SkippedFile("pocket-tts-q8_0.gguf", "language"),)


def test_the_scan_stops_at_its_limits(tmp_path, monkeypatch) -> None:
    monkeypatch.setattr(setup, "MAX_MODEL_FILES", 2)
    for index in range(3):
        touch(tmp_path, f"model-{index}.gguf")

    assert setup.scan_models(tmp_path).truncated is True


def test_the_models_folder_must_be_a_real_folder(tmp_path) -> None:
    require_symlinks(tmp_path)
    (tmp_path / "real").mkdir()
    (tmp_path / "linked").symlink_to(tmp_path / "real", target_is_directory=True)

    for folder in (tmp_path / "missing", tmp_path / "linked", touch(tmp_path, "file.txt")):
        with pytest.raises(setup.SetupError) as raised:
            setup.scan_models(folder)
        assert raised.value.code == "folder_invalid"


# --- The config ------------------------------------------------------------------


def models_in(root: Path, *relatives: str) -> tuple[setup.ModelFile, ...]:
    for relative in relatives:
        touch(root, relative)
    return setup.scan_models(root).models


def test_model_ids_are_short_unique_and_name_the_variant_only_when_needed(tmp_path) -> None:
    models = models_in(
        tmp_path,
        POCKET,
        QWEN,
        "other/qwen3-tts-12hz-1.7b-customvoice-q4_k.gguf",
        "Qwen3-TTS-GGUF/qwen3-tts-12hz-0.6b-base-q8_0.gguf",
        KOKORO,
    )

    ids = dict(zip((model.relative for model in models), setup.model_ids(models), strict=True))

    assert ids[POCKET] == "pocket"
    assert ids[KOKORO] == "kokoro"
    assert ids["Qwen3-TTS-GGUF/qwen3-tts-12hz-0.6b-base-q8_0.gguf"] == "qwen3-0.6b-base"
    assert sorted(value for key, value in ids.items() if "customvoice" in key) == [
        "qwen3-1.7b-customvoice",
        "qwen3-1.7b-customvoice-2",
    ]


def test_the_config_has_safe_defaults_and_relative_paths(tmp_path) -> None:
    models = models_in(tmp_path, POCKET, QWEN)

    config = setup.build_config(models, backend="metal", port=8091)

    assert {key: value for key, value in config.items() if key != "models"} == {
        "host": "127.0.0.1",
        "port": 8091,
        "backend": "metal",
        "lazy_load": True,
        "max_loaded_models": 2,
    }
    assert config["models"] == [
        {
            "id": "pocket",
            "family": "pocket_tts",
            "task": "tts",
            "mode": "streaming",
            "path": POCKET,
            "load_options": {"language": "english"},
        },
        {"id": "qwen3-1.7b-customvoice", "family": "qwen3_tts", "task": "tts", "mode": "streaming", "path": QWEN},
    ]
    assert "cors" not in json.dumps(config) and "ui_management" not in json.dumps(config)


def test_a_family_that_does_not_stream_is_offline(tmp_path) -> None:
    touch(tmp_path, "slow-model.gguf")
    slow = replace(family("slow_tts", markers=("slow-model",)), streaming=False)
    models = setup.scan_models(tmp_path, {"slow_tts": slow}).models

    assert setup.build_config(models, backend="cpu", port=8091)["models"][0]["mode"] == "offline"


@pytest.mark.parametrize(
    ("backend", "port", "code"), [("opencl", 8091, "backend_invalid"), ("metal", 8080, "port_invalid")]
)
def test_an_unknown_backend_or_unsuitable_port_is_refused(tmp_path, backend, port, code) -> None:
    with pytest.raises(setup.SetupError) as raised:
        setup.build_config(models_in(tmp_path, KOKORO), backend=backend, port=port)
    assert raised.value.code == code


def test_the_port_is_the_first_free_one_and_never_8080(monkeypatch) -> None:
    monkeypatch.setattr(setup, "FIRST_PORT", 8079)
    busy = {8079}

    assert setup.choose_port(lambda port: port not in busy) == 8081
    with pytest.raises(setup.SetupError):
        setup.choose_port(lambda port: False)


def test_the_backend_defaults_to_metal_only_on_macos() -> None:
    assert setup.default_backend("darwin") == "metal"
    assert setup.default_backend("win32") is None
    assert setup.default_backend("linux") is None


def test_an_existing_config_is_kept_unless_replacing_was_asked(tmp_path) -> None:
    existing = touch(tmp_path, setup.CONFIG_NAME, b'{"owner": "wrote this"}')
    config = setup.build_config(models_in(tmp_path, KOKORO), backend="metal", port=8091)

    assert setup.write_config(tmp_path, config, replace=False) == ("exists", existing)
    assert existing.read_bytes() == b'{"owner": "wrote this"}'

    assert setup.write_config(tmp_path, config, replace=True) == ("replaced", existing)
    assert json.loads(existing.read_text()) == config
    assert [path.name for path in tmp_path.iterdir() if path.name.startswith(".")] == []


def test_a_new_config_is_written_readable(tmp_path) -> None:
    config = setup.build_config(models_in(tmp_path, KOKORO), backend="metal", port=8091)

    status, path = setup.write_config(tmp_path, config, replace=False)

    assert status == "written"
    assert json.loads(path.read_text()) == config
    if os.name == "posix":
        assert path.stat().st_mode & 0o777 == 0o644


def test_a_linked_config_is_refused_even_when_replacing(tmp_path) -> None:
    require_symlinks(tmp_path)
    target = touch(tmp_path, "outside.json", b"{}")
    (tmp_path / setup.CONFIG_NAME).symlink_to(target)
    config = setup.build_config(models_in(tmp_path, KOKORO), backend="metal", port=8091)

    with pytest.raises(setup.SetupError) as raised:
        setup.write_config(tmp_path, config, replace=True)

    assert raised.value.code == "config_refused"
    assert target.read_bytes() == b"{}"


def test_write_report_asks_before_replacing_and_needs_a_model(tmp_path, monkeypatch) -> None:
    monkeypatch.setattr(setup, "port_is_free", lambda port: True)
    with pytest.raises(setup.SetupError) as raised:
        setup.write_report(tmp_path, backend="metal", replace=False)
    assert raised.value.code == "no_models"

    touch(tmp_path, KOKORO)
    first = setup.write_report(tmp_path, backend="metal", replace=False)
    assert first["status"] == "written"
    assert first["port"] == setup.FIRST_PORT
    assert first["models"] == ["kokoro"]
    assert first["config_path"] == str(tmp_path / setup.CONFIG_NAME)

    assert setup.write_report(tmp_path, backend="metal", replace=False) == {"schema_version": 1, "status": "exists"}
    assert setup.write_report(tmp_path, backend="vulkan", replace=True)["status"] == "replaced"
    assert json.loads((tmp_path / setup.CONFIG_NAME).read_text())["backend"] == "vulkan"


# --- Pocket voices -------------------------------------------------------------


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


@pytest.fixture
def voices_env(tmp_path):
    """A runtime with two core voices, a data folder with one downloaded voice, and a Pocket model."""

    runtime = tmp_path / "runtime"
    states = {"eve": b"eve state", "michael": b"michael state"}
    files = []
    for name, data in states.items():
        relative = f"{setup.RUNTIME_CORE_VOICES}{name}.safetensors"
        touch(runtime, relative, data)
        files.append({"path": relative, "size_bytes": len(data), "sha256": sha256(data)})
    files.append({"path": "web/index.html", "size_bytes": 1, "sha256": "0" * 64})
    touch(runtime, "manifest.json", json.dumps({"schema": setup.RUNTIME_SCHEMA, "files": files}).encode())
    clara = b"clara state"
    data_dir = tmp_path / "data"
    touch(data_dir, f"internal/model-assets/pocket-voice-clara/{sha256(clara)}", clara)
    catalog = {
        "schema": setup.CATALOG_SCHEMA,
        "assets": [
            {"id": "pocket-voice-clara", "size": len(clara), "sha256": sha256(clara)},
            {"id": "pocket-voice-noah", "size": 5, "sha256": sha256(b"noah!")},
            {"id": "parakeet-tdt", "size": 1, "sha256": "0" * 64},
        ],
    }
    models = tmp_path / "models"
    touch(models, POCKET)
    sources = setup.VoiceSources(runtime, data_dir, catalog)
    return models, sources, models / "PocketTTS-GGUF/english/embeddings", {**states, "clara": clara}


def test_core_voices_come_from_the_runtime_manifest(voices_env) -> None:
    _, sources, _, states = voices_env

    voices = {voice.id: voice for voice in sources.voices()}

    assert set(voices) == {"eve", "michael", "clara", "noah"}
    assert voices["eve"].origin == "core" and voices["eve"].sha256 == sha256(states["eve"])
    assert voices["noah"].source is None and voices["noah"].unavailable == "not downloaded in Animama"


def test_voices_install_verified_and_leave_identical_files_alone(voices_env) -> None:
    models, sources, embeddings, states = voices_env

    report = setup.voices_report(models, sources, replace=False)

    assert report["pocket_packages"] == [
        {
            "folder": "PocketTTS-GGUF/english",
            "voices": {"installed": ["eve", "michael", "clara"], "unavailable": ["noah"]},
        }
    ]
    assert {path.name: path.read_bytes() for path in embeddings.iterdir()} == {
        f"{name}.safetensors": data for name, data in states.items()
    }
    before = {path.name: path.stat().st_mtime_ns for path in embeddings.iterdir()}
    again = setup.voices_report(models, sources, replace=False)["pocket_packages"][0]["voices"]
    assert again == {"present": ["eve", "michael", "clara"], "unavailable": ["noah"]}
    assert {path.name: path.stat().st_mtime_ns for path in embeddings.iterdir()} == before


def test_a_different_voice_file_is_never_overwritten_without_asking(voices_env) -> None:
    models, sources, embeddings, states = voices_env
    embeddings.mkdir()
    (embeddings / "eve.safetensors").write_bytes(b"the owner's own eve")

    kept = setup.voices_report(models, sources, replace=False)["pocket_packages"][0]["voices"]

    assert kept["different"] == ["eve"]
    assert (embeddings / "eve.safetensors").read_bytes() == b"the owner's own eve"
    replaced = setup.voices_report(models, sources, replace=True)["pocket_packages"][0]["voices"]
    assert replaced["replaced"] == ["eve"]
    assert (embeddings / "eve.safetensors").read_bytes() == states["eve"]


def test_a_source_that_fails_its_pins_is_not_installed(voices_env) -> None:
    models, sources, embeddings, _ = voices_env
    (sources.runtime_root / setup.RUNTIME_CORE_VOICES / "michael.safetensors").write_bytes(b"tampered")

    voices = setup.voices_report(models, sources, replace=False)["pocket_packages"][0]["voices"]

    assert voices["failed"] == ["michael"]
    assert not (embeddings / "michael.safetensors").exists()
    assert [path.name for path in embeddings.iterdir() if path.name.startswith(".")] == []


def test_a_linked_voice_target_is_refused(voices_env) -> None:
    models, sources, embeddings, _ = voices_env
    require_symlinks(embeddings.parent)
    embeddings.mkdir()
    outside = touch(embeddings.parent.parent, "outside.bin", b"keep")
    (embeddings / "eve.safetensors").symlink_to(outside)

    voices = setup.voices_report(models, sources, replace=True)["pocket_packages"][0]["voices"]

    assert voices["refused"] == ["eve"]
    assert outside.read_bytes() == b"keep"


def test_the_scan_reports_each_pocket_packages_voices_without_writing(voices_env) -> None:
    models, sources, embeddings, _ = voices_env

    report = setup.scan_report(models, sources)

    assert report["config"] == "absent"
    assert report["pocket_packages"] == [
        {
            "folder": "PocketTTS-GGUF/english",
            "voices": {"missing": ["eve", "michael", "clara"], "unavailable": ["noah"]},
        }
    ]
    assert not embeddings.exists()


def test_voices_need_a_pocket_model(voices_env, tmp_path) -> None:
    _, sources, _, _ = voices_env
    touch(tmp_path / "other", KOKORO)

    with pytest.raises(setup.SetupError) as raised:
        setup.voices_report(tmp_path / "other", sources, replace=False)

    assert raised.value.code == "no_pocket_model"


# --- The runtime command ---------------------------------------------------------


def test_the_runtime_command_prints_json_reports(voices_env, capsys, monkeypatch) -> None:
    models, sources, _, _ = voices_env
    monkeypatch.setattr(setup, "packaged_catalog", lambda: dict(sources.catalog))
    monkeypatch.setattr(setup, "port_is_free", lambda port: True)
    common = ["--models-dir", str(models)]
    voice_args = ["--runtime-root", str(sources.runtime_root), "--data-dir", str(sources.data_dir)]

    assert runtime_main(["audiocpp-setup", "scan", *common, *voice_args]) == 0
    scan = json.loads(capsys.readouterr().out)
    assert [model["id"] for model in scan["models"]] == ["pocket"]
    assert runtime_main(["audiocpp-setup", "write", *common, "--backend", "metal"]) == 0
    assert json.loads(capsys.readouterr().out)["status"] == "written"
    assert runtime_main(["audiocpp-setup", "voices", *common, *voice_args]) == 0
    assert "installed" in json.loads(capsys.readouterr().out)["pocket_packages"][0]["voices"]


def test_the_runtime_command_reports_codes_never_paths(tmp_path, capsys, monkeypatch) -> None:
    secret_place = tmp_path / "Private Folder"
    secret_place.mkdir()

    assert runtime_main(["audiocpp-setup", "write", "--models-dir", str(secret_place), "--backend", "metal"]) == 0
    captured = capsys.readouterr()
    assert json.loads(captured.out) == {"schema_version": 1, "error": "no_models"}

    def explode(*args, **kwargs):
        raise RuntimeError(f"unexpected trouble in {secret_place}")

    monkeypatch.setattr(setup, "write_report", explode)
    assert runtime_main(["audiocpp-setup", "write", "--models-dir", str(secret_place), "--backend", "metal"]) == 1
    captured = capsys.readouterr()
    assert captured.err.strip() == "audiocpp_setup_failed"
    assert "Private Folder" not in captured.out + captured.err


# --- Review round 1 -----------------------------------------------------------


def test_a_folder_without_pocket_never_reads_the_voice_sources(tmp_path) -> None:
    touch(tmp_path / "models", KOKORO)
    broken = setup.VoiceSources(tmp_path / "no-runtime", None, {"schema": setup.CATALOG_SCHEMA, "assets": []})

    report = setup.scan_report(tmp_path / "models", broken)

    assert [model["id"] for model in report["models"]] == ["kokoro"]
    assert report["pocket_packages"] == []


def test_broken_voice_sources_are_each_pocket_packages_error(voices_env, tmp_path) -> None:
    models, sources, _, _ = voices_env
    broken = setup.VoiceSources(tmp_path / "no-runtime", sources.data_dir, sources.catalog)

    report = setup.scan_report(models, broken)

    assert [model["id"] for model in report["models"]] == ["pocket"]
    assert report["pocket_packages"] == [{"folder": "PocketTTS-GGUF/english", "error": "runtime_invalid"}]


@pytest.mark.skipif(os.name != "posix" or os.geteuid() == 0, reason="needs POSIX permissions without root")
def test_an_unreadable_models_folder_is_the_owners_to_fix(tmp_path) -> None:
    folder = tmp_path / "locked"
    folder.mkdir()
    folder.chmod(0)
    try:
        for operation in (setup.scan_models, setup.config_state):
            with pytest.raises(setup.SetupError) as raised:
                operation(folder)
            assert raised.value.code == "folder_invalid"
    finally:
        folder.chmod(0o755)


def test_a_hard_linked_voice_already_in_place_counts_as_present(voices_env) -> None:
    models, sources, embeddings, states = voices_env
    embeddings.mkdir()
    original = embeddings.parent / "eve-original.safetensors"
    original.write_bytes(states["eve"])
    os.link(original, embeddings / "eve.safetensors")

    voices = setup.voices_report(models, sources, replace=False)["pocket_packages"][0]["voices"]

    assert "eve" in voices["present"]


# --- Phase 8: an existing config that already fits ------------------------------


def test_the_scan_says_whether_an_existing_config_names_these_models(tmp_path, monkeypatch) -> None:
    monkeypatch.setattr(setup, "port_is_free", lambda port: True)
    touch(tmp_path, KOKORO)
    assert setup.scan_report(tmp_path)["config_matches"] is False

    setup.write_report(tmp_path, backend="metal", replace=False)
    assert setup.scan_report(tmp_path)["config_matches"] is True

    touch(tmp_path, QWEN)
    assert setup.scan_report(tmp_path)["config_matches"] is False
    (tmp_path / setup.CONFIG_NAME).write_text("not json")
    assert setup.scan_report(tmp_path)["config_matches"] is False


@pytest.mark.parametrize(
    "extra",
    [
        {"ui_management": True},
        {"cors_origins": "*"},
        {"ui": True},
        {"frontend_listener": {"port": 9000}},
        {"models_root": "/somewhere"},
    ],
)
def test_a_config_that_opens_the_server_beyond_speech_is_not_safe(tmp_path, monkeypatch, extra) -> None:
    monkeypatch.setattr(setup, "port_is_free", lambda port: True)
    touch(tmp_path, KOKORO)
    assert setup.scan_report(tmp_path)["config_safe"] is True
    setup.write_report(tmp_path, backend="metal", replace=False)
    assert setup.scan_report(tmp_path)["config_safe"] is True

    path = tmp_path / setup.CONFIG_NAME
    path.write_text(json.dumps({**json.loads(path.read_text()), **extra}))
    report = setup.scan_report(tmp_path)

    assert report["config_safe"] is False
    assert report["config_matches"] is True  # the models still match; safety is separate


def test_empty_unsafe_keys_are_safe_and_a_malformed_config_is_not(tmp_path) -> None:
    touch(tmp_path, KOKORO)
    (tmp_path / setup.CONFIG_NAME).write_text(json.dumps({"ui": False, "cors_origins": "", "models": []}))
    assert setup.config_safe(tmp_path) is True
    (tmp_path / setup.CONFIG_NAME).write_text("not json")
    assert setup.config_safe(tmp_path) is False
