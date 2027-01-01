"""REST vzdělávání mimo školu (MRK-253) – `/learning/*`. Auth a brána vypnutého modulu (404) platí automaticky:
router se připojuje přes `ModuleIntegrations.routers` a dědí globální dependencies aplikace."""
from __future__ import annotations

import datetime as dt

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

import database
from modules.learning import service
from time_utils import today_local

router = APIRouter(prefix="/learning", tags=["learning"])


class ItemWrite(BaseModel):
    title: str
    kind: str = "course"
    provider: str | None = None
    status: str | None = None
    url: str | None = None
    credential_id: str | None = None
    goal_id: int | None = None
    started_on: dt.date | None = None
    completed_on: dt.date | None = None
    valid_until: dt.date | None = None
    note: str | None = None


class StatusWrite(BaseModel):
    status: str
    expected_status: str | None = None
    completed_on: dt.date | None = None


class MilestoneWrite(BaseModel):
    title: str
    evidence_url: str | None = None


class MilestoneDoneWrite(BaseModel):
    done: bool = True
    done_on: dt.date | None = None
    evidence_url: str | None = None


class TimeWrite(BaseModel):
    minutes: int
    day: dt.date | None = None
    note: str | None = None


def _run(fn):
    db = database.SessionLocal()
    try:
        result = fn(db)
        db.commit()
        return result
    except service.LearningError as err:
        db.rollback()
        raise HTTPException(status_code=err.status, detail=err.message)
    finally:
        db.close()


def _item(db, item_id: int) -> dict:
    item = service.get_item(db, item_id)
    goals = service.goal_titles(db, [item])
    return service.item_dict(item, service.milestones_of(db, [item.id])[item.id],
                             service.time_entries_of(db, [item.id])[item.id], today_local(), goals)


@router.get("")
def learning_overview():
    return _run(lambda db: service.overview(db))


@router.get("/items/{item_id}")
def learning_item(item_id: int):
    return _run(lambda db: _item(db, item_id))


@router.post("/items")
def item_create(body: ItemWrite):
    return _run(lambda db: {"ok": True, "id": service.save_item(db, None, **body.model_dump(),
                                                                 user_context="manual").id})


@router.put("/items/{item_id}")
def item_update(item_id: int, body: ItemWrite):
    data = body.model_dump(exclude={"status"})
    return _run(lambda db: {"ok": True, "id": service.save_item(db, item_id, **data, user_context="manual").id})


@router.post("/items/{item_id}/status")
def item_status(item_id: int, body: StatusWrite):
    def go(db):
        item = service.set_status(db, item_id, body.status, expected_status=body.expected_status,
                                  completed_on=body.completed_on, user_context="manual")
        return {"ok": True, "status": item.status}
    return _run(go)


@router.post("/items/{item_id}/archive")
def item_archive(item_id: int):
    return _run(lambda db: {"ok": True, "archived": service.set_archived(db, item_id, True,
                                                                         user_context="manual").archived_at is not None})


@router.post("/items/{item_id}/restore")
def item_restore(item_id: int):
    return _run(lambda db: {"ok": True, "archived": service.set_archived(db, item_id, False,
                                                                         user_context="manual").archived_at is not None})


@router.post("/items/{item_id}/milestones")
def milestone_create(item_id: int, body: MilestoneWrite):
    return _run(lambda db: {"ok": True, "id": service.add_milestone(db, item_id, **body.model_dump(),
                                                                     user_context="manual").id})


@router.post("/milestones/{milestone_id}/done")
def milestone_done(milestone_id: int, body: MilestoneDoneWrite):
    def go(db):
        m = service.set_milestone_done(db, milestone_id, body.done, done_on=body.done_on,
                                       evidence_url=body.evidence_url, user_context="manual")
        return {"ok": True, "milestone": service.milestone_dict(m)}
    return _run(go)


@router.delete("/milestones/{milestone_id}")
def milestone_delete(milestone_id: int):
    return _run(lambda db: service.delete_milestone(db, milestone_id, user_context="manual") or {"ok": True})


@router.post("/items/{item_id}/time")
def time_create(item_id: int, body: TimeWrite):
    return _run(lambda db: {"ok": True, "id": service.add_time(db, item_id, **body.model_dump(),
                                                                user_context="manual").id})


@router.delete("/time/{entry_id}")
def time_delete(entry_id: int):
    return _run(lambda db: service.delete_time(db, entry_id, user_context="manual") or {"ok": True})
