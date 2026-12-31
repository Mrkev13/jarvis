"""Příspěvky osobních projektů (MRK-234) do globálních agregátorů – hledání, změny, AI kontext (jen čtení), odkazy na
záznamy a REST. Deterministicky, bez AI a bez Financí. Postup a nejbližší krok počítá most `project_links`
(stav úkolů) – tady jen milníky, aby integrace zůstala listem bez závislosti na modulu Úkoly."""
from __future__ import annotations

from context_format import short
from module_contracts import (
    ChangeSource, ContextSection, EntityRef, ModuleIntegrations, SearchSource, activity_changes, event_changes,
)
from modules.projects import service
from modules.projects.models import PersonalProject
from modules.projects.router import router

ROW_LIMIT = 300
CONTEXT_LIMIT = 6
EVENTS = service.EVENTS
HREF = "/projects?project={id}"
KEYWORDS = ("projekt", "projektu", "projekty", "milnik", "milniky")
_STATE = {"active": "aktivní", "done": "hotový", "archived": "archivovaný"}


def search_projects(db, q):
    for p in db.query(PersonalProject).order_by(PersonalProject.id.desc()).limit(ROW_LIMIT).all():
        yield ("personal_project", p.id, p.title, f"Projekt · {_STATE[service.bucket(p)]}", f"{p.note or ''} projekt",
               "projects", HREF.format(id=p.id))


def context_projects(req) -> list[str]:
    active = [p for p in service.project_ids_in(req.db, "active")][: CONTEXT_LIMIT + 1]
    if not active:
        return ["Projekty: žádný aktivní."]
    ms = service.milestones_of(req.db, [p.id for p in active])
    lines = ["Aktivní projekty (jen čtení):"]
    for p in active[:CONTEXT_LIMIT]:
        done = sum(1 for m in ms[p.id] if m.done_at is not None)
        nxt = service.next_milestone(ms[p.id])  # review #286: stejné pravidlo jako next_step na stránce
        step = f", další milník {short(nxt.title, 60)}" if nxt else ""
        lines.append(f"- id {p.id}, {short(p.title, 80)} (milníky {done}/{len(ms[p.id])}{step})")
    return lines


INTEGRATIONS = ModuleIntegrations(
    changes=(ChangeSource(
        "projects", areas=frozenset({"projects"}),
        from_event=event_changes({"personal_project": HREF}, {e: "Projekt" for e in EVENTS}),
        from_activity=activity_changes({"personal_project": HREF}, "/projects"),
    ),),
    search=(SearchSource("projects", 46, search_projects),),
    entity_refs=(EntityRef("personal_project", HREF),),
    context=(ContextSection("projects", KEYWORDS, order=46, build=context_projects),),
    routers=(router,),
)
