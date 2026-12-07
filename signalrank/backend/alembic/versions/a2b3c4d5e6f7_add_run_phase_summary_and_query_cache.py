"""add run phase summary columns and source query cache

Revision ID: a2b3c4d5e6f7
Revises: f1a2b3c4d5e6
Create Date: 2026-12-07 00:00:00.000000

"""

from typing import Sequence, Union

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "a2b3c4d5e6f7"
down_revision: Union[str, Sequence[str], None] = "f1a2b3c4d5e6"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    json_type = sa.JSON().with_variant(postgresql.JSONB(), "postgresql")

    op.add_column("runs", sa.Column("strong_count", sa.Integer(), nullable=True))
    op.add_column("runs", sa.Column("source_counts_json", json_type, nullable=True))
    op.add_column(
        "runs",
        sa.Column(
            "force_refresh",
            sa.Boolean(),
            nullable=False,
            server_default=sa.text("false"),
        ),
    )
    op.add_column("runs", sa.Column("phase", sa.String(length=32), nullable=True))

    op.create_table(
        "source_query_cache",
        sa.Column("source", sa.String(length=100), nullable=False),
        sa.Column("query_norm", sa.String(length=500), nullable=False),
        sa.Column("location_norm", sa.String(length=255), nullable=False),
        sa.Column("last_fetched_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column(
            "status",
            sa.String(length=50),
            nullable=False,
            server_default="success",
        ),
        sa.Column(
            "jobs_found",
            sa.Integer(),
            nullable=False,
            server_default="0",
        ),
        sa.PrimaryKeyConstraint("source", "query_norm", "location_norm"),
    )
    op.create_index(
        "ix_source_query_cache_last_fetched_at",
        "source_query_cache",
        ["last_fetched_at"],
    )


def downgrade() -> None:
    op.drop_index(
        "ix_source_query_cache_last_fetched_at",
        table_name="source_query_cache",
    )
    op.drop_table("source_query_cache")
    op.drop_column("runs", "phase")
    op.drop_column("runs", "force_refresh")
    op.drop_column("runs", "source_counts_json")
    op.drop_column("runs", "strong_count")
