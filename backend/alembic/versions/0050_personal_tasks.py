"""personal_tasks

MRK-233: osobní úkoly mimo školu – tabulka `personal_tasks` (název, stav open/done, priorita, termín, poznámka,
odhad v minutách, volitelný cíl a navázaná připomínka; archivace `archived_at`). Jen nová tabulka, nic existujícího se
nemění; downgrade ji zahodí.

Revision ID: 0050_personal_tasks
Revises: 0049_integration_sync_states
"""
from alembic import op
import sqlalchemy as sa

revision = "0050_personal_tasks"
down_revision = "0049_integration_sync_states"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "personal_tasks",
        sa.Column("id", sa.Integer(), nullable=False),
        sa.Column("title", sa.String(length=200), nullable=False),
        sa.Column("status", sa.String(length=20), nullable=False),
        sa.Column("priority", sa.String(length=20), nullable=False),
        sa.Column("due_on", sa.Date(), nullable=True),
        sa.Column("note", sa.Text(), nullable=True),
        sa.Column("estimate_minutes", sa.Integer(), nullable=True),
        sa.Column("goal_id", sa.Integer(), nullable=True),
        sa.Column("reminder_id", sa.Integer(), nullable=True),
        sa.Column("created_at", sa.DateTime(), nullable=False),
        sa.Column("updated_at", sa.DateTime(), nullable=False),
        sa.Column("completed_at", sa.DateTime(), nullable=True),
        sa.Column("archived_at", sa.DateTime(), nullable=True),
        sa.CheckConstraint("status IN ('open', 'done')", name="ck_personal_tasks_status"),
        sa.CheckConstraint("priority IN ('low', 'normal', 'high')", name="ck_personal_tasks_priority"),
        sa.CheckConstraint("estimate_minutes IS NULL OR estimate_minutes > 0", name="ck_personal_tasks_estimate"),
        sa.ForeignKeyConstraint(["goal_id"], ["goals.id"], ondelete="SET NULL"),
        sa.ForeignKeyConstraint(["reminder_id"], ["reminders.id"], ondelete="SET NULL"),
        sa.PrimaryKeyConstraint("id"),
    )
    op.create_index(op.f("ix_personal_tasks_id"), "personal_tasks", ["id"], unique=False)
    op.create_index(op.f("ix_personal_tasks_due_on"), "personal_tasks", ["due_on"], unique=False)
    op.create_index(op.f("ix_personal_tasks_goal_id"), "personal_tasks", ["goal_id"], unique=False)
    op.create_index(op.f("ix_personal_tasks_reminder_id"), "personal_tasks", ["reminder_id"], unique=False)


def downgrade() -> None:
    op.drop_index(op.f("ix_personal_tasks_reminder_id"), table_name="personal_tasks")
    op.drop_index(op.f("ix_personal_tasks_goal_id"), table_name="personal_tasks")
    op.drop_index(op.f("ix_personal_tasks_due_on"), table_name="personal_tasks")
    op.drop_index(op.f("ix_personal_tasks_id"), table_name="personal_tasks")
    op.drop_table("personal_tasks")
