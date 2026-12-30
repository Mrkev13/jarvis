"""record_links

MRK-237: Propojování záznamů napříč moduly. Jen nová tabulka `record_links` (dvojice „typ + id" v kanonickém
pořadí, unikátní, bez odkazu na sebe) + indexy pro obě strany. Nic existujícího se nemění; downgrade ji zahodí.

Revision ID: 0052_record_links
Revises: 0051_personal_projects
"""
from alembic import op
import sqlalchemy as sa

revision = "0052_record_links"
down_revision = "0051_personal_projects"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "record_links",
        sa.Column("id", sa.Integer(), nullable=False),
        sa.Column("a_type", sa.String(length=40), nullable=False),
        sa.Column("a_id", sa.Integer(), nullable=False),
        sa.Column("b_type", sa.String(length=40), nullable=False),
        sa.Column("b_id", sa.Integer(), nullable=False),
        sa.Column("created_at", sa.DateTime(), nullable=False),
        sa.CheckConstraint("NOT (a_type = b_type AND a_id = b_id)", name="ck_record_links_not_self"),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint("a_type", "a_id", "b_type", "b_id", name="uq_record_links_pair"),
    )
    op.create_index(op.f("ix_record_links_id"), "record_links", ["id"], unique=False)
    op.create_index("ix_record_links_a", "record_links", ["a_type", "a_id"], unique=False)
    op.create_index("ix_record_links_b", "record_links", ["b_type", "b_id"], unique=False)


def downgrade() -> None:
    op.drop_index("ix_record_links_b", table_name="record_links")
    op.drop_index("ix_record_links_a", table_name="record_links")
    op.drop_index(op.f("ix_record_links_id"), table_name="record_links")
    op.drop_table("record_links")
