"""ai_call_metrics

MRK-85: metriky AI chatu – jeden řádek na požadavek: latence, počet volání LLM, kol nástrojů, tokeny, počty 429 a
chyb API, příznak selhání a kód trasy nástrojů. Žádný obsah. Retence 30 dní řeší hodinový job (ne migrace).
Jen aditivní změna; downgrade tabulku zahodí (přijdeš jen o historii metrik).

Revision ID: 0046_ai_call_metrics
Revises: 0045_memory_status_source
"""
from alembic import op
import sqlalchemy as sa

revision = "0046_ai_call_metrics"
down_revision = "0045_memory_status_source"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "ai_call_metrics",
        sa.Column("id", sa.Integer(), nullable=False),
        sa.Column("created_at", sa.DateTime(), nullable=False),
        sa.Column("latency_ms", sa.Integer(), nullable=False),
        sa.Column("llm_calls", sa.Integer(), nullable=False),
        sa.Column("tool_rounds", sa.Integer(), nullable=False),
        sa.Column("prompt_tokens", sa.Integer(), nullable=False),
        sa.Column("completion_tokens", sa.Integer(), nullable=False),
        sa.Column("rate_limited", sa.Integer(), nullable=False),
        sa.Column("api_errors", sa.Integer(), nullable=False),
        sa.Column("failed", sa.Boolean(), nullable=False),
        sa.Column("route", sa.String(length=30), nullable=True),
        sa.PrimaryKeyConstraint("id"),
    )
    op.create_index("ix_ai_call_metrics_created_at", "ai_call_metrics", ["created_at"])


def downgrade() -> None:
    op.drop_index("ix_ai_call_metrics_created_at", table_name="ai_call_metrics")
    op.drop_table("ai_call_metrics")
