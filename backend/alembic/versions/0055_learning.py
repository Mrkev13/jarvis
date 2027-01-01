"""learning

MRK-253: vzdělávání mimo školu – tabulky `learning_items` (dovednost / kurz / certifikace, stav, odkaz na doklad,
volitelný cíl), `learning_milestones` (ověřitelné milníky) a `learning_time_entries` (ručně zapsaný čas).
Jen nové tabulky, nic existujícího se nemění (školní data ČZU zůstávají zvlášť); downgrade je zahodí.

Revision ID: 0055_learning
Revises: 0054_calendar_google_links
"""
from alembic import op
import sqlalchemy as sa

revision = "0055_learning"
down_revision = "0054_calendar_google_links"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "learning_items",
        sa.Column("id", sa.Integer(), nullable=False),
        sa.Column("kind", sa.String(length=20), nullable=False),
        sa.Column("title", sa.String(length=200), nullable=False),
        sa.Column("provider", sa.String(length=120), nullable=True),
        sa.Column("status", sa.String(length=20), nullable=False),
        sa.Column("url", sa.String(length=500), nullable=True),
        sa.Column("credential_id", sa.String(length=120), nullable=True),
        sa.Column("goal_id", sa.Integer(), nullable=True),
        sa.Column("started_on", sa.Date(), nullable=True),
        sa.Column("completed_on", sa.Date(), nullable=True),
        sa.Column("valid_until", sa.Date(), nullable=True),
        sa.Column("note", sa.Text(), nullable=True),
        sa.Column("created_at", sa.DateTime(), nullable=False),
        sa.Column("updated_at", sa.DateTime(), nullable=False),
        sa.Column("archived_at", sa.DateTime(), nullable=True),
        sa.CheckConstraint("kind IN ('skill', 'course', 'certification')", name="ck_learning_items_kind"),
        sa.CheckConstraint("status IN ('planned', 'in_progress', 'paused', 'completed', 'dropped')",
                           name="ck_learning_items_status"),
        sa.ForeignKeyConstraint(["goal_id"], ["goals.id"], ondelete="SET NULL"),
        sa.PrimaryKeyConstraint("id"),
    )
    op.create_index(op.f("ix_learning_items_id"), "learning_items", ["id"], unique=False)
    op.create_index(op.f("ix_learning_items_goal_id"), "learning_items", ["goal_id"], unique=False)
    op.create_table(
        "learning_milestones",
        sa.Column("id", sa.Integer(), nullable=False),
        sa.Column("item_id", sa.Integer(), nullable=False),
        sa.Column("title", sa.String(length=200), nullable=False),
        sa.Column("evidence_url", sa.String(length=500), nullable=True),
        sa.Column("done_on", sa.Date(), nullable=True),
        sa.Column("position", sa.Integer(), nullable=False),
        sa.Column("created_at", sa.DateTime(), nullable=False),
        sa.ForeignKeyConstraint(["item_id"], ["learning_items.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("id"),
    )
    op.create_index(op.f("ix_learning_milestones_id"), "learning_milestones", ["id"], unique=False)
    op.create_index(op.f("ix_learning_milestones_item_id"), "learning_milestones", ["item_id"], unique=False)
    op.create_table(
        "learning_time_entries",
        sa.Column("id", sa.Integer(), nullable=False),
        sa.Column("item_id", sa.Integer(), nullable=False),
        sa.Column("day", sa.Date(), nullable=False),
        sa.Column("minutes", sa.Integer(), nullable=False),
        sa.Column("note", sa.String(length=200), nullable=True),
        sa.Column("created_at", sa.DateTime(), nullable=False),
        sa.CheckConstraint("minutes > 0 AND minutes <= 1440", name="ck_learning_time_entries_minutes"),
        sa.ForeignKeyConstraint(["item_id"], ["learning_items.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("id"),
    )
    op.create_index(op.f("ix_learning_time_entries_id"), "learning_time_entries", ["id"], unique=False)
    op.create_index(op.f("ix_learning_time_entries_item_id"), "learning_time_entries", ["item_id"], unique=False)


def downgrade() -> None:
    op.drop_index(op.f("ix_learning_time_entries_item_id"), table_name="learning_time_entries")
    op.drop_index(op.f("ix_learning_time_entries_id"), table_name="learning_time_entries")
    op.drop_table("learning_time_entries")
    op.drop_index(op.f("ix_learning_milestones_item_id"), table_name="learning_milestones")
    op.drop_index(op.f("ix_learning_milestones_id"), table_name="learning_milestones")
    op.drop_table("learning_milestones")
    op.drop_index(op.f("ix_learning_items_goal_id"), table_name="learning_items")
    op.drop_index(op.f("ix_learning_items_id"), table_name="learning_items")
    op.drop_table("learning_items")
