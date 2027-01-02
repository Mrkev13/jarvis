"""Doménová logika vzdělávání mimo školu (MRK-253) – jediná cesta zápisu (REST) a čtení pro poskytovatele.

Položka = dovednost, kurz nebo certifikace (stav, poskytovatel, odkaz na doklad, číslo certifikátu, platnost,
volitelný cíl). Postup počítá kód: splněné milníky / všechny milníky a součet ručně zapsaných minut. Dokončení
položky a splnění milníku jsou doménové fakty (`learning.item.completed`, `learning.milestone.completed`), Aktivita
je jejich projekce. Školní data (ČZU) se nečtou ani nepřepisují; cíl se jen propojí, jeho postup se nemění.
"""
from __future__ import annotations

import uuid
from datetime import date, timedelta

from sqlalchemy.orm import Session

from activity_service import log_activity
from domain_events import ActivityProjection, append_domain_event
from finance_ai_policy import is_finance_goal
from models import Goal
from modules.learning.models import LearningItem, LearningMilestone, LearningTimeEntry
from statuses import (
    GOAL_OPEN_EXCLUDED, LEARNING_COMPLETED, LEARNING_IN_PROGRESS, LEARNING_KINDS, LEARNING_STATUSES,
)
from text_utils import format_date_cz
from time_utils import today_local, utc_now

AREA = "learning"
MAX_TITLE = 200
MAX_PROVIDER = 120
MAX_URL = 500
MAX_CREDENTIAL = 120
MAX_NOTE = 2000
MAX_ENTRY_NOTE = 200
MAX_MINUTES = 1440
MAX_MILESTONES = 100
RECENT_DAYS = 30
TIME_ENTRIES_SHOWN = 20

KIND_LABELS = {"skill": "Dovednost", "course": "Kurz", "certification": "Certifikace"}
STATUS_LABELS = {"planned": "v plánu", "in_progress": "probíhá", "paused": "pozastaveno",
                 "completed": "dokončeno", "dropped": "ukončeno"}
# pořadí na stránce: co běží nahoře, hotové a ukončené dole
_STATUS_ORDER = {"in_progress": 0, "planned": 1, "paused": 2, "completed": 3, "dropped": 4}


class LearningError(Exception):
    """Neplatný požadavek (`status` = HTTP kód, `message` česky)."""

    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status
        self.message = message


# ---------- čisté pomocníky ----------


def _log(db: Session, action: str, summary: str, **kw) -> None:
    """Aktivita s vlastní identitou každého zápisu: výchozí dedupe klíč (oblast + akce + záznam + text) by spolkl
    druhou stejně popsanou změnu (dvě úpravy poskytovatele, dvakrát 30 min téhož dne, opakovaná archivace)."""
    log_activity(db, AREA, action, summary, dedupe_key=f"{AREA}:{action}:{uuid.uuid4().hex}", **kw)



def format_minutes(minutes: int) -> str:
    """„45 min", „2 h", „3 h 15 min"."""
    h, m = divmod(int(minutes), 60)
    if not h:
        return f"{m} min"
    return f"{h} h" if not m else f"{h} h {m} min"


def progress(milestones: list[LearningMilestone]) -> tuple[int, int, int | None]:
    """(splněno, celkem, procenta) – bez milníků procenta nejsou (None), nic se neodhaduje."""
    total = len(milestones)
    done = sum(1 for m in milestones if m.done_on is not None)
    return done, total, (round(done * 100 / total) if total else None)


# ---------- čtení ----------


def get_item(db: Session, item_id: int) -> LearningItem:
    item = db.get(LearningItem, item_id)
    if item is None:
        raise LearningError(404, "Položka neexistuje.")
    return item


def get_milestone(db: Session, milestone_id: int) -> LearningMilestone:
    m = db.get(LearningMilestone, milestone_id)
    if m is None:
        raise LearningError(404, "Milník neexistuje.")
    return m


def milestones_of(db: Session, item_ids) -> dict[int, list[LearningMilestone]]:
    out: dict[int, list[LearningMilestone]] = {i: [] for i in item_ids}
    if not out:
        return out
    for m in (db.query(LearningMilestone).filter(LearningMilestone.item_id.in_(list(out)))
              .order_by(LearningMilestone.position, LearningMilestone.id).all()):
        out[m.item_id].append(m)
    return out


def time_entries_of(db: Session, item_ids) -> dict[int, list[LearningTimeEntry]]:
    out: dict[int, list[LearningTimeEntry]] = {i: [] for i in item_ids}
    if not out:
        return out
    for e in (db.query(LearningTimeEntry).filter(LearningTimeEntry.item_id.in_(list(out)))
              .order_by(LearningTimeEntry.day.desc(), LearningTimeEntry.id.desc()).all()):
        out[e.item_id].append(e)
    return out


def goal_options(db: Session) -> list[dict]:
    """Otevřené cíle k propojení (bez finančních – MRK-60 drží Finance mimo ostatní moduly)."""
    goals = (db.query(Goal).filter(~Goal.status.in_(GOAL_OPEN_EXCLUDED)).order_by(Goal.title, Goal.id).all())
    return [{"id": g.id, "title": g.title, "area": g.area} for g in goals
            if not is_finance_goal(g.source) and (g.area or "").strip().lower() != "finance"]


def goal_titles(db: Session, items) -> dict[int, str]:
    ids = {i.goal_id for i in items if i.goal_id}
    if not ids:
        return {}
    return {g.id: g.title for g in db.query(Goal).filter(Goal.id.in_(ids)).all() if not is_finance_goal(g.source)}


def milestone_dict(m: LearningMilestone) -> dict:
    return {"id": m.id, "item_id": m.item_id, "title": m.title, "evidence_url": m.evidence_url,
            "done": m.done_on is not None, "done_on": m.done_on.isoformat() if m.done_on else None,
            "position": m.position}


def entry_dict(e: LearningTimeEntry) -> dict:
    return {"id": e.id, "item_id": e.item_id, "day": e.day.isoformat(), "minutes": e.minutes,
            "label": format_minutes(e.minutes), "note": e.note}


def item_dict(item: LearningItem, milestones: list[LearningMilestone], entries: list[LearningTimeEntry],
              today: date, goals: dict[int, str] | None = None) -> dict:
    done, total, pct = progress(milestones)
    minutes_total = sum(e.minutes for e in entries)
    since = today - timedelta(days=RECENT_DAYS - 1)
    minutes_recent = sum(e.minutes for e in entries if since <= e.day <= today)
    valid_days = (item.valid_until - today).days if item.valid_until else None
    return {
        "id": item.id, "kind": item.kind, "kind_label": KIND_LABELS[item.kind], "title": item.title,
        "provider": item.provider, "status": item.status, "status_label": STATUS_LABELS[item.status],
        "url": item.url, "credential_id": item.credential_id, "goal_id": item.goal_id,
        "goal_title": (goals or {}).get(item.goal_id) if item.goal_id else None,
        "started_on": item.started_on.isoformat() if item.started_on else None,
        "completed_on": item.completed_on.isoformat() if item.completed_on else None,
        "valid_until": item.valid_until.isoformat() if item.valid_until else None,
        "valid_days": valid_days, "expired": valid_days is not None and valid_days < 0,
        "note": item.note, "archived": item.archived_at is not None,
        "milestones": [milestone_dict(m) for m in milestones],
        "milestones_done": done, "milestones_total": total, "progress_pct": pct,
        "minutes_total": minutes_total, "minutes_total_label": format_minutes(minutes_total),
        "minutes_recent": minutes_recent,
        "time_entries": [entry_dict(e) for e in entries[:TIME_ENTRIES_SHOWN]],
    }


def _sort_key(item: LearningItem):
    done = item.completed_on.toordinal() if item.completed_on else 0
    return (_STATUS_ORDER[item.status], -done, item.title.lower(), item.id)


def overview(db: Session, today: date | None = None) -> dict:
    today = today or today_local()
    items = db.query(LearningItem).all()
    ids = [i.id for i in items]
    ms, entries, goals = milestones_of(db, ids), time_entries_of(db, ids), goal_titles(db, items)
    dicts = {i.id: item_dict(i, ms[i.id], entries[i.id], today, goals) for i in items}
    active = sorted((i for i in items if i.archived_at is None), key=_sort_key)
    archived = sorted((i for i in items if i.archived_at is not None), key=_sort_key)
    year_start = date(today.year, 1, 1)
    return {
        "date": today.isoformat(),
        "items": [dicts[i.id] for i in active],
        "archived": [dicts[i.id] for i in archived],
        "goals": goal_options(db),
        "summary": {
            "in_progress": sum(1 for i in active if i.status == LEARNING_IN_PROGRESS),
            "completed": sum(1 for i in active if i.status == LEARNING_COMPLETED),
            "completed_this_year": sum(1 for i in active if i.status == LEARNING_COMPLETED
                                       and i.completed_on and i.completed_on >= year_start),
            "minutes_recent": sum(d["minutes_recent"] for d in dicts.values() if not d["archived"]),
            "recent_days": RECENT_DAYS,
        },
    }


# ---------- validace ----------


def _text(value, max_len: int, message: str | None = None) -> str | None:
    text = " ".join(str(value or "").split())
    if not text:
        if message:
            raise LearningError(422, message)
        return None
    if len(text) > max_len:
        raise LearningError(422, "Text je moc dlouhý.")
    return text


def _note(value) -> str | None:
    return (str(value).strip()[:MAX_NOTE] or None) if value else None


def _url(value) -> str | None:
    text = str(value or "").strip()
    if not text:
        return None
    if len(text) > MAX_URL:
        raise LearningError(422, "Odkaz je moc dlouhý.")
    if not text.lower().startswith(("https://", "http://")):
        raise LearningError(422, "Odkaz musí začínat http:// nebo https://.")
    return text


def _choice(value, allowed, message: str) -> str:
    if value not in allowed:
        raise LearningError(422, message)
    return value


def _date(value, message: str) -> date | None:
    if value in (None, ""):
        return None
    if isinstance(value, date):
        return value
    try:
        return date.fromisoformat(str(value))
    except ValueError:
        raise LearningError(422, message) from None


def _goal(db: Session, value) -> int | None:
    if value in (None, "", 0):
        return None
    try:
        goal_id = int(value)
    except (TypeError, ValueError):
        raise LearningError(422, "Neplatný cíl.") from None
    goal = db.get(Goal, goal_id)
    if goal is None:
        raise LearningError(422, "Cíl neexistuje.")
    if is_finance_goal(goal.source) or (goal.area or "").strip().lower() == "finance":
        raise LearningError(422, "Vzdělávání nejde navázat na finanční cíl.")
    return goal_id


def _delta(old: dict, new: dict, keys) -> dict:
    return {k: {"old": old.get(k), "new": new.get(k)} for k in keys if old.get(k) != new.get(k)}


_ITEM_FIELDS = ("kind", "title", "provider", "url", "credential_id", "goal_id", "started_on", "completed_on",
                "valid_until", "note")


def _values(item: LearningItem) -> dict:
    out = {}
    for k in _ITEM_FIELDS + ("status",):
        v = getattr(item, k)
        out[k] = v.isoformat() if isinstance(v, date) else v
    return out


# ---------- zápis: položky ----------


def save_item(db: Session, item_id: int | None, *, title, kind="course", provider=None, status=None, url=None,
              credential_id=None, goal_id=None, started_on=None, completed_on=None, valid_until=None, note=None,
              user_context: str | None = None, today: date | None = None) -> LearningItem:
    """Založí (item_id None) nebo upraví položku. Stav se mění jen při založení – potom `set_status` (stale check,
    doménová událost). Založení rovnou jako „dokončeno" = zápis dřívějšího kurzu, bez události (nic se teď nestalo)."""
    today = today or today_local()
    values = {
        "title": _text(title, MAX_TITLE, "Doplň název."),
        "kind": _choice(kind or "course", LEARNING_KINDS, "Neznámý druh (dovednost, kurz, certifikace)."),
        "provider": _text(provider, MAX_PROVIDER), "url": _url(url),
        "credential_id": _text(credential_id, MAX_CREDENTIAL), "goal_id": _goal(db, goal_id),
        "started_on": _date(started_on, "Neplatný den začátku."),
        "completed_on": _date(completed_on, "Neplatný den dokončení."),
        "valid_until": _date(valid_until, "Neplatná platnost."), "note": _note(note),
    }
    if item_id is None:
        st = _choice(status or "planned", LEARNING_STATUSES, "Neznámý stav.")
        if st == LEARNING_COMPLETED:
            values["completed_on"] = values["completed_on"] or today
        else:
            values["completed_on"] = None
        if st == LEARNING_IN_PROGRESS and values["started_on"] is None:
            values["started_on"] = today
        _check_dates(values)
        item = LearningItem(status=st, **values)
        db.add(item)
        db.flush()
        _log(db, "create", f"Nové vzdělávání ({KIND_LABELS[item.kind].lower()}): {item.title}",
                     entity_type="learning_item", entity_id=item.id,
                     delta={"title": {"old": None, "new": item.title}, "status": {"old": None, "new": item.status}},
                     user_context=user_context)
        return item
    item = get_item(db, item_id)
    if item.status != LEARNING_COMPLETED:
        values["completed_on"] = None
    elif values["completed_on"] is None:
        values["completed_on"] = item.completed_on or today
    _check_dates(values)
    old = _values(item)
    for k, v in values.items():
        setattr(item, k, v)
    db.flush()
    delta = _delta(old, _values(item), _ITEM_FIELDS)
    if delta:
        _log(db, "update", f"Upraveno vzdělávání: {item.title}", entity_type="learning_item",
                     entity_id=item.id, delta=delta, user_context=user_context)
    return item


def _check_dates(values: dict) -> None:
    start, end = values.get("started_on"), values.get("completed_on")
    if start and end and end < start:
        raise LearningError(422, "Dokončení nemůže být před začátkem.")


def set_status(db: Session, item_id: int, status, *, expected_status, completed_on=None,
               user_context: str | None = None, today: date | None = None) -> LearningItem:
    """Změna stavu. `expected_status` = stav, který uživatel viděl (jinak 409 – druhá karta / zastaralý pohled).
    Dokončení je fakt `learning.item.completed`; ostatní změny jdou jen do Aktivity."""
    today = today or today_local()
    new = _choice(status, LEARNING_STATUSES, "Neznámý stav.")
    item = get_item(db, item_id)
    if item.archived_at is not None:
        raise LearningError(409, "Položka je archivovaná.")
    if expected_status is None:
        raise LearningError(422, "Chybí stav, který měníš (expected_status).")
    if item.status != expected_status:
        raise LearningError(409, "Stav se mezitím změnil – načti stránku znovu.")
    if new == item.status:
        return item
    finished = (_date(completed_on, "Neplatný den dokončení.") or today) if new == LEARNING_COMPLETED else None
    if finished and item.started_on and finished < item.started_on:
        raise LearningError(422, "Dokončení nemůže být před začátkem.")
    old_status, old_completed = item.status, item.completed_on
    item.status = new
    item.completed_on = finished
    if new == LEARNING_IN_PROGRESS and item.started_on is None:
        item.started_on = today
    db.flush()
    delta = {"status": {"old": old_status, "new": new}}
    if old_completed != item.completed_on:
        delta["completed_on"] = {"old": old_completed.isoformat() if old_completed else None,
                                 "new": item.completed_on.isoformat() if item.completed_on else None}
    if new == LEARNING_COMPLETED:
        append_domain_event(
            db, event_type="learning.item.completed", aggregate_type="item", aggregate_id=item.id,
            payload={"item_id": item.id, "kind": item.kind, "completed_on": item.completed_on.isoformat(),
                     "previous_status": old_status},
            activity=ActivityProjection(
                AREA, "complete", f"Dokončeno: {item.title} ({format_date_cz(item.completed_on)})",
                entity_type="learning_item", entity_id=item.id, delta=delta, user_context=user_context),
        )
    else:
        _log(db, "status", f"{item.title}: {STATUS_LABELS[new]}", entity_type="learning_item",
                     entity_id=item.id, delta=delta, user_context=user_context)
    return item


def set_archived(db: Session, item_id: int, archived: bool, *, user_context: str | None = None) -> LearningItem:
    item = get_item(db, item_id)
    if (item.archived_at is not None) == archived:
        return item
    item.archived_at = utc_now() if archived else None
    _log(db, "archive" if archived else "restore",
                 f"{'Archivováno' if archived else 'Obnoveno'} vzdělávání: {item.title}", entity_type="learning_item",
                 entity_id=item.id, delta={"archived": {"old": not archived, "new": archived}},
                 user_context=user_context)
    return item


# ---------- zápis: milníky ----------


def add_milestone(db: Session, item_id: int, *, title, evidence_url=None,
                  user_context: str | None = None) -> LearningMilestone:
    item = get_item(db, item_id)
    count = db.query(LearningMilestone).filter(LearningMilestone.item_id == item.id).count()
    if count >= MAX_MILESTONES:
        raise LearningError(422, "Položka má moc milníků.")
    m = LearningMilestone(item_id=item.id, title=_text(title, MAX_TITLE, "Doplň název milníku."),
                          evidence_url=_url(evidence_url), position=count)
    db.add(m)
    db.flush()
    _log(db, "create", f"{item.title}: nový milník {m.title}", entity_type="learning_item",
                 entity_id=item.id, delta={"milestone": {"old": None, "new": m.title}}, user_context=user_context)
    return m


def set_milestone_done(db: Session, milestone_id: int, done: bool, *, done_on=None, evidence_url=None,
                       user_context: str | None = None, today: date | None = None) -> LearningMilestone:
    """Splnění milníku (fakt `learning.milestone.completed`) nebo jeho vrácení. Opakované „splněno" nic nemění –
    jen doplní odkaz na doklad, pokud přišel."""
    today = today or today_local()
    m = get_milestone(db, milestone_id)
    item = get_item(db, m.item_id)
    url = _url(evidence_url)
    if done and m.done_on is not None:
        if url and url != m.evidence_url:
            old = m.evidence_url
            m.evidence_url = url
            _log(db, "update", f"{item.title}: doklad k milníku {m.title}", entity_type="learning_item",
                         entity_id=item.id, delta={"evidence_url": {"old": old, "new": url}},
                         user_context=user_context)
        return m
    if not done and m.done_on is None:
        return m
    if done:
        m.done_on = _date(done_on, "Neplatný den splnění.") or today
        if url:
            m.evidence_url = url
        db.flush()
        append_domain_event(
            db, event_type="learning.milestone.completed", aggregate_type="item", aggregate_id=item.id,
            payload={"item_id": item.id, "milestone_id": m.id, "done_on": m.done_on.isoformat()},
            activity=ActivityProjection(
                AREA, "complete", f"{item.title}: splněn milník {m.title}", entity_type="learning_item",
                entity_id=item.id, delta={"milestone_done": {"old": None, "new": m.done_on.isoformat()}},
                user_context=user_context),
        )
        return m
    old = m.done_on
    m.done_on = None
    _log(db, "reopen", f"{item.title}: milník {m.title} znovu otevřen", entity_type="learning_item",
                 entity_id=item.id, delta={"milestone_done": {"old": old.isoformat(), "new": None}},
                 user_context=user_context)
    return m


def delete_milestone(db: Session, milestone_id: int, *, user_context: str | None = None) -> None:
    m = get_milestone(db, milestone_id)
    item = get_item(db, m.item_id)
    title = m.title
    db.delete(m)
    _log(db, "delete", f"{item.title}: smazán milník {title}", entity_type="learning_item",
                 entity_id=item.id, delta={"milestone": {"old": title, "new": None}}, user_context=user_context)


# ---------- zápis: čas ----------


def add_time(db: Session, item_id: int, *, minutes, day=None, note=None, user_context: str | None = None,
             today: date | None = None) -> LearningTimeEntry:
    today = today or today_local()
    item = get_item(db, item_id)
    try:
        mins = int(minutes)
    except (TypeError, ValueError):
        raise LearningError(422, "Čas musí být počet minut.") from None
    if not 0 < mins <= MAX_MINUTES:
        raise LearningError(422, "Čas musí být 1–1440 minut.")
    d = _date(day, "Neplatný den.") or today
    if d > today:
        raise LearningError(422, "Čas nejde zapsat do budoucnosti.")
    e = LearningTimeEntry(item_id=item.id, day=d, minutes=mins, note=_text(note, MAX_ENTRY_NOTE))
    db.add(e)
    db.flush()
    _log(db, "create", f"{item.title}: {format_minutes(mins)} ({format_date_cz(d)})",
                 entity_type="learning_item", entity_id=item.id,
                 delta={"minutes": {"old": None, "new": mins}, "day": {"old": None, "new": d.isoformat()}},
                 user_context=user_context)
    return e


def delete_time(db: Session, entry_id: int, *, user_context: str | None = None) -> None:
    e = db.get(LearningTimeEntry, entry_id)
    if e is None:
        raise LearningError(404, "Záznam času neexistuje.")
    item = get_item(db, e.item_id)
    mins, d = e.minutes, e.day
    db.delete(e)
    _log(db, "delete", f"{item.title}: smazán čas {format_minutes(mins)} ({format_date_cz(d)})",
                 entity_type="learning_item", entity_id=item.id,
                 delta={"minutes": {"old": mins, "new": None}, "day": {"old": d.isoformat(), "new": None}},
                 user_context=user_context)
