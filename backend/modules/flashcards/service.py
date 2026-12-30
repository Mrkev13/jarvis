"""Doménová logika studijních kartiček (MRK-238) – jediná cesta zápisu (REST) a čtení pro poskytovatele.

Sada = předmět (volitelně) + téma; kartička = otázka/odpověď, volitelně s odkazem na existující materiál z Moodle.
Opakování: uživatel ohodnotí znalost (`again` / `hard` / `good` / `easy`) a další den opakování spočítá
deterministický `schedule` (zjednodušené SM-2, celá čísla) – žádný model. Každé opakování je neměnný řádek
`flashcard_reviews` + doménová událost `flashcards.card.reviewed` (Aktivita je její projekce).
Zvládnutá kartička = interval aspoň `MASTERED_DAYS` dní. Nic se nemaže – jen archivace.
"""
from __future__ import annotations

from datetime import date, timedelta

from sqlalchemy import update
from sqlalchemy.orm import Session

from activity_service import log_activity
from domain_events import ActivityProjection, append_domain_event
from models import StudyMaterial, Subject  # materiály školy jen čteme přes sdílený models (MRK-21)
from modules.flashcards.models import GRADES, Flashcard, FlashcardDeck, FlashcardReview
from text_utils import format_date_cz
from time_utils import today_local, utc_now

AREA = "flashcards"
MAX_NAME = 120
MAX_TOPIC = 120
MAX_SIDE = 2000
MAX_SOURCE_NOTE = 200
MAX_INTERVAL = 365
MASTERED_DAYS = 21
START_EASE = 2500
MIN_EASE = 1300
MAX_EASE = 3500
SESSION_LIMIT = 50
MATERIAL_LIMIT = 300

GRADE_LABELS = {"again": "Nevím", "hard": "Těžké", "good": "Vím", "easy": "Snadné"}


class FlashcardError(Exception):
    """Neplatný požadavek (`status` = HTTP kód, `message` česky)."""

    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status
        self.message = message


# ---------- deterministický plán opakování ----------


def schedule(interval: int, ease: int, repetitions: int, grade: str) -> tuple[int, int, int]:
    """(interval_dní, ease_permille, opakování_v_řadě) po ohodnocení. Čistá funkce, celá čísla.

    again → znovu dnes, řada se nuluje, ease −200; hard → mírné prodloužení, ease −150;
    good → 1, 3, pak interval × ease; easy → 4, pak interval × ease × 1,3, ease +150. Strop MAX_INTERVAL."""
    if grade not in GRADES:
        raise FlashcardError(422, "Neznámé hodnocení.")
    if grade == "again":
        return 0, max(MIN_EASE, ease - 200), 0
    if grade == "hard":
        new = max(1, (interval * 12 + 5) // 10)
        return min(MAX_INTERVAL, max(new, interval if interval else 1)), max(MIN_EASE, ease - 150), repetitions + 1
    if grade == "good":
        if repetitions == 0:
            new = 1
        elif repetitions == 1:
            new = 3
        else:
            new = max(interval + 1, (interval * ease + 500) // 1000)
        return min(MAX_INTERVAL, new), ease, repetitions + 1
    new = 4 if repetitions == 0 else max(interval + 1, (interval * ease * 13 + 5000) // 10000)
    return min(MAX_INTERVAL, new), min(MAX_EASE, ease + 150), repetitions + 1


def is_mastered(card: Flashcard) -> bool:
    return int(card.interval_days or 0) >= MASTERED_DAYS


def card_state(card: Flashcard, today: date) -> str:
    if not card.reviews_total:
        return "new"
    if card.due_on <= today:
        return "due"
    return "mastered" if is_mastered(card) else "learning"


# ---------- čtení ----------


def _subjects(db: Session) -> dict[int, str]:
    return {s.id: s.name for s in db.query(Subject).order_by(Subject.name).all()}


def card_dict(c: Flashcard, today: date, materials: dict[int, str] | None = None) -> dict:
    return {
        "id": c.id, "deck_id": c.deck_id, "front": c.front, "back": c.back, "topic": c.topic,
        "material_id": c.material_id,
        "material_title": (materials or {}).get(c.material_id) if c.material_id else None,
        "source_note": c.source_note, "interval_days": c.interval_days, "repetitions": c.repetitions,
        "reviews_total": c.reviews_total, "due_on": c.due_on.isoformat(), "days_until": (c.due_on - today).days,
        "state": card_state(c, today), "mastered": is_mastered(c), "active": bool(c.active),
    }


def _stats(cards: list[Flashcard], today: date) -> dict:
    active = [c for c in cards if c.active]
    return {
        "total": len(active),
        "due": sum(1 for c in active if c.due_on <= today),
        "new": sum(1 for c in active if not c.reviews_total),
        "mastered": sum(1 for c in active if is_mastered(c)),
    }


def topic_overview(cards: list[Flashcard], today: date) -> list[dict]:
    """Přehled zvládnutých témat (kartičky bez tématu pod „Bez tématu“)."""
    by: dict[str, list[Flashcard]] = {}
    for c in cards:
        if c.active:
            by.setdefault(c.topic or "", []).append(c)
    out = []
    for topic, items in sorted(by.items(), key=lambda kv: (kv[0] == "", kv[0].lower())):
        s = _stats(items, today)
        out.append({"topic": topic or None, "label": topic or "Bez tématu", **s,
                    "mastered_pct": round(100 * s["mastered"] / s["total"]) if s["total"] else 0})
    return out


def deck_dict(d: FlashcardDeck, cards: list[Flashcard], today: date, subjects: dict[int, str]) -> dict:
    return {
        "id": d.id, "name": d.name, "subject_id": d.subject_id, "subject_name": subjects.get(d.subject_id),
        "topic": d.topic, "active": bool(d.active), **_stats(cards, today),
    }


def _cards_by_deck(db: Session) -> dict[int, list[Flashcard]]:
    out: dict[int, list[Flashcard]] = {}
    for c in db.query(Flashcard).order_by(Flashcard.id).all():
        out.setdefault(c.deck_id, []).append(c)
    return out


def _materials(db: Session) -> list[StudyMaterial]:
    return (db.query(StudyMaterial).filter(StudyMaterial.source_missing_at.is_(None))
            .order_by(StudyMaterial.title, StudyMaterial.id).limit(MATERIAL_LIMIT).all())


def overview(db: Session, today: date | None = None) -> dict:
    today = today or today_local()
    subjects = _subjects(db)
    by_deck = _cards_by_deck(db)
    decks = db.query(FlashcardDeck).order_by(FlashcardDeck.name, FlashcardDeck.id).all()
    active = [deck_dict(d, by_deck.get(d.id, []), today, subjects) for d in decks if d.active]
    return {
        "date": today.isoformat(),
        "decks": active,
        "archived_decks": [deck_dict(d, by_deck.get(d.id, []), today, subjects) for d in decks if not d.active],
        "totals": {k: sum(d[k] for d in active) for k in ("total", "due", "new", "mastered")},
        "subjects": [{"id": k, "name": v} for k, v in subjects.items()],
        "materials": [{"id": m.id, "title": m.title} for m in _materials(db)],
    }


def get_deck(db: Session, deck_id: int) -> FlashcardDeck:
    d = db.get(FlashcardDeck, deck_id)
    if d is None:
        raise FlashcardError(404, "Sada neexistuje.")
    return d


def get_card(db: Session, card_id: int) -> Flashcard:
    c = db.get(Flashcard, card_id)
    if c is None:
        raise FlashcardError(404, "Kartička neexistuje.")
    return c


def _material_titles(db: Session, cards: list[Flashcard]) -> dict[int, str]:
    ids = {c.material_id for c in cards if c.material_id}
    if not ids:
        return {}
    return {m.id: m.title for m in db.query(StudyMaterial).filter(StudyMaterial.id.in_(ids)).all()}


def deck_detail(db: Session, deck_id: int, today: date | None = None) -> dict:
    today = today or today_local()
    d = get_deck(db, deck_id)
    cards = db.query(Flashcard).filter(Flashcard.deck_id == d.id).order_by(Flashcard.due_on, Flashcard.id).all()
    mats = _material_titles(db, cards)
    return {
        "date": today.isoformat(),
        "deck": deck_dict(d, cards, today, _subjects(db)),
        "cards": [card_dict(c, today, mats) for c in cards if c.active],
        "archived_cards": [card_dict(c, today, mats) for c in cards if not c.active],
        "topics": topic_overview(cards, today),
    }


def session(db: Session, deck_id: int, today: date | None = None) -> dict:
    """Fronta k opakování: splatné kartičky (nejstarší termín první), pak nové; nejvýš SESSION_LIMIT."""
    today = today or today_local()
    d = get_deck(db, deck_id)
    cards = (db.query(Flashcard).filter(Flashcard.deck_id == d.id, Flashcard.active.is_(True),
                                        Flashcard.due_on <= today)
             .order_by(Flashcard.reviews_total == 0, Flashcard.due_on, Flashcard.id).limit(SESSION_LIMIT).all())
    mats = _material_titles(db, cards)
    return {"date": today.isoformat(), "deck_id": d.id, "deck_name": d.name,
            "cards": [card_dict(c, today, mats) for c in cards]}


def review_history(db: Session, card_id: int) -> list[dict]:
    get_card(db, card_id)
    rows = (db.query(FlashcardReview).filter(FlashcardReview.card_id == card_id)
            .order_by(FlashcardReview.reviewed_at, FlashcardReview.id).all())
    return [{"id": r.id, "reviewed_on": r.reviewed_on.isoformat(), "grade": r.grade,
             "grade_label": GRADE_LABELS[r.grade], "interval_before": r.interval_before,
             "interval_after": r.interval_after, "due_after": r.due_after.isoformat()} for r in rows]


# ---------- validace ----------


def _text(value, limit: int, message: str) -> str:
    text = " ".join(str(value or "").split())
    if not text:
        raise FlashcardError(422, message)
    if len(text) > limit:
        raise FlashcardError(422, "Text je moc dlouhý.")
    return text


def _side(value, message: str) -> str:
    text = str(value or "").strip()
    if not text:
        raise FlashcardError(422, message)
    if len(text) > MAX_SIDE:
        raise FlashcardError(422, "Text kartičky je moc dlouhý.")
    return text


def _optional(value, limit: int) -> str | None:
    text = " ".join(str(value or "").split())
    return text[:limit] or None


def _subject_id(db: Session, value) -> int | None:
    if value in (None, ""):
        return None
    if db.get(Subject, int(value)) is None:
        raise FlashcardError(422, "Předmět neexistuje.")
    return int(value)


def _material_id(db: Session, value) -> int | None:
    """Zdroj jen z existujících materiálů – žádný vymyšlený odkaz."""
    if value in (None, ""):
        return None
    if db.get(StudyMaterial, int(value)) is None:
        raise FlashcardError(422, "Materiál neexistuje.")
    return int(value)


def _delta(old: dict, new: dict) -> dict:
    return {k: {"old": old.get(k), "new": new.get(k)} for k in new if old.get(k) != new.get(k)}


_DECK_FIELDS = ("name", "subject_id", "topic")
_CARD_FIELDS = ("front", "back", "topic", "material_id", "source_note")


def _values(obj, fields) -> dict:
    return {k: getattr(obj, k) for k in fields}


def _log_change(db: Session, action: str, summary: str, entity_type: str, entity_id: int, delta: dict,
                user_context: str | None) -> None:
    """Úprava / archivace / obnovení: klíč s časem, ať se druhá změna téže věci neztratí v dedupe Aktivity."""
    log_activity(db, AREA, action, summary, entity_type=entity_type, entity_id=entity_id, delta=delta,
                 user_context=user_context,
                 dedupe_key=f"{AREA}:{action}:{entity_type}:{entity_id}:{utc_now().isoformat()}")


# ---------- zápis: sady ----------


def save_deck(db: Session, deck_id: int | None, *, name, subject_id=None, topic=None,
              user_context: str | None = None) -> FlashcardDeck:
    values = {"name": _text(name, MAX_NAME, "Doplň název sady."), "subject_id": _subject_id(db, subject_id),
              "topic": _optional(topic, MAX_TOPIC)}
    if deck_id is None:
        d = FlashcardDeck(active=True, **values)
        db.add(d)
        db.flush()
        log_activity(db, AREA, "create", f"Nová sada kartiček: {d.name}", entity_type="flashcard_deck",
                     entity_id=d.id, delta={"name": {"old": None, "new": d.name}}, user_context=user_context)
        return d
    d = get_deck(db, deck_id)
    old = _values(d, _DECK_FIELDS)
    for k, v in values.items():
        setattr(d, k, v)
    db.flush()
    delta = _delta(old, _values(d, _DECK_FIELDS))
    if delta:
        _log_change(db, "update", f"Upravena sada kartiček: {d.name}", "flashcard_deck", d.id, delta, user_context)
    return d


def set_deck_active(db: Session, deck_id: int, active: bool, *, user_context: str | None = None) -> FlashcardDeck:
    d = get_deck(db, deck_id)
    if bool(d.active) == active:
        return d
    d.active = active
    d.archived_at = None if active else utc_now()
    _log_change(db, "restore" if active else "archive",
                f"{'Obnovena' if active else 'Archivována'} sada kartiček: {d.name}", "flashcard_deck", d.id,
                {"active": {"old": not active, "new": active}}, user_context)
    return d


# ---------- zápis: kartičky ----------


def save_card(db: Session, card_id: int | None, *, deck_id=None, front, back, topic=None, material_id=None,
              source_note=None, user_context: str | None = None, today: date | None = None) -> Flashcard:
    """Založí (card_id None, do sady `deck_id`) nebo upraví kartičku. Úprava textu plán opakování nemění."""
    values = {"front": _side(front, "Doplň otázku."), "back": _side(back, "Doplň odpověď."),
              "topic": _optional(topic, MAX_TOPIC), "material_id": _material_id(db, material_id),
              "source_note": _optional(source_note, MAX_SOURCE_NOTE)}
    if card_id is None:
        deck = get_deck(db, int(deck_id or 0))
        if not deck.active:
            raise FlashcardError(409, "Sada je archivovaná.")
        c = Flashcard(deck_id=deck.id, active=True, interval_days=0, ease_permille=START_EASE, repetitions=0,
                      reviews_total=0, due_on=today or today_local(), **values)
        db.add(c)
        db.flush()
        log_activity(db, AREA, "create", f"Nová kartička v sadě {deck.name}", entity_type="flashcard",
                     entity_id=c.id, delta={"front": {"old": None, "new": c.front[:80]}}, user_context=user_context)
        return c
    c = get_card(db, card_id)
    old = _values(c, _CARD_FIELDS)
    for k, v in values.items():
        setattr(c, k, v)
    db.flush()
    delta = _delta(old, _values(c, _CARD_FIELDS))
    if delta:
        _log_change(db, "update", "Upravena kartička", "flashcard", c.id, delta, user_context)
    return c


def set_card_active(db: Session, card_id: int, active: bool, *, user_context: str | None = None) -> Flashcard:
    c = get_card(db, card_id)
    if bool(c.active) == active:
        return c
    c.active = active
    c.archived_at = None if active else utc_now()
    _log_change(db, "restore" if active else "archive", f"{'Obnovena' if active else 'Archivována'} kartička",
                "flashcard", c.id, {"active": {"old": not active, "new": active}}, user_context)
    return c


def review_card(db: Session, card_id: int, *, grade: str, expected_reviews: int | None,
                user_context: str | None = None, today: date | None = None) -> Flashcard:
    """Zapíše opakování a spočítá další termín. `expected_reviews` = počet opakování, který klient viděl –
    povinný (stale check i idempotence: dvojklik / zastaralá karta vrátí 409, nezapíše opakování dvakrát)."""
    today = today or today_local()
    if grade not in GRADES:
        raise FlashcardError(422, "Neznámé hodnocení.")
    if expected_reviews is None:
        raise FlashcardError(422, "Chybí počet opakování, který potvrzuješ (expected_reviews).")
    c = get_card(db, card_id)
    if not c.active:
        raise FlashcardError(409, "Kartička je archivovaná.")
    if int(c.reviews_total or 0) != int(expected_reviews):
        raise FlashcardError(409, "Kartička se mezitím změnila – načti ji znovu.")
    before_interval, before_ease = int(c.interval_days), int(c.ease_permille)
    interval, ease, reps = schedule(before_interval, before_ease, int(c.repetitions), grade)
    now = utc_now()
    due_on = today + timedelta(days=interval)
    # Atomický podmíněný zápis: souběžné ohodnocení téže verze (dvě session / dva requesty) projde jen jednou.
    # reviews_total roste při každém opakování, takže podmínka chrání i plán spočítaný z načtených hodnot.
    res = db.execute(
        update(Flashcard)
        .where(Flashcard.id == c.id, Flashcard.active.is_(True), Flashcard.reviews_total == int(expected_reviews))
        .values(interval_days=interval, ease_permille=ease, repetitions=reps, due_on=due_on,
                reviews_total=int(expected_reviews) + 1, last_reviewed_at=now)
        .execution_options(synchronize_session=False)
    )
    if res.rowcount != 1:
        raise FlashcardError(409, "Kartička se mezitím změnila – načti ji znovu.")
    db.refresh(c)
    db.add(FlashcardReview(card_id=c.id, reviewed_at=now, reviewed_on=today, grade=grade,
                           interval_before=before_interval, interval_after=interval, ease_before=before_ease,
                           ease_after=ease, due_after=c.due_on))
    db.flush()
    append_domain_event(
        db, event_type="flashcards.card.reviewed", aggregate_type="card", aggregate_id=c.id,
        payload={"card_id": c.id, "deck_id": c.deck_id, "grade": grade, "interval_days": interval,
                 "due_on": c.due_on.isoformat()},
        activity=ActivityProjection(
            AREA, "reviewed", f"Kartička zopakována ({GRADE_LABELS[grade]}), další {format_date_cz(c.due_on)}",
            entity_type="flashcard", entity_id=c.id,
            delta={"due_on": {"old": None, "new": c.due_on.isoformat()}, "grade": {"old": None, "new": grade}},
            user_context=user_context),
    )
    return c


# ---------- Dnes ----------


def due_by_deck(db: Session, today: date) -> list[tuple[FlashcardDeck, int]]:
    """Aktivní sady s aspoň jednou kartičkou k opakování (dnes nebo dřív, včetně nových)."""
    counts: dict[int, int] = {}
    for c in db.query(Flashcard).filter(Flashcard.active.is_(True), Flashcard.due_on <= today).all():
        counts[c.deck_id] = counts.get(c.deck_id, 0) + 1
    if not counts:
        return []
    decks = (db.query(FlashcardDeck).filter(FlashcardDeck.id.in_(counts), FlashcardDeck.active.is_(True))
             .order_by(FlashcardDeck.name, FlashcardDeck.id).all())
    return [(d, counts[d.id]) for d in decks]
