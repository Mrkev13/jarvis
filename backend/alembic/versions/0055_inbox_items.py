"""inbox_items

MRK-235: Inbox – rychlý sběr a třídění. Jen nová tabulka `inbox_items` (text, odkaz, zdroj, stav
new/processed/archived, idempotentní `client_key`, odkaz na výsledný záznam). Nic existujícího se nemění;
downgrade tabulku zahodí.

Revision ID: 0055_inbox_items
Revises: 0054_calendar_google_links
"""
from alembic import op
import sqlalchemy as sa

revision = "0055_inbox_items"
down_revision = "0054_calendar_google_links"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "inbox_items",
        sa.Column("id", sa.Integer(), nullable=False),
        sa.Column("text", sa.Text(), nullable=False),
        sa.Column("url", sa.String(length=1000), nullable=True),
        sa.Column("source", sa.String(length=30), nullable=False),
        sa.Column("status", sa.String(length=20), nullable=False),
        sa.Column("client_key", sa.String(length=64), nullable=True),
        sa.Column("result_type", sa.String(length=50), nullable=True),
        sa.Column("result_id", sa.Integer(), nullable=True),
        sa.Column("created_at", sa.DateTime(), nullable=False),
        sa.Column("updated_at", sa.DateTime(), nullable=False),
        sa.Column("processed_at", sa.DateTime(), nullable=True),
        sa.Column("archived_at", sa.DateTime(), nullable=True),
        sa.CheckConstraint("status IN ('new', 'processed', 'archived')", name="ck_inbox_items_status"),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint("client_key"),
    )
    op.create_index(op.f("ix_inbox_items_id"), "inbox_items", ["id"], unique=False)
    op.create_index(op.f("ix_inbox_items_status"), "inbox_items", ["status"], unique=False)


def downgrade() -> None:
    op.drop_index(op.f("ix_inbox_items_status"), table_name="inbox_items")
    op.drop_index(op.f("ix_inbox_items_id"), table_name="inbox_items")
    op.drop_table("inbox_items")
