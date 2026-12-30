"""MRK-237: propojování záznamů napříč moduly – typované odkazy jen přes existující ID a zdroje pravdy.

- Povolené typy (`ALLOWED_TYPES`): cíl, osobní úkol, projekt, termín (připomínka, zkouška, školní úkol),
  poznámka (vzpomínka Jarvise) a dokument (Life Admin). **Finance se propojit nedají** (žádný finanční typ ani
  finanční cíl) – vztahy jsou tak bezpečné i pro budoucí čtení AI (MRK-60).
- Odkaz je neorientovaný a v DB právě jednou (kanonické pořadí), navigace funguje z obou stran.
- Zobrazení: název a odkaz se čtou čerstvě ze zdrojové tabulky. Záznam z vypnutého modulu, smazaný nebo
  nepřístupný (finanční cíl) se **nezobrazí** (jen se spočítá jako skrytý). Archivovaný / hotový je označený.
- Přidání a odebrání jdou do Aktivity ve stejné transakci; commit dělá volající (router).

Kořenový soubor (ne modul): čte modely více modulů, a moduly samy jiný modul importovat nesmí (MRK-21).
"""
from __future__ import annotations

from dataclasses import dataclass
from typing import Callable

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

import database
from activity_service import log_activity
from finance_ai_policy import is_finance_goal
from record_link_models import RecordLink
from statuses import MEMORY_INVALID_STATUSES, is_goal_inactive
from time_utils import utc_now

AREA = "links"
MAX_LINKS_PER_RECORD = 50


class LinkError(Exception):
    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status
        self.message = message


@dataclass(frozen=True)
class TypeSpec:
    label: str                                   # „Cíl", „Úkol"…
    href: str                                    # šablona s {id}
    load: Callable                               # (db, ids) -> {id: (title, archived_label | None)}; bez nepřístupných


def _goals(db, ids):
    from models import Goal
    out = {}
    for g in db.query(Goal).filter(Goal.id.in_(ids)).all():
        if is_finance_goal(g.source) or (g.area or "").strip().lower() == "finance":
            continue  # finanční cíl se nikdy nezobrazí ani nepropojí
        out[g.id] = (g.title, "neaktivní" if is_goal_inactive(g.status) else None)
    return out


def _tasks(db, ids):
    from modules.tasks.models import PersonalTask
    return {t.id: (t.title, "archivovaný" if t.archived_at else ("hotový" if t.status == "done" else None))
            for t in db.query(PersonalTask).filter(PersonalTask.id.in_(ids)).all()}


def _projects(db, ids):
    from modules.projects.models import PersonalProject
    return {p.id: (p.title, "archivovaný" if p.archived_at else ("hotový" if p.status == "done" else None))
            for p in db.query(PersonalProject).filter(PersonalProject.id.in_(ids)).all()}


def _reminders(db, ids):
    from models import Reminder
    return {r.id: (r.title, {"done": "hotová", "cancelled": "zrušená"}.get(r.status))
            for r in db.query(Reminder).filter(Reminder.id.in_(ids)).all()}


def _exams(db, ids):
    from models import Exam
    return {e.id: (e.title, "hotová" if e.completed_at else None) for e in db.query(Exam).filter(Exam.id.in_(ids)).all()}


def _assignments(db, ids):
    from models import Assignment
    return {a.id: (a.title, "hotový" if a.completed_at else None)
            for a in db.query(Assignment).filter(Assignment.id.in_(ids)).all()}


def _memories(db, ids):
    from models import Memory
    out = {}
    for m in db.query(Memory).filter(Memory.id.in_(ids)).all():
        text = " ".join((m.content or "").split())
        out[m.id] = (text if len(text) <= 80 else text[:79] + "…",
                     "neplatná" if (m.status in MEMORY_INVALID_STATUSES or not m.active) else None)
    return out


def _documents(db, ids):
    from modules.life_admin.models import LifeDocument
    return {d.id: (d.name, "archivovaný" if d.archived_at else None)
            for d in db.query(LifeDocument).filter(LifeDocument.id.in_(ids)).all()}


ALLOWED_TYPES: dict[str, TypeSpec] = {
    "goal": TypeSpec("Cíl", "/goals?goal={id}", _goals),
    "personal_task": TypeSpec("Úkol", "/tasks?task={id}", _tasks),
    "personal_project": TypeSpec("Projekt", "/projects?project={id}", _projects),
    "reminder": TypeSpec("Připomínka", "/reminders?reminder={id}", _reminders),
    "exam": TypeSpec("Zkouška", "/school?exam={id}", _exams),
    "assignment": TypeSpec("Školní úkol", "/school?assignment={id}", _assignments),
    "memory": TypeSpec("Poznámka", "/memory?memory={id}", _memories),
    "life_document": TypeSpec("Dokument", "/life-admin?document={id}", _documents),
}


def _check_type(t: str) -> TypeSpec:
    spec = ALLOWED_TYPES.get(t)
    if spec is None:
        raise LinkError(422, "Tento typ záznamu propojit nejde.")
    return spec


def _visible(access, t: str) -> bool:
    return access.allows_entity(t, "nav") if access is not None else True


def canonical(a: tuple[str, int], b: tuple[str, int]) -> tuple[tuple[str, int], tuple[str, int]]:
    return (a, b) if (a[0], a[1]) <= (b[0], b[1]) else (b, a)


def _exists(db, t: str, i: int, access) -> bool:
    return _visible(access, t) and i in _check_type(t).load(db, [i])


def linked(db, t: str, i: int, *, access=None) -> dict:
    """Propojené záznamy (z obou stran). Nepřístupné / smazané / z vypnutého modulu se nevrací, jen počítají."""
    _check_type(t)
    rows = db.query(RecordLink).filter(
        ((RecordLink.a_type == t) & (RecordLink.a_id == i)) | ((RecordLink.b_type == t) & (RecordLink.b_id == i))
    ).order_by(RecordLink.id).all()
    others = [(r, (r.b_type, r.b_id) if (r.a_type, r.a_id) == (t, i) else (r.a_type, r.a_id)) for r in rows]
    by_type: dict[str, list[int]] = {}
    for _r, (ot, oid) in others:
        by_type.setdefault(ot, []).append(oid)
    found = {ot: (ALLOWED_TYPES[ot].load(db, ids) if ot in ALLOWED_TYPES and _visible(access, ot) else {})
             for ot, ids in by_type.items()}
    items, hidden = [], 0
    for r, (ot, oid) in others:
        hit = found.get(ot, {}).get(oid)
        if hit is None:
            hidden += 1
            continue
        title, state = hit
        spec = ALLOWED_TYPES[ot]
        items.append({"link_id": r.id, "type": ot, "id": oid, "type_label": spec.label, "title": title,
                      "state": state, "href": spec.href.format(id=oid)})
    return {"type": t, "id": i, "links": items, "hidden": hidden}


def add_link(db, a: tuple[str, int], b: tuple[str, int], *, access=None, user_context="manual") -> RecordLink:
    if a == b:
        raise LinkError(422, "Záznam nejde propojit sám se sebou.")
    for t, i in (a, b):
        if not _exists(db, t, i, access):
            raise LinkError(422, "Záznam neexistuje nebo není dostupný.")
    (at, ai), (bt, bi) = canonical(a, b)
    existing = db.query(RecordLink).filter_by(a_type=at, a_id=ai, b_type=bt, b_id=bi).first()
    if existing is not None:
        return existing  # idempotentní
    for t, i in (a, b):
        count = db.query(RecordLink).filter(((RecordLink.a_type == t) & (RecordLink.a_id == i))
                                            | ((RecordLink.b_type == t) & (RecordLink.b_id == i))).count()
        if count >= MAX_LINKS_PER_RECORD:
            raise LinkError(422, f"Záznam může mít nejvýš {MAX_LINKS_PER_RECORD} propojení.")
    link = RecordLink(a_type=at, a_id=ai, b_type=bt, b_id=bi, created_at=utc_now())
    db.add(link)
    db.flush()
    log_activity(db, AREA, "create", f"Propojeno: {ALLOWED_TYPES[at].label} ↔ {ALLOWED_TYPES[bt].label}",
                 entity_type="record_link", entity_id=link.id,
                 delta={"a": {"old": None, "new": f"{at}:{ai}"}, "b": {"old": None, "new": f"{bt}:{bi}"}},
                 user_context=user_context)
    return link


def remove_link(db, link_id: int, *, user_context="manual") -> None:
    link = db.get(RecordLink, link_id)
    if link is None:
        raise LinkError(404, "Propojení neexistuje.")
    pair = (f"{link.a_type}:{link.a_id}", f"{link.b_type}:{link.b_id}")
    db.delete(link)
    db.flush()
    log_activity(db, AREA, "delete", "Propojení odebráno", entity_type="record_link", entity_id=link_id,
                 delta={"a": {"old": pair[0], "new": None}, "b": {"old": pair[1], "new": None}},
                 user_context=user_context)


def candidates(db, t: str, q: str, *, access=None, limit: int = 20) -> list[dict]:
    """Výběr záznamů k propojení (název obsahuje q) – jen povolené typy z dostupných modulů, bez Financí."""
    from text_utils import fold_text

    spec = _check_type(t)
    if not _visible(access, t):
        return []
    needle = fold_text(q or "").strip()
    model_ids = _all_ids(db, t)
    rows = spec.load(db, model_ids)
    hits = [(i, title) for i, (title, _s) in rows.items() if not needle or needle in fold_text(title)]
    return [{"type": t, "id": i, "title": title, "type_label": spec.label} for i, title in sorted(hits, key=lambda h: -h[0])[:limit]]


def _all_ids(db, t: str, cap: int = 500) -> list[int]:
    from models import Assignment, Exam, Goal, Memory, Reminder
    from modules.life_admin.models import LifeDocument
    from modules.projects.models import PersonalProject
    from modules.tasks.models import PersonalTask
    model = {"goal": Goal, "personal_task": PersonalTask, "personal_project": PersonalProject, "reminder": Reminder,
             "exam": Exam, "assignment": Assignment, "memory": Memory, "life_document": LifeDocument}[t]
    return [i for (i,) in db.query(model.id).order_by(model.id.desc()).limit(cap).all()]


# ---------- REST /links ----------

router = APIRouter(prefix="/links", tags=["links"])


class Ref(BaseModel):
    type: str
    id: int


class LinkBody(BaseModel):
    a: Ref
    b: Ref


def _run(fn):
    from module_registry import current_access

    db = database.SessionLocal()
    try:
        result = fn(db, current_access())
        db.commit()
        return result
    except LinkError as err:
        db.rollback()
        raise HTTPException(status_code=err.status, detail=err.message)
    finally:
        db.close()


@router.get("")
def links_get(type: str, id: int):
    return _run(lambda db, acc: linked(db, type, id, access=acc))


@router.get("/types")
def links_types():
    return _run(lambda db, acc: {"types": [{"type": t, "label": s.label} for t, s in ALLOWED_TYPES.items()
                                           if _visible(acc, t)]})


@router.get("/candidates")
def links_candidates(type: str, q: str = ""):
    return _run(lambda db, acc: {"items": candidates(db, type, q[:100], access=acc)})


@router.post("")
def links_add(body: LinkBody):
    def go(db, acc):
        add_link(db, (body.a.type, body.a.id), (body.b.type, body.b.id), access=acc)
        return linked(db, body.a.type, body.a.id, access=acc)
    return _run(go)


@router.delete("/{link_id}")
def links_remove(link_id: int):
    def go(db, acc):
        remove_link(db, link_id)
        return {"ok": True}
    return _run(go)
