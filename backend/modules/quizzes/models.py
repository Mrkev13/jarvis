"""Modely procvičovacích testů (MRK-239): otázky, pokusy a položky pokusu. Migrace 0051.

Položka pokusu (`quiz_attempt_items`) drží **kopii** otázky v okamžiku testu (text, odpověď, možnosti, téma, zdroj) –
pozdější oprava otázky tak nezmění historický výsledek. Otázka nese `revision` (+1 při každé změně obsahu), položka
si pamatuje, kterou revizi uživatel řešil. Skóre a slabá témata počítá kód. Nic se nemaže – otázky se archivují.
"""
from __future__ import annotations

from sqlalchemy import JSON, Boolean, CheckConstraint, Column, DateTime, ForeignKey, Integer, String, Text

from database import Base
from time_utils import utc_now

KINDS = ("open", "choice")
ATTEMPT_STATUSES = ("in_progress", "finished")


class QuizQuestion(Base):
    __tablename__ = "quiz_questions"
    __table_args__ = (CheckConstraint("kind IN ('open', 'choice')", name="ck_quiz_questions_kind"),)

    id = Column(Integer, primary_key=True, index=True)
    subject_id = Column(Integer, ForeignKey("subjects.id", ondelete="SET NULL"), nullable=True, index=True)
    topic = Column(String(120), nullable=True)
    kind = Column(String(10), nullable=False)
    prompt = Column(Text, nullable=False)
    answer = Column(Text, nullable=False)           # vzorová odpověď (u výběru vysvětlení / správná možnost)
    choices = Column(JSON, nullable=True)           # jen kind=choice: seznam 2–6 textů
    correct_choice = Column(Integer, nullable=True)  # jen kind=choice: index do `choices`
    # odkaz na materiál z Moodle (MRK-44) – jen existující záznam, nic vymyšleného
    material_id = Column(Integer, ForeignKey("study_materials.id", ondelete="SET NULL"), nullable=True)
    source_note = Column(String(200), nullable=True)
    revision = Column(Integer, nullable=False, default=1)
    active = Column(Boolean, nullable=False, default=True)
    created_at = Column(DateTime, nullable=False, default=utc_now)
    updated_at = Column(DateTime, nullable=False, default=utc_now)
    archived_at = Column(DateTime, nullable=True)


class QuizAttempt(Base):
    __tablename__ = "quiz_attempts"
    __table_args__ = (CheckConstraint("status IN ('in_progress', 'finished')", name="ck_quiz_attempts_status"),)

    id = Column(Integer, primary_key=True, index=True)
    status = Column(String(12), nullable=False, default="in_progress")
    subject_id = Column(Integer, ForeignKey("subjects.id", ondelete="SET NULL"), nullable=True)
    topic = Column(String(120), nullable=True)       # filtr, se kterým test vznikl
    question_count = Column(Integer, nullable=False)
    correct_count = Column(Integer, nullable=True)   # vyplní se při dokončení
    score_pct = Column(Integer, nullable=True)
    started_at = Column(DateTime, nullable=False, default=utc_now)
    finished_at = Column(DateTime, nullable=True)


class QuizAttemptItem(Base):
    """Otázka v konkrétním pokusu – kopie obsahu + odpověď uživatele. Po dokončení pokusu neměnná."""
    __tablename__ = "quiz_attempt_items"

    id = Column(Integer, primary_key=True, index=True)
    attempt_id = Column(Integer, ForeignKey("quiz_attempts.id", ondelete="RESTRICT"), nullable=False, index=True)
    question_id = Column(Integer, ForeignKey("quiz_questions.id", ondelete="SET NULL"), nullable=True, index=True)
    question_revision = Column(Integer, nullable=False)
    position = Column(Integer, nullable=False)
    kind = Column(String(10), nullable=False)
    prompt = Column(Text, nullable=False)
    answer = Column(Text, nullable=False)
    choices = Column(JSON, nullable=True)
    correct_choice = Column(Integer, nullable=True)
    topic = Column(String(120), nullable=True)
    material_id = Column(Integer, ForeignKey("study_materials.id", ondelete="SET NULL"), nullable=True)
    source_note = Column(String(200), nullable=True)
    given_choice = Column(Integer, nullable=True)
    given_text = Column(Text, nullable=True)
    is_correct = Column(Boolean, nullable=True)       # None = nedokončený pokus
    answered_at = Column(DateTime, nullable=True)
