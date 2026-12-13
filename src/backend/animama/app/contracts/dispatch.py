"""Shared dispatch contracts; delivery owns admission and transport."""

from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from animama.app.contracts.elevenlabs import ElevenLabsRealtimeTtsModelId, replace_retired_elevenlabs_tts_model_id
from animama.app.contracts.gemini import SUPPORTED_GEMINI_TTS_MODEL_IDS, GeminiTtsModelId

POCKET_VOICE_NAME_PATTERN = r"^[a-z0-9][a-z0-9_]{0,63}$"
"""A Pocket voice the owner's server keeps by name in its package's ``embeddings`` folder."""


class PyPocketServerVoice(BaseModel):
    """The Pocket voice the browser resolved for a reply spoken by the owner's audio.cpp server (#962 R2)."""

    model_config = ConfigDict(extra="forbid")

    kind: Literal["builtin", "clone"]
    """``builtin``: a voice installed on the server, by ``id``; ``clone``: the Anima's equipped clone."""
    id: str | None = Field(default=None, pattern=POCKET_VOICE_NAME_PATTERN)

    @model_validator(mode="after")
    def _id_matches_kind(self) -> PyPocketServerVoice:
        if (self.kind == "builtin") != (self.id is not None):
            raise ValueError("a built-in Pocket voice needs its id, and a clone takes none")
        return self


class PyAnimaTtsRunOptions(BaseModel):
    model_config = ConfigDict(extra="forbid")

    enabled: bool | None = None
    provider: Literal["browser", "pocket_tts", "elevenlabs", "gemini", "audiocpp"] | None = None
    """``audiocpp`` speaks with the model and voice the Anima's settings name on the owner's server."""
    transport: Literal["auto", "direct", "server"] | None = None
    """``server`` asks the owner's audio.cpp server to speak Pocket TTS, with ``pocket_voice``."""
    language_code: str | None = Field(default=None, min_length=2, max_length=8)
    model_id: ElevenLabsRealtimeTtsModelId | GeminiTtsModelId | None = None
    finalized_chunking: Literal["sentence", "paragraph"] | None = None
    pocket_voice: PyPocketServerVoice | None = None

    @field_validator("model_id", mode="before")
    @classmethod
    def _replace_retired_model(cls, value: object) -> object:
        """Speak a retired ElevenLabs model id with its replacement instead of refusing the turn."""

        return replace_retired_elevenlabs_tts_model_id(value)

    @model_validator(mode="after")
    def _model_matches_provider(self) -> PyAnimaTtsRunOptions:
        """A Gemini model needs the Gemini provider, and Gemini takes only its own models."""

        if self.model_id is not None and (self.model_id in SUPPORTED_GEMINI_TTS_MODEL_IDS) != (
            self.provider == "gemini"
        ):
            raise ValueError("model_id does not belong to the TTS provider")
        return self

    @model_validator(mode="after")
    def _server_pocket_names_its_voice(self) -> PyAnimaTtsRunOptions:
        """The server transport is Pocket's alone and always names its voice; the voice goes with nothing else."""

        server = self.transport == "server"
        if server and (self.provider != "pocket_tts" or self.pocket_voice is None):
            raise ValueError("the server transport speaks Pocket TTS with a pocket_voice")
        if self.pocket_voice is not None and not server:
            raise ValueError("pocket_voice goes only with the server transport")
        return self


class PyAnimaDispatchOptions(BaseModel):
    disable_emotion_updates: bool | None = None
    disable_emotion_influence: bool | None = None
    disable_memory_influence: bool | None = None
    disable_memory_updates: bool | None = None
    incognito: bool | None = None
    main_structured_response: bool | None = None
    native_tools: list[str] | None = None
    reasoning_effort: str | None = None
    tts: PyAnimaTtsRunOptions | None = None
