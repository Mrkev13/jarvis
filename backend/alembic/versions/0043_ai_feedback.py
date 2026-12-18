"""ai_feedback

MRK-168: nahlášení špatné odpovědi Jarvise → regresní scénář.
- `messages.ai_trace` (Text, nullable) – strukturovaný souhrn, jak odpověď vznikla (route, názvy nástrojů po kolech,
  pending akce); bez promptu, argumentů a výsledků nástrojů. Staré zprávy zůstanou bez souhrnu.
- `ai_feedback_reports` – nahlášené odpovědi (dotaz, odpověď, souhrn, poznámka, stav, očekávané nástroje).
  Smazání zprávy (konverzace) nahlášení zachová a jen odpojí (SET NULL).
Jen aditivní změna; downgrade tabulku i sloupec zahodí (přijdeš o nahlášené odpovědi a souhrny).

Revision ID: 0043_ai_feedback
Revises: 0042_exam_prep
"""
from alembic import op
import sqlalchemy as sa

revision = "0043_ai_feedback"
down_revision = "0042_exam_prep"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("messages", sa.Column("ai_trace", sa.Text(), nullable=True))
    op.create_table(
        "ai_feedback_reports",
        sa.Column("id", sa.Integer(), nullable=False),
        sa.Column("message_id", sa.Integer(), nullable=True),
        sa.Column("question", sa.Text(), nullable=True),
        sa.Column("answer", sa.Text(), nullable=True),
        sa.Column("trace", sa.Text(), nullable=True),
        sa.Column("note", sa.Text(), nullable=True),
        sa.Column("status", sa.String(length=20), nullable=False),
        sa.Column("expected", sa.Text(), nullable=True),
        sa.Column("redacted", sa.Boolean(), nullable=False),
        sa.Column("created_at", sa.DateTime(), nullable=False),
        sa.Column("updated_at", sa.DateTime(), nullable=False),
        sa.ForeignKeyConstraint(["message_id"], ["messages.id"], ondelete="SET NULL"),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint("message_id"),
    )
    op.create_index("ix_ai_feedback_reports_status", "ai_feedback_reports", ["status"])


def downgrade() -> None:
    op.drop_index("ix_ai_feedback_reports_status", table_name="ai_feedback_reports")
    op.drop_table("ai_feedback_reports")
    op.drop_column("messages", "ai_trace")
