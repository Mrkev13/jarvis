"""life_admin

MRK-34: Life Admin – tabulky `life_subscriptions` (předplatná a pravidelné platby, částka v haléřích + měna) a
`life_documents` (doklady s koncem platnosti). Jen nové tabulky, nic existujícího se nemění; downgrade je zahodí.

Revision ID: 0047_life_admin
Revises: 0046_ai_call_metrics
"""
from alembic import op
import sqlalchemy as sa

revision = "0047_life_admin"
down_revision = "0046_ai_call_metrics"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "life_subscriptions",
        sa.Column("id", sa.Integer(), nullable=False),
        sa.Column("name", sa.String(length=120), nullable=False),
        sa.Column("amount_minor", sa.Integer(), nullable=False),
        sa.Column("currency", sa.String(length=3), nullable=False),
        sa.Column("interval", sa.String(length=20), nullable=False),
        sa.Column("next_charge", sa.Date(), nullable=False),
        sa.Column("category", sa.String(length=60), nullable=True),
        sa.Column("cancel_by", sa.Date(), nullable=True),
        sa.Column("note", sa.Text(), nullable=True),
        sa.Column("active", sa.Boolean(), nullable=False),
        sa.Column("created_at", sa.DateTime(), nullable=False),
        sa.Column("archived_at", sa.DateTime(), nullable=True),
        sa.CheckConstraint("interval IN ('weekly', 'monthly', 'quarterly', 'yearly')",
                           name="ck_life_subscriptions_interval"),
        sa.CheckConstraint("amount_minor >= 0", name="ck_life_subscriptions_amount"),
        sa.PrimaryKeyConstraint("id"),
    )
    op.create_index(op.f("ix_life_subscriptions_id"), "life_subscriptions", ["id"], unique=False)
    op.create_table(
        "life_documents",
        sa.Column("id", sa.Integer(), nullable=False),
        sa.Column("name", sa.String(length=120), nullable=False),
        sa.Column("kind", sa.String(length=30), nullable=False),
        sa.Column("expires_on", sa.Date(), nullable=False),
        sa.Column("remind_days", sa.Integer(), nullable=False),
        sa.Column("note", sa.Text(), nullable=True),
        sa.Column("active", sa.Boolean(), nullable=False),
        sa.Column("created_at", sa.DateTime(), nullable=False),
        sa.Column("archived_at", sa.DateTime(), nullable=True),
        sa.CheckConstraint(
            "kind IN ('id_card', 'passport', 'driving_licence', 'insurance', 'car_inspection', 'warranty', 'other')",
            name="ck_life_documents_kind"),
        sa.CheckConstraint("remind_days >= 0", name="ck_life_documents_remind_days"),
        sa.PrimaryKeyConstraint("id"),
    )
    op.create_index(op.f("ix_life_documents_id"), "life_documents", ["id"], unique=False)


def downgrade() -> None:
    op.drop_index(op.f("ix_life_documents_id"), table_name="life_documents")
    op.drop_table("life_documents")
    op.drop_index(op.f("ix_life_subscriptions_id"), table_name="life_subscriptions")
    op.drop_table("life_subscriptions")
