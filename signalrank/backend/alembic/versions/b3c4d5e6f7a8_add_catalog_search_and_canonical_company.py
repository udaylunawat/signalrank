"""add canonical_company and catalog search indexes on jobs_raw

Revision ID: b3c4d5e6f7a8
Revises: a2b3c4d5e6f7
Create Date: 2026-12-07 00:00:00.000000

"""

from typing import Sequence, Union

import sqlalchemy as sa
from alembic import op

revision: str = "b3c4d5e6f7a8"
down_revision: Union[str, Sequence[str], None] = "a2b3c4d5e6f7"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    bind = op.get_bind()
    dialect = bind.dialect.name if bind is not None else ""

    op.add_column(
        "jobs_raw",
        sa.Column("canonical_company", sa.String(length=255), nullable=True),
    )
    op.create_index(
        "ix_jobs_raw_canonical_company",
        "jobs_raw",
        ["canonical_company"],
    )
    op.create_index(
        "ix_jobs_raw_active_date_posted",
        "jobs_raw",
        ["active", sa.text("date_posted DESC")],
    )
    op.create_index(
        "ix_jobs_raw_site",
        "jobs_raw",
        ["site"],
    )

    op.execute(
        sa.text(
            "UPDATE jobs_raw "
            "SET canonical_company = lower(trim(company)) "
            "WHERE canonical_company IS NULL "
            "AND company IS NOT NULL "
            "AND trim(company) != ''"
        )
    )

    if dialect == "postgresql":
        op.execute(
            sa.text(
                "CREATE INDEX IF NOT EXISTS ix_jobs_raw_fts_gin "
                "ON jobs_raw USING gin ("
                "to_tsvector('english', "
                "coalesce(title, '') || ' ' || "
                "coalesce(company, '') || ' ' || "
                "coalesce(location, '') || ' ' || "
                "left(coalesce(description, ''), 4000))"
                ")"
            )
        )


def downgrade() -> None:
    bind = op.get_bind()
    dialect = bind.dialect.name if bind is not None else ""

    if dialect == "postgresql":
        op.execute(sa.text("DROP INDEX IF EXISTS ix_jobs_raw_fts_gin"))

    op.drop_index("ix_jobs_raw_site", table_name="jobs_raw")
    op.drop_index("ix_jobs_raw_active_date_posted", table_name="jobs_raw")
    op.drop_index("ix_jobs_raw_canonical_company", table_name="jobs_raw")
    op.drop_column("jobs_raw", "canonical_company")
