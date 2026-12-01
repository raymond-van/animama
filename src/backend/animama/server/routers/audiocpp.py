"""The owner's audio.cpp server routes: mounted only by the local composition (spec #962).

The address must be on this computer, and the routes reach it, so the hosted
composition never mounts them; see ``create_local_app``. Failures carry an
``audiocpp_*`` code and never the server's own message, which can contain host
file paths.
"""

from __future__ import annotations

from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Path, Request, status
from sqlalchemy.ext.asyncio import AsyncSession

from animama.adapters.repositories.sqlalchemy.audiocpp_settings_repo import SQLAlchemyAudiocppSettingsRepository
from animama.adapters.repositories.sqlalchemy.uow import SQLAlchemyUnitOfWork
from animama.adapters.voice.audiocpp_client import (
    AUDIOCPP_MODEL_MISSING,
    AUDIOCPP_UNSUPPORTED_SERVER,
    AudiocppError,
    AudiocppModel,
)
from animama.app.model_clients.credential_store import AUDIOCPP_MANAGED_CREDENTIAL_ENV
from animama.app.services.audiocpp_settings_service import (
    AudiocppSettingsDraft,
    AudiocppSettingsError,
    AudiocppSettingsService,
)
from animama.domain.audiocpp import AUDIOCPP_MODEL_ID_PATTERN, POCKET_FAMILY, AudiocppServerSettings
from animama.domain.request_principal import RequestPrincipal
from animama.server.audiocpp import (
    AUDIOCPP_ORIGIN_CREDENTIAL_ENV,
    AUDIOCPP_SERVER_NOT_SET,
    AudiocppStatus,
    audiocpp_client,
    audiocpp_status,
    confirmed_style,
    discover,
    family_for,
    lists_server_voices,
    reset_discovery_cache,
    takes_clones,
    takes_voices,
)
from animama.server.deps import get_async_session, get_current_principal
from animama.server.schemas.audiocpp import (
    PyAudiocppLicence,
    PyAudiocppModel,
    PyAudiocppModels,
    PyAudiocppServerRequest,
    PyAudiocppStatus,
    PyAudiocppVoices,
)

router = APIRouter(tags=["audiocpp"])


def _service(session: AsyncSession) -> AudiocppSettingsService:
    return AudiocppSettingsService(
        settings=SQLAlchemyAudiocppSettingsRepository(session), uow=SQLAlchemyUnitOfWork(session)
    )


def _view(state: AudiocppStatus) -> PyAudiocppStatus:
    settings = state.settings
    return PyAudiocppStatus(
        configured=state.configured,
        base_url=settings.base_url if settings else None,
        pocket_model_id=settings.pocket_model_id if settings else None,
        reachable=state.reachable,
        version=state.version,
        pocket_ready=state.pocket_ready,
        reason=state.reason,
        pocket_reason=state.pocket_reason,
        token=state.token,
        managed_credential_env=AUDIOCPP_MANAGED_CREDENTIAL_ENV,
        origin_credential_env=AUDIOCPP_ORIGIN_CREDENTIAL_ENV,
    )


def _model_view(model: AudiocppModel) -> PyAudiocppModel:
    family = family_for(model)
    variant = family.variant(model.file_name) if family is not None else None
    return PyAudiocppModel(
        id=model.id,
        family=model.family,
        display_name=family.display_name if family is not None else model.id,
        variant=variant.label if variant is not None else None,
        file_name=model.file_name,
        streaming=model.streaming,
        languages=list(family.languages) if family is not None else [],
        licence=PyAudiocppLicence(
            name=family.licence_name,
            commercial=family.licence_commercial,
            url=family.licence_url,
        )
        if family is not None
        else None,
        # The same rule a reply applies to a clone's reference.
        clone=takes_clones(model),
        reference_text=family.reference_text if family is not None else "unused",
        voices=list(model.voice_ids),
        confirmed_style=confirmed_style(model),
        measured_memory_gb=family.measured_memory_gb(model.file_name) if family is not None else None,
        status=family.status if family is not None else None,
    )


async def _saved(session: AsyncSession) -> AudiocppServerSettings:
    settings = await _service(session).get()
    if settings is None:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail={"code": AUDIOCPP_SERVER_NOT_SET})
    return settings


def _upstream_error(exc: AudiocppError) -> HTTPException:
    if exc.code == AUDIOCPP_MODEL_MISSING:
        return HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail={"code": exc.code})
    return HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail={"code": exc.code})


@router.get("/v1/audiocpp", response_model=PyAudiocppStatus)
async def get_audiocpp_status(
    request: Request,
    _principal: Annotated[RequestPrincipal, Depends(get_current_principal)],
    session: Annotated[AsyncSession, Depends(get_async_session)],
) -> PyAudiocppStatus:
    return _view(await audiocpp_status(request.app, session))


@router.put("/v1/audiocpp/server", response_model=PyAudiocppStatus)
async def update_audiocpp_server(
    body: PyAudiocppServerRequest,
    request: Request,
    _principal: Annotated[RequestPrincipal, Depends(get_current_principal)],
    session: Annotated[AsyncSession, Depends(get_async_session)],
) -> PyAudiocppStatus:
    try:
        await _service(session).update(
            AudiocppSettingsDraft(base_url=body.base_url, pocket_model_id=body.pocket_model_id)
        )
    except AudiocppSettingsError as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST, detail={"code": exc.code, "message": str(exc)}
        ) from exc
    reset_discovery_cache()
    return _view(await audiocpp_status(request.app, session))


@router.delete("/v1/audiocpp/server", status_code=status.HTTP_204_NO_CONTENT)
async def clear_audiocpp_server(
    _principal: Annotated[RequestPrincipal, Depends(get_current_principal)],
    session: Annotated[AsyncSession, Depends(get_async_session)],
) -> None:
    await _service(session).clear()
    reset_discovery_cache()


@router.get("/v1/audiocpp/models", response_model=PyAudiocppModels)
async def list_audiocpp_models(
    request: Request,
    _principal: Annotated[RequestPrincipal, Depends(get_current_principal)],
    session: Annotated[AsyncSession, Depends(get_async_session)],
) -> PyAudiocppModels:
    settings = await _saved(session)
    try:
        discovery = await discover(request.app, settings)
    except AudiocppError as exc:
        raise _upstream_error(exc) from None
    views = [_model_view(model) for model in discovery.models]
    return PyAudiocppModels(
        models=[view for view in views if view.family != POCKET_FAMILY],
        pocket_models=[view for view in views if view.family == POCKET_FAMILY],
    )


@router.get("/v1/audiocpp/models/{model_id}/voices", response_model=PyAudiocppVoices)
async def list_audiocpp_voices(
    model_id: Annotated[str, Path(pattern=AUDIOCPP_MODEL_ID_PATTERN)],
    request: Request,
    _principal: Annotated[RequestPrincipal, Depends(get_current_principal)],
    session: Annotated[AsyncSession, Depends(get_async_session)],
) -> PyAudiocppVoices:
    """The voices a reply can speak with this model: its built-in voices (sent as the ``voice_id``
    option), then, for a family Animama knows can clone, the presets, cached voices and voice files
    the server lists (sent as ``voice``)."""

    settings = await _saved(session)
    try:
        discovery = await discover(request.app, settings)
        model = next((m for m in discovery.models if m.id == model_id), None)
        if model is None:
            raise AudiocppError(AUDIOCPP_MODEL_MISSING)
        listed = await audiocpp_client(request.app, settings).voices(model_id) if lists_server_voices(model) else ()
    except AudiocppError as exc:
        raise _upstream_error(exc) from None
    except Exception as exc:  # A misbehaving server answers with a code, never a 500.
        raise _upstream_error(AudiocppError(AUDIOCPP_UNSUPPORTED_SERVER)) from exc
    # A model that speaks only from its instruction is offered no voice.
    voices = list(dict.fromkeys([*model.voice_ids, *listed])) if takes_voices(model) else []
    return PyAudiocppVoices(model_id=model_id, voices=voices)


__all__ = ["router"]
