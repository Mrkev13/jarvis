"""jarvis_settings

MRK-184: nastavení Jarvise jako asistenta – nová tabulka `jarvis_settings` (klíč → ověřený JSON). Zatím jen klíč
`personality` (šest vlastností 0–100 %). Bez řádku platí výchozí hodnoty z kódu, takže tabulka startuje prázdná.
Jen aditivní změna; downgrade tabulku zahodí (přijdeš o uloženou osobnost, vrátí se výchozí).

Revision ID: 0041_jarvis_settings
Revises: 0040_watch_rules
"""
from alembic import op
import sqlalchemy as sa

revision = "0041_jarvis_settings"
down_revision = "0040_watch_rules"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "jarvis_settings",
        sa.Column("key", sa.String(length=50), nullable=False),
        sa.Column("value", sa.Text(), nullable=False),
        sa.Column("updated_at", sa.DateTime(), nullable=False),
        sa.PrimaryKeyConstraint("key"),
    )


def downgrade() -> None:
    op.drop_table("jarvis_settings")
