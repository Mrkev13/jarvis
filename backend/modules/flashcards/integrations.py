"""Příspěvky studijních kartiček (MRK-238) do globálních agregátorů – vyhledávání, Dnes, změny a REST.

Bez AI kontextu a bez AI návrhů kartiček (volitelná část issue – navazující krok s pending action a potvrzením).
"""
from __future__ import annotations

from datetime import timedelta

from module_contracts import (
    ChangeSource, EntityRef, ModuleIntegrations, SearchSource, StudyProgressMetric, StudyProgressPart,
    StudyProgressRequest, StudyProgressSource, StudyProgressTopic, TodaySource, activity_changes, event_changes,
)
from modules.flashcards import service
from modules.flashcards.models import Flashcard, FlashcardDeck, FlashcardReview
from modules.flashcards.router import router
from text_utils import join_parts
from today_types import TodayItem

ROW_LIMIT = 500
EVENTS = ("flashcards.card.reviewed",)


def search_flashcards(db, q):
    for d in db.query(FlashcardDeck).order_by(FlashcardDeck.name, FlashcardDeck.id).limit(ROW_LIMIT).all():
        yield ("flashcard_deck", d.id, d.name, join_parts("Sada kartiček", d.topic or "",
                                                          "" if d.active else "archivovaná"),
               "karticky opakovani sada", "flashcards", f"/flashcards?deck={d.id}")
    for c in db.query(Flashcard).order_by(Flashcard.id).limit(ROW_LIMIT).all():
        title = c.front if len(c.front) <= 90 else c.front[:89] + "…"
        yield ("flashcard", c.id, title, join_parts("Kartička", c.topic or "", "" if c.active else "archivovaná"),
               "karticka otazka", "flashcards", f"/flashcards?deck={c.deck_id}&card={c.id}")


def _count(n: int) -> str:
    return f"{n} {'kartička' if n == 1 else 'kartičky' if n < 5 else 'kartiček'}"


def today_timeline(c) -> list[TodayItem]:
    return [TodayItem(id=f"flashcard_deck:{d.id}", type="flashcard_deck", title=f"Opakovat: {d.name}",
                      subtitle=join_parts("Kartičky", f"{_count(n)} k opakování"), area="flashcards",
                      date=c.today.isoformat(), status="due", href=f"/flashcards?deck={d.id}&study=1",
                      source_id=d.id)
            for d, n in service.due_by_deck(c.db, c.today)]


def study_progress(req: StudyProgressRequest) -> StudyProgressPart | None:
    """MRK-266: kartičky aktivních sad předmětu zkoušky – kolik jich je, kolik k opakování, kolik nových
    a kolik opakování za posledních 7 dní. Téma = téma kartičky, jinak téma sady."""
    if req.subject_id is None:
        return None
    rows = (req.db.query(Flashcard, FlashcardDeck).join(FlashcardDeck, FlashcardDeck.id == Flashcard.deck_id)
            .filter(FlashcardDeck.subject_id == req.subject_id, FlashcardDeck.active.is_(True),
                    Flashcard.active.is_(True)).all())
    if not rows:
        return None
    due = [c for c, _ in rows if c.due_on <= req.today]
    new = [c for c, _ in rows if not c.reviews_total]
    ids = [c.id for c, _ in rows]
    recent = (req.db.query(FlashcardReview).filter(FlashcardReview.card_id.in_(ids),
                                                  FlashcardReview.reviewed_on > req.today - timedelta(days=7)).count())
    by_topic: dict[str, list] = {}
    untopiced: list = []
    for c, d in rows:
        topic = (c.topic or d.topic or "").strip()
        (by_topic.setdefault(topic, []) if topic else untopiced).append(c)

    def text(cards) -> str:
        n_due = sum(1 for c in cards if c.due_on <= req.today)
        return f"{_count(len(cards))}, {n_due} k opakování"

    decks = {d.id for _, d in rows}
    href = f"/flashcards?deck={next(iter(decks))}" if len(decks) == 1 else "/flashcards"
    return StudyProgressPart(
        key="flashcards", label="Kartičky", href=href,
        metrics=(StudyProgressMetric("Kartičky", str(len(rows))), StudyProgressMetric("K opakování", str(len(due))),
                 StudyProgressMetric("Nové (ještě neopakované)", str(len(new))),
                 StudyProgressMetric("Opakování za 7 dní", str(recent))),
        topics=tuple(StudyProgressTopic(t, text(cs), weak=False) for t, cs in sorted(by_topic.items())),
        untopiced=text(untopiced) if untopiced else None,
    )


INTEGRATIONS = ModuleIntegrations(
    changes=(ChangeSource(
        "flashcards", areas=frozenset({"flashcards"}),
        from_event=event_changes({"card": "/flashcards?card={id}"},
                                 {"flashcards.card.reviewed": "Kartička zopakována"}),
        from_activity=activity_changes({"flashcard_deck": "/flashcards?deck={id}",
                                        "flashcard": "/flashcards?card={id}"}, "/flashcards"),
    ),),
    search=(SearchSource("flashcards", 34, search_flashcards),),
    today=(TodaySource("flashcards", 34, timeline=today_timeline),),
    entity_refs=(EntityRef("flashcard_deck", "/flashcards?deck={id}"), EntityRef("flashcard", "/flashcards?card={id}")),
    study_progress=(StudyProgressSource("flashcards", 20, study_progress),),
    routers=(router,),
)
