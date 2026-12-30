"""calendar_google_links

MRK-144: projekce rozvrhu do Google kalendáře „Standa Hub“ – tabulka `calendar_google_links` (co Hub zapsal do
Googlu: deterministické ID události, skutečné iCalUID z Googlu, otisk obsahu, etag, výjimky, stav) a
`calendar_google_sync_state` (zapnuto, pozice ve frontě doménových událostí, poslední běh a úplné porovnání).
Jen nové tabulky, nic existujícího se nemění; downgrade je zahodí.

Revision ID: 0051_calendar_google_links
Revises: 0050_personal_tasks
"""
from alembic import op
import sqlalchemy as sa

revision = "0051_calendar_google_links"
down_revision = "0050_personal_tasks"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "calendar_google_links",
        sa.Column("id", sa.Integer(), nullable=False),
        sa.Column("kind", sa.String(length=20), nullable=False),
        sa.Column("hub_id", sa.Integer(), nullable=False),
        sa.Column("google_event_id", sa.String(length=100), nullable=False),
        sa.Column("ical_uid", sa.String(length=300), nullable=True),
        sa.Column("content_hash", sa.String(length=64), nullable=True),
        sa.Column("etag", sa.String(length=100), nullable=True),
        sa.Column("exception_keys", sa.Text(), nullable=True),
        sa.Column("synced_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("status", sa.String(length=10), nullable=False),
        sa.CheckConstraint("status IN ('active', 'deleted', 'error')", name="ck_calendar_google_links_status"),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint("kind", "hub_id", name="uq_calendar_google_links_kind_hub"),
    )
    op.create_index(op.f("ix_calendar_google_links_ical_uid"), "calendar_google_links", ["ical_uid"], unique=False)
    op.create_table(
        "calendar_google_sync_state",
        sa.Column("kind", sa.String(length=20), nullable=False),
        sa.Column("enabled", sa.Boolean(), nullable=False),
        sa.Column("cursor_event_id", sa.Integer(), nullable=False),
        sa.Column("last_sync_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("last_full_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False),
        sa.PrimaryKeyConstraint("kind"),
    )


def downgrade() -> None:
    op.drop_table("calendar_google_sync_state")
    op.drop_index(op.f("ix_calendar_google_links_ical_uid"), table_name="calendar_google_links")
    op.drop_table("calendar_google_links")
