"""Doménová logika procvičovacích testů (MRK-239) – jediná cesta zápisu (REST) a čtení pro poskytovatele.

Otázka: otevřená (`open` – uživatel po odhalení vzorové odpovědi sám označí správně/špatně) nebo s výběrem
(`choice` – správnost porovná kód). Volitelně předmět, téma a odkaz na **existující** materiál z Moodle.

Test: `start_attempt` vybere otázky deterministicky (naposledy chybné → nikdy neřešené → nejméně řešené, pak id)
a uloží jejich kopii do `quiz_attempt_items`. `finish_attempt` zapíše odpovědi najednou, spočítá skóre a vydá
doménovou událost `quizzes.attempt.finished` (Aktivita je její projekce). Oprava otázky zvýší `revision`, historii
nemění. Slabá témata = úspěšnost posledních odpovědí na otázky tématu pod `WEAK_PCT` %. Žádný model.
"""
from __future__ import annotations

from sqlalchemy import update
from sqlalchemy.orm import Session

from activity_service import log_activity
from domain_events import ActivityProjection, append_domain_event
from models import StudyMaterial, Subject  # školu jen čteme přes sdílený models (MRK-21)
from modules.quizzes.models import KINDS, QuizAttempt, QuizAttemptItem, QuizQuestion
from time_utils import utc_now

AREA = "quizzes"
MAX_TOPIC = 120
MAX_TEXT = 2000
MAX_CHOICE = 300
MAX_SOURCE_NOTE = 200
MIN_CHOICES, MAX_CHOICES = 2, 6
DEFAULT_SIZE, MAX_SIZE = 10, 50
WEAK_PCT = 70
ATTEMPT_LIMIT = 30
MATERIAL_LIMIT = 300


class QuizError(Exception):
    """Neplatný požadavek (`status` = HTTP kód, `message` česky)."""

    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status
        self.message = message


# ---------- validace ----------


def _text(value, message: str, limit: int = MAX_TEXT) -> str:
    text = str(value or "").strip()
    if not text:
        raise QuizError(422, message)
    if len(text) > limit:
        raise QuizError(422, "Text je moc dlouhý.")
    return text


def _optional(value, limit: int) -> str | None:
    text = " ".join(str(value or "").split())
    return text[:limit] or None


def _subject_id(db: Session, value) -> int | None:
    if value in (None, ""):
        return None
    if db.get(Subject, int(value)) is None:
        raise QuizError(422, "Předmět neexistuje.")
    return int(value)


def _material_id(db: Session, value) -> int | None:
    """Zdroj jen z existujících materiálů – žádný vymyšlený odkaz."""
    if value in (None, ""):
        return None
    if db.get(StudyMaterial, int(value)) is None:
        raise QuizError(422, "Materiál neexistuje.")
    return int(value)


def _choices(kind: str, choices, correct_choice) -> tuple[list[str] | None, int | None]:
    if kind == "open":
        return None, None
    items = [" ".join(str(c or "").split()) for c in (choices or [])]
    items = [c for c in items if c]
    if not MIN_CHOICES <= len(items) <= MAX_CHOICES:
        raise QuizError(422, f"Otázka s výběrem potřebuje {MIN_CHOICES}–{MAX_CHOICES} možností.")
    if any(len(c) > MAX_CHOICE for c in items):
        raise QuizError(422, "Možnost je moc dlouhá.")
    if len({c.lower() for c in items}) != len(items):
        raise QuizError(422, "Možnosti se nesmí opakovat.")
    if correct_choice is None or not 0 <= int(correct_choice) < len(items):
        raise QuizError(422, "Vyber správnou možnost.")
    return items, int(correct_choice)


# ---------- čtení ----------


def _subjects(db: Session) -> dict[int, str]:
    return {s.id: s.name for s in db.query(Subject).order_by(Subject.name).all()}


def _material_titles(db: Session, ids) -> dict[int, str]:
    ids = {i for i in ids if i}
    if not ids:
        return {}
    return {m.id: m.title for m in db.query(StudyMaterial).filter(StudyMaterial.id.in_(ids)).all()}


def _finished_items(db: Session) -> list[QuizAttemptItem]:
    return (db.query(QuizAttemptItem).join(QuizAttempt, QuizAttempt.id == QuizAttemptItem.attempt_id)
            .filter(QuizAttempt.status == "finished", QuizAttemptItem.is_correct.isnot(None))
            .order_by(QuizAttemptItem.answered_at, QuizAttemptItem.id).all())


def question_stats(items: list[QuizAttemptItem]) -> dict[int, dict]:
    """Per otázka: počet odpovědí, správně, výsledek poslední odpovědi (items seřazené od nejstarší)."""
    out: dict[int, dict] = {}
    for it in items:
        if it.question_id is None:
            continue
        s = out.setdefault(it.question_id, {"answered": 0, "correct": 0, "last_correct": None})
        s["answered"] += 1
        s["correct"] += int(bool(it.is_correct))
        s["last_correct"] = bool(it.is_correct)
    return out


def weak_topics(items: list[QuizAttemptItem]) -> list[dict]:
    """Přehled témat z dokončených pokusů. `recent_pct` = úspěšnost poslední odpovědi na každou otázku tématu
    (téma ze snapshotu položky); slabé téma = `recent_pct` < WEAK_PCT. Seřazeno: slabá první, pak nejhorší."""
    latest: dict[tuple, QuizAttemptItem] = {}
    totals: dict[str, list[int]] = {}
    for it in items:
        topic = it.topic or ""
        latest[(topic, it.question_id or f"item:{it.id}")] = it
        t = totals.setdefault(topic, [0, 0])
        t[0] += 1
        t[1] += int(bool(it.is_correct))
    recent: dict[str, list[int]] = {}
    for (topic, _), it in latest.items():
        r = recent.setdefault(topic, [0, 0])
        r[0] += 1
        r[1] += int(bool(it.is_correct))
    out = []
    for topic, (answered, correct) in totals.items():
        q, ok = recent[topic]
        pct = round(100 * ok / q)
        out.append({"topic": topic or None, "label": topic or "Bez tématu", "answered": answered, "correct": correct,
                    "questions": q, "recent_correct": ok, "recent_pct": pct, "weak": pct < WEAK_PCT})
    out.sort(key=lambda t: (not t["weak"], t["recent_pct"], t["label"].lower()))
    return out


def question_dict(q: QuizQuestion, subjects: dict[int, str], materials: dict[int, str],
                  stats: dict[int, dict]) -> dict:
    s = stats.get(q.id, {"answered": 0, "correct": 0, "last_correct": None})
    return {
        "id": q.id, "kind": q.kind, "prompt": q.prompt, "answer": q.answer, "choices": q.choices,
        "correct_choice": q.correct_choice, "subject_id": q.subject_id, "subject_name": subjects.get(q.subject_id),
        "topic": q.topic, "material_id": q.material_id, "material_title": materials.get(q.material_id),
        "source_note": q.source_note, "revision": q.revision, "active": bool(q.active), **s,
    }


def attempt_summary(a: QuizAttempt, subjects: dict[int, str]) -> dict:
    return {
        "id": a.id, "status": a.status, "subject_id": a.subject_id, "subject_name": subjects.get(a.subject_id),
        "topic": a.topic, "question_count": a.question_count, "correct_count": a.correct_count,
        "score_pct": a.score_pct, "started_at": a.started_at.isoformat() + "Z",
        "finished_at": a.finished_at.isoformat() + "Z" if a.finished_at else None,
    }


def overview(db: Session) -> dict:
    subjects = _subjects(db)
    questions = db.query(QuizQuestion).order_by(QuizQuestion.topic, QuizQuestion.id).all()
    items = _finished_items(db)
    stats = question_stats(items)
    mats = _material_titles(db, (q.material_id for q in questions))
    attempts = db.query(QuizAttempt).order_by(QuizAttempt.started_at.desc(), QuizAttempt.id.desc()).limit(ATTEMPT_LIMIT)
    active = [question_dict(q, subjects, mats, stats) for q in questions if q.active]
    return {
        "questions": active,
        "archived_questions": [question_dict(q, subjects, mats, stats) for q in questions if not q.active],
        "attempts": [attempt_summary(a, subjects) for a in attempts],
        "topics": weak_topics(items),
        "to_review": [q["id"] for q in active if q["last_correct"] is False],
        "subjects": [{"id": k, "name": v} for k, v in subjects.items()],
        "materials": [{"id": m.id, "title": m.title} for m in
                      db.query(StudyMaterial).filter(StudyMaterial.source_missing_at.is_(None))
                      .order_by(StudyMaterial.title, StudyMaterial.id).limit(MATERIAL_LIMIT).all()],
    }


def get_question(db: Session, question_id: int) -> QuizQuestion:
    q = db.get(QuizQuestion, question_id)
    if q is None:
        raise QuizError(404, "Otázka neexistuje.")
    return q


def get_attempt(db: Session, attempt_id: int) -> QuizAttempt:
    a = db.get(QuizAttempt, attempt_id)
    if a is None:
        raise QuizError(404, "Test neexistuje.")
    return a


def _items(db: Session, attempt_id: int) -> list[QuizAttemptItem]:
    return (db.query(QuizAttemptItem).filter(QuizAttemptItem.attempt_id == attempt_id)
            .order_by(QuizAttemptItem.position, QuizAttemptItem.id).all())


def attempt_detail(db: Session, attempt_id: int) -> dict:
    a = get_attempt(db, attempt_id)
    items = _items(db, a.id)
    mats = _material_titles(db, (i.material_id for i in items))
    return {
        **attempt_summary(a, _subjects(db)),
        "items": [{"id": i.id, "question_id": i.question_id, "question_revision": i.question_revision,
                   "position": i.position, "kind": i.kind, "prompt": i.prompt, "answer": i.answer,
                   "choices": i.choices, "correct_choice": i.correct_choice, "topic": i.topic,
                   "material_id": i.material_id, "material_title": mats.get(i.material_id),
                   "source_note": i.source_note, "given_choice": i.given_choice, "given_text": i.given_text,
                   "is_correct": i.is_correct} for i in items],
    }


# ---------- zápis: otázky ----------

_FIELDS = ("kind", "prompt", "answer", "choices", "correct_choice", "subject_id", "topic", "material_id",
           "source_note")
_CONTENT = ("kind", "prompt", "answer", "choices", "correct_choice", "topic", "material_id", "source_note")


def _values(q: QuizQuestion) -> dict:
    return {k: getattr(q, k) for k in _FIELDS}


def _log_change(db: Session, action: str, summary: str, entity_type: str, entity_id: int, delta: dict,
                user_context: str | None) -> None:
    """Klíč s časem, ať se druhá změna téže věci neztratí v dedupe Aktivity."""
    log_activity(db, AREA, action, summary, entity_type=entity_type, entity_id=entity_id, delta=delta,
                 user_context=user_context,
                 dedupe_key=f"{AREA}:{action}:{entity_type}:{entity_id}:{utc_now().isoformat()}")


def save_question(db: Session, question_id: int | None, *, kind, prompt, answer=None, choices=None,
                  correct_choice=None, subject_id=None, topic=None, material_id=None, source_note=None,
                  user_context: str | None = None) -> QuizQuestion:
    """Založí nebo upraví otázku. Změna obsahu zvýší `revision`; dřívější pokusy mají vlastní kopii."""
    if kind not in KINDS:
        raise QuizError(422, "Neznámý typ otázky.")
    items, correct = _choices(kind, choices, correct_choice)
    if kind == "choice" and not str(answer or "").strip():
        answer = items[correct]
    values = {"kind": kind, "prompt": _text(prompt, "Doplň otázku."), "answer": _text(answer, "Doplň odpověď."),
              "choices": items, "correct_choice": correct, "subject_id": _subject_id(db, subject_id),
              "topic": _optional(topic, MAX_TOPIC), "material_id": _material_id(db, material_id),
              "source_note": _optional(source_note, MAX_SOURCE_NOTE)}
    if question_id is None:
        q = QuizQuestion(active=True, revision=1, **values)
        db.add(q)
        db.flush()
        log_activity(db, AREA, "create", "Nová otázka k procvičení", entity_type="quiz_question", entity_id=q.id,
                     delta={"prompt": {"old": None, "new": q.prompt[:80]}}, user_context=user_context)
        return q
    q = get_question(db, question_id)
    old = _values(q)
    delta = {k: {"old": old[k], "new": v} for k, v in values.items() if old[k] != v}
    if not delta:
        return q
    for k, v in values.items():
        setattr(q, k, v)
    if any(k in delta for k in _CONTENT):
        q.revision = int(q.revision or 1) + 1
    q.updated_at = utc_now()
    db.flush()
    _log_change(db, "update", "Upravena otázka k procvičení", "quiz_question", q.id, delta, user_context)
    return q


def set_question_active(db: Session, question_id: int, active: bool, *,
                        user_context: str | None = None) -> QuizQuestion:
    q = get_question(db, question_id)
    if bool(q.active) == active:
        return q
    q.active = active
    q.archived_at = None if active else utc_now()
    _log_change(db, "restore" if active else "archive",
                f"{'Obnovena' if active else 'Archivována'} otázka k procvičení", "quiz_question", q.id,
                {"active": {"old": not active, "new": active}}, user_context)
    return q


# ---------- zápis: testy ----------


def pick_questions(questions: list[QuizQuestion], stats: dict[int, dict], size: int) -> list[QuizQuestion]:
    """Deterministický výběr: naposledy chybně → nikdy neřešené → naposledy správně; pak méně odpovědí, pak id."""
    def key(q):
        s = stats.get(q.id)
        rank = 1 if s is None else (0 if s["last_correct"] is False else 2)
        return rank, (s or {}).get("answered", 0), q.id
    return sorted(questions, key=key)[:size]


def start_attempt(db: Session, *, subject_id=None, topic=None, size=None,
                  user_context: str | None = None) -> QuizAttempt:
    size = DEFAULT_SIZE if size in (None, "") else int(size)
    if not 1 <= size <= MAX_SIZE:
        raise QuizError(422, f"Počet otázek musí být 1–{MAX_SIZE}.")
    subject = _subject_id(db, subject_id)
    topic = _optional(topic, MAX_TOPIC)
    query = db.query(QuizQuestion).filter(QuizQuestion.active.is_(True))
    if subject is not None:
        query = query.filter(QuizQuestion.subject_id == subject)
    candidates = [q for q in query.all() if topic is None or (q.topic or "").lower() == topic.lower()]
    if not candidates:
        raise QuizError(422, "Pro tento výběr nejsou žádné otázky.")
    picked = pick_questions(candidates, question_stats(_finished_items(db)), size)
    a = QuizAttempt(status="in_progress", subject_id=subject, topic=topic, question_count=len(picked),
                    started_at=utc_now())
    db.add(a)
    db.flush()
    for pos, q in enumerate(picked, start=1):
        db.add(QuizAttemptItem(attempt_id=a.id, question_id=q.id, question_revision=q.revision, position=pos,
                               kind=q.kind, prompt=q.prompt, answer=q.answer,
                               choices=list(q.choices) if q.choices else None, correct_choice=q.correct_choice,
                               topic=q.topic, material_id=q.material_id, source_note=q.source_note))
    db.flush()
    log_activity(db, AREA, "start", f"Zahájen procvičovací test ({a.question_count} otázek)",
                 entity_type="quiz_attempt", entity_id=a.id,
                 delta={"question_count": {"old": None, "new": a.question_count}}, user_context=user_context)
    return a


def finish_attempt(db: Session, attempt_id: int, answers: list[dict], *,
                   user_context: str | None = None) -> QuizAttempt:
    """Zapíše odpovědi a vyhodnotí test. `answers` = [{item_id, choice? | text?, self_correct?}].
    Výběr: správnost porovná kód (`self_correct` se ignoruje). Otevřená: `self_correct` (uživatel po odhalení
    vzorové odpovědi). Položka bez odpovědi = špatně. Dokončený test nejde dokončit znovu (409)."""
    a = get_attempt(db, attempt_id)
    if a.status != "in_progress":
        raise QuizError(409, "Test už je dokončený.")
    items = {i.id: i for i in _items(db, a.id)}
    given: dict[int, dict] = {}
    for ans in answers or []:
        item_id = int(ans.get("item_id") or 0)
        if item_id not in items:
            raise QuizError(422, "Odpověď patří k jiné otázce.")
        if item_id in given:
            raise QuizError(422, "Na otázku je víc odpovědí.")
        given[item_id] = ans
    now = utc_now()
    results: dict[int, tuple] = {}  # item_id → (given_choice, given_text, is_correct); nejdřív jen vyhodnotit
    for item in items.values():
        ans = given.get(item.id) or {}
        if item.kind == "choice":
            choice = ans.get("choice")
            if choice is not None and not 0 <= int(choice) < len(item.choices or []):
                raise QuizError(422, "Neplatná možnost.")
            choice = None if choice is None else int(choice)
            results[item.id] = (choice, None, choice is not None and choice == item.correct_choice)
        else:
            text = str(ans.get("text") or "").strip()
            results[item.id] = (None, text[:MAX_TEXT] or None, ans.get("self_correct") is True)
    correct = sum(int(r[2]) for r in results.values())
    score = round(100 * correct / a.question_count) if a.question_count else 0
    # Atomický přechod in_progress → finished: souběžné dokončení téhož pokusu projde jen jednou (druhé 409
    # dřív, než zapíše položky nebo událost) – uložený výsledek se už nepřepíše.
    res = db.execute(
        update(QuizAttempt)
        .where(QuizAttempt.id == a.id, QuizAttempt.status == "in_progress")
        .values(status="finished", finished_at=now, correct_count=correct, score_pct=score)
        .execution_options(synchronize_session=False)
    )
    if res.rowcount != 1:
        raise QuizError(409, "Test už je dokončený.")
    db.refresh(a)
    for item in items.values():
        item.answered_at = now
        item.given_choice, item.given_text, item.is_correct = results[item.id]
    db.flush()
    append_domain_event(
        db, event_type="quizzes.attempt.finished", aggregate_type="attempt", aggregate_id=a.id,
        payload={"attempt_id": a.id, "question_count": a.question_count, "correct_count": correct,
                 "score_pct": a.score_pct},
        activity=ActivityProjection(
            AREA, "finished", f"Procvičovací test: {correct}/{a.question_count} ({a.score_pct} %)",
            entity_type="quiz_attempt", entity_id=a.id,
            delta={"score_pct": {"old": None, "new": a.score_pct}}, user_context=user_context),
    )
    return a
