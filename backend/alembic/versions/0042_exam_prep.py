"""exam_prep

MRK-172: příprava na zkoušky (Study Planner). Dvě nové tabulky:
- `exam_preps` – nastavení přípravy ke zkoušce (hodiny celkem, max denně, délka bloku, témata, čas připomínky),
  nejvýš jedno na zkoušku; smazání zkoušky ho smaže (CASCADE).
- `exam_prep_blocks` – potvrzené bloky učení (den, hodiny, téma, odkaz na připomínku, splněno).
Jen aditivní změna; downgrade obě tabulky zahodí (přijdeš o plány přípravy, připomínky bloků zůstanou).

Revision ID: 0042_exam_prep
Revises: 0041_jarvis_settings
"""
from alembic import op
import sqlalchemy as sa

revision = "0042_exam_prep"
down_revision = "0041_jarvis_settings"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "exam_preps",
        sa.Column("id", sa.Integer(), nullable=False),
        sa.Column("exam_id", sa.Integer(), nullable=False),
        sa.Column("hours_needed", sa.Float(), nullable=False),
        sa.Column("max_hours_per_day", sa.Float(), nullable=False),
        sa.Column("block_hours", sa.Float(), nullable=False),
        sa.Column("topics", sa.Text(), nullable=True),
        sa.Column("reminder_time", sa.String(length=5), nullable=False),
        sa.Column("created_at", sa.DateTime(), nullable=False),
        sa.Column("updated_at", sa.DateTime(), nullable=False),
        sa.CheckConstraint("hours_needed > 0 AND hours_needed <= 200", name="ck_exam_preps_hours"),
        sa.CheckConstraint("max_hours_per_day > 0 AND max_hours_per_day <= 12", name="ck_exam_preps_max_per_day"),
        sa.CheckConstraint("block_hours > 0 AND block_hours <= max_hours_per_day", name="ck_exam_preps_block"),
        sa.ForeignKeyConstraint(["exam_id"], ["exams.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint("exam_id"),
    )
    op.create_table(
        "exam_prep_blocks",
        sa.Column("id", sa.Integer(), nullable=False),
        sa.Column("prep_id", sa.Integer(), nullable=False),
        sa.Column("day", sa.Date(), nullable=False),
        sa.Column("hours", sa.Float(), nullable=False),
        sa.Column("topic", sa.String(length=200), nullable=True),
        sa.Column("reminder_id", sa.Integer(), nullable=True),
        sa.Column("done_at", sa.DateTime(), nullable=True),
        sa.Column("created_at", sa.DateTime(), nullable=False),
        sa.ForeignKeyConstraint(["prep_id"], ["exam_preps.id"], ondelete="CASCADE"),
        sa.ForeignKeyConstraint(["reminder_id"], ["reminders.id"], ondelete="SET NULL"),
        sa.PrimaryKeyConstraint("id"),
    )
    op.create_index("ix_exam_prep_blocks_prep_id", "exam_prep_blocks", ["prep_id"])


def downgrade() -> None:
    op.drop_index("ix_exam_prep_blocks_prep_id", table_name="exam_prep_blocks")
    op.drop_table("exam_prep_blocks")
    op.drop_table("exam_preps")
