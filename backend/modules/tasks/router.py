"""REST osobních úkolů (MRK-233) – `/tasks/*`. Auth a brána vypnutého modulu (404) platí automaticky: router se
připojuje přes `ModuleIntegrations.routers` a dědí globální dependencies aplikace."""
from __future__ import annotations

import datetime as dt

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

import database
from modules.tasks import service

router = APIRouter(prefix="/tasks", tags=["tasks"])


class TaskWrite(BaseModel):
    title: str
    priority: str = "normal"
    due_on: dt.date | None = None
    note: str | None = None
    estimate_minutes: int | None = None
    goal_id: int | None = None
    remind_at_local: str | None = None  # jen při založení: „RRRR-MM-DDTHH:MM" (Praha)
    expected_updated_at: str | None = None  # jen při úpravě: stale check


class VersionBody(BaseModel):
    expected_updated_at: str | None = None


class BulkItem(BaseModel):
    id: int
    expected_updated_at: str | None = None


class BulkBody(BaseModel):
    action: str
    items: list[BulkItem]


class ReminderBody(BaseModel):
    remind_at_local: str | None = None


def _ctx(source: str | None) -> str:
    return "today" if source == "today" else "manual"


def _run(fn):
    db = database.SessionLocal()
    try:
        result = fn(db)
        db.commit()
        return result
    except service.TaskError as err:
        db.rollback()
        raise HTTPException(status_code=err.status, detail=err.message)
    finally:
        db.close()


def _out(db, t) -> dict:
    from time_utils import today_local
    reminders = service.reminders_for(db, [t])
    return {"ok": True, "task": service.task_dict(t, reminders.get(t.reminder_id), today_local(),
                                                  service.goal_titles(db, [t]))}


def _values(db, body: TaskWrite) -> service.TaskValues:
    return service.clean_values(db, title=body.title, priority=body.priority, due_on=body.due_on, note=body.note,
                                estimate_minutes=body.estimate_minutes, goal_id=body.goal_id)


@router.get("")
def tasks_list(view: str = "today", sort: str = "due"):
    """`sort=due` (termín, priorita) nebo `sort=urgency` (MRK-263: skupiny naléhavosti s vysvětlením)."""
    return _run(lambda db: service.list_tasks(db, view, sort=sort))


@router.get("/goals")
def tasks_goal_options():
    """Cíle, na které jde úkol navázat (aktivní, nefinanční)."""
    def go(db):
        from finance_ai_policy import is_finance_goal
        from models import Goal
        from statuses import is_goal_inactive
        goals = db.query(Goal).order_by(Goal.title).all()
        return {"goals": [{"id": g.id, "title": g.title} for g in goals
                          if not is_goal_inactive(g.status) and not is_finance_goal(g.source)
                          and (g.area or "").strip().lower() != "finance"]}
    return _run(go)


@router.post("/bulk")
def tasks_bulk(body: BulkBody):
    """MRK-268: hromadné dokončení / archivace; výsledek po položkách (částečné selhání se hlásí, nic nepředstírá)."""
    return _run(lambda db: service.bulk_action(db, body.action, [i.model_dump() for i in body.items]))


@router.get("/{task_id}")
def task_get(task_id: int):
    """Jeden úkol i s pohledem (`bucket`) – cílový odkaz `/tasks?task={id}` z hledání, Dnes a briefingu podle něj
    otevře správnou záložku (i Nadcházející / Hotovo / Archiv)."""
    return _run(lambda db: _out(db, service.get_task(db, task_id)))


@router.post("")
def task_create(body: TaskWrite, source: str | None = None):
    return _run(lambda db: _out(db, service.create_task(db, _values(db, body), remind_at_local=body.remind_at_local,
                                                        user_context=_ctx(source))))


@router.put("/{task_id}")
def task_update(task_id: int, body: TaskWrite, source: str | None = None):
    return _run(lambda db: _out(db, service.update_task(db, task_id, _values(db, body),
                                                        expected_updated_at=body.expected_updated_at,
                                                        user_context=_ctx(source))))


@router.post("/{task_id}/complete")
def task_complete(task_id: int, body: VersionBody | None = None, source: str | None = None):
    expected = body.expected_updated_at if body else None
    return _run(lambda db: _out(db, service.complete_task(db, task_id, expected_updated_at=expected,
                                                          user_context=_ctx(source))))


@router.post("/{task_id}/reopen")
def task_reopen(task_id: int, body: VersionBody | None = None):
    expected = body.expected_updated_at if body else None
    return _run(lambda db: _out(db, service.reopen_task(db, task_id, expected_updated_at=expected)))


@router.post("/{task_id}/archive")
def task_archive(task_id: int, body: VersionBody | None = None):
    expected = body.expected_updated_at if body else None
    return _run(lambda db: _out(db, service.set_archived(db, task_id, True, expected_updated_at=expected)))


@router.post("/{task_id}/restore")
def task_restore(task_id: int, body: VersionBody | None = None):
    expected = body.expected_updated_at if body else None
    return _run(lambda db: _out(db, service.set_archived(db, task_id, False, expected_updated_at=expected)))


@router.put("/{task_id}/reminder")
def task_reminder(task_id: int, body: ReminderBody):
    return _run(lambda db: _out(db, service.set_reminder(db, task_id, body.remind_at_local)))
