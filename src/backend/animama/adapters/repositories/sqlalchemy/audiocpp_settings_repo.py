from __future__ import annotations

from sqlalchemy.ext.asyncio import AsyncSession

from animama.app.ports.audiocpp_settings_port import AudiocppSettingsRepository
from animama.domain.audiocpp import AudiocppServerSettings
from animama.orm.audiocpp_server_settings import AUDIOCPP_SERVER_SETTINGS_ID, ORMAudiocppServerSettings


class SQLAlchemyAudiocppSettingsRepository(AudiocppSettingsRepository):
    """SQLAlchemy-backed storage for the installation's audio.cpp server address."""

    def __init__(self, session: AsyncSession) -> None:
        self._s = session

    async def get(self) -> AudiocppServerSettings | None:
        orm = await self._s.get(ORMAudiocppServerSettings, AUDIOCPP_SERVER_SETTINGS_ID, populate_existing=True)
        return _to_domain(orm) if orm is not None else None

    async def save(self, settings: AudiocppServerSettings) -> AudiocppServerSettings:
        orm = await self._s.get(ORMAudiocppServerSettings, AUDIOCPP_SERVER_SETTINGS_ID)
        if orm is None:
            orm = ORMAudiocppServerSettings(id=AUDIOCPP_SERVER_SETTINGS_ID, base_url=settings.base_url)
            self._s.add(orm)
        orm.base_url = settings.base_url
        orm.pocket_model_id = settings.pocket_model_id
        await self._s.flush()
        await self._s.refresh(orm)
        return _to_domain(orm)

    async def clear(self) -> None:
        orm = await self._s.get(ORMAudiocppServerSettings, AUDIOCPP_SERVER_SETTINGS_ID)
        if orm is not None:
            await self._s.delete(orm)
            await self._s.flush()


def _to_domain(orm: ORMAudiocppServerSettings) -> AudiocppServerSettings:
    return AudiocppServerSettings(base_url=orm.base_url, pocket_model_id=orm.pocket_model_id, updated_at=orm.updated_at)


__all__ = ["SQLAlchemyAudiocppSettingsRepository"]
