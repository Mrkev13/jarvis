"""MRK-235: převod položky Inboxu na záznam jiného modulu + deterministický návrh zařazení.

Kořenový most (modul `modules/inbox` nesmí importovat jiný modul ani registr – MRK-21): převod na úkol jde přes
`modules.tasks.service`, na připomínku přes `reminder_service`. Výsledný záznam i označení položky jako
zpracované proběhnou VE STEJNÉ transakci (commit dělá volající) – buď obojí, nebo nic. Zpracovanou položku
`inbox.require_new` odmítne (409) → opakovaný pokus nevytvoří duplicitu.

Návrh zařazení (`suggest`) je deterministický – stejný rozbor jako Rychlé přidání (`quick_add_service.parse`),
žádné LLM. Jarvis může převod jen navrhnout (pending akce `manage_inbox`), potvrzuje uživatel.
"""
from __future__ import annotations

import reminder_service
from modules.inbox import service as inbox
from modules.inbox.models import InboxItem

TARGETS = ("personal_task", "reminder")
SUGGEST_LIMIT = 50  # návrh jen pro prvních N nezpracovaných (rozbor je levný, ale ne zadarmo)


def _require(module_id: str, label: str) -> None:
    from module_registry import current_access

    if not current_access().is_available(module_id):
        raise inbox.InboxError(409, f"Modul {label} je vypnutý.")


def _note(item: InboxItem, title: str) -> str | None:
    """Poznámka výsledku = původní text, když se do názvu nevešel celý (odkaz ani zbytek se neztratí)."""
    return None if item.text.strip() == title else item.text


def to_task(db, item_id: int, *, title: str | None = None, due_on=None, priority: str | None = None,
            expected_updated_at: str | None = None, user_context: str = "manual"):
    _require("tasks", "Úkoly")
    from modules.tasks import service as tasks

    item = inbox.require_new(db, item_id, expected_updated_at)
    name = (title or "").strip() or inbox.title_of(item.text)
    try:
        values = tasks.clean_values(db, title=name, priority=priority, due_on=due_on, note=_note(item, name))
        task = tasks.create_task(db, values, user_context=user_context)
    except tasks.TaskError as err:
        raise inbox.InboxError(err.status, err.message) from None
    inbox.mark_processed(db, item, result_type="personal_task", result_id=task.id, user_context=user_context)
    return item, task


def to_reminder(db, item_id: int, *, due_local: str | None, title: str | None = None,
                expected_updated_at: str | None = None, user_context: str = "manual"):
    item = inbox.require_new(db, item_id, expected_updated_at)
    name = (title or "").strip() or inbox.title_of(item.text, reminder_service.MAX_TITLE)
    try:
        spec = reminder_service.build_spec(name, due_local=due_local, note=_note(item, name))
    except reminder_service.ReminderError as err:
        raise inbox.InboxError(422, str(err)) from None
    r = reminder_service.create_from_spec(db, spec, user_context=user_context)
    inbox.mark_processed(db, item, result_type="reminder", result_id=r.id, user_context=user_context)
    return item, r


def convert(db, item_id: int, target: str, *, user_context: str = "manual", expected_updated_at: str | None = None,
            **fields):
    if target == "personal_task":
        return to_task(db, item_id, expected_updated_at=expected_updated_at, user_context=user_context,
                       title=fields.get("title"), due_on=fields.get("due_on"), priority=fields.get("priority"))
    if target == "reminder":
        return to_reminder(db, item_id, expected_updated_at=expected_updated_at, user_context=user_context,
                           title=fields.get("title"), due_local=fields.get("due_local"))
    raise inbox.InboxError(422, "Převést jde na úkol nebo připomínku.")


# ---------- výsledky a návrhy ----------


def results(db, items) -> dict[int, dict]:
    """Odkaz na výsledný záznam zpracovaných položek ({id: {type, id, title, href, exists}})."""
    from models import Reminder

    out: dict[int, dict] = {}
    by_type: dict[str, list[int]] = {}
    for it in items:
        if it.result_type and it.result_id:
            by_type.setdefault(it.result_type, []).append(it.result_id)
    titles: dict[tuple[str, int], str] = {}
    if by_type.get("reminder"):
        for r in db.query(Reminder).filter(Reminder.id.in_(by_type["reminder"])).all():
            titles[("reminder", r.id)] = r.title
    if by_type.get("personal_task"):
        from modules.tasks.models import PersonalTask
        for t in db.query(PersonalTask).filter(PersonalTask.id.in_(by_type["personal_task"])).all():
            titles[("personal_task", t.id)] = t.title
    hrefs = {"reminder": "/reminders?reminder={id}", "personal_task": "/tasks?task={id}"}
    for it in items:
        if it.result_type and it.result_id:
            key = (it.result_type, it.result_id)
            out[it.id] = {"type": it.result_type, "id": it.result_id, "title": titles.get(key),
                          "href": hrefs[it.result_type].format(id=it.result_id), "exists": key in titles}
    return out


def suggest(db, text: str) -> dict:
    """Deterministický návrh zařazení: připomínka (s časem), jiný druh Rychlého přidání, nebo úkol."""
    import quick_add_service

    try:
        parsed = quick_add_service.parse(text[: quick_add_service.MAX_TEXT], db=db)
    except Exception:  # rozbor je jen nápověda – nikdy nesmí shodit seznam
        parsed = {"kind": "unknown", "fields": {}}
    kind, fields = parsed.get("kind"), parsed.get("fields") or {}
    if kind == "reminder" and fields.get("due_local"):
        return {"target": "reminder", "label": "Připomínka", "title": fields.get("title"),
                "due_local": fields.get("due_local")}
    if kind in quick_add_service.KINDS and kind != "reminder":
        return {"target": "quick_add", "kind": kind, "label": "Rychlé přidání"}
    return {"target": "personal_task", "label": "Úkol", "title": inbox.title_of(text)}


def listing(db, view: str) -> dict:
    """Seznam pro stránku: položky pohledu, počty, u nezpracovaných návrh, u zpracovaných odkaz na výsledek."""
    items = inbox.items_in(db, view)
    linked = results(db, items) if view == inbox.INBOX_PROCESSED else {}
    rows = []
    for i, it in enumerate(items):
        row = inbox.item_dict(it, linked.get(it.id))
        if view == inbox.INBOX_NEW and i < SUGGEST_LIMIT:
            row["suggestion"] = suggest(db, it.text)
        rows.append(row)
    return {"view": view, "counts": inbox.counts(db), "items": rows}
