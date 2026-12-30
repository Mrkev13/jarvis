"""quizzes

MRK-239: procvičovací testy z materiálů – tabulky `quiz_questions` (otázka, vzorová odpověď, možnosti, téma, odkaz na
materiál, revize), `quiz_attempts` (pokus a skóre) a `quiz_attempt_items` (kopie otázky v okamžiku testu + odpověď).
Jen nové tabulky, nic existujícího se nemění; downgrade je zahodí.

Revision ID: 0051_quizzes
Revises: 0050_personal_tasks
"""
from alembic import op
import sqlalchemy as sa

revision = "0051_quizzes"
down_revision = "0050_personal_tasks"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "quiz_questions",
        sa.Column("id", sa.Integer(), nullable=False),
        sa.Column("subject_id", sa.Integer(), nullable=True),
        sa.Column("topic", sa.String(length=120), nullable=True),
        sa.Column("kind", sa.String(length=10), nullable=False),
        sa.Column("prompt", sa.Text(), nullable=False),
        sa.Column("answer", sa.Text(), nullable=False),
        sa.Column("choices", sa.JSON(), nullable=True),
        sa.Column("correct_choice", sa.Integer(), nullable=True),
        sa.Column("material_id", sa.Integer(), nullable=True),
        sa.Column("source_note", sa.String(length=200), nullable=True),
        sa.Column("revision", sa.Integer(), nullable=False),
        sa.Column("active", sa.Boolean(), nullable=False),
        sa.Column("created_at", sa.DateTime(), nullable=False),
        sa.Column("updated_at", sa.DateTime(), nullable=False),
        sa.Column("archived_at", sa.DateTime(), nullable=True),
        sa.CheckConstraint("kind IN ('open', 'choice')", name="ck_quiz_questions_kind"),
        sa.ForeignKeyConstraint(["subject_id"], ["subjects.id"], ondelete="SET NULL"),
        sa.ForeignKeyConstraint(["material_id"], ["study_materials.id"], ondelete="SET NULL"),
        sa.PrimaryKeyConstraint("id"),
    )
    op.create_index(op.f("ix_quiz_questions_id"), "quiz_questions", ["id"], unique=False)
    op.create_index(op.f("ix_quiz_questions_subject_id"), "quiz_questions", ["subject_id"], unique=False)
    op.create_table(
        "quiz_attempts",
        sa.Column("id", sa.Integer(), nullable=False),
        sa.Column("status", sa.String(length=12), nullable=False),
        sa.Column("subject_id", sa.Integer(), nullable=True),
        sa.Column("topic", sa.String(length=120), nullable=True),
        sa.Column("question_count", sa.Integer(), nullable=False),
        sa.Column("correct_count", sa.Integer(), nullable=True),
        sa.Column("score_pct", sa.Integer(), nullable=True),
        sa.Column("started_at", sa.DateTime(), nullable=False),
        sa.Column("finished_at", sa.DateTime(), nullable=True),
        sa.CheckConstraint("status IN ('in_progress', 'finished')", name="ck_quiz_attempts_status"),
        sa.ForeignKeyConstraint(["subject_id"], ["subjects.id"], ondelete="SET NULL"),
        sa.PrimaryKeyConstraint("id"),
    )
    op.create_index(op.f("ix_quiz_attempts_id"), "quiz_attempts", ["id"], unique=False)
    op.create_table(
        "quiz_attempt_items",
        sa.Column("id", sa.Integer(), nullable=False),
        sa.Column("attempt_id", sa.Integer(), nullable=False),
        sa.Column("question_id", sa.Integer(), nullable=True),
        sa.Column("question_revision", sa.Integer(), nullable=False),
        sa.Column("position", sa.Integer(), nullable=False),
        sa.Column("kind", sa.String(length=10), nullable=False),
        sa.Column("prompt", sa.Text(), nullable=False),
        sa.Column("answer", sa.Text(), nullable=False),
        sa.Column("choices", sa.JSON(), nullable=True),
        sa.Column("correct_choice", sa.Integer(), nullable=True),
        sa.Column("topic", sa.String(length=120), nullable=True),
        sa.Column("material_id", sa.Integer(), nullable=True),
        sa.Column("source_note", sa.String(length=200), nullable=True),
        sa.Column("given_choice", sa.Integer(), nullable=True),
        sa.Column("given_text", sa.Text(), nullable=True),
        sa.Column("is_correct", sa.Boolean(), nullable=True),
        sa.Column("answered_at", sa.DateTime(), nullable=True),
        sa.ForeignKeyConstraint(["attempt_id"], ["quiz_attempts.id"], ondelete="RESTRICT"),
        sa.ForeignKeyConstraint(["question_id"], ["quiz_questions.id"], ondelete="SET NULL"),
        sa.ForeignKeyConstraint(["material_id"], ["study_materials.id"], ondelete="SET NULL"),
        sa.PrimaryKeyConstraint("id"),
    )
    op.create_index(op.f("ix_quiz_attempt_items_id"), "quiz_attempt_items", ["id"], unique=False)
    op.create_index(op.f("ix_quiz_attempt_items_attempt_id"), "quiz_attempt_items", ["attempt_id"], unique=False)
    op.create_index(op.f("ix_quiz_attempt_items_question_id"), "quiz_attempt_items", ["question_id"], unique=False)


def downgrade() -> None:
    op.drop_index(op.f("ix_quiz_attempt_items_question_id"), table_name="quiz_attempt_items")
    op.drop_index(op.f("ix_quiz_attempt_items_attempt_id"), table_name="quiz_attempt_items")
    op.drop_index(op.f("ix_quiz_attempt_items_id"), table_name="quiz_attempt_items")
    op.drop_table("quiz_attempt_items")
    op.drop_index(op.f("ix_quiz_attempts_id"), table_name="quiz_attempts")
    op.drop_table("quiz_attempts")
    op.drop_index(op.f("ix_quiz_questions_subject_id"), table_name="quiz_questions")
    op.drop_index(op.f("ix_quiz_questions_id"), table_name="quiz_questions")
    op.drop_table("quiz_questions")
