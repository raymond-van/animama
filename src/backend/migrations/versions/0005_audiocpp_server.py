"""Store the owner's audio.cpp server address (spec #962).

Revision ID: audiocpp_server_20261128
Revises: content_generation_20261126
Create Date: 2026-11-28

One optional row, like ``web_search_settings``: the address of an audio.cpp
server on this computer and the Pocket model to use on it. The server's token
is never stored in the database. The revision only adds a table, so an upgraded
profile and a fresh database end with the same schema. Keep this revision
independent of live ORM imports; its CHECK constraint repeats the ORM model's
and is compared with it by hand.
"""

from __future__ import annotations

from collections.abc import Sequence

from alembic import op

revision: str = "audiocpp_server_20261128"
down_revision: str | None = "content_generation_20261126"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.execute(
        """
        CREATE TABLE audiocpp_server_settings (
            id character varying NOT NULL,
            base_url character varying NOT NULL,
            pocket_model_id character varying,
            created_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
            updated_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
            CONSTRAINT pk_audiocpp_server_settings PRIMARY KEY (id),
            CONSTRAINT ck_audiocpp_server_settings_single_row CHECK (((id)::text = 'installation'::text))
        )
        """
    )


def downgrade() -> None:
    op.execute("DROP TABLE audiocpp_server_settings")
