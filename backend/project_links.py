"""MRK-234: most mezi osobními projekty a osobními úkoly (modul nesmí importovat jiný modul – MRK-21).

Stav navázaných úkolů se čte vždy čerstvě z modulu Úkoly (`tasks.is_done` včetně hotové připomínky) a předá se
projektu jako `TaskRef` – postup projektu se tak přepočítá hned při změně úkolu, nic se nekopíruje.
Vypnutý modul Úkoly: navázané úkoly se nezobrazí ani nepočítají a nové navázat nejde (data zůstanou).
"""
from __future__ import annotations

from modules.projects import service as projects
from time_utils import today_local


def _tasks_on() -> bool:
    from module_registry import current_access

    return current_access().is_available("tasks")


def task_refs(db, task_ids) -> dict[int, projects.TaskRef]:
    ids = list(task_ids)
    if not ids or not _tasks_on():
        return {}
    from modules.tasks import service as tasks
    from modules.tasks.models import PersonalTask

    rows = db.query(PersonalTask).filter(PersonalTask.id.in_(ids)).all()
    reminders = tasks.reminders_for(db, rows)
    return {t.id: projects.TaskRef(t.id, t.title, tasks.is_done(t, reminders.get(t.reminder_id)),
                                   t.archived_at is not None, t.due_on) for t in rows}


def _dicts(db, items) -> list[dict]:
    today = today_local()
    ms = projects.milestones_of(db, [p.id for p in items])
    links = projects.links_of(db, [p.id for p in items])
    refs = task_refs(db, [tid for ids in links.values() for tid in ids])
    goals = projects.goal_titles(db, items)
    return [projects.project_dict(p, ms[p.id], [refs[t] for t in links[p.id] if t in refs], today,
                                  goals.get(p.goal_id)) for p in items]


def detail(db, project_id: int) -> dict:
    return _dicts(db, [projects.get_project(db, project_id)])[0]


def listing(db, view: str) -> dict:
    rows = projects.project_ids_in(db, view)
    counts = {v: 0 for v in projects.VIEWS}
    from modules.projects.models import PersonalProject
    for p in db.query(PersonalProject).all():
        counts[projects.bucket(p)] += 1
    return {"view": view, "counts": counts, "projects": _dicts(db, rows)}


def link_task(db, project_id: int, task_id: int, *, user_context="manual"):
    if not _tasks_on():
        raise projects.ProjectError(409, "Modul Úkoly je vypnutý.")
    if task_id not in task_refs(db, [task_id]):
        raise projects.ProjectError(422, "Úkol neexistuje.")
    return projects.link_task(db, project_id, task_id, user_context=user_context)


def task_options(db) -> list[dict]:
    """Otevřené úkoly, které ještě nepatří žádnému projektu (výběr na stránce)."""
    if not _tasks_on():
        return []
    from modules.projects.models import ProjectTaskLink
    from modules.tasks import service as tasks

    taken = {tid for (tid,) in db.query(ProjectTaskLink.task_id).all()}
    return [{"id": t.id, "title": t.title} for t, _r in tasks.open_tasks(db) if t.id not in taken]
