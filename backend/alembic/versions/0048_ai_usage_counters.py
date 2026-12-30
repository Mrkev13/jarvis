"""ai_usage_counters

MRK-258: lokální počítadlo volání AI modelu a tokenů za pražský den a měsíc (klíč období „d:YYYY-MM-DD" /
„m:YYYY-MM"). Slouží jako tvrdý limit před voláním modelu; jen čísla, žádný obsah. Jen aditivní změna; downgrade
tabulku zahodí (přijdeš jen o dnešní/měsíční počty – limit se tím na zbytek období vynuluje).

Revision ID: 0048_ai_usage_counters
Revises: 0047_life_admin
"""
from alembic import op
import sqlalchemy as sa

revision = "0048_ai_usage_counters"
down_revision = "0047_life_admin"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "ai_usage_counters",
        sa.Column("period", sa.String(length=12), nullable=False),
        sa.Column("calls", sa.Integer(), nullable=False),
        sa.Column("tokens", sa.BigInteger(), nullable=False),
        sa.Column("updated_at", sa.DateTime(), nullable=False),
        sa.PrimaryKeyConstraint("period"),
    )


def downgrade() -> None:
    op.drop_table("ai_usage_counters")
