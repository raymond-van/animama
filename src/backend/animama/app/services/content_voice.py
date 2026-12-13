"""Admission rules for durable voice clones in the existing Voice library.

Two clone codecs exist. A Pocket clone (``pocket-tts-catalog-v1``) is one
neutral encoded catalog, optionally with its authoring recording
(``source_sample``) and the WAV reference an audio.cpp server clones from
(``engine_reference``). An audio.cpp clone (``audiocpp-reference-v1``, spec #962
P12) is that WAV reference with an optional typed transcript
(``reference_transcript``; models such as Qwen3-TTS need one) and an optional
source sample; it is never packaged. Recordings and references
stay on this installation: package export strips them.
"""

from __future__ import annotations

import asyncio
import io
import wave
from collections.abc import Mapping
from dataclasses import dataclass, field
from pathlib import Path, PurePosixPath

from animama.app.ports.content_store import ContentStore
from animama.domain.content_catalog import CatalogContentEntry, CatalogContentFile, ContentDiagnostic
from animama.domain.content_documents import ContentDocumentError, VoiceDocumentV1

from .content_audio import validate_audio_stream
from .content_file_validation import ContentFileInvalidError
from .pocket_voice_catalog import MAX_POCKET_VOICE_CATALOG_BYTES, validate_pocket_voice_catalog_bytes

POCKET_CLONE_CODEC = "pocket-tts-catalog-v1"
AUDIOCPP_CLONE_CODEC = "audiocpp-reference-v1"
MAX_POCKET_SOURCE_BYTES = 25 * 1024 * 1024
POCKET_SOURCE_EXTENSIONS = frozenset({".wav", ".mp3", ".ogg"})
MAX_ENGINE_REFERENCE_BYTES = 5 * 1024 * 1024
"""audio.cpp's own limit for an inline reference."""
MAX_ENGINE_REFERENCE_SECONDS = 15.05
"""The browser trims references to 15 s; a little slack covers frame rounding."""
MAX_REFERENCE_TRANSCRIPT_BYTES = 8 * 1024
LOCAL_ONLY_VOICE_ROLES = frozenset({"source_sample", "engine_reference"})
"""Voice files that stay on this installation: package export leaves them out."""

_POCKET_ROLES = frozenset({"pocket_voice_catalog"})
_AUDIOCPP_ROLES = frozenset({"engine_reference"})
_AUDIOCPP_OPTIONAL_ROLES = frozenset({"reference_transcript", "source_sample"})


def validate_clone_document(document: VoiceDocumentV1) -> None:
    """Validate a voice clone of either codec; other voice content is admitted as before."""

    validate_pocket_clone_document(document)
    validate_audiocpp_clone_document(document)


def _roles(document: VoiceDocumentV1, *, required: frozenset[str], optional: frozenset[str]) -> dict[str, str] | None:
    roles = {file.role: file.path for file in document.files}
    if len(document.files) != len(roles) or not required <= set(roles) <= required | optional:
        return None
    return roles


def _suffix(path: str) -> str:
    return PurePosixPath(path).suffix.lower()


def validate_pocket_clone_document(document: VoiceDocumentV1) -> None:
    """Accept one neutral catalog, optionally retaining a local authoring sample and engine reference."""

    if document.codec != POCKET_CLONE_CODEC:
        return
    roles = _roles(document, required=_POCKET_ROLES, optional=LOCAL_ONLY_VOICE_ROLES)
    if roles is None:
        raise ContentDocumentError(
            "pocket_clone_files_invalid",
            "A Pocket clone requires one catalog, with an optional source sample and engine reference",
        )
    if "engine_reference" in roles and _suffix(roles["engine_reference"]) != ".wav":
        raise ContentDocumentError("pocket_clone_reference_invalid", "An engine reference must be a WAV file")
    if (
        "source_sample" in roles
        and PurePosixPath(roles["source_sample"]).suffix.lower() not in POCKET_SOURCE_EXTENSIONS
    ):
        raise ContentDocumentError("pocket_clone_source_invalid", "Pocket clone samples must be WAV, MP3, or Ogg")
    if PurePosixPath(roles["pocket_voice_catalog"]).suffix.lower() != ".bin":
        raise ContentDocumentError("pocket_clone_catalog_invalid", "Pocket clone catalogs must be .bin files")
    if document.voices != ("neutral",):
        raise ContentDocumentError("pocket_clone_voices_invalid", "A Pocket clone must contain one neutral voice")


def validate_audiocpp_clone_document(document: VoiceDocumentV1) -> None:
    """Accept one WAV reference, optionally with its transcript and the authoring sample."""

    if document.codec != AUDIOCPP_CLONE_CODEC:
        return
    roles = _roles(document, required=_AUDIOCPP_ROLES, optional=_AUDIOCPP_OPTIONAL_ROLES)
    if roles is None:
        raise ContentDocumentError(
            "audiocpp_clone_files_invalid",
            "An audio.cpp clone requires one engine reference, with an optional transcript and source sample",
        )
    if _suffix(roles["engine_reference"]) != ".wav":
        raise ContentDocumentError("audiocpp_clone_reference_invalid", "An engine reference must be a WAV file")
    if "reference_transcript" in roles and _suffix(roles["reference_transcript"]) != ".txt":
        raise ContentDocumentError("audiocpp_clone_transcript_invalid", "A transcript must be a .txt file")
    if "source_sample" in roles and _suffix(roles["source_sample"]) not in POCKET_SOURCE_EXTENSIONS:
        raise ContentDocumentError("audiocpp_clone_source_invalid", "Clone samples must be WAV, MP3, or Ogg")
    if document.voices != ("neutral",):
        raise ContentDocumentError("audiocpp_clone_voices_invalid", "An audio.cpp clone must contain one neutral voice")


def validate_clone_files(document: VoiceDocumentV1, files: Mapping[str, Path]) -> tuple[ContentDiagnostic, ...]:
    """Validate a clone's exact companion membership and bounded bytes on Save and scan."""

    return validate_pocket_clone_files(document, files) + validate_audiocpp_clone_files(document, files)


def validate_engine_reference(content: bytes) -> None:
    """A mono 16-bit PCM WAV of at most 15 s and 5 MiB; raise ``ValueError`` otherwise."""

    if not 0 < len(content) <= MAX_ENGINE_REFERENCE_BYTES:
        raise ValueError("An engine reference must be nonempty and at most 5 MiB")
    try:
        with wave.open(io.BytesIO(content)) as audio:
            channels, width, rate = audio.getnchannels(), audio.getsampwidth(), audio.getframerate()
            frames, compression = audio.getnframes(), audio.getcomptype()
    except (wave.Error, EOFError) as exc:
        raise ValueError("An engine reference must be a WAV file") from exc
    if channels != 1 or width != 2 or compression != "NONE" or not 8_000 <= rate <= 48_000:
        raise ValueError("An engine reference must be mono 16-bit PCM at 8 to 48 kHz")
    if not 0 < frames <= rate * MAX_ENGINE_REFERENCE_SECONDS:
        raise ValueError("An engine reference must be at most 15 seconds long")


def validate_reference_transcript(content: bytes) -> str:
    """The transcript's text: UTF-8 and at most 8 KiB; raise ``ValueError`` otherwise."""

    if len(content) > MAX_REFERENCE_TRANSCRIPT_BYTES:
        raise ValueError("A transcript must be at most 8 KiB")
    try:
        return content.decode("utf-8").strip()
    except UnicodeDecodeError as exc:
        raise ValueError("A transcript must be UTF-8 text") from exc


def validate_audiocpp_clone_files(
    document: VoiceDocumentV1, files: Mapping[str, Path]
) -> tuple[ContentDiagnostic, ...]:
    """Validate an audio.cpp clone's files: the reference, its transcript and any source sample."""

    if document.codec != AUDIOCPP_CLONE_CODEC:
        return ()
    expected = {file.path: file.role for file in document.files}
    if set(files) != set(expected):
        return (ContentDiagnostic("audiocpp_clone_files_invalid", "Clone files must match the descriptor"),)
    diagnostics: list[ContentDiagnostic] = []
    for name, role in expected.items():
        try:
            diagnostics.extend(_validate_local_voice_file(name, role, files[name]))
        except OSError:
            diagnostics.append(ContentDiagnostic("audiocpp_clone_file_invalid", "Clone file could not be read", name))
    return tuple(diagnostics)


def _validate_local_voice_file(name: str, role: str, path: Path) -> tuple[ContentDiagnostic, ...]:
    """Check one source sample, engine reference or transcript; raises ``OSError`` when unreadable."""

    size = path.stat().st_size
    if role == "source_sample":
        if not 0 < size <= MAX_POCKET_SOURCE_BYTES:
            return (ContentDiagnostic("voice_clone_file_size", "Clone samples must be at most 25 MiB", name),)
        try:
            with path.open("rb") as stream:
                validate_audio_stream(extension=PurePosixPath(name).suffix, content=stream, size_bytes=size)
        except ContentFileInvalidError as exc:
            return (ContentDiagnostic(exc.reason, "Clone sample failed audio validation", name),)
        return ()
    limit = MAX_ENGINE_REFERENCE_BYTES if role == "engine_reference" else MAX_REFERENCE_TRANSCRIPT_BYTES
    if not 0 < size <= limit:
        return (ContentDiagnostic("voice_clone_file_size", "Clone file is empty or too large", name),)
    with path.open("rb") as stream:
        content = stream.read(limit + 1)
    try:
        if role == "engine_reference":
            validate_engine_reference(content)
        elif not validate_reference_transcript(content):
            raise ValueError("A transcript must not be empty")
    except ValueError as exc:
        return (ContentDiagnostic("voice_clone_file_invalid", str(exc), name),)
    return ()


@dataclass(frozen=True, slots=True)
class AudiocppClone:
    """An audio.cpp clone's reference recording and its transcript, if it has one, read for one reply."""

    reference_wav: bytes = field(repr=False)
    transcript: str | None


class AudiocppCloneError(ValueError):
    """The Voice content is not a usable audio.cpp clone."""


def _read_verified(store: ContentStore, file: CatalogContentFile, limit: int) -> bytes:
    """At most ``limit + 1`` bytes of a registered file, verified against its recorded size and hash."""

    opened = store.open_verified_file(
        source=file.source,
        source_mount_id=file.source_mount_id,
        relative_path=file.relative_path,
        expected_size_bytes=file.size_bytes,
        expected_sha256=file.sha256,
        media_type=file.media_type,
    )
    try:
        return opened.handle.read(limit + 1)
    finally:
        opened.handle.close()


async def read_audiocpp_clone(
    store: ContentStore, item: CatalogContentEntry, document: VoiceDocumentV1
) -> AudiocppClone:
    """Read and check an equipped audio.cpp clone's reference and any transcript, bounded, off the event loop."""

    if document.codec != AUDIOCPP_CLONE_CODEC:
        raise AudiocppCloneError("The Voice content is not an audio.cpp clone")
    by_role = {file.role: file for file in item.files}
    reference, transcript = by_role.get("engine_reference"), by_role.get("reference_transcript")
    if reference is None:
        raise AudiocppCloneError("The audio.cpp clone lacks its reference")
    try:
        reference_wav = await asyncio.to_thread(_read_verified, store, reference, MAX_ENGINE_REFERENCE_BYTES)
        validate_engine_reference(reference_wav)
        text = (
            validate_reference_transcript(
                await asyncio.to_thread(_read_verified, store, transcript, MAX_REFERENCE_TRANSCRIPT_BYTES)
            )
            if transcript is not None
            else ""
        )
    except Exception as exc:  # Unreadable, changed or invalid bytes all leave the clone unusable.
        raise AudiocppCloneError("The audio.cpp clone could not be read") from exc
    return AudiocppClone(reference_wav=reference_wav, transcript=text or None)


async def read_pocket_clone_reference(
    store: ContentStore, item: CatalogContentEntry, document: VoiceDocumentV1
) -> bytes:
    """An equipped Pocket clone's ``engine_reference`` WAV, which the owner's server clones from (#962 P12).

    A clone saved before references existed has none, so the browser engine speaks it.
    """

    if document.codec != POCKET_CLONE_CODEC:
        raise AudiocppCloneError("The Voice content is not a Pocket clone")
    reference = next((file for file in item.files if file.role == "engine_reference"), None)
    if reference is None:
        raise AudiocppCloneError("The Pocket clone has no reference for the server")
    try:
        reference_wav = await asyncio.to_thread(_read_verified, store, reference, MAX_ENGINE_REFERENCE_BYTES)
        validate_engine_reference(reference_wav)
    except Exception as exc:  # Unreadable, changed or invalid bytes all leave the reference unusable.
        raise AudiocppCloneError("The Pocket clone's reference could not be read") from exc
    return reference_wav


def validate_pocket_clone_files(
    document: VoiceDocumentV1,
    files: Mapping[str, Path],
) -> tuple[ContentDiagnostic, ...]:
    """Validate exact companion membership and bounded bytes on Save and scan."""

    if document.codec != POCKET_CLONE_CODEC:
        return ()
    expected = {file.path: file.role for file in document.files}
    if set(files) != set(expected):
        return (ContentDiagnostic("pocket_clone_files_invalid", "Pocket clone files must match the descriptor"),)
    diagnostics: list[ContentDiagnostic] = []
    for name, role in expected.items():
        path = files[name]
        if role == "engine_reference":
            try:
                diagnostics.extend(_validate_local_voice_file(name, role, path))
            except OSError:
                diagnostics.append(
                    ContentDiagnostic("pocket_clone_file_invalid", "Pocket clone file could not be read", name)
                )
            continue
        try:
            size = path.stat().st_size
            limit = MAX_POCKET_SOURCE_BYTES if role == "source_sample" else MAX_POCKET_VOICE_CATALOG_BYTES
            if not 0 < size <= limit:
                diagnostics.append(
                    ContentDiagnostic(
                        "pocket_clone_file_size", "Pocket clone files must be nonempty and at most 25 MiB", name
                    )
                )
                continue
            with path.open("rb") as stream:
                if role == "source_sample":
                    validate_audio_stream(extension=PurePosixPath(name).suffix, content=stream, size_bytes=size)
                else:
                    voices = validate_pocket_voice_catalog_bytes(stream.read(limit + 1))
                    if set(voices) != {"neutral"}:
                        raise ValueError("A Pocket clone must contain only the neutral voice")
        except ContentFileInvalidError as exc:
            diagnostics.append(ContentDiagnostic(exc.reason, "Pocket clone sample failed audio validation", name))
        except OSError:
            diagnostics.append(
                ContentDiagnostic("pocket_clone_file_invalid", "Pocket clone file could not be read", name)
            )
        except ValueError as exc:
            diagnostics.append(ContentDiagnostic("pocket_clone_file_invalid", str(exc), name))
    return tuple(diagnostics)
