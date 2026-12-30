"""personal_projects

MRK-234: Osobní projekty – milníky a úkoly. Jen nové tabulky `personal_projects`, `project_milestones` a
`project_task_links` (odkaz na existující osobní úkol; úkol patří nejvýš jednomu projektu) + indexy. Nic
existujícího se nemění; downgrade tabulky zahodí.

Revision ID: 0051_personal_projects
Revises: 0050_personal_tasks
"""
from alembic import op
import sqlalchemy as sa

revision = "0051_personal_projects"
down_revision = "0050_personal_tasks"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "personal_projects",
        sa.Column("id", sa.Integer(), nullable=False),
        sa.Column("title", sa.String(length=200), nullable=False),
        sa.Column("status", sa.String(length=20), nullable=False),
        sa.Column("due_on", sa.Date(), nullable=True),
        sa.Column("note", sa.Text(), nullable=True),
        sa.Column("goal_id", sa.Integer(), nullable=True),
        sa.Column("created_at", sa.DateTime(), nullable=False),
        sa.Column("updated_at", sa.DateTime(), nullable=False),
        sa.Column("completed_at", sa.DateTime(), nullable=True),
        sa.Column("archived_at", sa.DateTime(), nullable=True),
        sa.CheckConstraint("status IN ('active', 'done')", name="ck_personal_projects_status"),
        sa.ForeignKeyConstraint(["goal_id"], ["goals.id"], ondelete="SET NULL"),
        sa.PrimaryKeyConstraint("id"),
    )
    op.create_index(op.f("ix_personal_projects_id"), "personal_projects", ["id"], unique=False)
    op.create_index(op.f("ix_personal_projects_goal_id"), "personal_projects", ["goal_id"], unique=False)
    op.create_table(
        "project_milestones",
        sa.Column("id", sa.Integer(), nullable=False),
        sa.Column("project_id", sa.Integer(), nullable=False),
        sa.Column("title", sa.String(length=200), nullable=False),
        sa.Column("due_on", sa.Date(), nullable=True),
        sa.Column("position", sa.Integer(), nullable=False),
        sa.Column("done_at", sa.DateTime(), nullable=True),
        sa.Column("created_at", sa.DateTime(), nullable=False),
        sa.Column("updated_at", sa.DateTime(), nullable=False),
        sa.ForeignKeyConstraint(["project_id"], ["personal_projects.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("id"),
    )
    op.create_index(op.f("ix_project_milestones_id"), "project_milestones", ["id"], unique=False)
    op.create_index(op.f("ix_project_milestones_project_id"), "project_milestones", ["project_id"], unique=False)
    op.create_table(
        "project_task_links",
        sa.Column("id", sa.Integer(), nullable=False),
        sa.Column("project_id", sa.Integer(), nullable=False),
        sa.Column("task_id", sa.Integer(), nullable=False),
        sa.Column("created_at", sa.DateTime(), nullable=False),
        sa.ForeignKeyConstraint(["project_id"], ["personal_projects.id"], ondelete="CASCADE"),
        sa.ForeignKeyConstraint(["task_id"], ["personal_tasks.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint("task_id", name="uq_project_task_links_task"),
    )
    op.create_index(op.f("ix_project_task_links_id"), "project_task_links", ["id"], unique=False)
    op.create_index(op.f("ix_project_task_links_project_id"), "project_task_links", ["project_id"], unique=False)


def downgrade() -> None:
    op.drop_index(op.f("ix_project_task_links_project_id"), table_name="project_task_links")
    op.drop_index(op.f("ix_project_task_links_id"), table_name="project_task_links")
    op.drop_table("project_task_links")
    op.drop_index(op.f("ix_project_milestones_project_id"), table_name="project_milestones")
    op.drop_index(op.f("ix_project_milestones_id"), table_name="project_milestones")
    op.drop_table("project_milestones")
    op.drop_index(op.f("ix_personal_projects_goal_id"), table_name="personal_projects")
    op.drop_index(op.f("ix_personal_projects_id"), table_name="personal_projects")
    op.drop_table("personal_projects")
