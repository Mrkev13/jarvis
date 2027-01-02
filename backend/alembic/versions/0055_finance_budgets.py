"""finance_budgets

MRK-255: kategoriální měsíční rozpočty Financí – tabulka `finance_budgets` (limit výdajové kategorie platný od měsíce
do další změny; NULL = bez limitu od měsíce). Čerpání se neukládá (počítá se z ledgeru). Nic do AI (MRK-60).
Jen nová tabulka, nic existujícího se nemění; downgrade ji zahodí.

Revision ID: 0055_finance_budgets
Revises: 0054_calendar_google_links
"""
from alembic import op
import sqlalchemy as sa

revision = "0055_finance_budgets"
down_revision = "0054_calendar_google_links"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "finance_budgets",
        sa.Column("id", sa.Integer(), nullable=False),
        sa.Column("category_id", sa.Integer(), nullable=False),
        sa.Column("valid_from", sa.Date(), nullable=False),
        sa.Column("limit_minor", sa.BigInteger(), nullable=True),
        sa.Column("currency", sa.String(length=3), nullable=False),
        sa.Column("created_at", sa.DateTime(), nullable=False),
        sa.Column("updated_at", sa.DateTime(), nullable=False),
        sa.CheckConstraint("limit_minor IS NULL OR limit_minor > 0", name="ck_finance_budgets_limit"),
        sa.CheckConstraint("length(currency) = 3", name="ck_finance_budgets_currency"),
        sa.ForeignKeyConstraint(["category_id"], ["finance_categories.id"], ondelete="RESTRICT"),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint("category_id", "valid_from", name="uq_finance_budgets_category_month"),
    )
    op.create_index("ix_finance_budgets_category_id", "finance_budgets", ["category_id"])


def downgrade() -> None:
    op.drop_index("ix_finance_budgets_category_id", table_name="finance_budgets")
    op.drop_table("finance_budgets")
