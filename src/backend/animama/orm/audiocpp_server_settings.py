from __future__ import annotations

from sqlalchemy import CheckConstraint, String
from sqlalchemy.orm import Mapped, mapped_column

from .mixins import TimestampMixin
from .sqlalchemy_base import SqlalchemyBase

AUDIOCPP_SERVER_SETTINGS_ID = "installation"


class ORMAudiocppServerSettings(SqlalchemyBase, TimestampMixin):
    """The installation's audio.cpp server (at most one row; spec #962).

    The token is never stored here: it lives in the desktop vault or the server
    environment, with the origin it may be sent to.
    """

    __tablename__ = "audiocpp_server_settings"
    __table_args__ = (CheckConstraint("id = 'installation'", name="single_row"),)

    id: Mapped[str] = mapped_column(String, primary_key=True, default=AUDIOCPP_SERVER_SETTINGS_ID)
    base_url: Mapped[str] = mapped_column(String, nullable=False)
    pocket_model_id: Mapped[str | None] = mapped_column(String, nullable=True)


__all__ = ["AUDIOCPP_SERVER_SETTINGS_ID", "ORMAudiocppServerSettings"]
