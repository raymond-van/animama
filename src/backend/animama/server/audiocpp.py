"""The owner's audio.cpp server, as the local composition uses it (spec #962).

Only the local composition offers audio.cpp voices: it sets
``app.state.audiocpp_enabled`` and mounts the settings routes. The server
address is saved in the database; its token is a managed credential
(``ANIMAMA_CONNECTION_AUDIOCPP_API_KEY``) that the desktop vault stores, or a
self-hosted operator sets, together with the origin it was entered for. The
token is sent only when the saved address has exactly that origin.

Discovery (the server's health, then its models) is cached for a few seconds
per address and credential generation, so the capability report and the
settings page do not ask the server on every request, and a token the desktop
delivers applies at once. A broken server never breaks a caller: every failure
becomes an ``audiocpp_*`` reason. ``app.state.audiocpp_transport`` is a test
seam only.
"""

from __future__ import annotations

import time
from dataclasses import dataclass
from typing import Any, Literal

from sqlalchemy.ext.asyncio import AsyncSession

from animama.adapters.repositories.sqlalchemy.audiocpp_settings_repo import SQLAlchemyAudiocppSettingsRepository
from animama.adapters.voice.audiocpp_client import (
    AUDIOCPP_UNSUPPORTED_SERVER,
    AudiocppClient,
    AudiocppError,
    AudiocppHealth,
    AudiocppModel,
)
from animama.app.model_clients.credential_store import (
    AUDIOCPP_MANAGED_CREDENTIAL_ENV,
    CredentialSource,
    connection_origin_env,
)
from animama.app.model_clients.credentials import CREDENTIAL_ORIGIN_MISSING, key_refusal
from animama.domain.audiocpp import POCKET_FAMILY, AudiocppFamily, AudiocppServerSettings, load_audiocpp_families
from animama.logging import get_logger
from animama.server.runtime_credentials import runtime_credentials

_log = get_logger("server.audiocpp")

AUDIOCPP_SERVER_NOT_SET = "audiocpp_server_not_set"
AUDIOCPP_NO_POCKET_MODEL = "audiocpp_no_pocket_model"
AUDIOCPP_POCKET_MODEL_MISSING = "audiocpp_pocket_model_missing"
AUDIOCPP_POCKET_MODEL_NOT_CHOSEN = "audiocpp_pocket_model_not_chosen"
AUDIOCPP_ORIGIN_CREDENTIAL_ENV = connection_origin_env(AUDIOCPP_MANAGED_CREDENTIAL_ENV)
DISCOVERY_TTL_SECONDS = 5.0

TokenState = Literal["configured", "not_set", "other_address", "no_origin"]


def composition_audiocpp_enabled(app: Any) -> bool:
    """Return whether this composition offers audio.cpp voices."""

    return getattr(app.state, "audiocpp_enabled", False) is True


def audiocpp_token_state(settings: AudiocppServerSettings, credentials: CredentialSource | None = None) -> TokenState:
    """Whether a token applies to the saved address.

    ``other_address`` means one is saved for another address and ``no_origin``
    that one is saved without the origin it may go to; neither is sent.
    """

    snapshot = (credentials or runtime_credentials).current()
    if not (snapshot.get(AUDIOCPP_MANAGED_CREDENTIAL_ENV) or "").strip():
        return "not_set"
    refusal = key_refusal(
        AUDIOCPP_MANAGED_CREDENTIAL_ENV, settings.base_url, snapshot.get(AUDIOCPP_ORIGIN_CREDENTIAL_ENV)
    )
    if refusal is None:
        return "configured"
    return "no_origin" if refusal == CREDENTIAL_ORIGIN_MISSING else "other_address"


def audiocpp_token(settings: AudiocppServerSettings, credentials: CredentialSource | None = None) -> str | None:
    """The token to send to the saved server, or ``None`` when none applies to its address."""

    if audiocpp_token_state(settings, credentials) != "configured":
        return None
    return ((credentials or runtime_credentials).current().get(AUDIOCPP_MANAGED_CREDENTIAL_ENV) or "").strip()


def audiocpp_client(
    app: Any, settings: AudiocppServerSettings, credentials: CredentialSource | None = None
) -> AudiocppClient:
    return AudiocppClient(
        settings.base_url,
        token=audiocpp_token(settings, credentials),
        transport=getattr(app.state, "audiocpp_transport", None),
    )


@dataclass(frozen=True, slots=True)
class AudiocppDiscovery:
    health: AudiocppHealth
    models: tuple[AudiocppModel, ...]


@dataclass(frozen=True, slots=True)
class _Probe:
    expires_at: float
    health: AudiocppHealth | None
    models: tuple[AudiocppModel, ...] | None
    error: str | None
    """The first failure's code; ``health`` stays set when only the model list failed."""


_cache: dict[tuple[str, bool, int], _Probe] = {}


def reset_discovery_cache() -> None:
    """Forget cached discovery; the settings routes call it whenever the address changes."""

    _cache.clear()


async def _probe(app: Any, settings: AudiocppServerSettings) -> _Probe:
    token = audiocpp_token(settings)
    # A desktop credential delivery raises the generation, so a corrected token applies at once.
    key = (settings.base_url, token is not None, runtime_credentials.current().generation)
    now = time.monotonic()
    cached = _cache.get(key)
    if cached is not None and cached.expires_at > now:
        return cached
    client = audiocpp_client(app, settings)
    health: AudiocppHealth | None = None
    models: tuple[AudiocppModel, ...] | None = None
    error: str | None = None
    try:
        health = await client.health()
        models = tuple(await client.models())
    except AudiocppError as exc:
        error = exc.code
        _log.info("audio.cpp server unavailable", code=exc.code, status=exc.status)
    except Exception as exc:  # A misbehaving server must never break the capability report.
        error = AUDIOCPP_UNSUPPORTED_SERVER
        _log.warning("audio.cpp server answered unexpectedly", exc_type=type(exc).__name__)
    probe = _Probe(now + DISCOVERY_TTL_SECONDS, health, models, error)
    _cache[key] = probe
    return probe


async def discover(app: Any, settings: AudiocppServerSettings) -> AudiocppDiscovery:
    """The server's health and models, cached briefly; raises ``AudiocppError``."""

    probe = await _probe(app, settings)
    if probe.health is None or probe.models is None:
        raise AudiocppError(probe.error or AUDIOCPP_UNSUPPORTED_SERVER)
    return AudiocppDiscovery(health=probe.health, models=probe.models)


def pocket_model(settings: AudiocppServerSettings, models: tuple[AudiocppModel, ...]) -> AudiocppModel | None:
    """The Pocket model Animama uses on this server: the chosen one, or the only one."""

    return pocket_choice(settings, models)[0]


def pocket_choice(
    settings: AudiocppServerSettings, models: tuple[AudiocppModel, ...]
) -> tuple[AudiocppModel | None, str | None]:
    """The Pocket model Animama uses on this server, or why there is none: no Pocket model, the
    chosen one gone, or several with none chosen (an ``audiocpp_*`` code)."""

    pockets = [model for model in models if model.family == POCKET_FAMILY]
    if settings.pocket_model_id is not None:
        chosen = next((model for model in pockets if model.id == settings.pocket_model_id), None)
        return chosen, None if chosen is not None else AUDIOCPP_POCKET_MODEL_MISSING
    if not pockets:
        return None, AUDIOCPP_NO_POCKET_MODEL
    if len(pockets) > 1:
        return None, AUDIOCPP_POCKET_MODEL_NOT_CHOSEN
    return pockets[0], None


@dataclass(frozen=True, slots=True)
class AudiocppStatus:
    configured: bool
    settings: AudiocppServerSettings | None = None
    reachable: bool = False
    version: str | None = None
    pocket_ready: bool = False
    reason: str | None = None
    pocket_reason: str | None = None
    token: TokenState = "not_set"


async def audiocpp_status(app: Any, session: AsyncSession) -> AudiocppStatus:
    """Whether a server is set and usable now, with a reason when it is not."""

    settings = await SQLAlchemyAudiocppSettingsRepository(session).get()
    if settings is None:
        return AudiocppStatus(configured=False, reason=AUDIOCPP_SERVER_NOT_SET)
    token = audiocpp_token_state(settings)
    probe = await _probe(app, settings)
    pocket, pocket_reason = (None, None) if probe.models is None else pocket_choice(settings, probe.models)
    return AudiocppStatus(
        configured=True,
        settings=settings,
        reachable=probe.health is not None,
        version=probe.health.version if probe.health is not None else None,
        pocket_ready=pocket is not None,
        reason=probe.error,
        pocket_reason=pocket_reason if probe.models is not None else None,
        token=token,
    )


def family_for(model: AudiocppModel) -> AudiocppFamily | None:
    return load_audiocpp_families().get(model.family)


VoiceRoute = Literal["name", "option", "listed", "refused"]


def takes_voices(model: AudiocppModel) -> bool:
    """Whether the model speaks a chosen voice at all; a VoiceDesign variant speaks only from
    its instruction, so offering it a voice would let another voice speak (R7)."""

    family = family_for(model)
    variant = family.variant(model.file_name) if family is not None else None
    return variant is None or variant.voices


def takes_clones(model: AudiocppModel) -> bool:
    """Whether a cloning reference reaches the model's voice: its family is one Animama
    knows to clone, in a variant that takes voices. Any other model ignores a reference and
    speaks its default voice instead (R7: no other voice is substituted)."""

    family = family_for(model)
    return family is not None and family.clone and takes_voices(model)


def lists_server_voices(model: AudiocppModel) -> bool:
    """Whether the model may speak the presets, cached voices and voice files its server lists.

    The server lists its voice files for every model and turns a named file into a
    cloning reference, so only models that take clones take them; every model that
    takes voices keeps its own built-in ones.
    """

    return takes_clones(model)


def voice_route(model: AudiocppModel, voice_id: str) -> VoiceRoute:
    """How a reply sends a voice to the model.

    ``name``: Pocket's voices go by name. ``option``: a built-in voice the model
    declares goes as the ``voice_id`` option. ``listed``: any other voice goes by name
    if the server lists it for a model that takes listed voices. ``refused``: never.
    """

    family = family_for(model)
    if not takes_voices(model):
        return "refused"
    if family is not None and family.builtin_voice_field == "voice":
        return "name"
    if voice_id in model.voice_ids:
        return "option"
    return "listed" if lists_server_voices(model) else "refused"


def confirmed_style(model: AudiocppModel) -> bool:
    """Whether the model follows a speaking-style instruction (spec R6); unknown models do not."""

    family = family_for(model)
    variant = family.variant(model.file_name) if family is not None else None
    return variant is not None and variant.confirmed_style and "instruct" in model.options


__all__ = [
    "AUDIOCPP_NO_POCKET_MODEL",
    "AUDIOCPP_ORIGIN_CREDENTIAL_ENV",
    "AUDIOCPP_POCKET_MODEL_MISSING",
    "AUDIOCPP_POCKET_MODEL_NOT_CHOSEN",
    "AUDIOCPP_SERVER_NOT_SET",
    "AudiocppDiscovery",
    "AudiocppStatus",
    "audiocpp_client",
    "audiocpp_status",
    "audiocpp_token",
    "audiocpp_token_state",
    "composition_audiocpp_enabled",
    "confirmed_style",
    "discover",
    "family_for",
    "lists_server_voices",
    "pocket_choice",
    "pocket_model",
    "reset_discovery_cache",
    "takes_clones",
    "takes_voices",
    "voice_route",
]
