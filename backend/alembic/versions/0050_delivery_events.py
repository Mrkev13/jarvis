"""delivery_events

MRK-248: historie doručení podle zařízení – každý pokus o předání push službě (pořadí, první / automatické /
ruční opakování, výsledek, kategorie chyby) a potvrzení ze zařízení (zobrazeno, kliknuto). Jen čísla, časy a kódy –
žádný obsah upozornění. Omezená retence (30 dní, maže aplikace). Jen aditivní změna; downgrade tabulku zahodí
(přijdeš jen o historii pokusů, samotná doručení v `deliveries` zůstanou).

Revision ID: 0050_delivery_events
Revises: 0049_integration_sync_states
"""
from alembic import op
import sqlalchemy as sa

revision = "0050_delivery_events"
down_revision = "0049_integration_sync_states"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "delivery_events",
        sa.Column("id", sa.Integer(), nullable=False),
        sa.Column("delivery_id", sa.Integer(), nullable=False),
        sa.Column("kind", sa.String(length=20), nullable=False),
        sa.Column("at", sa.DateTime(), nullable=False),
        sa.Column("attempt", sa.Integer(), nullable=True),
        sa.Column("trigger", sa.String(length=20), nullable=True),
        sa.Column("outcome", sa.String(length=20), nullable=True),
        sa.Column("error", sa.String(length=120), nullable=True),
        sa.PrimaryKeyConstraint("id"),
    )
    op.create_index("ix_delivery_events_delivery", "delivery_events", ["delivery_id", "id"])
    op.create_index("ix_delivery_events_at", "delivery_events", ["at"])


def downgrade() -> None:
    op.drop_index("ix_delivery_events_at", table_name="delivery_events")
    op.drop_index("ix_delivery_events_delivery", table_name="delivery_events")
    op.drop_table("delivery_events")
