"""watch_rules

MRK-170: Proactive Engine – upozornění si pamatují pravidlo, odložení a způsob vyřešení
(`notifications.rule_id`, `snoozed_until`, `resolved_at`, `resolution`, `raised_at` = kdy upozornění dosáhlo
aktuální závažnosti – od něj se počítá způsobilost pro push) a nová tabulka `watch_rule_settings`
(zapnutí, push, parametry a stav posledního běhu pravidla). Jen aditivní změny: nové sloupce jsou nullable,
stávající upozornění zůstanou bez pravidla, dokud je engine nepřevezme. Downgrade sloupce i tabulku zahodí
(přijdeš o nastavení pravidel a historii vyřešení).

Revision ID: 0040_watch_rules
Revises: 0039_device_app_sessions
"""
from alembic import op
import sqlalchemy as sa

revision = "0040_watch_rules"
down_revision = "0039_device_app_sessions"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("notifications", sa.Column("rule_id", sa.String(length=80), nullable=True))
    op.add_column("notifications", sa.Column("snoozed_until", sa.DateTime(), nullable=True))
    op.add_column("notifications", sa.Column("resolved_at", sa.DateTime(), nullable=True))
    op.add_column("notifications", sa.Column("resolution", sa.String(length=20), nullable=True))
    op.add_column("notifications", sa.Column("raised_at", sa.DateTime(), nullable=True))
    op.create_index("ix_notifications_rule_id", "notifications", ["rule_id"], unique=False)
    op.create_table(
        "watch_rule_settings",
        sa.Column("rule_id", sa.String(length=80), nullable=False),
        sa.Column("enabled", sa.Boolean(), nullable=True),
        sa.Column("push", sa.Boolean(), nullable=True),
        sa.Column("params", sa.Text(), nullable=True),
        sa.Column("last_evaluated_at", sa.DateTime(), nullable=True),
        sa.Column("last_error", sa.String(length=80), nullable=True),
        sa.Column("updated_at", sa.DateTime(), nullable=True),
        sa.PrimaryKeyConstraint("rule_id"),
    )


def downgrade() -> None:
    op.drop_table("watch_rule_settings")
    op.drop_index("ix_notifications_rule_id", table_name="notifications")
    op.drop_column("notifications", "raised_at")
    op.drop_column("notifications", "resolution")
    op.drop_column("notifications", "resolved_at")
    op.drop_column("notifications", "snoozed_until")
    op.drop_column("notifications", "rule_id")
