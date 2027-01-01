"""printing

MRK-252: 3D tisk – tabulky `print_models` (model / projekt: název, zdrojový odkaz, materiál, poznámka, stav,
metadata souboru modelu, archivace) a `print_attempts` (pokus o tisk: den, materiál, počet, odhad a skutečná doba,
stav, výsledek, volitelný ruční náklad). Jen nové tabulky, nic existujícího se nemění; downgrade je zahodí.

Revision ID: 0055_printing
Revises: 0054_calendar_google_links
"""
from alembic import op
import sqlalchemy as sa

revision = "0055_printing"
down_revision = "0054_calendar_google_links"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "print_models",
        sa.Column("id", sa.Integer(), nullable=False),
        sa.Column("name", sa.String(length=200), nullable=False),
        sa.Column("source_url", sa.String(length=500), nullable=True),
        sa.Column("material", sa.String(length=40), nullable=True),
        sa.Column("note", sa.Text(), nullable=True),
        sa.Column("status", sa.String(length=20), nullable=False),
        sa.Column("file_stored", sa.String(length=80), nullable=True),
        sa.Column("file_name", sa.String(length=255), nullable=True),
        sa.Column("file_type", sa.String(length=10), nullable=True),
        sa.Column("file_size", sa.Integer(), nullable=True),
        sa.Column("created_at", sa.DateTime(), nullable=False),
        sa.Column("updated_at", sa.DateTime(), nullable=False),
        sa.Column("archived_at", sa.DateTime(), nullable=True),
        sa.CheckConstraint("status IN ('idea', 'ready', 'printed')", name="ck_print_models_status"),
        sa.CheckConstraint("file_size IS NULL OR file_size > 0", name="ck_print_models_file_size"),
        sa.PrimaryKeyConstraint("id"),
    )
    op.create_index(op.f("ix_print_models_id"), "print_models", ["id"], unique=False)
    op.create_table(
        "print_attempts",
        sa.Column("id", sa.Integer(), nullable=False),
        sa.Column("model_id", sa.Integer(), nullable=False),
        sa.Column("printed_on", sa.Date(), nullable=False),
        sa.Column("material", sa.String(length=40), nullable=True),
        sa.Column("quantity", sa.Integer(), nullable=False),
        sa.Column("estimated_minutes", sa.Integer(), nullable=True),
        sa.Column("actual_minutes", sa.Integer(), nullable=True),
        sa.Column("status", sa.String(length=20), nullable=False),
        sa.Column("result_note", sa.Text(), nullable=True),
        sa.Column("cost_czk", sa.Numeric(precision=10, scale=2), nullable=True),
        sa.Column("created_at", sa.DateTime(), nullable=False),
        sa.Column("updated_at", sa.DateTime(), nullable=False),
        sa.CheckConstraint("status IN ('planned', 'printing', 'success', 'failed', 'cancelled')",
                           name="ck_print_attempts_status"),
        sa.CheckConstraint("quantity > 0", name="ck_print_attempts_quantity"),
        sa.CheckConstraint("estimated_minutes IS NULL OR estimated_minutes > 0", name="ck_print_attempts_estimate"),
        sa.CheckConstraint("actual_minutes IS NULL OR actual_minutes > 0", name="ck_print_attempts_actual"),
        sa.CheckConstraint("cost_czk IS NULL OR cost_czk >= 0", name="ck_print_attempts_cost"),
        sa.ForeignKeyConstraint(["model_id"], ["print_models.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("id"),
    )
    op.create_index(op.f("ix_print_attempts_id"), "print_attempts", ["id"], unique=False)
    op.create_index(op.f("ix_print_attempts_model_id"), "print_attempts", ["model_id"], unique=False)
    op.create_index(op.f("ix_print_attempts_printed_on"), "print_attempts", ["printed_on"], unique=False)


def downgrade() -> None:
    op.drop_index(op.f("ix_print_attempts_printed_on"), table_name="print_attempts")
    op.drop_index(op.f("ix_print_attempts_model_id"), table_name="print_attempts")
    op.drop_index(op.f("ix_print_attempts_id"), table_name="print_attempts")
    op.drop_table("print_attempts")
    op.drop_index(op.f("ix_print_models_id"), table_name="print_models")
    op.drop_table("print_models")
