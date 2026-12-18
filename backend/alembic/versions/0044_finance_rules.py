"""finance_rules

MRK-65: deterministická pravidla kategorizace Finance.
- `finance_rules.rule_type` (merchant_exact / merchant_contains / description_contains / counterparty_account / vs),
  `description` (lidský popis pravidla) a `updated_at`. Tabulka je zatím prázdná (žádné UI ani API pravidel
  před MRK-65); existující řádky dostanou `description_contains`.
- `finance_transactions.rule_id` – které pravidlo nastavilo systémovou kategorii (detail „odkud kategorie je“).
Jen aditivní změna. Downgrade sloupce zahodí (pravidla zůstanou jako `match_type` + `pattern`, transakce přijdou
jen o odkaz na pravidlo, kategorie zůstanou).

Revision ID: 0044_finance_rules
Revises: 0043_ai_feedback
"""
from alembic import op
import sqlalchemy as sa

revision = "0044_finance_rules"
down_revision = "0043_ai_feedback"
branch_labels = None
depends_on = None

RULE_TYPES = ("merchant_exact", "merchant_contains", "description_contains", "counterparty_account", "vs")


def upgrade() -> None:
    with op.batch_alter_table("finance_rules") as batch:
        batch.add_column(sa.Column("rule_type", sa.String(length=30), nullable=False,
                                   server_default="description_contains"))
        batch.add_column(sa.Column("description", sa.String(length=120), nullable=True))
        batch.add_column(sa.Column("updated_at", sa.DateTime(), nullable=True))
        batch.create_check_constraint(
            "ck_finance_rules_rule_type", "rule_type IN (" + ", ".join(repr(t) for t in RULE_TYPES) + ")")
    with op.batch_alter_table("finance_rules") as batch:
        batch.alter_column("rule_type", server_default=None)
    with op.batch_alter_table("finance_transactions") as batch:
        batch.add_column(sa.Column("rule_id", sa.Integer(), nullable=True))
        batch.create_foreign_key("fk_finance_transactions_rule_id", "finance_rules", ["rule_id"], ["id"],
                                 ondelete="RESTRICT")


def downgrade() -> None:
    with op.batch_alter_table("finance_transactions") as batch:
        batch.drop_constraint("fk_finance_transactions_rule_id", type_="foreignkey")
        batch.drop_column("rule_id")
    with op.batch_alter_table("finance_rules") as batch:
        batch.drop_constraint("ck_finance_rules_rule_type", type_="check")
        batch.drop_column("updated_at")
        batch.drop_column("description")
        batch.drop_column("rule_type")
