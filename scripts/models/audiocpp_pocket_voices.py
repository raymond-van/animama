#!/usr/bin/env python3
"""Install Animama's Pocket TTS voices into the owner's audio.cpp Pocket package (spec #962).

Animama asks the owner's audio.cpp server for a built-in Pocket voice by name,
and the server reads a voice named ``eve`` from
``<package dir>/embeddings/eve.safetensors``. A voice missing there fails that
reply's server speech and the browser speaks it instead. This command copies
Animama's own voice-state files there, which give the same voices as the in-app
Pocket. The server cannot list installed voices when its model path is a GGUF
file, so ``check`` is how to see what is installed.

Voices come from two places on this computer:

- core voices: the browser speech set in the shared model store (the directory
  ``browser_speech.py path`` names; ``--root`` and ``ANIMAMA_MODEL_ROOT`` select
  the store the same way);
- downloaded voices: the ``pocket-voice-<id>`` model assets the app has
  installed under its data folder. Voices not downloaded in Animama are skipped.

Each file is checked against the size and SHA-256 that the browser speech
manifest or the app's model-asset catalog pins. The bytes are verified while
they are copied to a temporary file beside the target, and only verified bytes
are renamed into place. An identical file is left alone; a different file is
reported and kept unless ``--replace`` is given. Symlinked targets are refused.
Nothing here uses the network.

Commands:

    python3 scripts/models/audiocpp_pocket_voices.py install --package-dir DIR [--data-dir DIR] [--replace]
    python3 scripts/models/audiocpp_pocket_voices.py check --package-dir DIR [--data-dir DIR]

The package directory is the folder holding the server's Pocket ``.gguf`` file.
``--data-dir`` defaults to the desktop app's data folder
(``~/Library/Application Support/Animama/data`` on macOS,
``%LOCALAPPDATA%\\Animama\\data`` on Windows, ``~/.config/Animama/data`` on
Linux). For a Compose stack pass its data folder: ``data`` in the checkout, or
``.animama-stacks/<compose project>/data`` for a named stack.

Exit status: 0 when every voice available here is installed and identical (or,
for ``install``, was skipped as unavailable); 1 when a voice failed
verification, was refused or differs, when ``check`` finds a voice that
``install`` would copy, or when the package directory, data folder, model store
or manifest cannot be used.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import stat
import sys
import tempfile
from dataclasses import dataclass
from pathlib import Path
from typing import Any

# Script execution supplies this directory on sys.path; test loaders may not.
if str(Path(__file__).resolve().parent) not in sys.path:
    sys.path.insert(0, str(Path(__file__).resolve().parent))
import browser_speech  # noqa: E402
import parakeet as store  # noqa: E402

REPOSITORY = Path(__file__).resolve().parents[2]
DEFAULT_CATALOG = REPOSITORY / "src" / "backend" / "animama" / "resources" / "model-assets.v1.json"
CATALOG_SCHEMA = "animama-asset-catalog/1"
ASSET_PREFIX = "pocket-voice-"
# A voice ID becomes a file name on the server, so only the names Animama asks
# the server for (the backend's POCKET_VOICE_NAME_PATTERN) are accepted.
VOICE_ID = re.compile(r"[a-z0-9][a-z0-9_]{0,63}")
SHA256 = re.compile(r"[0-9a-f]{64}")
VOICE_SUFFIX = ".safetensors"
# Voice states are not secret; the server may run as another user.
VOICE_FILE_MODE = 0o644
ACQUIRE_HINT = "browser speech set not acquired; run python3 scripts/models/browser_speech.py acquire"
VERIFY_HINT = "missing from the browser speech set; run python3 scripts/models/browser_speech.py verify"

# Outcome statuses, in report order.
INSTALLED = "installed"
REPLACED = "replaced"
PRESENT = "present"
MISSING = "missing"
DIFFERENT = "different"
FAILED = "failed"
REFUSED = "refused"
UNAVAILABLE = "unavailable"
STATUS_ORDER = (INSTALLED, REPLACED, PRESENT, MISSING, DIFFERENT, FAILED, REFUSED, UNAVAILABLE)
LABELS = {
    "install": {
        INSTALLED: "installed",
        REPLACED: "replaced",
        PRESENT: "already present",
        DIFFERENT: "different, left in place",
        FAILED: "failed",
        REFUSED: "refused",
        UNAVAILABLE: "unavailable",
    },
    "check": {
        PRESENT: "installed",
        MISSING: "missing (install copies these)",
        DIFFERENT: "different",
        REFUSED: "refused",
        UNAVAILABLE: "missing, not available here",
    },
}


class SetupError(Exception):
    """An input this command cannot use: the package directory, data folder or catalog."""


@dataclass(frozen=True)
class Voice:
    """One known Pocket voice: the bytes Animama pins, and where this computer has them.

    ``source`` is ``None`` when this computer lacks the voice; ``unavailable``
    then says why.
    """

    id: str
    origin: str
    size: int
    sha256: str
    source: Path | None
    unavailable: str = ""


@dataclass(frozen=True)
class Outcome:
    """What happened to one voice, with a short reason for anything not in order."""

    voice: Voice
    status: str
    detail: str = ""


def voice_id(value: object) -> str:
    """Return a valid voice ID or raise ``SetupError``."""

    if not isinstance(value, str) or not VOICE_ID.fullmatch(value):
        raise SetupError(f"voice IDs must be lowercase ASCII letters, digits or underscores: {value!r}")
    return value


def _pinned(entry: dict[str, Any], label: str) -> tuple[int, str]:
    size, sha256 = entry.get("size"), entry.get("sha256")
    if type(size) is not int or not 0 < size < 2**31:
        raise SetupError(f"{label} has an invalid size")
    if not isinstance(sha256, str) or not SHA256.fullmatch(sha256):
        raise SetupError(f"{label} has an invalid SHA-256")
    return size, sha256


def core_voices(manifest: dict[str, Any], root: Path) -> list[Voice]:
    """The browser speech set's voice states, in manifest order.

    The set lives at ``<store root>/<model id>/<manifest digest>`` with every file
    flat inside, as ``browser_speech.py path`` resolves it. Only the voice files
    are needed here, so each is verified on its own when it is copied.
    """

    directory = root / manifest["model_id"] / manifest["digest"]
    unavailable = ""
    try:
        for path in (root, root / manifest["model_id"], directory):
            store.checked_directory(path)
    except store.ModelStoreMissing:
        unavailable = ACQUIRE_HINT
    voices = []
    for entry in manifest["files"]:
        name = entry["path"]
        if not name.endswith(VOICE_SUFFIX):
            continue
        size, sha256 = _pinned(entry, name)
        source: Path | None = None if unavailable else directory / name
        reason = unavailable
        if source is not None and not os.path.lexists(source):
            source, reason = None, VERIFY_HINT
        voices.append(Voice(voice_id(name.removesuffix(VOICE_SUFFIX)), "core", size, sha256, source, reason))
    return voices


def load_catalog(path: Path) -> dict[str, Any]:
    """Read a model-asset catalog document, rejecting duplicate keys."""

    with store.regular_file(Path(path).absolute()) as stream:
        raw = stream.read(4 * 1024 * 1024 + 1)
    if len(raw) > 4 * 1024 * 1024:
        raise SetupError("model-asset catalog exceeds 4 MiB")
    try:
        document = json.loads(raw, object_pairs_hook=store.unique_keys)
    except ValueError as exc:
        raise SetupError(f"invalid model-asset catalog: {exc}") from exc
    if not isinstance(document, dict) or document.get("schema") != CATALOG_SCHEMA:
        raise SetupError(f"model-asset catalog schema must be {CATALOG_SCHEMA}")
    if not isinstance(document.get("assets"), list):
        raise SetupError("model-asset catalog must list its assets")
    return document


def downloaded_voices(catalog: dict[str, Any], data_dir: Path | None, missing_data: str = "") -> list[Voice]:
    """The catalog's downloadable voices, located in the app's model-asset store.

    Each is a single-file asset, so its installed version name is its file's
    SHA-256 and the version path is the file itself:
    ``<data dir>/internal/model-assets/pocket-voice-<id>/<sha256>``.
    """

    voices = []
    for entry in catalog["assets"]:
        asset_id = entry.get("id") if isinstance(entry, dict) else None
        if not isinstance(asset_id, str) or not asset_id.startswith(ASSET_PREFIX):
            continue
        if "manifest_sha256" in entry or "files" in entry:
            raise SetupError(f"{asset_id} must be a single-file asset")
        size, sha256 = _pinned(entry, asset_id)
        source = None if data_dir is None else data_dir / "internal" / "model-assets" / asset_id / sha256
        reason = missing_data
        if source is not None and not os.path.lexists(source):
            source, reason = None, "not downloaded in Animama"
        voices.append(Voice(voice_id(asset_id.removeprefix(ASSET_PREFIX)), "downloaded", size, sha256, source, reason))
    return voices


def default_data_dir() -> Path | None:
    """The desktop app's data folder (its ``ANIMAMA_DATA_ROOT``), where Electron puts it."""

    if sys.platform == "win32":
        base = os.environ.get("LOCALAPPDATA") or os.environ.get("APPDATA")
        return Path(base) / "Animama" / "data" if base else None
    if sys.platform == "darwin":
        return Path.home() / "Library" / "Application Support" / "Animama" / "data"
    config = os.environ.get("XDG_CONFIG_HOME") or str(Path.home() / ".config")
    return Path(config) / "Animama" / "data"


def resolve_data_dir(value: Path | None) -> tuple[Path | None, str]:
    """Return the data folder to read, or ``None`` with the reason downloaded voices are unavailable.

    An explicit folder must exist; an absent default only means no downloaded voices.
    """

    if value is not None:
        path = value.expanduser().resolve()
        if not path.is_dir():
            raise SetupError(f"Animama data folder does not exist: {path}")
        return path, ""
    default = default_data_dir()
    if default is None or not default.is_dir():
        return None, f"no Animama data folder at {default}; pass --data-dir"
    return default.resolve(), ""


def package_embeddings(package_dir: Path) -> Path:
    """Check the Pocket package directory and return its ``embeddings`` path, which may not exist yet."""

    package = Path(package_dir).expanduser().absolute()
    try:
        info = package.lstat()
    except FileNotFoundError:
        raise SetupError(f"Pocket package directory does not exist: {package}") from None
    if store.is_link(info):
        raise SetupError(f"Pocket package directory must be a real directory, not a symlink: {package}")
    if not stat.S_ISDIR(info.st_mode):
        hint = "; pass the folder that holds it" if package.suffix.lower() == ".gguf" else ""
        raise SetupError(f"Pocket package directory is not a directory: {package}{hint}")
    if not any(
        child.suffix.lower() == ".gguf" and "pocket" in child.name.lower() and child.is_file()
        for child in package.iterdir()
    ):
        raise SetupError(f"no Pocket model in {package}: expected a .gguf file whose name contains 'pocket'")
    embeddings = package / "embeddings"
    try:
        info = embeddings.lstat()
    except FileNotFoundError:
        return embeddings
    if store.is_link(info) or not stat.S_ISDIR(info.st_mode):
        raise SetupError(f"{embeddings} must be a real directory, not a symlink or file")
    return embeddings


def _sha256(path: Path) -> str:
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_BINARY", 0)
    digest = hashlib.sha256()
    with os.fdopen(os.open(path, flags), "rb") as stream:
        if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
            raise OSError(f"{path.name} is not a regular file")
        while chunk := stream.read(store.CHUNK_SIZE):
            digest.update(chunk)
    return digest.hexdigest()


def inspect_target(target: Path, voice: Voice) -> tuple[str, str]:
    """Compare an installed voice file with the pinned bytes, without following links.

    Returns ``(MISSING | PRESENT | DIFFERENT | REFUSED, reason)``.
    """

    try:
        info = target.lstat()
    except FileNotFoundError:
        return MISSING, ""
    if store.is_link(info):
        return REFUSED, f"{target.name} is a symlink; replace it with a real file or remove it"
    if not stat.S_ISREG(info.st_mode):
        return REFUSED, f"{target.name} is not a regular file"
    if info.st_size != voice.size:
        return DIFFERENT, ""
    try:
        return (PRESENT if _sha256(target) == voice.sha256 else DIFFERENT), ""
    except OSError as exc:
        return REFUSED, f"cannot read {target.name}: {exc.strerror or exc}"


def copy_verified(voice: Voice, target: Path, *, replace: bool) -> None:
    """Copy a voice through a temporary file beside ``target``, renaming it into place only once verified."""

    if voice.source is None:
        raise ValueError(f"{voice.id} has no source")
    descriptor, name = tempfile.mkstemp(prefix=f".{voice.id}.", suffix=".partial", dir=target.parent)
    temporary = Path(name)
    try:
        with os.fdopen(descriptor, "wb") as output, store.regular_file(voice.source) as stream:
            digest = hashlib.sha256()
            size = 0
            while chunk := stream.read(min(store.CHUNK_SIZE, voice.size - size + 1)):
                size += len(chunk)
                if size > voice.size:
                    raise store.ModelStoreError(f"oversized voice file: {voice.source}")
                digest.update(chunk)
                output.write(chunk)
            if size != voice.size or digest.hexdigest() != voice.sha256:
                raise store.ModelStoreError(f"size or SHA-256 mismatch: {voice.source}")
            output.flush()
            os.fsync(output.fileno())
        temporary.chmod(VOICE_FILE_MODE)
        if not replace and os.path.lexists(target):
            raise store.ModelStoreError(f"{target.name} appeared while installing; run the command again")
        os.replace(temporary, target)
    finally:
        if os.path.lexists(temporary):
            temporary.unlink()


def install(voices: list[Voice], embeddings: Path, *, replace: bool = False) -> list[Outcome]:
    """Install every available voice that ``embeddings`` lacks; with ``replace``, also replace different files.

    ``embeddings`` is the path ``package_embeddings`` returned; it is created if needed.
    """

    embeddings.mkdir(exist_ok=True)
    outcomes = []
    for voice in voices:
        target = embeddings / f"{voice.id}{VOICE_SUFFIX}"
        state, detail = inspect_target(target, voice)
        if state in (PRESENT, REFUSED) or (state == DIFFERENT and not replace):
            hint = "rerun with --replace to replace it" if state == DIFFERENT else ""
            outcomes.append(Outcome(voice, state, detail or hint))
            continue
        if voice.source is None:
            status = UNAVAILABLE if state == MISSING else DIFFERENT
            outcomes.append(Outcome(voice, status, voice.unavailable))
            continue
        try:
            copy_verified(voice, target, replace=state == DIFFERENT)
        except store.ModelStoreError as exc:
            outcomes.append(Outcome(voice, FAILED, str(exc)))
            continue
        except OSError as exc:
            outcomes.append(Outcome(voice, FAILED, f"cannot write {target.name}: {exc.strerror or exc}"))
            continue
        outcomes.append(Outcome(voice, REPLACED if state == DIFFERENT else INSTALLED))
    return outcomes


def check(voices: list[Voice], embeddings: Path) -> list[Outcome]:
    """Report each known voice's state in ``embeddings`` (from ``package_embeddings``) without writing."""

    outcomes = []
    for voice in voices:
        state, detail = inspect_target(embeddings / f"{voice.id}{VOICE_SUFFIX}", voice)
        if state == MISSING and voice.source is None:
            state, detail = UNAVAILABLE, voice.unavailable
        outcomes.append(Outcome(voice, state, detail))
    return outcomes


def report(command: str, outcomes: list[Outcome], embeddings: Path) -> None:
    """Print one line per status and reason, listing the voices it covers."""

    groups: dict[tuple[str, str], list[str]] = {}
    for outcome in outcomes:
        groups.setdefault((outcome.status, outcome.detail), []).append(outcome.voice.id)
    print(f"Pocket voices in {embeddings}:")
    for (status, detail), ids in sorted(groups.items(), key=lambda item: STATUS_ORDER.index(item[0][0])):
        suffix = f" ({detail})" if detail else ""
        print(f"  {LABELS[command][status]}{suffix}: {', '.join(ids)}")
    if not outcomes:
        print("  no known voices")


def needs_attention(command: str, outcomes: list[Outcome]) -> bool:
    """Whether the run leaves something for the owner to fix."""

    problems = {DIFFERENT, FAILED, REFUSED} | ({MISSING} if command == "check" else set())
    return any(outcome.status in problems for outcome in outcomes)


def known_voices(root: str | None, manifest: Path, catalog: Path, data_dir: Path | None) -> list[Voice]:
    """Core voices from the browser speech set, then downloaded voices from the app's model-asset store."""

    core = core_voices(browser_speech.load_manifest(manifest), store.resolve_root(root))
    directory, missing_data = resolve_data_dir(data_dir)
    voices = core + downloaded_voices(load_catalog(catalog), directory, missing_data)
    ids = [voice.id for voice in voices]
    if len(set(ids)) != len(ids):
        raise SetupError("a voice ID appears in both the browser speech set and the model-asset catalog")
    return voices


def main(argv: list[str] | None = None) -> int:
    """Run ``install`` or ``check`` and print the per-voice report."""
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    commands = parser.add_subparsers(dest="command", required=True)
    for name, summary in (
        ("install", "copy verified voices into the package's embeddings folder"),
        ("check", "report installed, missing and different voices without writing"),
    ):
        command = commands.add_parser(name, help=summary, description=summary)
        command.add_argument(
            "--package-dir", type=Path, required=True, help="the audio.cpp Pocket package: the folder with its .gguf"
        )
        command.add_argument(
            "--data-dir", type=Path, help="Animama's data folder (default: the desktop app's data folder)"
        )
        command.add_argument("--root", help="absolute shared model STORE root (overrides ANIMAMA_MODEL_ROOT)")
        command.add_argument(
            "--manifest",
            type=Path,
            default=browser_speech.DEFAULT_MANIFEST,
            help="local reviewed browser speech manifest or fixture",
        )
        command.add_argument(
            "--catalog", type=Path, default=DEFAULT_CATALOG, help="local model-asset catalog or fixture"
        )
        if name == "install":
            command.add_argument(
                "--replace", action="store_true", help="replace an existing voice file whose bytes differ"
            )
    args = parser.parse_args(argv)
    try:
        embeddings = package_embeddings(args.package_dir)
        voices = known_voices(args.root, args.manifest, args.catalog, args.data_dir)
        outcomes = (
            install(voices, embeddings, replace=args.replace)
            if args.command == "install"
            else check(voices, embeddings)
        )
    except (SetupError, store.ModelStoreError) as exc:
        print(f"audio.cpp Pocket voices: {exc}", file=sys.stderr)
        return 1
    except OSError as exc:
        print(f"audio.cpp Pocket voices: filesystem failure: {exc}", file=sys.stderr)
        return 1
    report(args.command, outcomes, embeddings)
    return 1 if needs_attention(args.command, outcomes) else 0


if __name__ == "__main__":
    raise SystemExit(main())
