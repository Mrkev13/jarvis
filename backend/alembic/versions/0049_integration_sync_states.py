"""integration_sync_states

MRK-247: stav synchronizace externích integrací (kalendáře ICS, Moodle materiály, trading, WoT …) – jeden řádek na
klíč integrace: poslední pokus, poslední úspěch, poslední selhání, kategorie chyby (kód, nikdy text odpovědi) a počet
selhání po sobě. Čerstvost dat se počítá jen z posledního úspěchu. Jen aditivní změna; downgrade tabulku zahodí
(přijdeš jen o historii stavu – další synchronizace ho založí znovu).

Revision ID: 0049_integration_sync_states
Revises: 0048_ai_usage_counters
"""
from alembic import op
import sqlalchemy as sa

revision = "0049_integration_sync_states"
down_revision = "0048_ai_usage_counters"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "integration_sync_states",
        sa.Column("key", sa.String(length=60), nullable=False),
        sa.Column("last_attempt_at", sa.DateTime(), nullable=True),
        sa.Column("last_success_at", sa.DateTime(), nullable=True),
        sa.Column("last_failure_at", sa.DateTime(), nullable=True),
        sa.Column("last_error", sa.String(length=60), nullable=True),
        sa.Column("consecutive_failures", sa.Integer(), nullable=False, server_default="0"),
        sa.PrimaryKeyConstraint("key"),
    )


def downgrade() -> None:
    op.drop_table("integration_sync_states")
