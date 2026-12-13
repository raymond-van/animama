"""Make an audio.cpp server config and install Animama's Pocket voices in a models folder (spec #962 D22, D23).

One implementation serves two callers (plan P24): the desktop app's Start
server, through the frozen runtime's ``audiocpp-setup`` command with the
owner's models folder, and ``scripts/models/audiocpp_pocket_voices.py``, which
imports the voice copy.

- **Scan:** find the ``.gguf`` files under a models folder and match each to one
  audio.cpp family by the family table's variant markers or measured file
  names (``resources/audiocpp-families.v1.json``). Files it cannot match are
  listed, not guessed.
- **Config:** write ``animama-tts.json`` beside them with loopback-only settings
  and paths relative to the config. An existing config is kept unless the
  owner asked to replace it.
- **Pocket voices:** copy voice states into ``embeddings/`` beside a Pocket
  model, checking each file's pinned size and SHA-256 while copying. An
  identical file is left alone and a different one is kept unless replacing
  was asked for. Links are refused throughout.

Animama never builds or downloads audio.cpp or its models (D20); the desktop
app may start the owner's own server with a config this module wrote (D23).
Standard library only, so the script runs with a plain ``python3``; the family
table is read only when scanning.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import socket
import stat
import sys
import tempfile
from collections.abc import Iterable, Mapping
from dataclasses import dataclass, field
from pathlib import Path, PurePosixPath
from typing import Any, BinaryIO

from animama.utils.files import is_link, open_no_follow, replace as replace_file

CHUNK_SIZE = 1024 * 1024
CONFIG_NAME = "animama-tts.json"
CONFIG_FILE_MODE = 0o644
# Voice states are not secret; the server may run as another user.
VOICE_FILE_MODE = 0o644
VOICE_SUFFIX = ".safetensors"
# A voice ID becomes a file name on the server, so only the names Animama asks
# the server for (the backend's POCKET_VOICE_NAME_PATTERN) are accepted.
VOICE_ID = re.compile(r"[a-z0-9][a-z0-9_]{0,63}")
SHA256 = re.compile(r"[0-9a-f]{64}")
CATALOG_SCHEMA = "animama-asset-catalog/1"
DOWNLOADED_VOICE_PREFIX = "pocket-voice-"
RUNTIME_SCHEMA = "animama-desktop-runtime/2"
RUNTIME_CORE_VOICES = "web/onnx/models/pocket-tts/voices/"
POCKET_FAMILY = "pocket_tts"
# The package language as a whole word: ``pocket-tts-english-q8_0.gguf``, never ``q`` from ``pocket-tts-q8_0``.
POCKET_LANGUAGE = re.compile(r"pocket-tts-([a-z]+)(?=[-_.])")

BACKENDS = ("metal", "cpu", "vulkan", "cuda")
# The guide's port; 8080 is llama.cpp's default and never chosen.
FIRST_PORT = 8091
PORT_TRIES = 100
AVOIDED_PORTS = frozenset({8080})
MAX_DEPTH = 6
MAX_ENTRIES = 20_000
MAX_MODEL_FILES = 200

# Voice outcome statuses, in report order.
INSTALLED = "installed"
REPLACED = "replaced"
PRESENT = "present"
MISSING = "missing"
DIFFERENT = "different"
FAILED = "failed"
REFUSED = "refused"
UNAVAILABLE = "unavailable"
STATUS_ORDER = (INSTALLED, REPLACED, PRESENT, MISSING, DIFFERENT, FAILED, REFUSED, UNAVAILABLE)


class SetupError(Exception):
    """An input this setup cannot use. ``code`` names it for callers that must not print paths."""

    def __init__(self, message: str, code: str = "audiocpp_setup_invalid") -> None:
        super().__init__(message)
        self.code = code


class VerificationError(SetupError):
    """A voice file whose bytes do not match their pins, or that changed while copying."""

    def __init__(self, message: str) -> None:
        super().__init__(message, "voice_verification_failed")


# --- Files -----------------------------------------------------------------


def open_regular(path: Path, *, single_link: bool = True) -> BinaryIO:
    """Open an ordinary file for reading without following a link at its leaf.

    ``open_no_follow`` refuses a final link or Windows reparse point. A voice
    source must also have a single link, as the model store requires; a file
    already in ``embeddings/`` need not.
    """

    flags = os.O_RDONLY | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_BINARY", 0)
    try:
        descriptor = open_no_follow(path, flags)
    except OSError as exc:
        raise SetupError(f"cannot read {path}: {exc.strerror or exc}", "file_unreadable") from exc
    info = os.fstat(descriptor)
    if not stat.S_ISREG(info.st_mode) or (single_link and info.st_nlink != 1):
        os.close(descriptor)
        raise SetupError(f"not an ordinary single-link file: {path}", "file_refused")
    return os.fdopen(descriptor, "rb")


def _write_atomically(target: Path, data: bytes, mode: int) -> None:
    """Write through a temporary file beside ``target`` and rename it into place."""

    descriptor, name = tempfile.mkstemp(prefix=f".{target.name}.", suffix=".partial", dir=target.parent)
    temporary = Path(name)
    try:
        with os.fdopen(descriptor, "wb") as output:
            output.write(data)
            output.flush()
            os.fsync(output.fileno())
        temporary.chmod(mode)
        replace_file(temporary, target)
    finally:
        if os.path.lexists(temporary):
            temporary.unlink()


def _real_directory(path: Path, code: str) -> Path:
    """An existing directory that is not a link, as an absolute path."""

    folder = Path(path).expanduser().absolute()
    try:
        info = folder.lstat()
    except OSError as exc:
        raise SetupError(f"folder does not exist: {folder}", code) from exc
    if is_link(info) or not stat.S_ISDIR(info.st_mode):
        raise SetupError(f"not a real folder: {folder}", code)
    return folder


# --- Scanning a models folder ----------------------------------------------


@dataclass(frozen=True)
class ModelFile:
    """A ``.gguf`` file matched to one family, with what its config entry needs."""

    relative: str
    """The file's path relative to the models folder, with ``/`` separators."""
    family: str
    display_name: str
    variant: str | None
    streaming: bool
    multiple_variants: bool
    pocket_language: str | None = None


@dataclass(frozen=True)
class SkippedFile:
    """A ``.gguf`` file left out of the config: ``unknown``, ``ambiguous``, ``link`` or ``language``."""

    relative: str
    reason: str


@dataclass(frozen=True)
class ScanResult:
    models: tuple[ModelFile, ...]
    skipped: tuple[SkippedFile, ...]
    truncated: bool = False
    """Whether the walk stopped at its entry or file limits."""

    def pocket_packages(self) -> tuple[str, ...]:
        """Folders, relative to the models folder, that hold a matched Pocket model."""

        folders = {str(PurePosixPath(model.relative).parent) for model in self.models if model.family == POCKET_FAMILY}
        return tuple(sorted(folders))


def _families() -> Mapping[str, Any]:
    # Imported here so the voice functions work on a Python too old for the domain module.
    from animama.domain.audiocpp import load_audiocpp_families

    return load_audiocpp_families()


def match_family(file_name: str, families: Mapping[str, Any]) -> tuple[list[tuple[str, str | None]], str | None]:
    """The families whose variant marker or measured file name fits ``file_name``.

    Returns ``(matches, variant label of the single match or None)`` where each
    match is ``(family, variant label)``. Several matches mean the name is ambiguous.
    """

    name = file_name.lower()
    matches: list[tuple[str, str | None]] = []
    for key, family in families.items():
        variant = family.variant(name)
        if variant is not None:
            matches.append((key, variant.label))
        elif family.measured_memory_gb(name) is not None:
            matches.append((key, None))
    return matches, (matches[0][1] if len(matches) == 1 else None)


def scan_models(models_dir: Path, families: Mapping[str, Any] | None = None) -> ScanResult:
    """Find and match the ``.gguf`` files under ``models_dir``, without following links.

    Hidden folders and Pocket ``embeddings`` folders are skipped. The walk stops
    at ``MAX_DEPTH`` levels, ``MAX_ENTRIES`` entries or ``MAX_MODEL_FILES`` files.
    """

    root = _real_directory(models_dir, "folder_invalid")
    table = _families() if families is None else families
    models: list[ModelFile] = []
    skipped: list[SkippedFile] = []
    seen = 0
    truncated = False
    pending: list[tuple[Path, int]] = [(root, 0)]
    found: list[tuple[str, bool]] = []
    while pending and not truncated:
        folder, depth = pending.pop()
        try:
            entries = sorted(os.scandir(folder), key=lambda entry: entry.name)
        except OSError as exc:
            if folder == root:
                raise SetupError(f"cannot read {root}: {exc.strerror or exc}", "folder_invalid") from exc
            # An unreadable subfolder is left out, like a hidden one.
            continue
        for entry in entries:
            seen += 1
            if seen > MAX_ENTRIES:
                truncated = True
                break
            if entry.name.startswith("."):
                continue
            try:
                link = entry.is_symlink() or is_link(entry.stat(follow_symlinks=False))
            except OSError:
                continue
            relative = PurePosixPath(*Path(entry.path).relative_to(root).parts).as_posix()
            if entry.name.lower().endswith(".gguf"):
                if len(found) >= MAX_MODEL_FILES:
                    truncated = True
                    break
                found.append((relative, link or not entry.is_file(follow_symlinks=False)))
            elif not link and entry.is_dir(follow_symlinks=False):
                if entry.name != "embeddings" and depth + 1 < MAX_DEPTH:
                    pending.append((Path(entry.path), depth + 1))
    for relative, refused in sorted(found):
        if refused:
            skipped.append(SkippedFile(relative, "link"))
            continue
        name = PurePosixPath(relative).name
        matches, variant = match_family(name, table)
        if not matches:
            skipped.append(SkippedFile(relative, "unknown"))
            continue
        if len(matches) > 1:
            skipped.append(SkippedFile(relative, "ambiguous"))
            continue
        key = matches[0][0]
        family = table[key]
        language = None
        if key == POCKET_FAMILY:
            found_language = POCKET_LANGUAGE.search(name.lower())
            if found_language is None:
                skipped.append(SkippedFile(relative, "language"))
                continue
            language = found_language.group(1)
        models.append(
            ModelFile(
                relative=relative,
                family=key,
                display_name=family.display_name,
                variant=variant,
                streaming=family.streaming,
                multiple_variants=len(family.variants) > 1,
                pocket_language=language,
            )
        )
    return ScanResult(tuple(models), tuple(skipped), truncated)


# --- The config ------------------------------------------------------------


def _slug(text: str) -> str:
    return re.sub(r"-{2,}", "-", re.sub(r"[^a-z0-9.]+", "-", text.lower())).strip("-.")


def model_ids(models: Iterable[ModelFile]) -> list[str]:
    """Short, unique server model IDs in ``models`` order.

    The family name without ``_tts``, plus the variant for families with several
    (``qwen3-1.7b-customvoice``); a repeated ID gets ``-2``, ``-3`` and so on.
    """

    from animama.domain.audiocpp import is_audiocpp_model_id

    ids: list[str] = []
    for model in models:
        base = _slug(re.sub(r"_tts$", "", model.family).replace("_", "-")) or "model"
        if model.multiple_variants and model.variant:
            base = f"{base}-{_slug(model.variant)}"
        base = base[:100]
        candidate, number = base, 2
        while candidate in ids:
            candidate, number = f"{base}-{number}", number + 1
        if not is_audiocpp_model_id(candidate):
            raise SetupError(f"cannot make a model ID from {model.relative}", "model_id_invalid")
        ids.append(candidate)
    return ids


def port_is_free(port: int) -> bool:
    """Whether a server could listen on ``127.0.0.1:port`` now."""

    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe:
        try:
            probe.bind(("127.0.0.1", port))
        except OSError:
            return False
    return True


def choose_port(is_free: Any = None) -> int:
    """The first free loopback port from ``FIRST_PORT``, never one of ``AVOIDED_PORTS``."""

    check = is_free or port_is_free  # looked up per call, so tests can replace it
    for port in range(FIRST_PORT, FIRST_PORT + PORT_TRIES):
        if port not in AVOIDED_PORTS and check(port):
            return port
    raise SetupError("no free port for the server", "no_free_port")


def default_backend(platform: str = sys.platform) -> str | None:
    """``metal`` on macOS; elsewhere the owner chooses, to match the build they have."""

    return "metal" if platform == "darwin" else None


def build_config(models: Iterable[ModelFile], *, backend: str, port: int) -> dict[str, Any]:
    """The server config: loopback only, lazy loading, paths relative to the config.

    It never names ``--cors-origins``, ``--ui-management`` or another host; those
    are command-line switches the start command leaves out.
    """

    if backend not in BACKENDS:
        raise SetupError(f"unknown backend: {backend}", "backend_invalid")
    if not 1024 <= port <= 65535 or port in AVOIDED_PORTS:
        raise SetupError(f"unsuitable port: {port}", "port_invalid")
    chosen = list(models)
    entries = []
    for model, model_id in zip(chosen, model_ids(chosen), strict=True):
        entry: dict[str, Any] = {
            "id": model_id,
            "family": model.family,
            "task": "tts",
            "mode": "streaming" if model.streaming else "offline",
            "path": model.relative,
        }
        if model.pocket_language:
            entry["load_options"] = {"language": model.pocket_language}
        entries.append(entry)
    return {
        "host": "127.0.0.1",
        "port": port,
        "backend": backend,
        "lazy_load": True,
        "max_loaded_models": 2,
        "models": entries,
    }


def config_state(models_dir: Path) -> str:
    """``absent``, ``present`` (an ordinary file) or ``refused`` (a link or something else)."""

    target = _real_directory(models_dir, "folder_invalid") / CONFIG_NAME
    try:
        info = target.lstat()
    except FileNotFoundError:
        return "absent"
    except OSError as exc:
        raise SetupError(f"cannot read {target}: {exc.strerror or exc}", "folder_invalid") from exc
    return "present" if stat.S_ISREG(info.st_mode) and not is_link(info) else "refused"


def config_matches(models_dir: Path, models: Iterable[ModelFile]) -> bool:
    """Whether an existing ``animama-tts.json`` names exactly these model files.

    The desktop app starts the server with an existing config that matches, and
    asks before replacing one that does not (D23). An unreadable or malformed
    config does not match.
    """

    target = _real_directory(models_dir, "folder_invalid") / CONFIG_NAME
    try:
        with open_regular(target, single_link=False) as stream:
            raw = stream.read(1024 * 1024 + 1)
        document = json.loads(raw) if len(raw) <= 1024 * 1024 else None
    except (SetupError, OSError, ValueError):
        return False
    entries = document.get("models") if isinstance(document, dict) else None
    if not isinstance(entries, list):
        return False
    paths = {entry.get("path") for entry in entries if isinstance(entry, dict)}
    return paths == {model.relative for model in models}


# Config keys that open the server beyond speech: its WebUI, model management
# (loads models by host path, installs packages), CORS and extra listeners. The
# command line cannot turn all of them off, so Animama never starts a config
# that sets them (D23).
UNSAFE_CONFIG_KEYS = ("ui", "ui_management", "cors_origins", "frontend_listener", "models_root")


def config_safe(models_dir: Path) -> bool:
    """Whether an existing ``animama-tts.json`` leaves every unsafe key unset or empty.

    No config is safe; an unreadable or malformed one is not.
    """

    target = _real_directory(models_dir, "folder_invalid") / CONFIG_NAME
    if not os.path.lexists(target):
        return True
    try:
        with open_regular(target, single_link=False) as stream:
            raw = stream.read(1024 * 1024 + 1)
        document = json.loads(raw) if len(raw) <= 1024 * 1024 else None
    except (SetupError, OSError, ValueError):
        return False
    return isinstance(document, dict) and not any(document.get(key) for key in UNSAFE_CONFIG_KEYS)


def write_config(models_dir: Path, config: Mapping[str, Any], *, replace: bool) -> tuple[str, Path]:
    """Write ``animama-tts.json`` into ``models_dir``.

    Returns ``("written" | "replaced" | "exists", path)``; an existing file is
    kept unless ``replace`` is set, and a link or non-file there is refused.
    """

    folder = _real_directory(models_dir, "folder_invalid")
    target = folder / CONFIG_NAME
    state = config_state(folder)
    if state == "refused":
        raise SetupError(f"{target} is not an ordinary file", "config_refused")
    if state == "present" and not replace:
        return "exists", target
    data = (json.dumps(config, indent=2) + "\n").encode()
    try:
        _write_atomically(target, data, CONFIG_FILE_MODE)
    except OSError as exc:
        raise SetupError(f"cannot write {target}: {exc.strerror or exc}", "config_write_failed") from exc
    return ("replaced" if state == "present" else "written"), target


# --- Pocket voices ---------------------------------------------------------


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
        raise SetupError(
            f"voice IDs must be lowercase ASCII letters, digits or underscores: {value!r}", "voice_id_invalid"
        )
    return value


def pinned(entry: Mapping[str, Any], label: str, *, size_key: str = "size") -> tuple[int, str]:
    """The pinned size and SHA-256 of a manifest or catalog entry."""

    size, sha256 = entry.get(size_key), entry.get("sha256")
    if type(size) is not int or not 0 < size < 2**31:
        raise SetupError(f"{label} has an invalid size", "pins_invalid")
    if not isinstance(sha256, str) or not SHA256.fullmatch(sha256):
        raise SetupError(f"{label} has an invalid SHA-256", "pins_invalid")
    return size, sha256


def unique_keys(pairs: list[tuple[str, object]]) -> dict[str, object]:
    """Reject ambiguous JSON objects instead of silently keeping the last key."""

    result: dict[str, object] = {}
    for key, value in pairs:
        if key in result:
            raise ValueError(f"duplicate key: {key}")
        result[key] = value
    return result


def parse_catalog(raw: bytes) -> dict[str, Any]:
    """Validate a model-asset catalog document (at most 4 MiB, no duplicate keys)."""

    if len(raw) > 4 * 1024 * 1024:
        raise SetupError("model-asset catalog exceeds 4 MiB", "catalog_invalid")
    try:
        document = json.loads(raw, object_pairs_hook=unique_keys)
    except ValueError as exc:
        raise SetupError(f"invalid model-asset catalog: {exc}", "catalog_invalid") from exc
    if not isinstance(document, dict) or document.get("schema") != CATALOG_SCHEMA:
        raise SetupError(f"model-asset catalog schema must be {CATALOG_SCHEMA}", "catalog_invalid")
    if not isinstance(document.get("assets"), list):
        raise SetupError("model-asset catalog must list its assets", "catalog_invalid")
    return document


def packaged_catalog() -> dict[str, Any]:
    """The model-asset catalog this backend ships."""

    from importlib.resources import files

    return parse_catalog(files("animama.resources").joinpath("model-assets.v1.json").read_bytes())


def downloaded_voices(catalog: Mapping[str, Any], data_dir: Path | None, missing_data: str = "") -> list[Voice]:
    """The catalog's downloadable voices, located in the app's model-asset store.

    Each is a single-file asset, so its installed version name is its file's
    SHA-256 and the version path is the file itself:
    ``<data dir>/internal/model-assets/pocket-voice-<id>/<sha256>``.
    """

    voices = []
    for entry in catalog["assets"]:
        asset_id = entry.get("id") if isinstance(entry, dict) else None
        if not isinstance(asset_id, str) or not asset_id.startswith(DOWNLOADED_VOICE_PREFIX):
            continue
        if "manifest_sha256" in entry or "files" in entry:
            raise SetupError(f"{asset_id} must be a single-file asset", "catalog_invalid")
        size, sha256 = pinned(entry, asset_id)
        source = None if data_dir is None else data_dir / "internal" / "model-assets" / asset_id / sha256
        reason = missing_data
        if source is not None and not os.path.lexists(source):
            source, reason = None, "not downloaded in Animama"
        voice = voice_id(asset_id.removeprefix(DOWNLOADED_VOICE_PREFIX))
        voices.append(Voice(voice, "downloaded", size, sha256, source, reason))
    return voices


def runtime_core_voices(runtime_root: Path) -> list[Voice]:
    """The core voices a desktop runtime ships, pinned by its verified runtime manifest."""

    root = _real_directory(runtime_root, "runtime_invalid")
    with open_regular(root / "manifest.json") as stream:
        raw = stream.read(64 * 1024 * 1024 + 1)
    try:
        manifest = json.loads(raw, object_pairs_hook=unique_keys)
    except ValueError as exc:
        raise SetupError("invalid runtime manifest", "runtime_invalid") from exc
    if not isinstance(manifest, dict) or manifest.get("schema") != RUNTIME_SCHEMA:
        raise SetupError("unsupported runtime manifest", "runtime_invalid")
    voices = []
    for entry in manifest.get("files") or []:
        path = entry.get("path") if isinstance(entry, dict) else None
        if not isinstance(path, str) or not path.startswith(RUNTIME_CORE_VOICES) or not path.endswith(VOICE_SUFFIX):
            continue
        name = path.removeprefix(RUNTIME_CORE_VOICES)
        if "/" in name:
            continue
        size, sha256 = pinned(entry, path, size_key="size_bytes")
        candidate = root / path
        present = os.path.lexists(candidate)
        source = candidate if present else None
        reason = "" if present else "missing from this app"
        voices.append(Voice(voice_id(name.removesuffix(VOICE_SUFFIX)), "core", size, sha256, source, reason))
    return voices


def known_voices(core: list[Voice], downloaded: list[Voice]) -> list[Voice]:
    """Core voices, then downloaded ones; an ID in both is a broken input."""

    voices = core + downloaded
    ids = [voice.id for voice in voices]
    if len(set(ids)) != len(ids):
        raise SetupError("a voice ID appears among both core and downloaded voices", "pins_invalid")
    return voices


def package_embeddings(package_dir: Path) -> Path:
    """Check a Pocket package folder and return its ``embeddings`` path, which may not exist yet."""

    package = Path(package_dir).expanduser().absolute()
    try:
        info = package.lstat()
    except FileNotFoundError:
        raise SetupError(f"Pocket package directory does not exist: {package}", "package_invalid") from None
    if is_link(info):
        raise SetupError(
            f"Pocket package directory must be a real directory, not a symlink: {package}", "package_invalid"
        )
    if not stat.S_ISDIR(info.st_mode):
        hint = "; pass the folder that holds it" if package.suffix.lower() == ".gguf" else ""
        raise SetupError(f"Pocket package directory is not a directory: {package}{hint}", "package_invalid")
    if not any(
        child.suffix.lower() == ".gguf" and "pocket" in child.name.lower() and child.is_file()
        for child in package.iterdir()
    ):
        raise SetupError(
            f"no Pocket model in {package}: expected a .gguf file whose name contains 'pocket'", "package_invalid"
        )
    embeddings = package / "embeddings"
    try:
        info = embeddings.lstat()
    except FileNotFoundError:
        return embeddings
    if is_link(info) or not stat.S_ISDIR(info.st_mode):
        raise SetupError(f"{embeddings} must be a real directory, not a symlink or file", "embeddings_refused")
    return embeddings


def _sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with open_regular(path, single_link=False) as stream:
        while chunk := stream.read(CHUNK_SIZE):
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
    if is_link(info):
        return REFUSED, f"{target.name} is a symlink; replace it with a real file or remove it"
    if not stat.S_ISREG(info.st_mode):
        return REFUSED, f"{target.name} is not a regular file"
    if info.st_size != voice.size:
        return DIFFERENT, ""
    try:
        return (PRESENT if _sha256(target) == voice.sha256 else DIFFERENT), ""
    except (SetupError, OSError):
        return REFUSED, f"cannot read {target.name} as an ordinary file"


def copy_verified(voice: Voice, target: Path, *, replace: bool) -> None:
    """Copy a voice through a temporary file beside ``target``, renaming it into place only once verified."""

    if voice.source is None:
        raise ValueError(f"{voice.id} has no source")
    descriptor, name = tempfile.mkstemp(prefix=f".{voice.id}.", suffix=".partial", dir=target.parent)
    temporary = Path(name)
    try:
        with os.fdopen(descriptor, "wb") as output, open_regular(voice.source) as stream:
            digest = hashlib.sha256()
            size = 0
            while chunk := stream.read(min(CHUNK_SIZE, voice.size - size + 1)):
                size += len(chunk)
                if size > voice.size:
                    raise VerificationError(f"oversized voice file: {voice.source}")
                digest.update(chunk)
                output.write(chunk)
            if size != voice.size or digest.hexdigest() != voice.sha256:
                raise VerificationError(f"size or SHA-256 mismatch: {voice.source}")
            output.flush()
            os.fsync(output.fileno())
        temporary.chmod(VOICE_FILE_MODE)
        if not replace and os.path.lexists(target):
            raise VerificationError(f"{target.name} appeared while installing; run the command again")
        replace_file(temporary, target)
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
        except SetupError as exc:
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


def outcome_ids(outcomes: Iterable[Outcome]) -> dict[str, list[str]]:
    """Voice IDs by status, in report order, without reasons (which can hold paths)."""

    grouped: dict[str, list[str]] = {status: [] for status in STATUS_ORDER}
    for outcome in outcomes:
        grouped[outcome.status].append(outcome.voice.id)
    return {status: ids for status, ids in grouped.items() if ids}


@dataclass(frozen=True)
class VoiceSources:
    """Where this computer's Animama keeps its Pocket voices, for the desktop command."""

    runtime_root: Path
    data_dir: Path | None
    catalog: Mapping[str, Any] = field(default_factory=dict)

    def voices(self) -> list[Voice]:
        catalog = self.catalog or packaged_catalog()
        data = self.data_dir if self.data_dir is not None and self.data_dir.is_dir() else None
        missing = "" if data is not None else "no Animama data folder"
        return known_voices(runtime_core_voices(self.runtime_root), downloaded_voices(catalog, data, missing))


# --- Reports for the desktop command -----------------------------------------
#
# Each returns a JSON-ready document for ``animama-runtime audiocpp-setup``. File
# names are relative to the models folder; the only absolute path is the
# config's, which the owner copies in the start command. Reasons that can hold
# paths never leave this process: failures carry codes.

SCHEMA_VERSION = 1


def _pocket_voices(root: Path, packages: tuple[str, ...], sources: VoiceSources, *, replace: bool | None) -> list[Any]:
    """Each Pocket package's voices by status; ``replace=None`` only checks.

    The voice sources are read only when there is a package, so a folder
    without Pocket never depends on them.
    """

    if not packages:
        return []
    try:
        voices = sources.voices()
    except SetupError as exc:
        return [{"folder": folder, "error": exc.code} for folder in packages]
    report: list[Any] = []
    for folder in packages:
        try:
            embeddings = package_embeddings(root / folder)
            outcomes = check(voices, embeddings) if replace is None else install(voices, embeddings, replace=replace)
        except SetupError as exc:
            report.append({"folder": folder, "error": exc.code})
            continue
        except OSError:
            report.append({"folder": folder, "error": "embeddings_write_failed"})
            continue
        report.append({"folder": folder, "voices": outcome_ids(outcomes)})
    return report


def scan_report(models_dir: Path, sources: VoiceSources | None = None) -> dict[str, Any]:
    """What a config would hold, whether one exists, and each Pocket package's voices."""

    root = _real_directory(models_dir, "folder_invalid")
    result = scan_models(root)
    ids = model_ids(result.models)
    packages = result.pocket_packages()
    return {
        "schema_version": SCHEMA_VERSION,
        "config": config_state(root),
        "config_matches": config_matches(root, result.models),
        "config_safe": config_safe(root),
        "default_backend": default_backend(),
        "models": [
            {
                "id": model_id,
                "file": model.relative,
                "family": model.family,
                "name": model.display_name,
                "variant": model.variant,
                "streaming": model.streaming,
            }
            for model, model_id in zip(result.models, ids, strict=True)
        ],
        "skipped": [{"file": item.relative, "reason": item.reason} for item in result.skipped],
        "truncated": result.truncated,
        "pocket_packages": _pocket_voices(root, packages, sources, replace=None) if sources is not None else [],
    }


def write_report(models_dir: Path, *, backend: str, replace: bool) -> dict[str, Any]:
    """Write the config, keeping an existing one unless ``replace``; report its path and port."""

    root = _real_directory(models_dir, "folder_invalid")
    result = scan_models(root)
    if not result.models:
        raise SetupError("no models Animama recognizes in this folder", "no_models")
    if config_state(root) == "present" and not replace:
        return {"schema_version": SCHEMA_VERSION, "status": "exists"}
    port = choose_port()
    config = build_config(result.models, backend=backend, port=port)
    status, path = write_config(root, config, replace=replace)
    return {
        "schema_version": SCHEMA_VERSION,
        "status": status,
        "config_path": str(path),
        "port": port,
        "models": [entry["id"] for entry in config["models"]],
    }


def voices_report(models_dir: Path, sources: VoiceSources, *, replace: bool) -> dict[str, Any]:
    """Install Animama's Pocket voices beside each Pocket model; different files only with ``replace``."""

    root = _real_directory(models_dir, "folder_invalid")
    packages = scan_models(root).pocket_packages()
    if not packages:
        raise SetupError("no Pocket model in this folder", "no_pocket_model")
    return {
        "schema_version": SCHEMA_VERSION,
        "pocket_packages": _pocket_voices(root, packages, sources, replace=replace),
    }


__all__ = [
    "BACKENDS",
    "CONFIG_NAME",
    "ModelFile",
    "Outcome",
    "ScanResult",
    "SetupError",
    "SkippedFile",
    "VerificationError",
    "Voice",
    "VoiceSources",
    "build_config",
    "check",
    "choose_port",
    "config_matches",
    "config_safe",
    "config_state",
    "copy_verified",
    "default_backend",
    "downloaded_voices",
    "inspect_target",
    "install",
    "known_voices",
    "match_family",
    "model_ids",
    "open_regular",
    "outcome_ids",
    "package_embeddings",
    "parse_catalog",
    "runtime_core_voices",
    "scan_models",
    "scan_report",
    "voice_id",
    "voices_report",
    "write_config",
    "write_report",
]
