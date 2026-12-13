"""Store the outside clients a person pairs with the content assistant's connector (spec #942, R9.3).

Revision ID: generation_connections_20261213
Revises: reference_images_20261127
Create Date: 2026-12-13

A connection is a name and the hash of its token. The token itself is shown
once at pairing and never stored. The revision only adds a table, so an
upgraded profile and a fresh database end with the same schema. Keep this
revision independent of live ORM imports.
"""

from __future__ import annotations

from collections.abc import Sequence

from alembic import op

revision: str = "generation_connections_20261213"
down_revision: str | None = "reference_images_20261127"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_STATEMENTS = (
    """
    CREATE TABLE generation_connections (
        id character varying NOT NULL,
        owner_user_id character varying NOT NULL,
        name text NOT NULL,
        token_hash character varying NOT NULL,
        created_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
        last_used_at timestamp with time zone,
        CONSTRAINT pk_generation_connections PRIMARY KEY (id),
        CONSTRAINT uq_generation_connections_token_hash UNIQUE (token_hash)
    )
    """,
    "CREATE INDEX ix_generation_connections_owner_user_id ON generation_connections (owner_user_id)",
)


def upgrade() -> None:
    for statement in _STATEMENTS:
        op.execute(statement)


def downgrade() -> None:
    """Drop the connections, which ends every pairing. The conversations they started stay."""

    op.execute("DROP TABLE generation_connections")
