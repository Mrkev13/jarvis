"""Most Kartičky / Testy → hlídání Školy („zkouška brzy a nic neprocvičeno“), stejný vzor jako `exam_watch_bridge`.

Moduly se navzájem neimportují (MRK-21). Pravidlo `school.exam_unpracticed` patří Škole; co se kdy procvičovalo
v Kartičkách (opakování karet z balíčku předmětu) a v Testech (dokončený test z předmětu), mu dává jádro přes tuhle
funkci – jen z modulů, které jsou zapnuté. Vrací jen id předmětů, bez AI. Importy jsou líné (registr importuje
integrace modulů → cyklus).
"""
from __future__ import annotations

from datetime import datetime


def practiced_subject_ids(db, since_utc: datetime, access=None) -> set[int]:
    """Id předmětů, ze kterých se od `since_utc` procvičovalo v Kartičkách nebo Testech (vypnutý modul = nic)."""
    if access is None:
        from module_registry import current_access
        access = current_access()
    out: set[int] = set()
    if access.is_available("flashcards"):
        from modules.flashcards.models import Flashcard, FlashcardDeck, FlashcardReview
        rows = (db.query(FlashcardDeck.subject_id)
                .join(Flashcard, Flashcard.deck_id == FlashcardDeck.id)
                .join(FlashcardReview, FlashcardReview.card_id == Flashcard.id)
                .filter(FlashcardReview.reviewed_at >= since_utc, FlashcardDeck.subject_id.isnot(None))
                .distinct())
        out |= {sid for (sid,) in rows}
    if access.is_available("quizzes"):
        from modules.quizzes.models import QuizAttempt
        rows = (db.query(QuizAttempt.subject_id)
                .filter(QuizAttempt.finished_at >= since_utc, QuizAttempt.subject_id.isnot(None)).distinct())
        out |= {sid for (sid,) in rows}
    return out
