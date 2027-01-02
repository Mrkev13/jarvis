"""REST osobních projektů (MRK-234) – `/projects/*`. Auth a brána vypnutého modulu (404) platí automaticky (router
z `ModuleIntegrations.routers`). Stav úkolů dodává kořenový most `project_links`."""
from __future__ import annotations

import datetime as dt

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

import database
import project_links
from modules.projects import service

router = APIRouter(prefix="/projects", tags=["projects"])


class ProjectWrite(BaseModel):
    title: str
    due_on: dt.date | None = None
    note: str | None = None
    goal_id: int | None = None
    expected_updated_at: str | None = None


class MilestoneWrite(BaseModel):
    title: str
    due_on: dt.date | None = None


class VersionBody(BaseModel):
    expected_updated_at: str | None = None


class LinkBody(BaseModel):
    task_id: int


def _run(fn):
    db = database.SessionLocal()
    try:
        result = fn(db)
        db.commit()
        return result
    except service.ProjectError as err:
        db.rollback()
        raise HTTPException(status_code=err.status, detail=err.message)
    finally:
        db.close()


def _out(db, project_id: int) -> dict:
    return {"ok": True, "project": project_links.detail(db, project_id)}


def _expected(body: VersionBody | None) -> str | None:
    return body.expected_updated_at if body else None


@router.get("")
def projects_list(view: str = "active"):
    return _run(lambda db: project_links.listing(db, view))


@router.get("/options")
def projects_options():
    """Co jde navázat: otevřené úkoly bez projektu a aktivní nefinanční cíle."""
    def go(db):
        from models import Goal
        from statuses import is_goal_inactive
        from finance_ai_policy import is_finance_goal
        goals = [{"id": g.id, "title": g.title} for g in db.query(Goal).order_by(Goal.title).all()
                 if not is_goal_inactive(g.status) and not is_finance_goal(g.source)
                 and (g.area or "").strip().lower() != "finance"]
        return {"tasks": project_links.task_options(db), "goals": goals}
    return _run(go)


@router.get("/{project_id}")
def project_get(project_id: int):
    return _run(lambda db: _out(db, project_id))


@router.post("")
def project_create(body: ProjectWrite):
    return _run(lambda db: _out(db, service.create_project(db, title=body.title, due_on=body.due_on, note=body.note,
                                                           goal_id=body.goal_id).id))


@router.put("/{project_id}")
def project_update(project_id: int, body: ProjectWrite):
    return _run(lambda db: _out(db, service.update_project(
        db, project_id, title=body.title, due_on=body.due_on, note=body.note, goal_id=body.goal_id,
        expected_updated_at=body.expected_updated_at).id))


@router.post("/{project_id}/complete")
def project_complete(project_id: int, body: VersionBody | None = None):
    return _run(lambda db: _out(db, service.set_done(db, project_id, True, expected_updated_at=_expected(body)).id))


@router.post("/{project_id}/reopen")
def project_reopen(project_id: int, body: VersionBody | None = None):
    return _run(lambda db: _out(db, service.set_done(db, project_id, False, expected_updated_at=_expected(body)).id))


@router.post("/{project_id}/archive")
def project_archive(project_id: int, body: VersionBody | None = None):
    return _run(lambda db: _out(db, service.set_archived(db, project_id, True, expected_updated_at=_expected(body)).id))


@router.post("/{project_id}/restore")
def project_restore(project_id: int, body: VersionBody | None = None):
    return _run(lambda db: _out(db, service.set_archived(db, project_id, False,
                                                         expected_updated_at=_expected(body)).id))


@router.post("/{project_id}/milestones")
def milestone_add(project_id: int, body: MilestoneWrite):
    return _run(lambda db: _out(db, service.add_milestone(db, project_id, title=body.title,
                                                          due_on=body.due_on).project_id))


@router.post("/milestones/{milestone_id}/complete")
def milestone_complete(milestone_id: int, body: VersionBody | None = None):
    return _run(lambda db: _out(db, service.set_milestone_done(db, milestone_id, True,
                                                               expected_updated_at=_expected(body)).project_id))


@router.post("/milestones/{milestone_id}/reopen")
def milestone_reopen(milestone_id: int, body: VersionBody | None = None):
    return _run(lambda db: _out(db, service.set_milestone_done(db, milestone_id, False,
                                                               expected_updated_at=_expected(body)).project_id))


@router.post("/{project_id}/tasks")
def task_link(project_id: int, body: LinkBody):
    def go(db):
        project_links.link_task(db, project_id, body.task_id)
        return _out(db, project_id)
    return _run(go)


@router.delete("/{project_id}/tasks/{task_id}")
def task_unlink(project_id: int, task_id: int):
    def go(db):
        service.unlink_task(db, project_id, task_id)
        return _out(db, project_id)
    return _run(go)
