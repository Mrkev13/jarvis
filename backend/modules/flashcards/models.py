"""Modely studijních kartiček (MRK-238): sady, kartičky a historie opakování. Migrace 0050.

Plán opakování je čistě deterministický (service.schedule) – stav kartičky (`interval_days`, `ease_permille`,
`repetitions`, `due_on`) je jen projekce historie `flashcard_reviews`, která se nikdy nemaže ani nepřepisuje.
Nic se nemaže: sada i kartička se jen archivují (`active` = False, `archived_at`).
"""
from __future__ import annotations

from sqlalchemy import Boolean, CheckConstraint, Column, Date, DateTime, ForeignKey, Integer, String, Text

from database import Base
from time_utils import utc_now

GRADES = ("again", "hard", "good", "easy")


class FlashcardDeck(Base):
    __tablename__ = "flashcard_decks"

    id = Column(Integer, primary_key=True, index=True)
    name = Column(String(120), nullable=False)
    subject_id = Column(Integer, ForeignKey("subjects.id", ondelete="SET NULL"), nullable=True, index=True)
    topic = Column(String(120), nullable=True)
    active = Column(Boolean, nullable=False, default=True)
    created_at = Column(DateTime, nullable=False, default=utc_now)
    archived_at = Column(DateTime, nullable=True)


class Flashcard(Base):
    __tablename__ = "flashcards"
    __table_args__ = (
        CheckConstraint("interval_days >= 0", name="ck_flashcards_interval"),
        CheckConstraint("ease_permille >= 1300", name="ck_flashcards_ease"),
        CheckConstraint("repetitions >= 0", name="ck_flashcards_repetitions"),
    )

    id = Column(Integer, primary_key=True, index=True)
    deck_id = Column(Integer, ForeignKey("flashcard_decks.id", ondelete="RESTRICT"), nullable=False, index=True)
    front = Column(Text, nullable=False)
    back = Column(Text, nullable=False)
    topic = Column(String(120), nullable=True)
    # odkaz na materiál z Moodle (MRK-44) – jen existující záznam, nic vymyšleného
    material_id = Column(Integer, ForeignKey("study_materials.id", ondelete="SET NULL"), nullable=True)
    source_note = Column(String(200), nullable=True)  # např. „slajd 12“, „kap. 3.2“
    interval_days = Column(Integer, nullable=False, default=0)
    ease_permille = Column(Integer, nullable=False, default=2500)  # 2,5 = 2500 (celá čísla, žádný Float)
    repetitions = Column(Integer, nullable=False, default=0)       # úspěšná opakování v řadě
    reviews_total = Column(Integer, nullable=False, default=0)     # stale check: počet opakování, které klient viděl
    due_on = Column(Date, nullable=False)                          # pražský den dalšího opakování
    last_reviewed_at = Column(DateTime, nullable=True)
    active = Column(Boolean, nullable=False, default=True)
    created_at = Column(DateTime, nullable=False, default=utc_now)
    archived_at = Column(DateTime, nullable=True)


class FlashcardReview(Base):
    """Jedno opakování – neměnná historie (z ní jde stav kartičky kdykoli přepočítat)."""
    __tablename__ = "flashcard_reviews"
    __table_args__ = (
        CheckConstraint("grade IN ('again', 'hard', 'good', 'easy')", name="ck_flashcard_reviews_grade"),
    )

    id = Column(Integer, primary_key=True, index=True)
    card_id = Column(Integer, ForeignKey("flashcards.id", ondelete="RESTRICT"), nullable=False, index=True)
    reviewed_at = Column(DateTime, nullable=False, default=utc_now)
    reviewed_on = Column(Date, nullable=False)  # pražský den opakování
    grade = Column(String(10), nullable=False)
    interval_before = Column(Integer, nullable=False)
    interval_after = Column(Integer, nullable=False)
    ease_before = Column(Integer, nullable=False)
    ease_after = Column(Integer, nullable=False)
    due_after = Column(Date, nullable=False)
