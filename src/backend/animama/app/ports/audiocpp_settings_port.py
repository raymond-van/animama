from __future__ import annotations

from typing import Protocol

from animama.domain.audiocpp import AudiocppServerSettings


class AudiocppSettingsRepository(Protocol):
    """Persistence for the installation's single audio.cpp server address."""

    async def get(self) -> AudiocppServerSettings | None:
        raise NotImplementedError

    async def save(self, settings: AudiocppServerSettings) -> AudiocppServerSettings:
        raise NotImplementedError

    async def clear(self) -> None:
        raise NotImplementedError


__all__ = ["AudiocppSettingsRepository"]
