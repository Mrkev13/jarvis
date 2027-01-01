"""REST studijních kartiček (MRK-238) – `/flashcards/*`. Auth a brána vypnutého modulu (404) platí automaticky:
router se připojuje přes `ModuleIntegrations.routers` a dědí globální dependencies aplikace."""
from __future__ import annotations

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

import database
from modules.flashcards import service

router = APIRouter(prefix="/flashcards", tags=["flashcards"])


class DeckWrite(BaseModel):
    name: str
    subject_id: int | None = None
    topic: str | None = None


class CardWrite(BaseModel):
    front: str
    back: str
    deck_id: int | None = None
    topic: str | None = None
    material_id: int | None = None
    source_note: str | None = None


class ReviewWrite(BaseModel):
    grade: str
    expected_reviews: int | None = None


def _run(fn):
    db = database.SessionLocal()
    try:
        result = fn(db)
        db.commit()
        return result
    except service.FlashcardError as err:
        db.rollback()
        raise HTTPException(status_code=err.status, detail=err.message)
    finally:
        db.close()


@router.get("")
def flashcards_overview():
    return _run(lambda db: service.overview(db))


@router.post("/decks")
def create_deck(body: DeckWrite):
    return _run(lambda db: {"id": service.save_deck(db, None, **body.model_dump(), user_context="manual").id})


@router.get("/decks/{deck_id}")
def deck_detail(deck_id: int):
    return _run(lambda db: service.deck_detail(db, deck_id))


@router.put("/decks/{deck_id}")
def update_deck(deck_id: int, body: DeckWrite):
    return _run(lambda db: {"id": service.save_deck(db, deck_id, **body.model_dump(), user_context="manual").id})


@router.post("/decks/{deck_id}/archive")
def archive_deck(deck_id: int):
    return _run(lambda db: {"id": service.set_deck_active(db, deck_id, False, user_context="manual").id})


@router.post("/decks/{deck_id}/restore")
def restore_deck(deck_id: int):
    return _run(lambda db: {"id": service.set_deck_active(db, deck_id, True, user_context="manual").id})


@router.get("/decks/{deck_id}/session")
def deck_session(deck_id: int):
    return _run(lambda db: service.session(db, deck_id))


@router.post("/cards")
def create_card(body: CardWrite):
    return _run(lambda db: {"id": service.save_card(db, None, **body.model_dump(), user_context="manual").id})


@router.put("/cards/{card_id}")
def update_card(card_id: int, body: CardWrite):
    data = body.model_dump(exclude={"deck_id"})
    return _run(lambda db: {"id": service.save_card(db, card_id, **data, user_context="manual").id})


@router.post("/cards/{card_id}/archive")
def archive_card(card_id: int):
    return _run(lambda db: {"id": service.set_card_active(db, card_id, False, user_context="manual").id})


@router.post("/cards/{card_id}/restore")
def restore_card(card_id: int):
    return _run(lambda db: {"id": service.set_card_active(db, card_id, True, user_context="manual").id})


@router.post("/cards/{card_id}/review")
def review_card(card_id: int, body: ReviewWrite):
    def run(db):
        c = service.review_card(db, card_id, grade=body.grade, expected_reviews=body.expected_reviews,
                                user_context="manual")
        return {"id": c.id, "due_on": c.due_on.isoformat(), "interval_days": c.interval_days,
                "reviews_total": c.reviews_total}
    return _run(run)


@router.get("/cards/{card_id}/reviews")
def card_reviews(card_id: int):
    return _run(lambda db: {"deck_id": service.get_card(db, card_id).deck_id,
                            "reviews": service.review_history(db, card_id)})
