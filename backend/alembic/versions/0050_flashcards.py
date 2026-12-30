"""flashcards

MRK-238: studijní kartičky – tabulky `flashcard_decks` (sady podle předmětu/tématu), `flashcards` (kartička + stav
deterministického plánu opakování) a `flashcard_reviews` (neměnná historie opakování). Jen nové tabulky, nic
existujícího se nemění; downgrade je zahodí.

Revision ID: 0050_flashcards
Revises: 0049_integration_sync_states
"""
from alembic import op
import sqlalchemy as sa

revision = "0050_flashcards"
down_revision = "0049_integration_sync_states"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "flashcard_decks",
        sa.Column("id", sa.Integer(), nullable=False),
        sa.Column("name", sa.String(length=120), nullable=False),
        sa.Column("subject_id", sa.Integer(), nullable=True),
        sa.Column("topic", sa.String(length=120), nullable=True),
        sa.Column("active", sa.Boolean(), nullable=False),
        sa.Column("created_at", sa.DateTime(), nullable=False),
        sa.Column("archived_at", sa.DateTime(), nullable=True),
        sa.ForeignKeyConstraint(["subject_id"], ["subjects.id"], ondelete="SET NULL"),
        sa.PrimaryKeyConstraint("id"),
    )
    op.create_index(op.f("ix_flashcard_decks_id"), "flashcard_decks", ["id"], unique=False)
    op.create_index(op.f("ix_flashcard_decks_subject_id"), "flashcard_decks", ["subject_id"], unique=False)
    op.create_table(
        "flashcards",
        sa.Column("id", sa.Integer(), nullable=False),
        sa.Column("deck_id", sa.Integer(), nullable=False),
        sa.Column("front", sa.Text(), nullable=False),
        sa.Column("back", sa.Text(), nullable=False),
        sa.Column("topic", sa.String(length=120), nullable=True),
        sa.Column("material_id", sa.Integer(), nullable=True),
        sa.Column("source_note", sa.String(length=200), nullable=True),
        sa.Column("interval_days", sa.Integer(), nullable=False),
        sa.Column("ease_permille", sa.Integer(), nullable=False),
        sa.Column("repetitions", sa.Integer(), nullable=False),
        sa.Column("reviews_total", sa.Integer(), nullable=False),
        sa.Column("due_on", sa.Date(), nullable=False),
        sa.Column("last_reviewed_at", sa.DateTime(), nullable=True),
        sa.Column("active", sa.Boolean(), nullable=False),
        sa.Column("created_at", sa.DateTime(), nullable=False),
        sa.Column("archived_at", sa.DateTime(), nullable=True),
        sa.CheckConstraint("interval_days >= 0", name="ck_flashcards_interval"),
        sa.CheckConstraint("ease_permille >= 1300", name="ck_flashcards_ease"),
        sa.CheckConstraint("repetitions >= 0", name="ck_flashcards_repetitions"),
        sa.ForeignKeyConstraint(["deck_id"], ["flashcard_decks.id"], ondelete="RESTRICT"),
        sa.ForeignKeyConstraint(["material_id"], ["study_materials.id"], ondelete="SET NULL"),
        sa.PrimaryKeyConstraint("id"),
    )
    op.create_index(op.f("ix_flashcards_id"), "flashcards", ["id"], unique=False)
    op.create_index(op.f("ix_flashcards_deck_id"), "flashcards", ["deck_id"], unique=False)
    op.create_table(
        "flashcard_reviews",
        sa.Column("id", sa.Integer(), nullable=False),
        sa.Column("card_id", sa.Integer(), nullable=False),
        sa.Column("reviewed_at", sa.DateTime(), nullable=False),
        sa.Column("reviewed_on", sa.Date(), nullable=False),
        sa.Column("grade", sa.String(length=10), nullable=False),
        sa.Column("interval_before", sa.Integer(), nullable=False),
        sa.Column("interval_after", sa.Integer(), nullable=False),
        sa.Column("ease_before", sa.Integer(), nullable=False),
        sa.Column("ease_after", sa.Integer(), nullable=False),
        sa.Column("due_after", sa.Date(), nullable=False),
        sa.CheckConstraint("grade IN ('again', 'hard', 'good', 'easy')", name="ck_flashcard_reviews_grade"),
        sa.ForeignKeyConstraint(["card_id"], ["flashcards.id"], ondelete="RESTRICT"),
        sa.PrimaryKeyConstraint("id"),
    )
    op.create_index(op.f("ix_flashcard_reviews_id"), "flashcard_reviews", ["id"], unique=False)
    op.create_index(op.f("ix_flashcard_reviews_card_id"), "flashcard_reviews", ["card_id"], unique=False)


def downgrade() -> None:
    op.drop_index(op.f("ix_flashcard_reviews_card_id"), table_name="flashcard_reviews")
    op.drop_index(op.f("ix_flashcard_reviews_id"), table_name="flashcard_reviews")
    op.drop_table("flashcard_reviews")
    op.drop_index(op.f("ix_flashcards_deck_id"), table_name="flashcards")
    op.drop_index(op.f("ix_flashcards_id"), table_name="flashcards")
    op.drop_table("flashcards")
    op.drop_index(op.f("ix_flashcard_decks_subject_id"), table_name="flashcard_decks")
    op.drop_index(op.f("ix_flashcard_decks_id"), table_name="flashcard_decks")
    op.drop_table("flashcard_decks")
