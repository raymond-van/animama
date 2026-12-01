"""Installing Animama's Pocket voices into an audio.cpp Pocket package (spec #962, plan P13).

Every case uses small fake voice files in temporary directories, pinned by a
fixture of the reviewed browser speech manifest and a fixture model-asset
catalog; nothing reads the real model store or the app's data folder.
"""

from __future__ import annotations

import hashlib
import importlib.util
import json
import sys
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from animama.adapters.model_assets.filesystem_store import FilesystemModelAssetStore
from animama.app.services.model_asset_service import load_packaged_asset_catalog
from tests.filesystem_links import link_directory, require_symlinks

ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / "scripts/models/audiocpp_pocket_voices.py"
spec = importlib.util.spec_from_file_location("audiocpp_pocket_voices", SCRIPT)
assert spec and spec.loader
voices_script = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = voices_script
spec.loader.exec_module(voices_script)
browser = voices_script.browser_speech


def fake_state(name: str) -> bytes:
    return f"{name} voice state\r\n\x00\x1a".encode()


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def catalog_entry(asset_id: str, data: bytes) -> dict[str, Any]:
    digest = sha256(data)
    return {
        "id": asset_id,
        "url": f"https://downloads.animama.ai/models/pocket-tts-voices/{digest}/{asset_id}.safetensors",
        "size": len(data),
        "sha256": digest,
        "media_type": "application/octet-stream",
        "license_ref": "CC-BY-4.0",
    }


def write_catalog(path: Path, voices: dict[str, bytes]) -> None:
    speech_set = {
        "id": "parakeet-stt",
        "manifest_sha256": "0" * 64,
        "files": [{"path": "vocab.txt", "url": "https://downloads.animama.ai/x", "size": 1, "sha256": "1" * 64}],
        "license_ref": "CC-BY-4.0",
    }
    assets = [speech_set] + [catalog_entry(f"pocket-voice-{voice}", data) for voice, data in voices.items()]
    path.write_text(json.dumps({"schema": "animama-asset-catalog/1", "assets": assets}))


@pytest.fixture
def env(tmp_path: Path) -> SimpleNamespace:
    # Core voices: the reviewed browser speech manifest with pins rewritten for small fake files.
    manifest = json.loads(browser.DEFAULT_MANIFEST.read_bytes())
    core: dict[str, bytes] = {}
    for entry in manifest["files"]:
        data = fake_state(entry["path"])
        entry["size"], entry["sha256"] = len(data), sha256(data)
        if entry["source"].get("kind") == "release":
            entry["source"]["url"] = f"{browser.RELEASE_VOICE_PREFIX}{entry['sha256']}/{entry['path']}"
        if entry["path"].endswith(".safetensors"):
            core[entry["path"].removesuffix(".safetensors")] = data
    manifest_path = tmp_path / "browser-manifest.json"
    manifest_path.write_text(json.dumps(manifest))
    store_root = tmp_path / "store"
    version = store_root / "browser-speech" / browser.load_manifest(manifest_path)["digest"]
    version.mkdir(parents=True)
    for voice, data in core.items():
        (version / f"{voice}.safetensors").write_bytes(data)

    # Downloaded voices: the app has installed clara but not imogen.
    downloaded = {"clara": fake_state("clara"), "imogen": fake_state("imogen")}
    catalog_path = tmp_path / "model-assets.json"
    write_catalog(catalog_path, downloaded)
    data_dir = tmp_path / "data"
    clara = data_dir / "internal/model-assets/pocket-voice-clara" / sha256(downloaded["clara"])
    clara.parent.mkdir(parents=True)
    clara.write_bytes(downloaded["clara"])

    package = tmp_path / "pocket"
    package.mkdir()
    (package / "pocket-tts-english-q8_0.gguf").write_bytes(b"GGUF fake model")
    return SimpleNamespace(
        core=core,
        downloaded=downloaded,
        manifest=manifest_path,
        root=store_root,
        version=version,
        catalog=catalog_path,
        data=data_dir,
        clara=clara,
        package=package,
        embeddings=package / "embeddings",
    )


def run(env: SimpleNamespace, command: str, *extra: str, package: Path | None = None, data_dir: bool = True) -> int:
    argv = [command, "--package-dir", str(package or env.package), "--root", str(env.root)]
    argv += ["--manifest", str(env.manifest), "--catalog", str(env.catalog)]
    if data_dir:
        argv += ["--data-dir", str(env.data)]
    result: int = voices_script.main([*argv, *extra])
    return result


def installed(env: SimpleNamespace) -> dict[str, bytes]:
    return {path.name: path.read_bytes() for path in env.embeddings.iterdir()}


def expected(voices: dict[str, bytes]) -> dict[str, bytes]:
    return {f"{voice}.safetensors": data for voice, data in voices.items()}


def snapshot(directory: Path) -> list[tuple[str, int, int]]:
    return sorted(
        (str(path.relative_to(directory)), path.lstat().st_mtime_ns, path.lstat().st_size)
        for path in directory.rglob("*")
    )


def test_install_copies_verified_core_and_downloaded_voices(env, capsys) -> None:
    assert run(env, "install") == 0

    # Exactly the verified voices, with no temporary files left behind.
    assert installed(env) == expected({**env.core, "clara": env.downloaded["clara"]})
    out = capsys.readouterr().out
    assert f"Pocket voices in {env.embeddings.absolute()}:\n" in out
    assert f"  installed: {', '.join([*env.core, 'clara'])}\n" in out
    assert "  unavailable (not downloaded in Animama): imogen\n" in out


def test_an_identical_voice_file_is_left_alone(env, capsys) -> None:
    env.embeddings.mkdir()
    eve = env.embeddings / "eve.safetensors"
    eve.write_bytes(env.core["eve"])
    before = eve.stat()

    assert run(env, "install") == 0

    after = eve.stat()
    assert (after.st_ino, after.st_mtime_ns) == (before.st_ino, before.st_mtime_ns)
    assert "  already present: eve\n" in capsys.readouterr().out


@pytest.mark.parametrize("same_size", [True, False], ids=["same-size", "other-size"])
def test_a_different_voice_file_is_kept_unless_replace_is_given(env, capsys, same_size: bool) -> None:
    env.embeddings.mkdir()
    eve = env.embeddings / "eve.safetensors"
    own = bytes(len(env.core["eve"])) if same_size else b"the owner's own eve"
    eve.write_bytes(own)

    assert run(env, "install") == 1
    assert eve.read_bytes() == own
    assert "  different, left in place (rerun with --replace to replace it): eve\n" in capsys.readouterr().out

    assert run(env, "install", "--replace") == 0
    assert eve.read_bytes() == env.core["eve"]
    out = capsys.readouterr().out
    assert "  replaced: eve\n" in out
    assert "  already present: " in out


def test_a_source_failing_verification_is_not_installed(env, capsys) -> None:
    env.clara.write_bytes(bytes(len(env.downloaded["clara"])))  # same size, other bytes
    (env.version / "michael.safetensors").write_bytes(env.core["michael"][:-1])  # truncated

    assert run(env, "install") == 1

    assert installed(env) == expected({voice: env.core[voice] for voice in ("azelma", "eve")})
    lines = capsys.readouterr().out.splitlines()
    failed = [line for line in lines if line.startswith("  failed (size or SHA-256 mismatch: ")]
    assert sorted(line.rsplit(": ", 1)[1] for line in failed) == ["clara", "michael"]


def test_a_voice_missing_from_its_source_is_skipped(env, capsys, monkeypatch, tmp_path) -> None:
    # No data folder at the default location: downloaded voices are unavailable, core voices install.
    monkeypatch.setattr(voices_script, "default_data_dir", lambda: tmp_path / "no-profile")

    assert run(env, "install", data_dir=False) == 0

    assert installed(env) == expected(env.core)
    reason = f"no Animama data folder at {tmp_path / 'no-profile'}; pass --data-dir"
    assert f"  unavailable ({reason}): clara, imogen\n" in capsys.readouterr().out


def test_without_the_browser_speech_set_downloaded_voices_still_install(env, capsys, tmp_path) -> None:
    env.root = tmp_path / "empty-store"

    assert run(env, "install") == 0

    assert installed(env) == expected({"clara": env.downloaded["clara"]})
    assert f"  unavailable ({voices_script.ACQUIRE_HINT}): {', '.join(env.core)}\n" in capsys.readouterr().out


def test_an_explicit_data_folder_must_exist(env, capsys, tmp_path) -> None:
    env.data = tmp_path / "missing-data"

    assert run(env, "install") == 1

    assert "Animama data folder does not exist" in capsys.readouterr().err
    assert not env.embeddings.exists()


@pytest.mark.parametrize(
    ("layout", "message"),
    [
        ("missing", "Pocket package directory does not exist"),
        ("gguf-file", "pass the folder that holds it"),
        ("empty", "no Pocket model in"),
        ("other-model", "no Pocket model in"),
        ("pocket-not-gguf", "no Pocket model in"),
        ("pocket-gguf-directory", "no Pocket model in"),
    ],
)
@pytest.mark.parametrize("command", ["install", "check"])
def test_only_a_pocket_package_directory_is_accepted(env, capsys, tmp_path, layout, message, command) -> None:
    package = tmp_path / "package"
    if layout == "gguf-file":
        package = env.package / "pocket-tts-english-q8_0.gguf"
    elif layout != "missing":
        package.mkdir()
        if layout == "other-model":
            (package / "kokoro-82m-q8_0.gguf").write_bytes(b"GGUF")
        elif layout == "pocket-not-gguf":
            (package / "pocket-tts-english.bin").write_bytes(b"model")
        elif layout == "pocket-gguf-directory":
            (package / "pocket-tts-english-q8_0.gguf").mkdir()

    assert run(env, command, package=package) == 1

    assert message in capsys.readouterr().err
    assert not (package / "embeddings").exists()
    assert not env.embeddings.exists()


def test_a_linked_package_directory_is_refused(env, capsys, tmp_path) -> None:
    link = tmp_path / "linked-pocket"
    link_directory(link, env.package)

    assert run(env, "install", package=link) == 1

    assert "must be a real directory, not a symlink" in capsys.readouterr().err
    assert not env.embeddings.exists()


@pytest.mark.parametrize("command", ["install", "check"])
def test_a_linked_embeddings_directory_is_refused(env, capsys, tmp_path, command) -> None:
    elsewhere = tmp_path / "elsewhere"
    elsewhere.mkdir()
    link_directory(env.embeddings, elsewhere)

    assert run(env, command) == 1

    assert "must be a real directory, not a symlink" in capsys.readouterr().err
    assert list(elsewhere.iterdir()) == []


def test_a_symlinked_voice_file_is_refused_even_with_replace(env, capsys, tmp_path) -> None:
    require_symlinks(tmp_path)
    env.embeddings.mkdir()
    real = tmp_path / "eve-elsewhere"
    real.write_bytes(b"not eve")
    link = env.embeddings / "eve.safetensors"
    link.symlink_to(real)

    assert run(env, "install", "--replace") == 1

    assert link.is_symlink() and real.read_bytes() == b"not eve"
    assert "  refused (eve.safetensors is a symlink; replace it with a real file or remove it): eve\n" in (
        capsys.readouterr().out
    )
    assert (env.embeddings / "azelma.safetensors").read_bytes() == env.core["azelma"]


def test_check_reports_without_writing(env, capsys) -> None:
    before = snapshot(env.package)
    assert run(env, "check") == 1
    assert snapshot(env.package) == before
    out = capsys.readouterr().out
    assert f"  missing (install copies these): {', '.join([*env.core, 'clara'])}\n" in out
    assert "  missing, not available here (not downloaded in Animama): imogen\n" in out

    assert run(env, "install") == 0
    capsys.readouterr()
    (env.embeddings / "eve.safetensors").write_bytes(b"the owner's own eve")
    before = snapshot(env.package)
    assert run(env, "check") == 1
    assert snapshot(env.package) == before
    out = capsys.readouterr().out
    assert f"  installed: {', '.join([voice for voice in env.core if voice != 'eve'] + ['clara'])}\n" in out
    assert "  different: eve\n" in out

    (env.embeddings / "eve.safetensors").write_bytes(env.core["eve"])
    assert run(env, "check") == 0


@pytest.mark.parametrize("voice", ["Clara", "../clara", "", "clara.v2", "clara-b", "clära", "_clara"])
def test_voice_ids_must_be_safe_file_names(env, capsys, voice: str) -> None:
    write_catalog(env.catalog, {voice: fake_state("clara")})

    assert run(env, "install") == 1

    assert "voice IDs must be lowercase ASCII letters, digits or underscores" in capsys.readouterr().err
    assert not env.embeddings.exists()


def test_core_voices_are_the_selection_core_voices(tmp_path) -> None:
    selection = json.loads((ROOT / "scripts/voices/selection.json").read_text())["voices"]

    voices = voices_script.core_voices(browser.load_manifest(), tmp_path / "empty-store")

    assert {voice.id for voice in voices} == {v["id"] for v in selection if v["delivery"] == "core"}
    assert all(voice.source is None and voice.unavailable == voices_script.ACQUIRE_HINT for voice in voices)


def test_downloaded_voices_are_found_where_the_app_installs_them(tmp_path) -> None:
    data_root = tmp_path.resolve()
    app_store = FilesystemModelAssetStore(data_root)
    assets = {asset.id: asset for asset in load_packaged_asset_catalog().assets if asset.id.startswith("pocket-voice-")}
    locations = {}
    for asset_id, asset in assets.items():
        base, relative = app_store.content_location(asset)
        locations[asset_id] = base / relative
        locations[asset_id].parent.mkdir(parents=True)
        locations[asset_id].write_bytes(b"")

    voices = voices_script.downloaded_voices(voices_script.load_catalog(voices_script.DEFAULT_CATALOG), data_root)

    assert {f"pocket-voice-{voice.id}" for voice in voices} == set(assets)
    for voice in voices:
        asset = assets[f"pocket-voice-{voice.id}"]
        assert voice.source == locations[asset.id]
        assert (voice.size, voice.sha256) == (asset.files[0].size, asset.files[0].sha256)
