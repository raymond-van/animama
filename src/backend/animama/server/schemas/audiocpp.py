"""The owner's audio.cpp server API (local composition only; spec #962)."""

from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, ConfigDict, Field


class PyAudiocppServerRequest(BaseModel):
    """The address of an audio.cpp server on this computer, and optionally its Pocket model."""

    model_config = ConfigDict(extra="forbid")

    base_url: str = Field(max_length=2048)
    pocket_model_id: str | None = Field(default=None, max_length=128)


class PyAudiocppStatus(BaseModel):
    """The saved server and whether it is usable now; the token value is never returned."""

    configured: bool
    base_url: str | None = None
    pocket_model_id: str | None = None
    reachable: bool = False
    version: str | None = None
    pocket_ready: bool = False
    reason: str | None = None
    """An ``audiocpp_*`` code when the server is not usable, otherwise null."""
    pocket_reason: str | None = None
    """Why Pocket cannot use the server although it answers: no Pocket model, the chosen one is gone,
    or several and none chosen."""
    token: Literal["configured", "not_set", "other_address", "no_origin"] = "not_set"
    """Whether a token applies. ``other_address``: one is saved for another address; ``no_origin``: one
    is saved without the origin it may go to. Neither is sent."""
    managed_credential_env: str
    """The key name the desktop vault stores the token under."""
    origin_credential_env: str
    """The name that holds the origin the token may be sent to."""


class PyAudiocppLicence(BaseModel):
    name: str
    commercial: Literal["yes", "no", "conditional", "unclear"]
    url: str | None = None


class PyAudiocppModel(BaseModel):
    """One text-to-speech model on the server, with what Animama knows about its family."""

    id: str
    family: str
    display_name: str
    variant: str | None = None
    file_name: str | None = None
    streaming: bool
    languages: list[str] = Field(default_factory=list)
    licence: PyAudiocppLicence | None = None
    clone: bool = False
    reference_text: Literal["required", "optional", "unused"] = "unused"
    voices: list[str] = Field(default_factory=list)
    """Built-in voices the model offers on this server."""
    confirmed_style: bool = False
    """Whether replies send the speaking-style sentence to this model (spec R6)."""
    measured_memory_gb: float | None = None
    """Memory measured on an M5 Mac, only for models Animama has measured (D15)."""
    status: str | None = None
    """audio.cpp's own status for the family (supported, experimental, community, testing)."""


class PyAudiocppModels(BaseModel):
    models: list[PyAudiocppModel]
    """Every text-to-speech model except Pocket, which has its own choice."""
    pocket_models: list[PyAudiocppModel]


class PyAudiocppVoices(BaseModel):
    model_id: str
    voices: list[str]


__all__ = [
    "PyAudiocppLicence",
    "PyAudiocppModel",
    "PyAudiocppModels",
    "PyAudiocppServerRequest",
    "PyAudiocppStatus",
    "PyAudiocppVoices",
]
