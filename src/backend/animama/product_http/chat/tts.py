"""Speech for a chat reply: an ElevenLabs realtime session, or finalized audio pushed in the stream.

ElevenLabs speaks with Eleven v4 Turbo through a realtime session the browser
opens. Finalized audio comes through the composition's optional speech ports:
Gemini's, and the owner's audio.cpp server (spec #962), each described by a
``FinalizedProvider``. The composition's ports make every provider call. This
module decides when speech starts, batches the reply's prepared speech segments
and resolves the Anima's voice from the owner's settings (an Anima the caller
does not own, including an unowned one, is not found).
"""

from __future__ import annotations

import asyncio
import base64
import re
from collections.abc import AsyncGenerator, AsyncIterator, Awaitable, Callable, Mapping
from contextlib import suppress
from dataclasses import dataclass, field
from typing import Any, ClassVar, Protocol, TypeVar, cast

from fastapi import HTTPException, status

from animama.app.chat.options import (
    DEFAULT_FINALIZED_TTS_CHUNKING,
    DirectChatFinalizedTtsChunking,
    DirectChatOptions,
    DirectChatPocketVoice,
    DirectChatTtsOptions,
)
from animama.app.contracts.elevenlabs import (
    PyElevenLabsAnimaVoiceProfileInput,
    PyElevenLabsRealtimeTtsSessionResponse,
    PyElevenLabsVoice,
)
from animama.app.contracts.gemini import (
    DEFAULT_GEMINI_TTS_MODEL_ID,
    GEMINI_TTS_MISSING_CREDENTIAL_CODE,
    GEMINI_TTS_MISSING_CREDENTIAL_MESSAGE,
    SUPPORTED_GEMINI_TTS_MODEL_IDS,
    gemini_voice_or_default,
)
from animama.app.ports.content_store import ContentStore
from animama.app.services.content_voice import AudiocppCloneError, read_audiocpp_clone, read_pocket_clone_reference
from animama.app.services.typed_content_service import TypedContentService
from animama.domain.audio_tags import ProviderSpeechText, SpeechTextPreparer, TaglessSpeechText
from animama.domain.audiocpp import is_audiocpp_model_id, is_builtin_voice_id
from animama.domain.content_catalog import CatalogContentEntry, ContentStatus
from animama.domain.content_documents import VoiceDocumentV1
from animama.domain.pocket_speech_text import PocketSpeechText
from animama.logging import get_logger
from animama.product_http.ports import (
    AudiocppSpeechPort,
    AudiocppVoiceChoice,
    FinalizedSpeech,
    FinalizedSpeechPort,
    ProductRefusal,
    ProductRepositories,
    ProductSpeech,
    VoiceResolver,
)

from .setup_helpers import TurnSessions
from .sse_events import (
    SsePreparedTtsSpeechSegment,
    SseTextState,
    format_tts_audio_event,
    format_tts_done_event,
    format_tts_error_event,
    format_tts_session_error_event,
    format_tts_session_event,
    speakable_text,
)

_log = get_logger("product_http.chat.tts")
FINALIZED_TTS_PARAGRAPH_MAX_SEGMENTS = 4
FINALIZED_TTS_PARAGRAPH_MAX_VISIBLE_CHARS = 600
FINALIZED_TTS_PARAGRAPH_LEADING_PAUSE_SEC = 0.4
FINALIZED_TTS_PCM_SAMPLE_RATE = 24000
FINALIZED_TTS_DEFAULT_OUTPUT_FORMAT = "pcm_24000"
_PCM_OUTPUT_FORMAT = re.compile(r"^pcm_([1-9][0-9]{3,5})$")

# Voices whose audio the server pushes in the reply's stream, and every voice the server speaks.
_FINALIZED_PROVIDERS = frozenset({"gemini", "audiocpp"})
_SERVER_SPOKEN_PROVIDERS = frozenset({"elevenlabs", *_FINALIZED_PROVIDERS})
# Gemini's errors name at most an HTTP status, never request text, so the browser sees these instead.
_GEMINI_REFUSAL_MESSAGES = {GEMINI_TTS_MISSING_CREDENTIAL_CODE: GEMINI_TTS_MISSING_CREDENTIAL_MESSAGE}

AUDIOCPP_MODEL_NOT_CHOSEN = "audiocpp_model_not_chosen"
"""The Anima's settings name no audio.cpp model."""
AUDIOCPP_VOICE_MISSING = "audiocpp_voice_missing"
"""The Anima's audio.cpp voice cannot be used: no usable clone is equipped, or the server lacks the voice."""
POCKET_VOICE_NOT_ON_SERVER = "pocket_voice_not_on_server"
"""The owner's server cannot speak this Pocket voice: not installed there, or a clone without a reference."""


def resolve_realtime_voice_from_preferences(preferences: dict[str, Any] | None) -> PyElevenLabsVoice:
    """The ElevenLabs voice an Anima's settings name, or 409 when they name none."""

    speech = preferences.get("speech") if isinstance(preferences, dict) else None
    elevenlabs = speech.get("elevenlabs") if isinstance(speech, dict) else None
    if not isinstance(elevenlabs, dict):
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Anima does not have an ElevenLabs voice profile",
        )

    try:
        profile = PyElevenLabsAnimaVoiceProfileInput.model_validate(elevenlabs)
    except Exception as exc:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Anima does not have a usable ElevenLabs voice profile",
        ) from exc

    primary_voice = profile.primary_voice
    if primary_voice.voice_id.strip():
        return primary_voice

    raise HTTPException(
        status_code=status.HTTP_409_CONFLICT,
        detail="Anima does not have a usable ElevenLabs voice profile",
    )


async def anima_elevenlabs_voice(
    repositories: ProductRepositories, *, user_id: str, anima_id: str
) -> PyElevenLabsVoice:
    """The owned Anima's ElevenLabs voice; any other Anima is not found."""

    if not await repositories.animas.is_owned_by_user(user_id=user_id, anima_id=anima_id):
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Anima not found")
    anima_settings = await repositories.anima_settings.get(user_id=user_id, anima_id=anima_id)
    return resolve_realtime_voice_from_preferences(anima_settings.preferences if anima_settings is not None else {})


def anima_voice_resolver(sessions: TurnSessions, anima_id: str) -> VoiceResolver:
    """Resolve the Anima's voice in a short read session when the speech port asks for it."""

    async def resolve() -> PyElevenLabsVoice:
        async with sessions.read() as session:
            return await anima_elevenlabs_voice(
                sessions.repositories(session), user_id=sessions.principal.id, anima_id=anima_id
            )

    return resolve


async def anima_gemini_voice(repositories: ProductRepositories, *, user_id: str, anima_id: str) -> str:
    """The owned Anima's Gemini prebuilt voice, or the default; any other Anima is not found."""

    if not await repositories.animas.is_owned_by_user(user_id=user_id, anima_id=anima_id):
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Anima not found")
    anima_settings = await repositories.anima_settings.get(user_id=user_id, anima_id=anima_id)
    preferences = anima_settings.preferences if anima_settings is not None else {}
    speech = preferences.get("speech") if isinstance(preferences, dict) else None
    gemini = speech.get("gemini") if isinstance(speech, dict) else None
    return gemini_voice_or_default(gemini.get("voice") if isinstance(gemini, dict) else None)


def gemini_finalized_tts_model_id(chat_options: DirectChatOptions) -> str:
    """The requested Gemini TTS model, or the default."""

    model_id = chat_options.tts.model_id if chat_options.tts is not None else None
    return model_id if model_id in SUPPORTED_GEMINI_TTS_MODEL_IDS else DEFAULT_GEMINI_TTS_MODEL_ID


def gemini_finalized_tts_requested(chat_options: DirectChatOptions) -> bool:
    """Whether the reply asks for Gemini speech, so the turn reads its Gemini speech port."""

    tts_options = chat_options.tts
    return tts_options is not None and tts_options.enabled is True and tts_options.provider == "gemini"


def audiocpp_finalized_tts_requested(chat_options: DirectChatOptions) -> bool:
    """Whether the reply asks for an audio.cpp voice, so the turn reads its audio.cpp speech port."""

    tts_options = chat_options.tts
    return tts_options is not None and tts_options.enabled is True and tts_options.provider == "audiocpp"


def pocket_server_tts_requested(chat_options: DirectChatOptions) -> bool:
    """Whether the reply asks the owner's audio.cpp server to speak Pocket TTS, with the voice the browser resolved."""

    tts_options = chat_options.tts
    return (
        tts_options is not None
        and tts_options.enabled is True
        and tts_options.provider == "pocket_tts"
        and tts_options.transport == "server"
        and tts_options.pocket_voice is not None
    )


def audiocpp_voice_preference(preferences: Mapping[str, Any] | None) -> tuple[str, object] | None:
    """The model ID and raw voice entry of an Anima's ``speech.audiocpp`` setting, or ``None`` without a model.

    The setting is ``{"model_id": ..., "voice": {"kind": "builtin", "id": ...} | {"kind": "clone"}}``;
    preferences are unvalidated JSON, so a malformed model counts as missing. The voice entry is
    returned as stored: ``None`` (absent) means the model's own voice.
    """

    speech = preferences.get("speech") if isinstance(preferences, Mapping) else None
    audiocpp = speech.get("audiocpp") if isinstance(speech, Mapping) else None
    if not isinstance(audiocpp, Mapping):
        return None
    model_id = audiocpp.get("model_id")
    if not is_audiocpp_model_id(model_id):
        return None
    return cast(str, model_id), audiocpp.get("voice")


async def anima_audiocpp_voice(sessions: TurnSessions, anima_id: str) -> AudiocppVoiceChoice:
    """The owned Anima's audio.cpp model and voice; any other Anima is not found.

    No voice entry speaks in the model's own voice (R5). A built-in voice comes from
    the setting; a clone is the Anima's equipped Voice content, which must be an
    audio.cpp clone (codec ``audiocpp-reference-v1``). A voice entry that is neither
    is refused rather than replaced by another voice (R7).
    """

    principal = sessions.principal
    async with sessions.read() as session:
        repositories = sessions.repositories(session)
        if not await repositories.animas.is_owned_by_user(user_id=principal.id, anima_id=anima_id):
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Anima not found")
        anima_settings = await repositories.anima_settings.get(user_id=principal.id, anima_id=anima_id)
        preference = audiocpp_voice_preference(anima_settings.preferences if anima_settings is not None else None)
        if preference is None:
            raise ProductRefusal(status.HTTP_409_CONFLICT, AUDIOCPP_MODEL_NOT_CHOSEN)
        model_id, voice = preference
        if voice is None:
            return AudiocppVoiceChoice(model_id=model_id)
        kind = voice.get("kind") if isinstance(voice, Mapping) else None
        if kind == "builtin":
            voice_id = voice.get("id") if isinstance(voice, Mapping) else None
            if not is_builtin_voice_id(voice_id):
                raise ProductRefusal(status.HTTP_409_CONFLICT, AUDIOCPP_VOICE_MISSING)
            return AudiocppVoiceChoice(model_id=model_id, voice_id=cast(str, voice_id))
        if kind != "clone":
            raise ProductRefusal(status.HTTP_409_CONFLICT, AUDIOCPP_VOICE_MISSING)
        clone = await _read_equipped_clone(
            sessions,
            session,
            repositories,
            anima_id=anima_id,
            missing_code=AUDIOCPP_VOICE_MISSING,
            read=read_audiocpp_clone,
        )
    return AudiocppVoiceChoice(model_id=model_id, reference_wav=clone.reference_wav, reference_text=clone.transcript)


async def anima_pocket_clone_reference(sessions: TurnSessions, anima_id: str) -> bytes:
    """The owned Anima's equipped Pocket clone's reference WAV, for the owner's server (R2).

    A clone without one (saved before references existed) or any other equipped
    Voice content is ``pocket_voice_not_on_server``, so the browser engine speaks it.
    """

    principal = sessions.principal
    async with sessions.read() as session:
        repositories = sessions.repositories(session)
        if not await repositories.animas.is_owned_by_user(user_id=principal.id, anima_id=anima_id):
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Anima not found")
        return await _read_equipped_clone(
            sessions,
            session,
            repositories,
            anima_id=anima_id,
            missing_code=POCKET_VOICE_NOT_ON_SERVER,
            read=read_pocket_clone_reference,
        )


_Clone = TypeVar("_Clone")


async def _read_equipped_clone(
    sessions: TurnSessions,
    session: Any,
    repositories: ProductRepositories,
    *,
    anima_id: str,
    missing_code: str,
    read: Callable[[ContentStore, CatalogContentEntry, VoiceDocumentV1], Awaitable[_Clone]],
) -> _Clone:
    """The Anima's equipped Voice content, as ``read`` takes it; anything unusable refuses with ``missing_code``.

    Only the voice slot is read, not the whole loadout, and the item must be usable
    as the loadout counts it: valid, with a revision, and parseable.
    """

    principal = sessions.principal
    item_id = await repositories.anima_loadouts.voice_item_id(user_id=principal.id, anima_id=anima_id)
    item = (
        await repositories.content_catalog.get_visible_item(item_id=item_id, user_id=principal.id)
        if item_id is not None
        else None
    )
    if item is None or item.status is not ContentStatus.VALID or item.revision_sha256 is None:
        raise ProductRefusal(status.HTTP_409_CONFLICT, missing_code)
    try:
        document = TypedContentService.parse(item).document
    except Exception:  # Content Health reports a malformed item; here it is just unusable.
        raise ProductRefusal(status.HTTP_409_CONFLICT, missing_code) from None
    if not isinstance(document, VoiceDocumentV1):
        raise ProductRefusal(status.HTTP_409_CONFLICT, missing_code)
    async with sessions.ports.content(session, principal) as content:
        try:
            return await read(content.store, item, document)
        except AudiocppCloneError:
            raise ProductRefusal(status.HTTP_409_CONFLICT, missing_code) from None


def elevenlabs_tts_options(chat_options: DirectChatOptions) -> DirectChatTtsOptions | None:
    tts_options = chat_options.tts
    if tts_options is None:
        return None
    if tts_options.enabled is not True:
        return None
    if tts_options.provider != "elevenlabs":
        return None
    return tts_options


def tts_speech_payload_enabled(chat_options: DirectChatOptions) -> bool:
    """Whether the server speaks this reply and so queues its speech segments.

    Client-spoken voices (Pocket TTS in the browser, browser speech) also send their
    provider, only so the prompt's Speech section knows a voice reads the reply.
    """

    tts = chat_options.tts
    return (
        tts is not None and tts.enabled is True and tts.provider in _SERVER_SPOKEN_PROVIDERS
    ) or pocket_server_tts_requested(chat_options)


async def resolve_realtime_tts_session_for_stream(
    *,
    speech: ProductSpeech,
    sessions: TurnSessions,
    anima_id: str,
    language_code: str | None,
    model_id: str | None,
) -> PyElevenLabsRealtimeTtsSessionResponse:
    return await speech.realtime_session(
        sessions.principal,
        voice=anima_voice_resolver(sessions, anima_id),
        language_code=language_code,
        model_id=model_id,
    )


SessionListener = Callable[[PyElevenLabsRealtimeTtsSessionResponse | None], None]
"""Told the run's realtime session once it resolves, or ``None`` when it was declined or failed."""


@dataclass(slots=True)
class TtsSessionBootstrap:
    """Owns request-local ElevenLabs realtime session setup for one SSE run."""

    run_id: str
    anima_id: str
    task: asyncio.Task[Any] | None = None
    on_session: SessionListener | None = None

    @classmethod
    def start_if_requested(
        cls,
        *,
        chat_options: DirectChatOptions,
        speech: ProductSpeech,
        sessions: TurnSessions,
        anima_id: str,
        run_id: str,
        on_session: SessionListener | None = None,
    ) -> TtsSessionBootstrap:
        tts_options = elevenlabs_tts_options(chat_options)
        if tts_options is None:
            return cls(run_id=run_id, anima_id=anima_id)
        model_id = tts_options.model_id
        task = asyncio.create_task(
            resolve_realtime_tts_session_for_stream(
                speech=speech,
                sessions=sessions,
                anima_id=anima_id,
                language_code=tts_options.language_code,
                model_id=model_id,
            ),
            name=f"direct-chat-tts-session-{run_id}",
        )
        return cls(run_id=run_id, anima_id=anima_id, task=task, on_session=on_session)

    def pop_ready_frame(self) -> str | None:
        if self.task is None or not self.task.done():
            return None
        task = self.task
        self.task = None
        return self._frame_from_completed_task(task)

    def pending_setup(self) -> asyncio.Task[Any] | None:
        """The setup whose frame is still unsent; a stream waits on it to send the frame once ready."""

        return self.task

    async def finish_frame(self) -> str | None:
        if self.task is None:
            return None
        task = self.task
        self.task = None
        try:
            tts_session = await task
        except Exception as exc:
            return self._error_frame(exc)
        return self._session_frame(tts_session)

    async def cancel(self) -> None:
        task = self.task
        if task is None:
            return
        task.cancel()
        with suppress(asyncio.CancelledError, Exception):
            await task
        # A wait cut short by the caller's own cancellation keeps the task for the next cancel.
        if task.done():
            self.task = None

    def _frame_from_completed_task(self, task: asyncio.Task[Any]) -> str:
        try:
            tts_session = task.result()
        except Exception as exc:
            return self._error_frame(exc)
        return self._session_frame(tts_session)

    def _session_frame(self, tts_session: PyElevenLabsRealtimeTtsSessionResponse) -> str:
        if self.on_session is not None:
            self.on_session(tts_session)
        return format_tts_session_event(run_id=self.run_id, session=tts_session)

    def _error_frame(self, exc: Exception) -> str:
        if self.on_session is not None:
            self.on_session(None)
        _log.warning(
            "HTTP Anima Direct Chat SSE TTS Session Setup Failed",
            anima_id=self.anima_id,
            run_id=self.run_id,
            error=str(exc),
        )
        return format_tts_session_error_event(run_id=self.run_id, exc=exc)


@dataclass(frozen=True, slots=True)
class FinalizedTtsSegmentBatch:
    """Speech segments sent to the finalized voice as one request, with the text it speaks: as written, its
    audio tags prepared for that voice."""

    segments: tuple[SsePreparedTtsSpeechSegment, ...]
    text: str

    @property
    def part_index(self) -> int:
        return self.segments[0].part_index if self.segments else 0

    @property
    def next_part_index(self) -> int:
        """The part after this batch's last one."""
        return self.segments[-1].part_index + 1 if self.segments else 0

    @property
    def starts_new_paragraph(self) -> bool:
        return bool(self.segments and self.segments[0].paragraph_break_before)


class FinalizedTtsSegmentBatcher:
    """Converts sentence-level prepared speech segments into finalized TTS requests.

    With ``speech_text``, each batch's text is prepared for the provider: its
    audio tags respelled or dropped, with the reply's sound cap counted in order.
    A batch left with nothing to speak is skipped.
    """

    def __init__(
        self, chunking: DirectChatFinalizedTtsChunking, *, speech_text: SpeechTextPreparer | None = None
    ) -> None:
        self._chunking = chunking
        self._speech_text = speech_text
        self._pending: list[SsePreparedTtsSpeechSegment] = []
        self._ready: list[FinalizedTtsSegmentBatch] = []
        self._closed = False

    def add_segment(self, segment: SsePreparedTtsSpeechSegment) -> None:
        if self._closed:
            return
        if self._chunking == "sentence":
            self._append_batch((segment,), segment.tts_text)
            return

        if segment.paragraph_break_before and self._pending:
            self._flush_pending()

        self._pending.append(segment)
        if (
            len(self._pending) >= FINALIZED_TTS_PARAGRAPH_MAX_SEGMENTS
            or self._pending_visible_char_count() >= FINALIZED_TTS_PARAGRAPH_MAX_VISIBLE_CHARS
        ):
            self._flush_pending()

    def close(self) -> None:
        self._closed = True
        self._flush_pending()

    def pop_ready(self) -> FinalizedTtsSegmentBatch | None:
        if not self._ready:
            return None
        return self._ready.pop(0)

    def _flush_pending(self) -> None:
        if not self._pending:
            return
        segments = tuple(self._pending)
        self._pending = []
        # Joined from the visible text, which keeps the spaces between sentences.
        self._append_batch(segments, speakable_text("".join(segment.visible_text for segment in segments)))

    def _append_batch(self, segments: tuple[SsePreparedTtsSpeechSegment, ...], text: str) -> None:
        if self._speech_text is not None:
            text = self._speech_text.prepare(text)
        if not any(character.isalnum() for character in text):
            return
        self._ready.append(FinalizedTtsSegmentBatch(segments=segments, text=text))

    def _pending_visible_char_count(self) -> int:
        return len("".join(segment.visible_text for segment in self._pending).strip())


class FinalizedProvider(Protocol):
    """One voice whose audio the server pushes in the reply's stream: Gemini, audio.cpp, or
    Pocket TTS spoken by the owner's audio.cpp server."""

    name: ClassVar[str]
    """The ``provider`` of the run's ``tts.*`` frames."""
    label: ClassVar[str]
    setup_failed_code: ClassVar[str]
    stream_failed_code: ClassVar[str]

    @property
    def model_id(self) -> str:
        """The model the run's frames name. Gemini's is known from the request; audio.cpp's is
        the provider's name until the Anima's voice resolves."""
        ...

    def speech_text(self) -> SpeechTextPreparer:
        """A new preparer for one reply's speech text."""
        ...

    def refusal_message(self, code: str) -> str | None:
        """Browser-facing text for a refusal code the provider words itself."""
        ...

    async def prepare(
        self,
        sessions: TurnSessions,
        *,
        anima_id: str,
        run_id: str,
        text: str,
        emotional_tone: str | None,
        emotional_state: dict[str, int] | None,
        language_code: str | None,
    ) -> FinalizedSpeech: ...

    def stream(self, prepared: FinalizedSpeech) -> AsyncIterator[dict[str, Any]]: ...


@dataclass(slots=True)
class GeminiFinalizedProvider:
    """Gemini: the Anima's prebuilt voice and model, its own tag spellings, ``pcm_24000``."""

    port: FinalizedSpeechPort
    model_id: str
    name: ClassVar[str] = "gemini"
    label: ClassVar[str] = "Gemini TTS"
    setup_failed_code: ClassVar[str] = "gemini_tts_stream_setup_failed"
    stream_failed_code: ClassVar[str] = "gemini_tts_stream_failed"
    voice_id: str | None = None
    """The voice the first segment resolved; later segments reuse it."""

    def speech_text(self) -> SpeechTextPreparer:
        # Gemini performs its own spelling of the reply's audio tags (#479).
        return ProviderSpeechText("gemini")

    def refusal_message(self, code: str) -> str | None:
        return _GEMINI_REFUSAL_MESSAGES.get(code)

    async def prepare(
        self,
        sessions: TurnSessions,
        *,
        anima_id: str,
        run_id: str,
        text: str,
        emotional_tone: str | None,
        emotional_state: dict[str, int] | None,
        language_code: str | None,
    ) -> FinalizedSpeech:
        if self.voice_id is None:
            async with sessions.read() as session:
                self.voice_id = await anima_gemini_voice(
                    sessions.repositories(session), user_id=sessions.principal.id, anima_id=anima_id
                )
        return await self.port.prepare_finalized(
            sessions.principal,
            voice_id=self.voice_id,
            anima_id=anima_id,
            run_id=run_id,
            text=text,
            model_id=self.model_id,
            emotional_tone=emotional_tone,
            emotional_state=emotional_state,
            language_code=language_code,
        )

    def stream(self, prepared: FinalizedSpeech) -> AsyncIterator[dict[str, Any]]:
        return self.port.stream_finalized(prepared)


@dataclass(slots=True)
class AudiocppFinalizedProvider:
    """audio.cpp: the model and voice the Anima's settings name on the owner's server, with no tags (R3, R5)."""

    port: AudiocppSpeechPort
    name: ClassVar[str] = "audiocpp"
    label: ClassVar[str] = "audio.cpp"
    setup_failed_code: ClassVar[str] = "audiocpp_stream_setup_failed"
    stream_failed_code: ClassVar[str] = "audiocpp_stream_failed"
    voice: AudiocppVoiceChoice | None = None
    """The voice the first segment resolved; later segments reuse it."""

    @property
    def model_id(self) -> str:
        return self.voice.model_id if self.voice is not None else self.name

    def speech_text(self) -> SpeechTextPreparer:
        return TaglessSpeechText()

    def refusal_message(self, code: str) -> str | None:
        # The browser words every audiocpp_* code itself.
        return None

    async def prepare(
        self,
        sessions: TurnSessions,
        *,
        anima_id: str,
        run_id: str,
        text: str,
        emotional_tone: str | None,
        emotional_state: dict[str, int] | None,
        language_code: str | None,
    ) -> FinalizedSpeech:
        if self.voice is None:
            # A missing server comes before the Anima's own setting as the reason (R7).
            await self.port.check_server()
            self.voice = await anima_audiocpp_voice(sessions, anima_id)
        return await self.port.prepare_finalized(
            sessions.principal,
            voice=self.voice,
            run_id=run_id,
            text=text,
            emotional_tone=emotional_tone,
            emotional_state=emotional_state,
            language_code=language_code,
        )

    def stream(self, prepared: FinalizedSpeech) -> AsyncIterator[dict[str, Any]]:
        return self.port.stream_finalized(prepared)


@dataclass(slots=True)
class PocketServerFinalizedProvider:
    """Pocket TTS spoken by the owner's audio.cpp server, with the voice the browser resolved (R2, P9, P13).

    The text is what the browser engine would speak, spelled out with no tags
    (P10), so ``part_text`` is exactly the text spoken. Any failure lets the
    browser engine speak the rest of the reply; a voice the server cannot use is
    ``pocket_voice_not_on_server``, which the browser remembers for the session.
    """

    port: AudiocppSpeechPort
    voice: DirectChatPocketVoice
    name: ClassVar[str] = "pocket_tts"
    label: ClassVar[str] = "Pocket TTS"
    setup_failed_code: ClassVar[str] = "pocket_server_stream_setup_failed"
    stream_failed_code: ClassVar[str] = "pocket_server_stream_failed"
    choice: AudiocppVoiceChoice | None = None
    """The model and voice the first segment resolved; later segments reuse them."""

    @property
    def model_id(self) -> str:
        return self.choice.model_id if self.choice is not None else self.name

    def speech_text(self) -> SpeechTextPreparer:
        return PocketSpeechText()

    def refusal_message(self, code: str) -> str | None:
        # The browser speaks the reply itself and words nothing.
        return None

    async def prepare(
        self,
        sessions: TurnSessions,
        *,
        anima_id: str,
        run_id: str,
        text: str,
        emotional_tone: str | None,
        emotional_state: dict[str, int] | None,
        language_code: str | None,
    ) -> FinalizedSpeech:
        if self.choice is None:
            model_id = await self.port.pocket_model()
            if self.voice.kind == "builtin" and self.voice.id is not None:
                # Installed in the server's Pocket package; a missing one fails as not on the server.
                self.choice = AudiocppVoiceChoice(model_id=model_id, voice_id=self.voice.id)
            else:
                reference = await anima_pocket_clone_reference(sessions, anima_id)
                self.choice = AudiocppVoiceChoice(model_id=model_id, reference_wav=reference)
        try:
            # Pocket speaks English with no speaking style: no language or tone is sent.
            return await self.port.prepare_finalized(
                sessions.principal,
                voice=self.choice,
                run_id=run_id,
                text=text,
                emotional_tone=None,
                emotional_state=None,
                language_code=None,
            )
        except ProductRefusal as exc:
            if exc.code == AUDIOCPP_VOICE_MISSING:
                raise ProductRefusal(status.HTTP_409_CONFLICT, POCKET_VOICE_NOT_ON_SERVER) from None
            raise

    def stream(self, prepared: FinalizedSpeech) -> AsyncIterator[dict[str, Any]]:
        return _pocket_stream(self.port.stream_finalized(prepared))


async def _pocket_stream(payloads: AsyncIterator[dict[str, Any]]) -> AsyncGenerator[dict[str, Any], None]:
    """The port's payloads, with a voice missing on the server named as Pocket's code."""

    try:
        async for payload in payloads:
            if payload.get("type") == "error" and payload.get("code") == AUDIOCPP_VOICE_MISSING:
                payload = {**payload, "code": POCKET_VOICE_NOT_ON_SERVER}
            yield payload
    finally:
        aclose = getattr(payloads, "aclose", None)
        if aclose is not None:
            await aclose()


def finalized_provider(
    chat_options: DirectChatOptions,
    *,
    gemini_speech: FinalizedSpeechPort | None = None,
    audiocpp_speech: AudiocppSpeechPort | None = None,
) -> FinalizedProvider | None:
    """The finalized voice the reply asks for, or ``None`` when it asks for none or the composition offers none."""

    if gemini_finalized_tts_requested(chat_options) and gemini_speech is not None:
        return GeminiFinalizedProvider(port=gemini_speech, model_id=gemini_finalized_tts_model_id(chat_options))
    if audiocpp_finalized_tts_requested(chat_options) and audiocpp_speech is not None:
        return AudiocppFinalizedProvider(port=audiocpp_speech)
    tts_options = chat_options.tts
    if (
        pocket_server_tts_requested(chat_options)
        and audiocpp_speech is not None
        and tts_options is not None
        and tts_options.pocket_voice is not None
    ):
        return PocketServerFinalizedProvider(port=audiocpp_speech, voice=tts_options.pocket_voice)
    return None


@dataclass(slots=True)
class FinalizedTtsStreamBootstrap:
    """Starts and drains finalized audio pushed in the reply's stream for one run.

    ElevenLabs speaks in realtime instead (``TtsSessionBootstrap``), so any other
    run keeps an inactive bootstrap: no provider.
    """

    provider: FinalizedProvider | None
    sessions: TurnSessions
    anima_id: str
    run_id: str
    finalized_chunking: DirectChatFinalizedTtsChunking = DEFAULT_FINALIZED_TTS_CHUNKING
    language_code: str | None = None
    """The conversation language every segment is spoken in; ``None`` lets the provider detect it."""
    task: asyncio.Task[None] | None = None
    completed: bool = False
    output_format: str | None = None
    """The run's audio format, from its latest prepared segment (audio.cpp speaks at the model's rate)."""
    resume_part: int = 0
    """The first speech part whose audio has not all been sent. Every ``tts.error`` names it, so Pocket's
    browser fallback speaks the reply from there without repeating parts already heard."""
    queue: asyncio.Queue[str | None] = field(default_factory=asyncio.Queue)

    @classmethod
    def start_if_requested(
        cls,
        *,
        chat_options: DirectChatOptions,
        sessions: TurnSessions,
        anima_id: str,
        run_id: str,
        gemini_speech: FinalizedSpeechPort | None = None,
        audiocpp_speech: AudiocppSpeechPort | None = None,
    ) -> FinalizedTtsStreamBootstrap:
        tts_options = chat_options.tts
        provider = finalized_provider(chat_options, gemini_speech=gemini_speech, audiocpp_speech=audiocpp_speech)
        if tts_options is None or provider is None:
            # No finalized voice for this reply, or a composition that does not offer it.
            return cls(provider=None, sessions=sessions, anima_id=anima_id, run_id=run_id)
        return cls(
            provider=provider,
            sessions=sessions,
            anima_id=anima_id,
            run_id=run_id,
            finalized_chunking=tts_options.finalized_chunking or DEFAULT_FINALIZED_TTS_CHUNKING,
            language_code=tts_options.language_code,
        )

    @property
    def model_id(self) -> str | None:
        """The run's speech model, or ``None`` for an inactive bootstrap."""

        return self.provider.model_id if self.provider is not None else None

    def start_if_ready(self, state: SseTextState) -> None:
        if self.provider is None or self.task is not None or self.completed:
            return
        if state.emotional_tone is None:
            return
        if not self._has_prepared_speech(state):
            return
        self._start(state)

    async def finish_frames(self, state: SseTextState) -> AsyncIterator[str]:
        provider = self.provider
        if provider is None:
            return
        state.tts_speech_segments_closed = True
        if self.task is None and not self.completed:
            if not self._has_prepared_speech(state):
                self.completed = True
                yield format_tts_error_event(
                    run_id=self.run_id,
                    output_format=self._output_format,
                    model_id=provider.model_id,
                    error=self._missing_text_error(provider),
                    code="missing_tts_text",
                    provider=provider.name,
                )
                return
            self._start(state)

        while not self.completed:
            frame = self.pop_ready_frame()
            if frame is not None:
                yield frame
                continue
            if self.completed:
                break
            item = await self.queue.get()
            if item is None:
                self._mark_completed()
                continue
            yield item

    def pop_ready_frame(self) -> str | None:
        while not self.queue.empty():
            item = self.queue.get_nowait()
            if item is None:
                self._mark_completed()
                continue
            return item
        return None

    async def cancel(self) -> None:
        task = self.task
        if task is None:
            return
        self.completed = True
        task.cancel()
        with suppress(asyncio.CancelledError, Exception):
            await task
        # A wait cut short by the caller's own cancellation keeps the task for the next cancel.
        if task.done():
            self.task = None

    @staticmethod
    def _has_prepared_speech(state: SseTextState) -> bool:
        return any(segment.tts_text.strip() for segment in state.tts_speech_segments)

    def _start(self, state: SseTextState) -> None:
        emotional_state = dict(state.emotional_state) if state.emotional_state is not None else None
        self.task = asyncio.create_task(
            self._run(
                state=state,
                emotional_tone=state.emotional_tone,
                emotional_state=emotional_state,
            ),
            name=f"direct-chat-finalized-tts-{self.run_id}",
        )

    async def _run(
        self,
        *,
        state: SseTextState,
        emotional_tone: str | None,
        emotional_state: dict[str, int] | None,
    ) -> None:
        provider = self.provider
        if provider is None:  # An inactive bootstrap never starts.
            await self.queue.put(None)
            return
        try:
            next_segment_index = 0
            streamed_any = False
            batcher = FinalizedTtsSegmentBatcher(self.finalized_chunking, speech_text=provider.speech_text())
            while True:
                segment = self._segment_at(state, next_segment_index)
                if segment is None:
                    if state.tts_speech_segments_closed:
                        batcher.close()
                        while True:
                            batch = batcher.pop_ready()
                            if batch is None:
                                break
                            if self._should_emit_paragraph_leading_pause(batch, streamed_any):
                                await self._queue_paragraph_leading_pause(provider)
                            ok = await self._stream_batch(
                                provider,
                                batch,
                                emotional_tone=emotional_tone,
                                emotional_state=emotional_state,
                            )
                            if not ok:
                                return
                            streamed_any = True
                        if streamed_any:
                            await self.queue.put(
                                format_tts_done_event(
                                    run_id=self.run_id,
                                    payload={"model_id": provider.model_id, "output_format": self._output_format},
                                    provider=provider.name,
                                )
                            )
                        else:
                            await self.queue.put(
                                format_tts_error_event(
                                    run_id=self.run_id,
                                    output_format=self._output_format,
                                    model_id=provider.model_id,
                                    error=self._missing_text_error(provider),
                                    code="missing_tts_text",
                                    provider=provider.name,
                                    part_index=self.resume_part,
                                )
                            )
                        return
                    await asyncio.sleep(0.01)
                    continue

                next_segment_index += 1
                batcher.add_segment(segment)
                while True:
                    batch = batcher.pop_ready()
                    if batch is None:
                        break
                    if self._should_emit_paragraph_leading_pause(batch, streamed_any):
                        await self._queue_paragraph_leading_pause(provider)
                    ok = await self._stream_batch(
                        provider,
                        batch,
                        emotional_tone=emotional_tone,
                        emotional_state=emotional_state,
                    )
                    if not ok:
                        return
                    streamed_any = True
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            _log.warning(
                "HTTP Anima Direct Chat SSE finalized TTS task failed",
                anima_id=self.anima_id,
                run_id=self.run_id,
                provider=provider.name,
                exc_type=type(exc).__name__,
            )
            await self.queue.put(
                format_tts_error_event(
                    run_id=self.run_id,
                    output_format=self._output_format,
                    model_id=provider.model_id,
                    error=self._error_text(provider, exc, "failed"),
                    # A composition that declines a streamed segment names why.
                    code=exc.code if isinstance(exc, ProductRefusal) else provider.stream_failed_code,
                    provider=provider.name,
                    part_index=self.resume_part,
                )
            )
        finally:
            await self.queue.put(None)

    @property
    def _output_format(self) -> str:
        return self.output_format or FINALIZED_TTS_DEFAULT_OUTPUT_FORMAT

    @staticmethod
    def _segment_at(
        state: SseTextState,
        index: int,
    ) -> SsePreparedTtsSpeechSegment | None:
        if index < len(state.tts_speech_segments):
            return state.tts_speech_segments[index]
        return None

    def _should_emit_paragraph_leading_pause(
        self,
        batch: FinalizedTtsSegmentBatch,
        streamed_any: bool,
    ) -> bool:
        return self.finalized_chunking == "paragraph" and streamed_any and batch.starts_new_paragraph

    async def _queue_paragraph_leading_pause(self, provider: FinalizedProvider) -> None:
        # Silence at the run's own rate, so it plays like the speech around it.
        frame = format_tts_audio_event(
            run_id=self.run_id,
            payload={
                "model_id": provider.model_id,
                "output_format": self._output_format,
                "audio_base64": _finalized_tts_silence_audio_base64(
                    duration_sec=FINALIZED_TTS_PARAGRAPH_LEADING_PAUSE_SEC,
                    sample_rate=pcm_sample_rate(self._output_format),
                ),
            },
            provider=provider.name,
        )
        if frame is not None:
            await self.queue.put(frame)

    async def _stream_batch(
        self,
        provider: FinalizedProvider,
        batch: FinalizedTtsSegmentBatch,
        *,
        emotional_tone: str | None,
        emotional_state: dict[str, int] | None,
    ) -> bool:
        self.resume_part = batch.part_index
        try:
            prepared = await provider.prepare(
                self.sessions,
                anima_id=self.anima_id,
                run_id=self.run_id,
                text=batch.text,
                emotional_tone=emotional_tone,
                emotional_state=emotional_state,
                language_code=self.language_code,
            )
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            _log.warning(
                "HTTP Anima Direct Chat SSE finalized TTS segment setup failed",
                anima_id=self.anima_id,
                run_id=self.run_id,
                part_index=batch.part_index,
                provider=provider.name,
                code=exc.code if isinstance(exc, ProductRefusal) else None,
                exc_type=type(exc).__name__,
            )
            await self.queue.put(
                format_tts_error_event(
                    run_id=self.run_id,
                    output_format=self._output_format,
                    model_id=provider.model_id,
                    error=self._error_text(provider, exc, "setup failed"),
                    # A composition that declines this reply's speech names why.
                    code=exc.code if isinstance(exc, ProductRefusal) else provider.setup_failed_code,
                    provider=provider.name,
                    part_index=batch.part_index,
                )
            )
            return False
        self.output_format = prepared.output_format

        # The batch's first frame names its text, so lip-sync plans each batch
        # against its own audio.
        part_text: str | None = batch.text
        payloads = provider.stream(prepared)
        try:
            async for payload in payloads:
                payload_type = payload.get("type")
                if payload_type == "audio":
                    frame = format_tts_audio_event(
                        run_id=self.run_id, payload=payload, provider=provider.name, part_text=part_text
                    )
                    if frame is not None:
                        await self.queue.put(frame)
                        part_text = None
                elif payload_type == "done":
                    self.resume_part = batch.next_part_index
                    return True
                elif payload_type == "error":
                    error = payload.get("error")
                    code = payload.get("code")
                    await self.queue.put(
                        format_tts_error_event(
                            run_id=self.run_id,
                            model_id=prepared.model_id,
                            output_format=prepared.output_format,
                            error=(
                                error if isinstance(error, str) and error else self._failure_text(provider, "failed")
                            ),
                            code=code if isinstance(code, str) and code else provider.stream_failed_code,
                            provider=provider.name,
                            part_index=batch.part_index,
                        )
                    )
                    return False
        finally:
            # Close the provider's stream at once, also when the reply is cancelled,
            # so its request ends instead of running on unread.
            aclose = getattr(payloads, "aclose", None)
            if aclose is not None:
                await aclose()
        self.resume_part = batch.next_part_index
        return True

    @staticmethod
    def _missing_text_error(provider: FinalizedProvider) -> str:
        return f"{provider.label} did not receive prepared speech text for this response."

    @staticmethod
    def _failure_text(provider: FinalizedProvider, what: str) -> str:
        return f"{provider.label} {what}."

    def _error_text(self, provider: FinalizedProvider, exc: Exception, what: str) -> str:
        """The browser-facing text for a failed reply's speech; a provider's own error text is never shown."""

        if isinstance(exc, ProductRefusal):
            return provider.refusal_message(exc.code) or self._failure_text(provider, what)
        return self._failure_text(provider, what)

    def _mark_completed(self) -> None:
        self.completed = True
        if self.task is not None and self.task.done():
            with suppress(Exception):
                self.task.result()
            self.task = None


def pcm_sample_rate(output_format: str) -> int:
    """The sample rate an ``output_format`` such as ``pcm_44100`` names; 24 kHz for anything else."""

    match = _PCM_OUTPUT_FORMAT.fullmatch(output_format)
    return int(match.group(1)) if match else FINALIZED_TTS_PCM_SAMPLE_RATE


def _finalized_tts_silence_audio_base64(*, duration_sec: float, sample_rate: int) -> str:
    sample_count = max(0, round(duration_sec * sample_rate))
    return base64.b64encode(b"\x00\x00" * sample_count).decode("ascii")


__all__ = [
    "AUDIOCPP_MODEL_NOT_CHOSEN",
    "AUDIOCPP_VOICE_MISSING",
    "POCKET_VOICE_NOT_ON_SERVER",
    "AudiocppFinalizedProvider",
    "FinalizedProvider",
    "FinalizedTtsSegmentBatcher",
    "FinalizedTtsStreamBootstrap",
    "GeminiFinalizedProvider",
    "PocketServerFinalizedProvider",
    "TtsSessionBootstrap",
    "anima_audiocpp_voice",
    "anima_elevenlabs_voice",
    "anima_gemini_voice",
    "anima_pocket_clone_reference",
    "audiocpp_finalized_tts_requested",
    "audiocpp_voice_preference",
    "elevenlabs_tts_options",
    "finalized_provider",
    "gemini_finalized_tts_requested",
    "pcm_sample_rate",
    "pocket_server_tts_requested",
    "resolve_realtime_voice_from_preferences",
    "tts_speech_payload_enabled",
]
