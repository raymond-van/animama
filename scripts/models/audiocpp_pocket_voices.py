#!/usr/bin/env python3
"""Install Animama's Pocket TTS voices into the owner's audio.cpp Pocket package (spec #962).

Animama asks the owner's audio.cpp server for a built-in Pocket voice by name,
and the server reads a voice named ``eve`` from
``<package dir>/embeddings/eve.safetensors``. A voice missing there fails that
reply's server speech and the browser speaks it instead. This command copies
Animama's own voice-state files there, which give the same voices as the in-app
Pocket. The server cannot list installed voices when its model path is a GGUF
file, so ``check`` is how to see what is installed. The desktop app does the
same from App Settings → Voice → audio.cpp → Copy Pocket voices; both use the copy,
check and install in ``animama.runtime.audiocpp_setup``.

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
import os
import sys
from pathlib import Path
from typing import Any

# Script execution supplies this directory on sys.path; test loaders may not.
if str(Path(__file__).resolve().parent) not in sys.path:
    sys.path.insert(0, str(Path(__file__).resolve().parent))
import browser_speech  # noqa: E402
import parakeet as store  # noqa: E402

REPOSITORY = Path(__file__).resolve().parents[2]
# The copy, check and install rules live in the backend package, which the
# desktop app runs too (plan P24); it needs only the standard library.
if str(REPOSITORY / "src" / "backend") not in sys.path:
    sys.path.append(str(REPOSITORY / "src" / "backend"))
from animama.runtime.audiocpp_setup import (  # noqa: E402
    DIFFERENT,
    FAILED,
    INSTALLED,
    MISSING,
    PRESENT,
    REFUSED,
    REPLACED,
    STATUS_ORDER,
    UNAVAILABLE,
    VOICE_SUFFIX,
    Outcome,
    SetupError,
    Voice,
    check,
    downloaded_voices,
    install,
    known_voices as unique_voices,  # noqa: E402
    package_embeddings,
    parse_catalog,
    pinned,
    voice_id,
)

DEFAULT_CATALOG = REPOSITORY / "src" / "backend" / "animama" / "resources" / "model-assets.v1.json"
ACQUIRE_HINT = "browser speech set not acquired; run python3 scripts/models/browser_speech.py acquire"
VERIFY_HINT = "missing from the browser speech set; run python3 scripts/models/browser_speech.py verify"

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
        size, sha256 = pinned(entry, name)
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
    return parse_catalog(raw)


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
    return unique_voices(core, downloaded_voices(load_catalog(catalog), directory, missing_data))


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
