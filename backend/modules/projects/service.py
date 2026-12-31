"""Doménová logika osobních projektů (MRK-234) – jediná cesta zápisu pro REST (a budoucí AI akce).

- Projekt má název, stav (active/done), volitelný termín a cíl, poznámku, milníky a odkazy na existující úkoly.
- **Postup a nejbližší krok** se počítají deterministicky (`progress`, `next_step`) z hotových milníků a navázaných
  úkolů – nikde se neukládají, takže změna úkolu se do projektu promítne hned.
- Stav úkolu dodává kořenový most `project_links` (modul nesmí importovat modul Úkoly – MRK-21) jako `TaskRef`.
- **Archivace** projektu nic nemaže: milníky i odkazy zůstávají a úkoly se nemění.
- Stale check: `expected_updated_at`. Fakta (dokončení, archivace, milník hotov) jdou přes doménové události.

Commit dělá volající. Žádné AI ani Finance (finanční cíle se navázat nedají).
"""
from __future__ import annotations

import uuid
from dataclasses import dataclass
from datetime import date, datetime

from sqlalchemy.orm import Session

from activity_service import log_activity
from domain_events import ActivityProjection, append_domain_event
from finance_ai_policy import is_finance_goal
from models import Goal
from modules.projects.models import PersonalProject, ProjectMilestone, ProjectTaskLink
from statuses import PROJECT_ACTIVE, PROJECT_DONE
from text_utils import format_date_cz
from time_utils import utc_now

AREA = "projects"
ENTITY = "personal_project"
MAX_TITLE = 200
MAX_NOTE = 2000
MAX_MILESTONES = 100
VIEWS = ("active", "done", "archived")
EVENTS = ("projects.project.completed", "projects.project.reopened", "projects.project.archived",
          "projects.project.restored", "projects.milestone.completed", "projects.milestone.reopened")


class ProjectError(Exception):
    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status
        self.message = message


@dataclass(frozen=True)
class TaskRef:
    """Stav navázaného úkolu, jak ho vidí modul Úkoly (dodává most `project_links`)."""
    id: int
    title: str
    done: bool
    archived: bool
    due_on: date | None


# ---------- čisté výpočty ----------


def progress(milestones, tasks: list[TaskRef]) -> dict:
    """Hotové / celkem z milníků a navázaných úkolů. Archivovaný úkol se nepočítá (není to práce projektu)."""
    items = [m.done_at is not None for m in milestones] + [t.done for t in tasks if not t.archived]
    total, done = len(items), sum(items)
    return {"done": done, "total": total, "percent": round(100 * done / total) if total else 0}


def _due_key(due: date | None, tie: int) -> tuple:
    return (due is None, due or date.max, tie)


def _change_key() -> str:
    """Review #286: každý skutečný zápis má vlastní audit – stejný souhrn (úprava poznámky, další vazba) se nededuplikuje."""
    return f"{AREA}:change:{uuid.uuid4().hex}"


def next_milestone(milestones):
    """Kanonický další milník: nehotový s nejbližším termínem, pak podle pořadí (stránka i AI kontext)."""
    open_m = [m for m in milestones if m.done_at is None]
    return min(open_m, key=lambda m: _due_key(m.due_on, m.position)) if open_m else None


def next_step(milestones, tasks: list[TaskRef], today: date) -> dict | None:
    """Nejbližší krok: nejdřív nehotový milník (podle termínu, pak pořadí), jinak otevřený úkol (podle termínu)."""
    m = next_milestone(milestones)
    if m is not None:
        return {"type": "milestone", "id": m.id, "title": m.title, "due_label": _due_label(m.due_on, today)}
    open_t = [t for t in tasks if not t.done and not t.archived]
    if open_t:
        t = min(open_t, key=lambda t: _due_key(t.due_on, t.id))
        return {"type": "personal_task", "id": t.id, "title": t.title, "due_label": _due_label(t.due_on, today),
                "href": f"/tasks?task={t.id}"}
    return None


def _due_label(due: date | None, today: date) -> str | None:
    if due is None:
        return None
    days = (due - today).days
    if days == 0:
        return "dnes"
    if days == 1:
        return "zítra"
    if days < 0:
        return f"po termínu ({format_date_cz(due)})"
    return format_date_cz(due)


def stamp(row) -> str:
    return (row.updated_at or row.created_at).isoformat()


def bucket(p: PersonalProject) -> str:
    if p.archived_at is not None:
        return "archived"
    return "done" if p.status == PROJECT_DONE else "active"


# ---------- validace ----------


def _title(value) -> str:
    t = " ".join(str(value or "").split())
    if not t:
        raise ProjectError(422, "Doplň název.")
    if len(t) > MAX_TITLE:
        raise ProjectError(422, f"Název může mít nejvýš {MAX_TITLE} znaků.")
    return t


def _note(value) -> str | None:
    n = str(value or "").strip()
    if len(n) > MAX_NOTE:
        raise ProjectError(422, f"Poznámka může mít nejvýš {MAX_NOTE} znaků.")
    return n or None


def _goal(db: Session, goal_id) -> int | None:
    if goal_id in (None, ""):
        return None
    g = db.get(Goal, int(goal_id))
    if g is None:
        raise ProjectError(422, "Cíl neexistuje.")
    if is_finance_goal(g.source) or (g.area or "").strip().lower() == "finance":
        raise ProjectError(422, "Finanční cíl na projekt navázat nejde.")
    return g.id


def _check(row, expected: str | None) -> None:
    if expected and expected != stamp(row):
        raise ProjectError(409, "Projekt se mezitím změnil – načti ho znovu.")


# ---------- čtení ----------


def get_project(db: Session, project_id: int) -> PersonalProject:
    p = db.get(PersonalProject, project_id)
    if p is None:
        raise ProjectError(404, "Projekt neexistuje.")
    return p


def milestones_of(db: Session, project_ids) -> dict[int, list[ProjectMilestone]]:
    ids = list(project_ids)
    out: dict[int, list[ProjectMilestone]] = {i: [] for i in ids}
    if ids:
        rows = (db.query(ProjectMilestone).filter(ProjectMilestone.project_id.in_(ids))
                .order_by(ProjectMilestone.position, ProjectMilestone.id).all())
        for m in rows:
            out[m.project_id].append(m)
    return out


def links_of(db: Session, project_ids) -> dict[int, list[int]]:
    ids = list(project_ids)
    out: dict[int, list[int]] = {i: [] for i in ids}
    if ids:
        for link in db.query(ProjectTaskLink).filter(ProjectTaskLink.project_id.in_(ids)).order_by(ProjectTaskLink.id):
            out[link.project_id].append(link.task_id)
    return out


def project_dict(p: PersonalProject, milestones, tasks: list[TaskRef], today: date, goal_title: str | None) -> dict:
    return {
        "id": p.id, "title": p.title, "status": p.status, "due_on": p.due_on.isoformat() if p.due_on else None,
        "due_label": _due_label(p.due_on, today), "note": p.note, "goal_id": p.goal_id, "goal_title": goal_title,
        "archived": p.archived_at is not None, "bucket": bucket(p), "version": stamp(p),
        "progress": progress(milestones, tasks), "next_step": next_step(milestones, tasks, today),
        "milestones": [{"id": m.id, "title": m.title, "due_on": m.due_on.isoformat() if m.due_on else None,
                        "due_label": _due_label(m.due_on, today), "done": m.done_at is not None,
                        "version": stamp(m)} for m in milestones],
        "tasks": [{"id": t.id, "title": t.title, "done": t.done, "archived": t.archived,
                   "due_label": _due_label(t.due_on, today), "href": f"/tasks?task={t.id}"} for t in tasks],
    }


def goal_titles(db: Session, projects) -> dict[int, str]:
    ids = {p.goal_id for p in projects if p.goal_id}
    if not ids:
        return {}
    return {g.id: g.title for g in db.query(Goal).filter(Goal.id.in_(ids)).all() if not is_finance_goal(g.source)}


# ---------- zápis ----------


def _due(value) -> date | None:
    if value in (None, ""):
        return None
    if isinstance(value, date):
        return value
    try:
        return date.fromisoformat(str(value))
    except ValueError:
        raise ProjectError(422, "Termín ve tvaru RRRR-MM-DD.") from None


def create_project(db: Session, *, title, due_on=None, note=None, goal_id=None, user_context="manual",
                   now: datetime | None = None) -> PersonalProject:
    now = now or utc_now()
    p = PersonalProject(title=_title(title), status=PROJECT_ACTIVE, due_on=_due(due_on), note=_note(note),
                        goal_id=_goal(db, goal_id), created_at=now, updated_at=now)
    db.add(p)
    db.flush()
    log_activity(db, AREA, "create", f"Projekt: {p.title}", entity_type=ENTITY, entity_id=p.id,
                 user_context=user_context)
    return p


def update_project(db: Session, project_id: int, *, title, due_on=None, note=None, goal_id=None,
                   expected_updated_at=None, user_context="manual", now: datetime | None = None) -> PersonalProject:
    p = get_project(db, project_id)
    _check(p, expected_updated_at)
    new = {"title": _title(title), "due_on": _due(due_on), "note": _note(note), "goal_id": _goal(db, goal_id)}
    delta = {k: {"old": str(getattr(p, k)) if getattr(p, k) is not None else None,
                 "new": str(v) if v is not None else None} for k, v in new.items() if getattr(p, k) != v}
    for k, v in new.items():
        setattr(p, k, v)
    p.updated_at = now or utc_now()
    db.flush()
    if delta:
        log_activity(db, AREA, "update", f"Projekt upraven: {p.title}", entity_type=ENTITY, entity_id=p.id,
                     delta=delta, user_context=user_context, dedupe_key=_change_key())
    return p


def _project_event(db, p: PersonalProject, action: str, summary: str, user_context):
    append_domain_event(
        db, event_type=f"projects.project.{action}", aggregate_type="personal_project", aggregate_id=p.id,
        payload={"project_id": p.id},
        activity=ActivityProjection(AREA, {"completed": "complete", "reopened": "reopen", "archived": "archive",
                                           "restored": "restore"}[action], summary, entity_type=ENTITY,
                                    entity_id=p.id, user_context=user_context),
    )


def set_done(db: Session, project_id: int, done: bool, *, expected_updated_at=None, user_context="manual",
             now: datetime | None = None) -> PersonalProject:
    p = get_project(db, project_id)
    _check(p, expected_updated_at)
    if p.archived_at is not None:
        raise ProjectError(409, "Projekt je archivovaný – nejdřív ho obnov.")
    if (p.status == PROJECT_DONE) == done:
        raise ProjectError(409, "Projekt už je hotový." if done else "Projekt není hotový.")
    now = now or utc_now()
    p.status, p.completed_at, p.updated_at = (PROJECT_DONE, now, now) if done else (PROJECT_ACTIVE, None, now)
    db.flush()
    _project_event(db, p, "completed" if done else "reopened",
                   f"Projekt {'dokončen' if done else 'znovu otevřen'}: {p.title}", user_context)
    return p


def set_archived(db: Session, project_id: int, archived: bool, *, expected_updated_at=None, user_context="manual",
                 now: datetime | None = None) -> PersonalProject:
    """Archivace bez ztráty historie: milníky, odkazy i úkoly zůstanou beze změny."""
    p = get_project(db, project_id)
    _check(p, expected_updated_at)
    if (p.archived_at is not None) == archived:
        raise ProjectError(409, "Projekt už je archivovaný." if archived else "Projekt není archivovaný.")
    now = now or utc_now()
    p.archived_at, p.updated_at = (now if archived else None), now
    db.flush()
    _project_event(db, p, "archived" if archived else "restored",
                   f"Projekt {'archivován' if archived else 'obnoven'}: {p.title}", user_context)
    return p


def _touch(p: PersonalProject, now: datetime) -> None:
    p.updated_at = now


def add_milestone(db: Session, project_id: int, *, title, due_on=None, user_context="manual",
                  now: datetime | None = None) -> ProjectMilestone:
    p = get_project(db, project_id)
    count = db.query(ProjectMilestone).filter(ProjectMilestone.project_id == p.id).count()
    if count >= MAX_MILESTONES:
        raise ProjectError(422, f"Projekt může mít nejvýš {MAX_MILESTONES} milníků.")
    now = now or utc_now()
    m = ProjectMilestone(project_id=p.id, title=_title(title), due_on=_due(due_on), position=count, created_at=now,
                         updated_at=now)
    db.add(m)
    _touch(p, now)
    db.flush()
    log_activity(db, AREA, "create", f"Milník „{m.title}“ v projektu {p.title}", entity_type=ENTITY,
                 entity_id=p.id, user_context=user_context, dedupe_key=_change_key())
    return m


def set_milestone_done(db: Session, milestone_id: int, done: bool, *, expected_updated_at=None,
                       user_context="manual", now: datetime | None = None) -> ProjectMilestone:
    m = db.get(ProjectMilestone, milestone_id)
    if m is None:
        raise ProjectError(404, "Milník neexistuje.")
    if expected_updated_at and expected_updated_at != stamp(m):
        raise ProjectError(409, "Milník se mezitím změnil – načti projekt znovu.")
    if (m.done_at is not None) == done:
        raise ProjectError(409, "Milník už je hotový." if done else "Milník není hotový.")
    now = now or utc_now()
    m.done_at, m.updated_at = (now if done else None), now
    p = get_project(db, m.project_id)
    _touch(p, now)
    db.flush()
    action = "completed" if done else "reopened"
    append_domain_event(
        db, event_type=f"projects.milestone.{action}", aggregate_type="personal_project", aggregate_id=p.id,
        payload={"project_id": p.id, "milestone_id": m.id},
        activity=ActivityProjection(AREA, "complete" if done else "reopen",
                                    f"Milník {'splněn' if done else 'znovu otevřen'}: {m.title} ({p.title})",
                                    entity_type=ENTITY, entity_id=p.id, user_context=user_context),
    )
    return m


def link_task(db: Session, project_id: int, task_id: int, *, user_context="manual",
              now: datetime | None = None) -> ProjectTaskLink:
    """Existenci úkolu ověřuje most (`project_links.link_task`); úkol patří nejvýš jednomu projektu."""
    p = get_project(db, project_id)
    existing = db.query(ProjectTaskLink).filter(ProjectTaskLink.task_id == task_id).first()
    if existing is not None:
        if existing.project_id == p.id:
            return existing  # idempotentní
        raise ProjectError(409, "Úkol už patří jinému projektu.")
    now = now or utc_now()
    link = ProjectTaskLink(project_id=p.id, task_id=task_id, created_at=now)
    db.add(link)
    _touch(p, now)
    db.flush()
    log_activity(db, AREA, "update", f"Projekt {p.title}: navázán úkol", entity_type=ENTITY, entity_id=p.id,
                 delta={"task_id": {"old": None, "new": str(task_id)}}, user_context=user_context, dedupe_key=_change_key())
    return link


def unlink_task(db: Session, project_id: int, task_id: int, *, user_context="manual",
                now: datetime | None = None) -> None:
    """Odpojí úkol od projektu – úkol sám zůstane beze změny."""
    p = get_project(db, project_id)
    link = db.query(ProjectTaskLink).filter_by(project_id=p.id, task_id=task_id).first()
    if link is None:
        raise ProjectError(404, "Úkol k projektu navázaný není.")
    db.delete(link)
    _touch(p, now or utc_now())
    db.flush()
    log_activity(db, AREA, "update", f"Projekt {p.title}: odpojen úkol", entity_type=ENTITY, entity_id=p.id,
                 delta={"task_id": {"old": str(task_id), "new": None}}, user_context=user_context, dedupe_key=_change_key())


def project_ids_in(db: Session, view: str) -> list[PersonalProject]:
    if view not in VIEWS:
        raise ProjectError(422, "Neznámý filtr.")
    rows = db.query(PersonalProject).order_by(PersonalProject.id).all()
    return [p for p in rows if bucket(p) == view]

