"""audio.cpp clones in the Voice library: admission, reading for speech and package export (spec #962 P12)."""

from __future__ import annotations

import io
import json
import wave
from collections.abc import Mapping
from contextlib import asynccontextmanager
from pathlib import Path
from zipfile import ZipFile

import pytest
from fastapi import FastAPI
from sqlalchemy import update

from animama.adapters.content_store import FilesystemContentStore
from animama.adapters.repositories.sqlalchemy.content_catalog_repo import SQLAlchemyContentCatalog
from animama.app.services.content_catalog_service import ContentCatalogService
from animama.app.services.content_kind_registry import handler_for_kind
from animama.app.services.content_voice import AudiocppCloneError, read_audiocpp_clone
from animama.app.services.typed_content_service import TypedContentService
from animama.domain.content_catalog import ContentKind, ContentSource, ContentStatus, ContentValidationError
from animama.domain.content_documents import ContentDocumentError, VoiceDocumentV1
from animama.domain.request_principal import RequestPrincipal
from animama.orm.content_catalog import ORMAnimaContentBinding
from animama.orm.settings import ORMAnimaSettings
from animama.product_http.chat.setup_helpers import TurnSessions
from animama.product_http.chat.tts import anima_audiocpp_voice, anima_pocket_clone_reference
from animama.product_http.ports import ProductRefusal
from animama.server.config import Settings
from animama.server.product_ports import LocalProductPorts
from tests.test_content_package_voice_export import prepare, voice_package
from tests.test_pocket_voice_content import (
    clone_document as pocket_clone_document,
    content_store,
    source_audio,
    voice_catalog,
)

TRANSCRIPT = "Words in the clip."


def reference_wav(*, seconds: float = 1.0, channels: int = 1, rate: int = 24_000, width: int = 2) -> bytes:
    output = io.BytesIO()
    with wave.open(output, "wb") as audio:
        audio.setnchannels(channels)
        audio.setsampwidth(width)
        audio.setframerate(rate)
        audio.writeframes(b"\x00" * width * channels * int(rate * seconds))
    return output.getvalue()


def clone_document(*, source: bool = False, transcript: bool = True) -> dict[str, object]:
    files = [{"path": "reference.wav", "role": "engine_reference"}]
    if transcript:
        files.append({"path": "transcript.txt", "role": "reference_transcript"})
    if source:
        files.append({"path": "original.wav", "role": "source_sample"})
    return {
        "schema_version": 1,
        "content_type": "voice",
        "id": "local:voice:audiocpp-narrator",
        "name": "audio.cpp Narrator",
        "codec": "audiocpp-reference-v1",
        "voices": ["neutral"],
        "files": files,
    }


def save_clone(
    store: FilesystemContentStore,
    *,
    locator: str = "voices/audiocpp-narrator",
    transcript: bool = True,
    files: Mapping[str, bytes] | None = None,
) -> None:
    companions = {"reference.wav": reference_wav(), **(files or {})}
    if transcript:
        companions.setdefault("transcript.txt", TRANSCRIPT.encode())
    document = clone_document(source="original.wav" in companions, transcript=transcript)
    store.save_descriptor_entry(
        kind=ContentKind.VOICE,
        relative_locator=locator,
        descriptor=json.dumps(document).encode(),
        companion_files=companions,
        operation_id=f"save-{locator.replace('/', '-')}",
    )


def test_a_reference_with_or_without_its_transcript_makes_a_valid_clone(tmp_path: Path) -> None:
    store = content_store(tmp_path)
    save_clone(store)
    save_clone(store, locator="voices/with-source", files={"original.wav": source_audio()})
    # A transcript is needed only by models such as Qwen3-TTS, so a clone may leave it out.
    save_clone(store, locator="voices/no-transcript", transcript=False)

    scanned = store.scan(ContentSource.LOCAL)

    assert [entry.status for entry in scanned] == [ContentStatus.VALID] * 3


@pytest.mark.parametrize(
    "files",
    [
        [{"path": "transcript.txt", "role": "reference_transcript"}],
        [
            {"path": "reference.mp3", "role": "engine_reference"},
            {"path": "transcript.txt", "role": "reference_transcript"},
        ],
        [
            {"path": "reference.wav", "role": "engine_reference"},
            {"path": "transcript.md", "role": "reference_transcript"},
        ],
        [
            {"path": "reference.wav", "role": "engine_reference"},
            {"path": "transcript.txt", "role": "reference_transcript"},
            {"path": "voice.bin", "role": "pocket_voice_catalog"},
        ],
    ],
)
def test_a_clone_descriptor_requires_exactly_its_files(files: list[dict[str, str]]) -> None:
    with pytest.raises(ContentDocumentError):
        handler_for_kind(ContentKind.VOICE).parse_document(
            {**clone_document(), "files": files}, fallback_path=Path("voices/x"), descriptor_backed=True
        )


@pytest.mark.parametrize(
    "companions",
    [
        {"reference.wav": reference_wav(channels=2)},
        {"reference.wav": reference_wav(seconds=16)},
        {"reference.wav": reference_wav(width=1)},
        {"reference.wav": b"RIFF not a wav"},
        {"transcript.txt": "café".encode("latin-1")},
        {"transcript.txt": b"   "},
        {"transcript.txt": b"x" * (8 * 1024 + 1)},
    ],
)
def test_a_reference_must_be_short_mono_pcm_and_its_transcript_utf8_text(tmp_path: Path, companions) -> None:
    with pytest.raises(ContentValidationError):
        save_clone(content_store(tmp_path), files=companions)


def _save_pocket_with_reference(store: FilesystemContentStore, locator: str, reference: bytes) -> None:
    document = pocket_clone_document()
    files = [*document["files"], {"path": "reference.wav", "role": "engine_reference"}]  # type: ignore[misc]
    store.save_descriptor_entry(
        kind=ContentKind.VOICE,
        relative_locator=locator,
        descriptor=json.dumps({**document, "files": files}).encode(),
        companion_files={"original.wav": source_audio(), "voice.bin": voice_catalog(), "reference.wav": reference},
        operation_id=f"save-{locator.replace('/', '-')}",
    )


def test_a_pocket_clone_may_keep_a_valid_engine_reference(tmp_path: Path) -> None:
    store = content_store(tmp_path)

    _save_pocket_with_reference(store, "voices/kept", reference_wav())
    with pytest.raises(ContentValidationError):
        _save_pocket_with_reference(store, "voices/stereo", reference_wav(channels=2))

    assert [entry.status for entry in store.scan(ContentSource.LOCAL)] == [ContentStatus.VALID]


async def _rescan(fixture, session, locator: str):
    result = await ContentCatalogService(catalog=SQLAlchemyContentCatalog(session), store=fixture.store()).rescan(
        user_id=fixture.owner, include_included=False
    )
    return next(item for item in result.items if item.relative_locator == locator)


async def _equip(session, anima_id: str, item_id: str, preferences: Mapping[str, object]) -> None:
    await session.execute(
        update(ORMAnimaContentBinding)
        .where(ORMAnimaContentBinding.anima_id == anima_id, ORMAnimaContentBinding.slot_key == "voice")
        .values(catalog_item_id=item_id)
    )
    await session.execute(
        update(ORMAnimaSettings).where(ORMAnimaSettings.anima_id == anima_id).values(preferences=dict(preferences))
    )
    await session.commit()


def _turn_sessions(fixture, session, tmp_path: Path) -> TurnSessions:
    app = FastAPI()

    @asynccontextmanager
    async def factory():
        yield session

    app.state.session_factory = factory
    app.state.local_runtime_paths = fixture.paths
    app.state.runtime_settings = Settings(
        animama_content_root=tmp_path / "content", animama_data_root=tmp_path / "data"
    )
    return TurnSessions(LocalProductPorts(app), RequestPrincipal(id=fixture.owner))


AUDIOCPP_CLONE = {"speech": {"tts_provider": "audiocpp", "audiocpp": {"model_id": "qwen3", "voice": {"kind": "clone"}}}}


async def test_an_equipped_clone_is_read_for_speech(async_session, tmp_path) -> None:
    async with voice_package(async_session, tmp_path) as (fixture, pocket, anima_id, _, _, _):
        save_clone(fixture.store())
        clone = await _rescan(fixture, async_session, "voices/audiocpp-narrator")
        await _equip(async_session, anima_id, clone.id, AUDIOCPP_CLONE)
        sessions = _turn_sessions(fixture, async_session, tmp_path)

        voice = await anima_audiocpp_voice(sessions, anima_id)

        assert voice.model_id == "qwen3" and voice.voice_id is None
        assert voice.reference_wav == reference_wav() and voice.reference_text == TRANSCRIPT
        # A Pocket clone equipped instead cannot speak as an audio.cpp clone.
        await _equip(async_session, anima_id, pocket.id, AUDIOCPP_CLONE)
        with pytest.raises(ProductRefusal) as refused:
            await anima_audiocpp_voice(sessions, anima_id)
        assert refused.value.code == "audiocpp_voice_missing"


async def test_a_built_in_voice_or_the_models_own_needs_no_clone(async_session, tmp_path) -> None:
    async with voice_package(async_session, tmp_path) as (fixture, pocket, anima_id, _, _, _):
        sessions = _turn_sessions(fixture, async_session, tmp_path)
        choices: list[object] = []
        for audiocpp in (
            {"model_id": "kokoro", "voice": {"kind": "builtin", "id": "af_heart"}},
            {"model_id": "kokoro"},
            {"model_id": "../kokoro"},
            {"model_id": "kokoro", "voice": {"kind": "builtin", "id": "../x"}},
            # A malformed entry is refused rather than replaced by the model's own voice (R7).
            {"model_id": "kokoro", "voice": "af_heart"},
            {"model_id": "kokoro", "voice": {"kind": "preset", "id": "af_heart"}},
        ):
            await _equip(async_session, anima_id, pocket.id, {"speech": {"audiocpp": audiocpp}})
            try:
                choices.append(await anima_audiocpp_voice(sessions, anima_id))
            except ProductRefusal as refused:
                choices.append(refused.code)

        assert [getattr(choice, "voice_id", choice) for choice in choices] == [
            "af_heart",
            None,
            "audiocpp_model_not_chosen",
            "audiocpp_voice_missing",
            "audiocpp_voice_missing",
            "audiocpp_voice_missing",
        ]


async def test_an_equipped_pocket_clone_gives_the_server_its_reference(async_session, tmp_path) -> None:
    async with voice_package(async_session, tmp_path) as (fixture, pocket, anima_id, _, _, _):
        sessions = _turn_sessions(fixture, async_session, tmp_path)
        _save_pocket_with_reference(fixture.store(), "voices/kept", reference_wav())
        kept = await _rescan(fixture, async_session, "voices/kept")
        await _equip(async_session, anima_id, kept.id, {"speech": {"tts_provider": "pocket_tts"}})

        reference = await anima_pocket_clone_reference(sessions, anima_id)

        refusals = []
        # A clone saved before references existed, and an audio.cpp clone, speak only in the browser.
        save_clone(fixture.store())
        audiocpp_clone = await _rescan(fixture, async_session, "voices/audiocpp-narrator")
        for item in (pocket, audiocpp_clone):
            await _equip(async_session, anima_id, item.id, {"speech": {"tts_provider": "pocket_tts"}})
            with pytest.raises(ProductRefusal) as refused:
                await anima_pocket_clone_reference(sessions, anima_id)
            refusals.append(refused.value.code)

    assert reference == reference_wav()
    assert refusals == ["pocket_voice_not_on_server"] * 2


async def test_reading_a_clone_whose_files_changed_fails_cleanly(async_session, tmp_path) -> None:
    async with voice_package(async_session, tmp_path) as (fixture, _, _, _, _, _):
        save_clone(fixture.store())
        clone = await _rescan(fixture, async_session, "voices/audiocpp-narrator")
        document = TypedContentService.parse(clone).document
        assert isinstance(document, VoiceDocumentV1)
        (fixture.paths.local_root / "voices/audiocpp-narrator/reference.wav").write_bytes(reference_wav(seconds=2))

        with pytest.raises(AudiocppCloneError):
            await read_audiocpp_clone(fixture.store(), clone, document)


async def test_packages_leave_out_engine_references_and_audiocpp_clones(async_session, tmp_path) -> None:
    async with voice_package(async_session, tmp_path) as (fixture, _, anima_id, _, _, packages):
        document = pocket_clone_document()
        fixture.store().save_descriptor_entry(
            kind=ContentKind.VOICE,
            relative_locator="voices/with-reference",
            descriptor=json.dumps(
                {**document, "files": [*document["files"], {"path": "reference.wav", "role": "engine_reference"}]}  # type: ignore[misc]
            ).encode(),
            companion_files={
                "original.wav": source_audio(),
                "voice.bin": voice_catalog(),
                "reference.wav": reference_wav(),
            },
            operation_id="save-with-reference",
        )
        pocket = await _rescan(fixture, async_session, "voices/with-reference")
        await _equip(async_session, anima_id, pocket.id, {"speech": {"tts_provider": "pocket_tts"}})
        _, cached = await prepare(packages, fixture.owner, anima_id)
        with ZipFile(cached.path) as archive:
            names = archive.namelist()
            manifest = json.loads(archive.read("package.json"))
        assert manifest["anima"]["pocket_voice"]
        assert not any(name.endswith("reference.wav") or name.endswith("original.wav") for name in names)

        save_clone(fixture.store())
        clone = await _rescan(fixture, async_session, "voices/audiocpp-narrator")
        await _equip(async_session, anima_id, clone.id, {"speech": {"tts_provider": "pocket_tts"}})
        _, cached = await prepare(packages, fixture.owner, anima_id)
        with ZipFile(cached.path) as archive:
            manifest = json.loads(archive.read("package.json"))
        assert not manifest["anima"].get("pocket_voice")
        assert not any(entry["kind"] == "voice" for entry in manifest["entries"])


async def test_a_clone_without_a_transcript_is_read_without_one(async_session, tmp_path) -> None:
    async with voice_package(async_session, tmp_path) as (fixture, _, _, _, _, _):
        save_clone(fixture.store(), locator="voices/no-transcript", transcript=False)
        clone = await _rescan(fixture, async_session, "voices/no-transcript")
        document = TypedContentService.parse(clone).document
        assert isinstance(document, VoiceDocumentV1)

        read = await read_audiocpp_clone(fixture.store(), clone, document)

        assert read.reference_wav == reference_wav() and read.transcript is None


@pytest.mark.parametrize("damage", ["unparseable", "extra_file"])
async def test_an_equipped_clone_that_turns_invalid_is_refused(async_session, tmp_path, damage: str) -> None:
    async with voice_package(async_session, tmp_path) as (fixture, _, anima_id, _, _, _):
        save_clone(fixture.store())
        clone = await _rescan(fixture, async_session, "voices/audiocpp-narrator")
        await _equip(async_session, anima_id, clone.id, AUDIOCPP_CLONE)
        folder = fixture.paths.local_root / "voices/audiocpp-narrator"
        if damage == "unparseable":
            # A second voice makes the descriptor invalid for the codec.
            descriptor = next(folder.glob("*.json"))
            document = json.loads(descriptor.read_text())
            descriptor.write_text(json.dumps({**document, "voices": ["neutral", "happy"]}))
        else:
            # A stray file leaves the descriptor parseable but the entry invalid.
            (folder / "notes.txt").write_text("not part of the clone")
        rescanned = await _rescan(fixture, async_session, "voices/audiocpp-narrator")
        assert rescanned.status is ContentStatus.INVALID

        with pytest.raises(ProductRefusal) as refused:
            await anima_audiocpp_voice(_turn_sessions(fixture, async_session, tmp_path), anima_id)

        assert refused.value.code == "audiocpp_voice_missing"


async def test_an_equipped_clone_that_cannot_be_parsed_is_refused(async_session, tmp_path, monkeypatch) -> None:
    async with voice_package(async_session, tmp_path) as (fixture, _, anima_id, _, _, _):
        save_clone(fixture.store())
        clone = await _rescan(fixture, async_session, "voices/audiocpp-narrator")
        await _equip(async_session, anima_id, clone.id, AUDIOCPP_CLONE)

        def unparseable(item):
            raise ContentDocumentError("voice_document_invalid", "The stored projection no longer parses")

        # A valid item whose projection no longer parses is unusable, like an invalid one.
        monkeypatch.setattr(TypedContentService, "parse", staticmethod(unparseable))
        with pytest.raises(ProductRefusal) as refused:
            await anima_audiocpp_voice(_turn_sessions(fixture, async_session, tmp_path), anima_id)

        assert refused.value.code == "audiocpp_voice_missing"
