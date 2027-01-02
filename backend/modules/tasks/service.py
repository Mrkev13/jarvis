"""Doménová logika osobních úkolů (MRK-233) – jediná cesta zápisu pro REST, akce z Dnes i potvrzenou akci AI.

- Úkol: název, priorita, termín (pražský den), poznámka, odhad v minutách, volitelný cíl (jen nefinanční – MRK-60).
- Splnění / znovuotevření / archivace / obnovení jsou fakta `tasks.task.*` (Aktivita je jejich projekce);
  založení a úprava jdou do Aktivity přímo (s deltou).
- Připomínka je jen navázaná (`reminder_id`), žádný druhý seznam: splnění úkolu dokončí jeho aktivní připomínku,
  archivace ji zruší – vše ve stejné transakci přes `reminder_service`. Hotová připomínka (z Dnes, telefonu,
  draka) dělá úkol hotovým bez kopírování stavu (`is_done`). Dnes ukazuje úkol s aktivní připomínkou jen jednou –
  jako připomínku (bez duplicity).
- Stale check: zápis z AI i ze stránky může poslat `expected_updated_at`; když se úkol mezitím změnil → 409.

Commit dělá volající (router / executor AI). Žádné AI ani Finance.
"""
from __future__ import annotations

from dataclasses import dataclass
from datetime import date, datetime

from sqlalchemy.orm import Session

import reminder_service
from activity_service import log_activity
from domain_events import ActivityProjection, append_domain_event
from finance_ai_policy import is_finance_goal
from models import Goal, Reminder
from modules.tasks.models import PersonalTask
from statuses import TASK_DONE, TASK_OPEN, TASK_PRIORITIES
from text_utils import format_date_cz
from time_utils import today_local, utc_now

AREA = "tasks"
ENTITY = "personal_task"
MAX_TITLE = 200
MAX_NOTE = 2000
MAX_ESTIMATE = 60 * 24 * 7  # týden
SOON_DAYS = 7
PRIORITY_LABELS = {"low": "nízká", "normal": "běžná", "high": "vysoká"}
EVENTS = ("tasks.task.completed", "tasks.task.reopened", "tasks.task.archived", "tasks.task.restored")
FIELDS = ("title", "priority", "due_on", "note", "estimate_minutes", "goal_id")
VIEWS = ("today", "upcoming", "done", "archived")


class TaskError(Exception):
    """Neplatný požadavek (`status` = HTTP kód, `message` česky)."""

    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status
        self.message = message


# ---------- čisté pomocníky ----------


def is_done(t: PersonalTask, reminder: Reminder | None) -> bool:
    """Hotový = vlastní stav done, nebo navázaná připomínka je hotová (odvozeno, nikdy nekopírováno)."""
    return t.status == TASK_DONE or (reminder is not None and reminder.status == reminder_service.STATUS_DONE)


def reminder_active(reminder: Reminder | None) -> bool:
    return reminder is not None and reminder.status in reminder_service.ACTIVE_STATUSES


def bucket(t: PersonalTask, reminder: Reminder | None, today: date) -> str:
    """today = po termínu, dnes nebo bez termínu; upcoming = s budoucím termínem; done; archived."""
    if t.archived_at is not None:
        return "archived"
    if is_done(t, reminder):
        return "done"
    if t.due_on is not None and t.due_on > today:
        return "upcoming"
    return "today"


def due_label(due_on: date | None, today: date) -> str | None:
    if due_on is None:
        return None
    days = (due_on - today).days
    if days == 0:
        return "dnes"
    if days == 1:
        return "zítra"
    if days == -1:
        return "včera"
    if days < 0:
        return f"po termínu ({format_date_cz(due_on)})"
    return format_date_cz(due_on)


def stamp(t: PersonalTask) -> str:
    """Verze úkolu pro stale check (ISO `updated_at`)."""
    return (t.updated_at or t.created_at).isoformat()


# ---------- čtení ----------


def reminders_for(db: Session, tasks) -> dict[int, Reminder]:
    ids = [t.reminder_id for t in tasks if t.reminder_id]
    if not ids:
        return {}
    return {r.id: r for r in db.query(Reminder).filter(Reminder.id.in_(ids)).all()}


def goal_titles(db: Session, tasks) -> dict[int, str]:
    ids = {t.goal_id for t in tasks if t.goal_id}
    if not ids:
        return {}
    return {g.id: g.title for g in db.query(Goal).filter(Goal.id.in_(ids)).all() if not is_finance_goal(g.source)}


def task_dict(t: PersonalTask, reminder: Reminder | None, today: date, goals: dict[int, str] | None = None) -> dict:
    done = is_done(t, reminder)
    return {
        "id": t.id, "title": t.title, "status": TASK_DONE if done else TASK_OPEN, "priority": t.priority,
        "priority_label": PRIORITY_LABELS[t.priority], "due_on": t.due_on.isoformat() if t.due_on else None,
        "due_label": due_label(t.due_on, today), "overdue": bool(t.due_on and t.due_on < today and not done),
        "note": t.note, "estimate_minutes": t.estimate_minutes, "goal_id": t.goal_id,
        "goal_title": (goals or {}).get(t.goal_id) if t.goal_id else None,
        "reminder": None if reminder is None else {
            "id": reminder.id, "status": reminder.status, "due_local": reminder_service.format_local(
                reminder_service.effective_due(reminder))},
        "done_via_reminder": done and t.status != TASK_DONE,
        "completed_at": t.completed_at.isoformat() if t.completed_at else None,
        "archived": t.archived_at is not None, "bucket": bucket(t, reminder, today), "version": stamp(t),
        "urgency": _urgency_out(urgency(t, reminder, today)),
    }


def _urgency_out(key: str | None) -> dict | None:
    return None if key is None else {"key": key, "rank": _URGENCY_RANK[key], "label": _URGENCY_LABEL[key]}


_PRIORITY_ORDER = {"high": 0, "normal": 1, "low": 2}
SORTS = ("due", "urgency")

# MRK-263: řazení podle naléhavosti – deterministické skupiny s vysvětlením, nic se neukládá. Odhad času se do
# pořadí nepočítá (neznámý odhad nesmí vypadat jako fakt); dokončené a archivované úkoly doporučení nemají.
URGENCY_GROUPS = (
    ("overdue", "po termínu"),
    ("soon", f"brzy končí (do {SOON_DAYS} dní)"),
    ("high", "vysoká priorita"),
    ("dated", "s termínem"),
    ("undated", "bez termínu"),
)
_URGENCY_RANK = {key: i for i, (key, _) in enumerate(URGENCY_GROUPS)}
_URGENCY_LABEL = dict(URGENCY_GROUPS)


def urgency(t: PersonalTask, reminder: Reminder | None, today: date) -> str | None:
    """Skupina naléhavosti otevřeného úkolu; None pro hotový nebo archivovaný."""
    if t.archived_at is not None or is_done(t, reminder):
        return None
    if t.due_on is not None and t.due_on < today:
        return "overdue"
    if t.due_on is not None and (t.due_on - today).days <= SOON_DAYS:
        return "soon"
    if t.priority == "high":
        return "high"
    return "dated" if t.due_on is not None else "undated"


def _sort_key(t: PersonalTask):
    return (t.due_on or date.max, _PRIORITY_ORDER[t.priority], t.id)


def _urgency_key(t: PersonalTask, reminder: Reminder | None, today: date):
    # při shodě vždy stejné pořadí: termín (bez termínu na konec), priorita, id
    return (_URGENCY_RANK[urgency(t, reminder, today) or "undated"],) + _sort_key(t)


def list_tasks(db: Session, view: str = "today", today: date | None = None, sort: str = "due") -> dict:
    today = today or today_local()
    if view not in VIEWS:
        raise TaskError(422, "Neznámý filtr.")
    if sort not in SORTS:
        raise TaskError(422, "Neznámé řazení.")
    tasks = db.query(PersonalTask).order_by(PersonalTask.id).all()
    reminders = reminders_for(db, tasks)
    goals = goal_titles(db, tasks)
    counts = {v: 0 for v in VIEWS}
    picked = []
    for t in tasks:
        b = bucket(t, reminders.get(t.reminder_id), today)
        counts[b] += 1
        if b == view:
            picked.append(t)
    if view in ("done", "archived"):
        picked.sort(key=lambda t: (t.completed_at or t.archived_at or t.updated_at or t.created_at), reverse=True)
        sort = "due"  # hotové a archivované mimo doporučení – vždy od nejnovějších
    elif sort == "urgency":
        picked.sort(key=lambda t: _urgency_key(t, reminders.get(t.reminder_id), today))
    else:
        picked.sort(key=_sort_key)
    return {"date": today.isoformat(), "view": view, "sort": sort, "counts": counts,
            "tasks": [task_dict(t, reminders.get(t.reminder_id), today, goals) for t in picked]}


def get_task(db: Session, task_id: int) -> PersonalTask:
    t = db.get(PersonalTask, task_id)
    if t is None:
        raise TaskError(404, "Úkol neexistuje.")
    return t


def open_tasks(db: Session) -> list[tuple[PersonalTask, Reminder | None]]:
    """Nearchivované nesplněné úkoly s jejich připomínkou (pro Dnes, přehled, hlídání a AI)."""
    tasks = db.query(PersonalTask).filter(PersonalTask.archived_at.is_(None)).order_by(PersonalTask.id).all()
    reminders = reminders_for(db, tasks)
    out = [(t, reminders.get(t.reminder_id)) for t in tasks]
    return sorted([(t, r) for t, r in out if not is_done(t, r)], key=lambda p: _sort_key(p[0]))


# ---------- validace ----------


def _title(value) -> str:
    text = " ".join(str(value or "").split())
    if not text:
        raise TaskError(422, "Doplň název úkolu.")
    if len(text) > MAX_TITLE:
        raise TaskError(422, "Název je moc dlouhý.")
    return text


def _note(value) -> str | None:
    return (str(value).strip()[:MAX_NOTE] or None) if value else None


def _priority(value) -> str:
    value = value or "normal"
    if value not in TASK_PRIORITIES:
        raise TaskError(422, "Neznámá priorita.")
    return value


def _estimate(value) -> int | None:
    if value in (None, ""):
        return None
    try:
        minutes = int(value)
    except (TypeError, ValueError):
        raise TaskError(422, "Odhad musí být počet minut.") from None
    if not 0 < minutes <= MAX_ESTIMATE:
        raise TaskError(422, "Odhad je mimo rozsah (1 min až 7 dní).")
    return minutes


def _due(value) -> date | None:
    if value in (None, ""):
        return None
    if isinstance(value, date):
        return value
    try:
        return date.fromisoformat(str(value))
    except ValueError:
        raise TaskError(422, "Neplatný termín (RRRR-MM-DD).") from None


def _goal(db: Session, value) -> int | None:
    if value in (None, "", 0):
        return None
    try:
        goal_id = int(value)
    except (TypeError, ValueError):
        raise TaskError(422, "Neplatný cíl.") from None
    goal = db.get(Goal, goal_id)
    if goal is None:
        raise TaskError(422, "Cíl neexistuje.")
    if is_finance_goal(goal.source) or (goal.area or "").strip().lower() == "finance":
        raise TaskError(422, "Úkol nejde navázat na finanční cíl.")
    return goal_id


def _check_version(t: PersonalTask, expected: str | None) -> None:
    if expected and expected != stamp(t):
        raise TaskError(409, "Úkol se mezitím změnil – načti ho znovu.")


@dataclass(frozen=True)
class TaskValues:
    title: str
    priority: str
    due_on: date | None
    note: str | None
    estimate_minutes: int | None
    goal_id: int | None


def clean_values(db: Session, *, title, priority=None, due_on=None, note=None, estimate_minutes=None,
                 goal_id=None) -> TaskValues:
    return TaskValues(_title(title), _priority(priority), _due(due_on), _note(note), _estimate(estimate_minutes),
                      _goal(db, goal_id))


def values_of(t: PersonalTask) -> dict:
    return {k: (getattr(t, k).isoformat() if isinstance(getattr(t, k), date) else getattr(t, k)) for k in FIELDS}


def _delta(old: dict, new: dict) -> dict:
    return {k: {"old": old.get(k), "new": new.get(k)} for k in FIELDS if old.get(k) != new.get(k)}


def _touch(t: PersonalTask, now: datetime | None = None) -> None:
    t.updated_at = now or utc_now()


# ---------- zápis ----------


def create_task(db: Session, values: TaskValues, *, remind_at_local: str | None = None,
                user_context: str | None = "manual", now: datetime | None = None) -> PersonalTask:
    """Založí úkol (a volitelně jednorázovou připomínku `remind_at_local` = „RRRR-MM-DDTHH:MM" pražsky)."""
    now = now or utc_now()
    t = PersonalTask(status=TASK_OPEN, created_at=now, updated_at=now, **values.__dict__)
    db.add(t)
    db.flush()
    log_activity(db, AREA, "create", f"Nový úkol: {t.title}", entity_type=ENTITY, entity_id=t.id,
                 delta={k: {"old": None, "new": v} for k, v in values_of(t).items() if v is not None},
                 user_context=user_context)
    if remind_at_local:
        set_reminder(db, t.id, remind_at_local, user_context=user_context, now=now)
    return t


def update_task(db: Session, task_id: int, values: TaskValues, *, expected_updated_at: str | None = None,
                user_context: str | None = "manual", now: datetime | None = None) -> PersonalTask:
    t = get_task(db, task_id)
    _check_version(t, expected_updated_at)
    old = values_of(t)
    for k, v in values.__dict__.items():
        setattr(t, k, v)
    delta = _delta(old, values_of(t))
    if delta:
        _touch(t, now)
        db.flush()
        log_activity(db, AREA, "update", f"Upraven úkol: {t.title}", entity_type=ENTITY, entity_id=t.id,
                     delta=delta, user_context=user_context)
    return t


def _event(db: Session, t: PersonalTask, action: str, summary: str, *, user_context, payload: dict | None = None):
    append_domain_event(
        db, event_type=f"tasks.task.{action}", aggregate_type="task", aggregate_id=t.id,
        payload={"task_id": t.id, **(payload or {})},
        activity=ActivityProjection(AREA, {"completed": "complete", "reopened": "update", "archived": "archive",
                                           "restored": "restore"}[action], summary, entity_type=ENTITY,
                                    entity_id=t.id, user_context=user_context),
    )


def complete_task(db: Session, task_id: int, *, expected_updated_at: str | None = None,
                  user_context: str | None = "manual", now: datetime | None = None) -> PersonalTask:
    """Splní úkol a jeho aktivní připomínku (jedna transakce). Hotový úkol = 409 (opakované kliknutí nic nezapíše)."""
    now = now or utc_now()
    t = get_task(db, task_id)
    _check_version(t, expected_updated_at)
    reminder = db.get(Reminder, t.reminder_id) if t.reminder_id else None
    if t.archived_at is not None:
        raise TaskError(409, "Úkol je archivovaný.")
    if is_done(t, reminder):
        raise TaskError(409, "Úkol už je hotový.")
    t.status, t.completed_at = TASK_DONE, now
    _touch(t, now)
    if reminder_active(reminder):
        reminder_service.complete(db, reminder, user_context=user_context)
    db.flush()
    _event(db, t, "completed", f"Úkol hotový: {t.title}", user_context=user_context,
           payload={"completed_at": now.isoformat() + "Z"})
    return t


def reopen_task(db: Session, task_id: int, *, expected_updated_at: str | None = None,
                user_context: str | None = "manual", now: datetime | None = None) -> PersonalTask:
    """Vrátí hotový úkol mezi otevřené. Hotovou připomínku odpojí (historie připomínky zůstává)."""
    t = get_task(db, task_id)
    _check_version(t, expected_updated_at)
    reminder = db.get(Reminder, t.reminder_id) if t.reminder_id else None
    if not is_done(t, reminder):
        raise TaskError(409, "Úkol není hotový.")
    t.status, t.completed_at = TASK_OPEN, None
    if reminder is not None and reminder.status == reminder_service.STATUS_DONE:
        t.reminder_id = None
    _touch(t, now)
    db.flush()
    _event(db, t, "reopened", f"Úkol znovu otevřen: {t.title}", user_context=user_context)
    return t


def set_archived(db: Session, task_id: int, archived: bool, *, expected_updated_at: str | None = None,
                 user_context: str | None = "manual", now: datetime | None = None) -> PersonalTask:
    """Archivace (nic se nemaže) zruší aktivní připomínku; obnovení ji nevrací."""
    now = now or utc_now()
    t = get_task(db, task_id)
    _check_version(t, expected_updated_at)
    if (t.archived_at is not None) == archived:
        raise TaskError(409, "Úkol už je archivovaný." if archived else "Úkol není archivovaný.")
    reminder = db.get(Reminder, t.reminder_id) if t.reminder_id else None
    t.archived_at = now if archived else None
    if archived and reminder_active(reminder):
        reminder_service.cancel(db, reminder, user_context=user_context)
    _touch(t, now)
    db.flush()
    _event(db, t, "archived" if archived else "restored",
           f"{'Archivován' if archived else 'Obnoven'} úkol: {t.title}", user_context=user_context)
    return t


# ---------- hromadné akce (MRK-268) ----------

BULK_ACTIONS = ("complete", "archive")
BULK_MAX = 100


def _in_target_state(db: Session, t: PersonalTask | None, action: str) -> bool:
    """Je úkol už ve stavu, kam ho akce vede? (opakovaný požadavek se starou verzí = „už hotovo“, ne chyba)"""
    if t is None:
        return False
    if action == "archive":
        return t.archived_at is not None
    return t.archived_at is None and is_done(t, db.get(Reminder, t.reminder_id) if t.reminder_id else None)


def bulk_action(db: Session, action: str, items: list[dict], *, user_context: str | None = "manual") -> dict:
    """Dokončí / archivuje víc úkolů přes stejné doménové služby jako jednotlivá akce (audit a události po úkolu,
    žádná nová historie). Výsledek po položkách: `done` (provedeno), `already` (už ve stavu – opakovaný požadavek
    nic nezapíše), `failed` (neexistuje, změnil se, archivovaný…). Služby odmítají dřív, než cokoli změní,
    takže odmítnutá položka nic nezapíše a ostatní pokračují. Pořadí výsledků = pořadí požadavku, duplicitní id jednou."""
    if action not in BULK_ACTIONS:
        raise TaskError(422, "Neznámá hromadná akce.")
    if not items:
        raise TaskError(422, "Vyber aspoň jeden úkol.")
    if len(items) > BULK_MAX:
        raise TaskError(422, f"Najednou jde nejvýš {BULK_MAX} úkolů.")
    results, seen = [], set()
    for item in items:
        task_id = int(item.get("id") or 0)
        if task_id in seen:
            continue
        seen.add(task_id)
        expected = item.get("expected_updated_at")
        try:
            if action == "complete":
                t = complete_task(db, task_id, expected_updated_at=expected, user_context=user_context)
            else:
                t = set_archived(db, task_id, True, expected_updated_at=expected, user_context=user_context)
            results.append({"id": task_id, "result": "done", "title": t.title})
        except TaskError as err:
            current = db.get(PersonalTask, task_id) if task_id else None
            already = err.status == 409 and _in_target_state(db, current, action)
            title = current.title if current else None
            results.append({"id": task_id, "result": "already" if already else "failed", "title": title,
                            "error": None if already else err.message})
    counts = {k: sum(1 for r in results if r["result"] == k) for k in ("done", "already", "failed")}
    return {"ok": counts["failed"] == 0, "action": action, "counts": counts, "results": results}


def set_reminder(db: Session, task_id: int, remind_at_local: str | None, *, user_context: str | None = "manual",
                 now: datetime | None = None) -> PersonalTask:
    """Naváže jednorázovou připomínku (pražský čas), nebo ji zruší (`None`). Aktivní připomínku nahradí."""
    now = now or utc_now()
    t = get_task(db, task_id)
    if t.archived_at is not None:
        raise TaskError(409, "Úkol je archivovaný.")
    current = db.get(Reminder, t.reminder_id) if t.reminder_id else None
    if remind_at_local:
        try:
            spec = reminder_service.build_spec(f"Úkol: {t.title}"[:200], due_local=remind_at_local, now=now)
        except reminder_service.ReminderError as err:
            raise TaskError(422, str(err)) from None
    if reminder_active(current):
        reminder_service.cancel(db, current, user_context=user_context)
    old_id = t.reminder_id
    t.reminder_id = None
    if remind_at_local:
        r = reminder_service.create_from_spec(db, spec, user_context=user_context)
        t.reminder_id = r.id
    _touch(t, now)
    db.flush()
    log_activity(db, AREA, "update", f"{'Připomínka' if remind_at_local else 'Bez připomínky'}: {t.title}",
                 entity_type=ENTITY, entity_id=t.id, delta={"reminder_id": {"old": old_id, "new": t.reminder_id}},
                 user_context=user_context)
    return t


# ---------- termíny pro Dnes, přehled a hlídání ----------


def due_open_tasks(db: Session, today: date, *, soon_days: int = SOON_DAYS) -> list[tuple[PersonalTask, Reminder | None]]:
    """Otevřené úkoly s termínem po termínu / dnes / do `soon_days` dní."""
    return [(t, r) for t, r in open_tasks(db) if t.due_on is not None and (t.due_on - today).days <= soon_days]
