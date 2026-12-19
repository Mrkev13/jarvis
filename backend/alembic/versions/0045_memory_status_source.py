"""memory_status_source

MRK-111: stav platnosti a zdroj vzpomínky. Jen aditivní:
- `memories.status` NOT NULL se server_default 'confirmed' – existující vzpomínky jsou potvrzené (backfill bez UPDATE);
  CHECK na considered / confirmed / cancelled / superseded (statuses.MEMORY_STATUSES);
- `memories.source` (nullable; chat / manual / import, NULL = vznikla před MRK-111) + CHECK;
- `memories.source_at` (naive UTC, nullable) – kdy vzpomínka ze zdroje vznikla.
Nahrazení používá existující `supersedes_id` z 0030_memory_lifecycle (MRK-84).
Downgrade sloupce i CHECKy odebere (nahrazená / zrušená vzpomínka by pak byla zase platná – vrácení kódu je musí
předcházet stejně jako u jiných aditivních změn).

Revision ID: 0045_memory_status_source
Revises: 0044_finance_rules
"""
from alembic import op
import sqlalchemy as sa

revision = "0045_memory_status_source"
down_revision = "0044_finance_rules"
branch_labels = None
depends_on = None

STATUSES = ("considered", "confirmed", "cancelled", "superseded")
SOURCES = ("chat", "manual", "import")


def upgrade() -> None:
    with op.batch_alter_table("memories") as batch:
        batch.add_column(sa.Column("status", sa.String(length=20), nullable=False, server_default="confirmed"))
        batch.add_column(sa.Column("source", sa.String(length=20), nullable=True))
        batch.add_column(sa.Column("source_at", sa.DateTime(), nullable=True))
        batch.create_check_constraint(
            "ck_memories_status", "status IN (" + ", ".join(repr(s) for s in STATUSES) + ")")
        batch.create_check_constraint(
            "ck_memories_source", "source IS NULL OR source IN (" + ", ".join(repr(s) for s in SOURCES) + ")")


def downgrade() -> None:
    with op.batch_alter_table("memories") as batch:
        batch.drop_constraint("ck_memories_source", type_="check")
        batch.drop_constraint("ck_memories_status", type_="check")
        batch.drop_column("source_at")
        batch.drop_column("source")
        batch.drop_column("status")
