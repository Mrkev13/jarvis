"""fitness_football

MRK-251: fotbalová evidence zápasů a tréninků v modulu Fitness – tabulka `fitness_football_entries` (druh, datum,
účast, pozice, minuty, soupeř, poznámka, volitelný odkaz na existující trénink / rehabilitaci, archivace).
Jen nová tabulka, nic existujícího se nemění; downgrade ji zahodí.

Revision ID: 0055_fitness_football
Revises: 0054_calendar_google_links
"""
from alembic import op
import sqlalchemy as sa

revision = "0055_fitness_football"
down_revision = "0054_calendar_google_links"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "fitness_football_entries",
        sa.Column("id", sa.Integer(), nullable=False),
        sa.Column("kind", sa.String(length=20), nullable=False),
        sa.Column("played_on", sa.Date(), nullable=False),
        sa.Column("attended", sa.Boolean(), nullable=False),
        sa.Column("position", sa.String(length=40), nullable=True),
        sa.Column("minutes", sa.Integer(), nullable=True),
        sa.Column("opponent", sa.String(length=120), nullable=True),
        sa.Column("notes", sa.Text(), nullable=True),
        sa.Column("workout_id", sa.Integer(), nullable=True),
        sa.Column("rehab_session_id", sa.Integer(), nullable=True),
        sa.Column("created_at", sa.DateTime(), nullable=False),
        sa.Column("updated_at", sa.DateTime(), nullable=False),
        sa.Column("archived_at", sa.DateTime(), nullable=True),
        sa.CheckConstraint("kind IN ('match', 'training')", name="ck_fitness_football_kind"),
        sa.CheckConstraint("minutes IS NULL OR (minutes >= 0 AND minutes <= 300)", name="ck_fitness_football_minutes"),
        sa.CheckConstraint("attended OR minutes IS NULL OR minutes = 0", name="ck_fitness_football_absent_minutes"),
        sa.ForeignKeyConstraint(["workout_id"], ["fitness_workouts.id"], ondelete="RESTRICT"),
        sa.ForeignKeyConstraint(["rehab_session_id"], ["fitness_rehab_sessions.id"], ondelete="RESTRICT"),
        sa.PrimaryKeyConstraint("id"),
    )
    op.create_index("ix_fitness_football_entries_played_on", "fitness_football_entries", ["played_on"])
    op.create_index("ix_fitness_football_entries_workout_id", "fitness_football_entries", ["workout_id"])
    op.create_index("ix_fitness_football_entries_rehab_session_id", "fitness_football_entries", ["rehab_session_id"])


def downgrade() -> None:
    op.drop_index("ix_fitness_football_entries_rehab_session_id", table_name="fitness_football_entries")
    op.drop_index("ix_fitness_football_entries_workout_id", table_name="fitness_football_entries")
    op.drop_index("ix_fitness_football_entries_played_on", table_name="fitness_football_entries")
    op.drop_table("fitness_football_entries")
