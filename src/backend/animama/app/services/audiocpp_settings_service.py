"""Owner configuration of the installation's audio.cpp server (spec #962 R1).

Local composition only. The server must be on this computer: ``localhost``, a
loopback address or ``host.docker.internal`` from Compose. audio.cpp has no
security model of its own, so Animama refuses an address on another computer
rather than send speech, and possibly a token, across a network.
"""

from __future__ import annotations

import ipaddress
import re
from dataclasses import dataclass
from urllib.parse import urlsplit

from animama.app.model_clients.key_origins import canonical_origin, is_this_computer
from animama.app.ports.audiocpp_settings_port import AudiocppSettingsRepository
from animama.app.ports.uow_port import UnitOfWork
from animama.app.services.model_configuration_service import ModelConfigurationError, normalize_base_url
from animama.domain.audiocpp import AudiocppServerSettings, is_audiocpp_model_id

_HOST_NAME = re.compile(r"^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$")


class AudiocppSettingsError(ValueError):
    """An invalid audio.cpp setting, with a stable code for the API."""

    def __init__(self, message: str, *, code: str) -> None:
        super().__init__(message)
        self.code = code


@dataclass(frozen=True, slots=True)
class AudiocppSettingsDraft:
    base_url: str
    pocket_model_id: str | None = None


class AudiocppSettingsService:
    """Read, validate, save and clear the audio.cpp server address."""

    def __init__(self, *, settings: AudiocppSettingsRepository, uow: UnitOfWork) -> None:
        self._settings = settings
        self._uow = uow

    async def get(self) -> AudiocppServerSettings | None:
        return await self._settings.get()

    async def update(self, draft: AudiocppSettingsDraft) -> AudiocppServerSettings:
        saved = await self._settings.save(validate_audiocpp_settings(draft))
        await self._uow.commit()
        return saved

    async def clear(self) -> None:
        await self._settings.clear()
        await self._uow.commit()


def validate_audiocpp_settings(draft: AudiocppSettingsDraft) -> AudiocppServerSettings:
    """Return normalized settings or raise ``AudiocppSettingsError``."""

    try:
        base_url = normalize_base_url(draft.base_url)
    except ModelConfigurationError as exc:
        raise AudiocppSettingsError(str(exc), code=exc.code) from exc
    # A pasted tab or newline survives URL parsing but not an HTTP request; refuse it here.
    if any(character.isspace() or ord(character) < 32 or ord(character) == 127 for character in base_url):
        raise AudiocppSettingsError(
            "The address must not contain spaces or control characters", code="invalid_base_url"
        )
    origin = canonical_origin(base_url)
    if origin is None or not _valid_host(urlsplit(base_url).hostname or ""):
        raise AudiocppSettingsError("The address is not a valid URL", code="invalid_base_url")
    if not is_this_computer(origin):
        raise AudiocppSettingsError(
            "Use an audio.cpp server on this computer: localhost, a loopback address or host.docker.internal",
            code="audiocpp_server_not_local",
        )
    model_id = (draft.pocket_model_id or "").strip() or None
    if model_id is not None and not is_audiocpp_model_id(model_id):
        raise AudiocppSettingsError("The Pocket model ID is not valid", code="invalid_model_id")
    return AudiocppServerSettings(base_url=base_url, pocket_model_id=model_id)


def _valid_host(host: str) -> bool:
    """A DNS name made of letters, digits and hyphens, or an IP address."""

    try:
        ipaddress.ip_address(host)
        return True
    except ValueError:
        return bool(_HOST_NAME.fullmatch(host.lower()))


__all__ = [
    "AudiocppSettingsDraft",
    "AudiocppSettingsError",
    "AudiocppSettingsService",
    "validate_audiocpp_settings",
]
