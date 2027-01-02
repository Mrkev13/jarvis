"""MRK-235: AI zařazení položky Inboxu (`manage_inbox`) nad pending-action architekturou – Jarvis jen navrhne.

Resolver najde položku (id z CURRENT STATE nebo text), ověří převod stejnými validacemi jako stránka a uloží plán
s verzí položky; náhled ukáže přesně, co vznikne. Po potvrzení jde převod stejnou cestou jako REST
(`inbox_conversions`, atomicky s auditem). Položka změněná / zpracovaná mezi návrhem a potvrzením → StaleTarget.
Kořenový soubor (ne `modules/inbox`), protože převod sahá do modulu Úkoly.
"""
from __future__ import annotations

import reminder_service
from database import SessionLocal
from modules.inbox import service as inbox
from modules.inbox.models import InboxItem
from mutation_service import MutationRefused, StaleTarget
from text_utils import fold_text

ACTIONS = ("to_task", "to_reminder", "done", "archive")
_TITLES = {"to_task": "Z Inboxu na úkol", "to_reminder": "Z Inboxu na připomínku", "done": "Inbox: vyřízeno",
           "archive": "Inbox: archivovat"}


def _find(db, target: dict) -> InboxItem:
    target = target or {}
    if target.get("id"):
        item = db.get(InboxItem, int(target["id"]))
        if item is None:
            raise MutationRefused("not_found", "Položka Inboxu s tímto id neexistuje.")
        return item
    text = " ".join(fold_text(str(target.get("text") or "")).split())
    if not text:
        raise MutationRefused("ambiguous_target", "Která položka Inboxu?")
    hits = [it for it in inbox.new_items(db, 200) if text in " ".join(fold_text(it.text).split())]
    if len(hits) == 1:
        return hits[0]
    if not hits:
        raise MutationRefused("not_found", f"V Inboxu nenacházím „{target.get('text')}“.")
    raise MutationRefused("ambiguous_target", "Která položka Inboxu?",
                          candidates=[{"id": it.id, "title": inbox.title_of(it.text, 80)} for it in hits[:8]])


def propose_manage_inbox(db, action: str, id: int | None = None, title: str | None = None,
                         due_local: str | None = None, target: dict | None = None, due_on: str | None = None,
                         priority: str | None = None) -> dict:
    """`id` z CURRENT STATE (AI); `target` {id | text} a `due_on` / `priority` jen pro přímé volání (testy, budoucí UI)."""
    act = str(action or "").strip().lower()
    if act not in ACTIONS:
        raise MutationRefused("unsupported_action", f"Akce Inboxu: {list(ACTIONS)}")
    item = _find(db, target or {"id": id})
    if item.status != inbox.INBOX_NEW:
        raise MutationRefused("invalid_changes", "Položka už není nezpracovaná.")
    fields: dict = {}
    changes: list[dict] = []
    if act == "to_task":
        from modules.tasks import service as tasks
        name = (title or "").strip() or inbox.title_of(item.text)
        try:
            values = tasks.clean_values(db, title=name, priority=priority, due_on=due_on)
        except tasks.TaskError as err:
            raise MutationRefused("invalid_changes", err.message) from None
        fields = {"title": values.title, "priority": values.priority,
                  "due_on": values.due_on.isoformat() if values.due_on else None}
        changes = [{"label": "Úkol", "old": "", "new": values.title}]
        if values.due_on:
            changes.append({"label": "Termín", "old": "", "new": tasks.format_date_cz(values.due_on)})
    elif act == "to_reminder":
        name = (title or "").strip() or inbox.title_of(item.text, reminder_service.MAX_TITLE)
        try:
            spec = reminder_service.build_spec(name, due_local=due_local)
        except reminder_service.ReminderError as err:
            raise MutationRefused("invalid_changes", str(err)) from None
        fields = {"title": spec.title, "due_local": due_local}
        changes = [{"label": "Připomínka", "old": "", "new": spec.title},
                   {"label": "Kdy", "old": "", "new": reminder_service.format_local(spec.due_at)}]
    elif any(v not in (None, "") for v in (title, due_on, priority, due_local)):
        raise MutationRefused("invalid_changes", "Údaje patří jen k to_task / to_reminder.")
    return {
        "version": 1, "kind": "inbox_manage", "action": act, "item_id": item.id, "stamp": inbox.stamp(item),
        "fields": fields,
        "preview": {"kind": "delete" if act == "archive" else "update", "entity": "inbox_item", "title": _TITLES[act],
                    "count": 1, "items": [{"id": item.id, "label": inbox.title_of(item.text, 120), "changes": changes}],
                    "warnings": []},
    }


def execute_manage_inbox(plan: dict, user_context: str = "ai_confirm") -> dict:
    if not isinstance(plan, dict) or plan.get("version") != 1 or plan.get("kind") != "inbox_manage":
        raise ValueError("Neplatný plán Inboxu")
    act = plan.get("action")
    if act not in ACTIONS:
        raise ValueError("Neplatná akce Inboxu")
    import inbox_conversions

    from module_registry import current_access

    # dostupnost se ověřuje znovu při potvrzení – modul mohl být mezi návrhem a potvrzením vypnut
    if not current_access().is_available("inbox"):
        raise StaleTarget("Modul Inbox je vypnutý – nic jsem nezměnil.")
    item_id, stamp, fields = int(plan["item_id"]), plan.get("stamp"), dict(plan.get("fields") or {})
    db = SessionLocal()
    try:
        try:
            if act == "to_task":
                item, _ = inbox_conversions.to_task(db, item_id, expected_updated_at=stamp, user_context=user_context,
                                                    **fields)
            elif act == "to_reminder":
                item, _ = inbox_conversions.to_reminder(db, item_id, expected_updated_at=stamp,
                                                        user_context=user_context, **fields)
            elif act == "done":
                item = inbox.mark_done(db, item_id, expected_updated_at=stamp, user_context=user_context)
            else:
                item = inbox.set_archived(db, item_id, True, expected_updated_at=stamp, user_context=user_context)
        except inbox.InboxError as err:
            raise StaleTarget(f"{err.message} Nic jsem nezměnil.") from None
        db.commit()
        return {"id": item.id, "action": act, "result_type": item.result_type, "result_id": item.result_id}
    except Exception:
        db.rollback()
        raise
    finally:
        db.close()
