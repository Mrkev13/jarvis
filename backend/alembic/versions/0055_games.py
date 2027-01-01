"""MRK-254: Hry – osobní knihovna a rozehranost her (tabulka games).

Revision ID: 0055_games
Revises: 0054_calendar_google_links
"""
from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "0055_games"
down_revision = "0054_calendar_google_links"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "games",
        sa.Column("id", sa.Integer(), primary_key=True),
        sa.Column("name", sa.String(length=200), nullable=False),
        sa.Column("platform", sa.String(length=40), nullable=True),
        sa.Column("status", sa.String(length=20), nullable=False),
        sa.Column("started_on", sa.Date(), nullable=True),
        sa.Column("finished_on", sa.Date(), nullable=True),
        sa.Column("rating", sa.Integer(), nullable=True),
        sa.Column("note", sa.Text(), nullable=True),
        sa.Column("app_id", sa.String(length=40), nullable=True),
        sa.Column("created_at", sa.DateTime(), nullable=False),
        sa.Column("updated_at", sa.DateTime(), nullable=False),
        sa.Column("archived_at", sa.DateTime(), nullable=True),
        sa.CheckConstraint("status IN ('wishlist','playing','finished','shelved')", name="ck_games_status"),
        sa.CheckConstraint("rating IS NULL OR (rating >= 1 AND rating <= 10)", name="ck_games_rating"),
    )
    op.create_index("ix_games_id", "games", ["id"])


def downgrade() -> None:
    op.drop_index("ix_games_id", table_name="games")
    op.drop_table("games")
