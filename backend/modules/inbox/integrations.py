"""Příspěvky Inboxu (MRK-235) do globálních agregátorů – hledání, změny, AI kontext, odkazy na záznamy a REST.
Deterministicky, bez AI. Dnes Inbox nezaplňuje (je to odkladiště, ne termíny) – počet nezpracovaných ukazuje
stránka Inbox a navigace."""
from __future__ import annotations

from context_format import short
from module_contracts import (
    ChangeSource, ContextSection, EntityRef, ModuleIntegrations, SearchSource, activity_changes, event_changes,
)
from modules.inbox import service
from modules.inbox.models import InboxItem
from modules.inbox.router import router

ROW_LIMIT = 500
CONTEXT_LIMIT = 8
EVENTS = service.EVENTS
HREF = "/inbox?item={id}"
KEYWORDS = ("inbox", "inboxu", "odkladis", "zatrid", "roztrid", "nezpracovan", "napady", "poznamky k vyrizeni")
_STATE = {"new": "nezpracované", "processed": "zpracované", "archived": "archivované"}


def search_items(db, q):
    for it in db.query(InboxItem).order_by(InboxItem.id.desc()).limit(ROW_LIMIT).all():
        yield ("inbox_item", it.id, service.title_of(it.text, 120), f"Inbox · {_STATE.get(it.status, it.status)}",
               f"{it.text} inbox", "inbox", HREF.format(id=it.id))


def context_inbox(req) -> list[str]:
    items = service.new_items(req.db, CONTEXT_LIMIT + 1)
    if not items:
        return ["Inbox: nic nezpracovaného."]
    total = service.counts(req.db)["new"]
    lines = [f"Inbox (nezpracované {total}; zařazení jen přes manage_inbox s potvrzením):"]
    for it in items[:CONTEXT_LIMIT]:
        lines.append(f"- id {it.id}, {short(service.title_of(it.text), 100)}")
    if total > CONTEXT_LIMIT:
        lines.append(f"- … a další {total - CONTEXT_LIMIT}")
    return lines


INTEGRATIONS = ModuleIntegrations(
    changes=(ChangeSource(
        "inbox", areas=frozenset({"inbox"}),
        from_event=event_changes({"inbox_item": HREF}, {"inbox.item.processed": "Inbox zpracován",
                                                        "inbox.item.archived": "Archivováno z Inboxu",
                                                        "inbox.item.restored": "Vráceno do Inboxu"}),
        from_activity=activity_changes({"inbox_item": HREF}, "/inbox"),
    ),),
    search=(SearchSource("inbox", 47, search_items),),
    entity_refs=(EntityRef("inbox_item", HREF),),
    context=(ContextSection("inbox", KEYWORDS, order=47, build=context_inbox),),
    routers=(router,),
)
