"""AI zápisy osobních úkolů (MRK-233) nad pending-action architekturou – AI nikdy nezapisuje přímo.

- `add_task` – návrh nového úkolu (název, termín, priorita, poznámka, odhad, volitelná připomínka). Hodnoty se
  validují už při návrhu (`service.clean_values`), náhled ukáže přesně to, co se po potvrzení zapíše.
- `manage_task` – úprava / hotovo / znovu otevřít / archivovat / obnovit / nastavit nebo zrušit připomínku.
  Cíl se hledá podle id z kontextu nebo textu názvu; víc shod = doptat se (ambiguous_target).
  Plán nese verzi úkolu (`service.stamp`) – když se úkol mezi návrhem a potvrzením změnil → StaleTarget.

Provedení jde stejnou cestou jako REST (`service.*`): audit / doménová událost ve stejné transakci.
Žádné cíle Finance (MRK-60): `clean_values` finanční cíl odmítne; AI tool cíl ani nenabízí.
"""
from __future__ import annotations

from sqlalchemy.orm import Session

from database import SessionLocal
from modules.tasks import service
from modules.tasks.models import PersonalTask
from mutation_service import MutationRefused, StaleTarget
from text_utils import fold_text

ACTIONS = ("update", "complete", "reopen", "archive", "restore", "set_reminder")
_TITLES = {"update": "Upravit úkol", "complete": "Úkol hotový", "reopen": "Znovu otevřít úkol",
           "archive": "Archivovat úkol", "restore": "Obnovit úkol", "set_reminder": "Připomínka úkolu"}
_PREVIEW_KIND = {"update": "update", "complete": "complete", "reopen": "update", "archive": "delete",
                 "restore": "update", "set_reminder": "update"}
_LABELS = {"title": "Název", "priority": "Priorita", "due_on": "Termín", "note": "Poznámka",
           "estimate_minutes": "Odhad (min)"}


def _refuse(err: service.TaskError) -> MutationRefused:
    return MutationRefused("not_found" if err.status == 404 else "invalid_changes", err.message)


def _fmt(key: str, value) -> str:
    if value in (None, ""):
        return ""
    if key == "priority":
        return service.PRIORITY_LABELS.get(value, value)
    if key == "due_on":
        from datetime import date
        return service.format_date_cz(date.fromisoformat(value) if isinstance(value, str) else value)
    return str(value)[:120]


def _plain(values: service.TaskValues) -> dict:
    out = dict(values.__dict__)
    out["due_on"] = values.due_on.isoformat() if values.due_on else None
    return out


def _clean(db: Session, **raw) -> service.TaskValues:
    try:
        return service.clean_values(db, **raw)
    except service.TaskError as err:
        raise _refuse(err) from None


# ===== vytvoření =====

def propose_add_task(db: Session, title: str, due_on: str | None = None, priority: str | None = None,
                     note: str | None = None, estimate_minutes: int | None = None,
                     remind_at_local: str | None = None) -> dict:
    values = _clean(db, title=title, priority=priority, due_on=due_on, note=note, estimate_minutes=estimate_minutes)
    plain = _plain(values)
    if remind_at_local:
        import reminder_service
        try:
            reminder_service.build_spec("x", due_local=remind_at_local)
        except reminder_service.ReminderError as err:
            raise MutationRefused("invalid_changes", str(err)) from None
    changes = [{"label": _LABELS[k], "old": "", "new": _fmt(k, plain[k])}
               for k in ("due_on", "priority", "estimate_minutes", "note") if plain[k] not in (None, "", "normal")]
    if remind_at_local:
        changes.append({"label": "Připomínka", "old": "", "new": remind_at_local.replace("T", " ")})
    return {
        "version": 1, "kind": "task_create", "values": plain, "remind_at_local": remind_at_local or None,
        "preview": {"kind": "create", "entity": "personal_task", "title": "Nový úkol", "count": 1,
                    "items": [{"label": values.title, "changes": changes}], "warnings": []},
    }


def execute_add_task(plan: dict, user_context: str = "ai_confirm") -> dict:
    if not isinstance(plan, dict) or plan.get("version") != 1 or plan.get("kind") != "task_create":
        raise ValueError("Neplatný plán úkolu")
    db = SessionLocal()
    try:
        try:
            values = service.clean_values(db, **plan["values"])
            t = service.create_task(db, values, remind_at_local=plan.get("remind_at_local"), user_context=user_context)
        except service.TaskError as err:
            raise StaleTarget(f"{err.message} Nic jsem nezapsal.") from None
        db.commit()
        return {"id": t.id, "title": t.title, "due_on": t.due_on.isoformat() if t.due_on else None}
    except Exception:
        db.rollback()
        raise
    finally:
        db.close()


# ===== úprava a stav =====

def _find(db: Session, action: str, target: dict) -> PersonalTask:
    target = target or {}
    if target.get("id"):
        t = db.get(PersonalTask, int(target["id"]))
        if t is None:
            raise MutationRefused("not_found", "Úkol s tímto id neexistuje.")
        return t
    text = " ".join(fold_text(str(target.get("text") or "")).split())
    if not text:
        raise MutationRefused("ambiguous_target", "Který úkol?")
    archived = action == "restore"
    rows = [t for t in db.query(PersonalTask).order_by(PersonalTask.id.desc()).limit(500)
            if (t.archived_at is not None) == archived]
    exact = [t for t in rows if fold_text(t.title).strip() == text]
    hits = exact or [t for t in rows if text in fold_text(t.title)]
    if len(hits) == 1:
        return hits[0]
    if not hits:
        raise MutationRefused("not_found", f"Úkol „{target.get('text')}“ nenacházím.")
    raise MutationRefused("ambiguous_target", "Který úkol?",
                          candidates=[{"id": t.id, "title": t.title} for t in hits[:8]])


def propose_manage_task(db: Session, action: str, target: dict, title: str | None = None, due_on: str | None = None,
                        priority: str | None = None, note: str | None = None, estimate_minutes: int | None = None,
                        remind_at_local: str | None = None, clear_due: bool | None = None) -> dict:
    act = str(action or "").strip().lower()
    if act not in ACTIONS:
        raise MutationRefused("unsupported_action", f"Akce úkolu: {list(ACTIONS)}")
    edits = (title, due_on, priority, note, estimate_minutes, clear_due)
    if act != "update" and any(v not in (None, "") for v in edits):
        raise MutationRefused("invalid_changes", "Úpravy hodnot patří do action=update.")
    if act != "set_reminder" and remind_at_local:
        raise MutationRefused("invalid_changes", "Připomínka patří do action=set_reminder.")
    t = _find(db, act, target)
    reminder = db.get(service.Reminder, t.reminder_id) if t.reminder_id else None
    done = service.is_done(t, reminder)
    plan: dict = {"version": 1, "kind": "task_manage", "action": act, "task_id": t.id, "stamp": service.stamp(t)}
    diff: list[dict] = []
    if act == "update":
        current = service.values_of(t)
        values = _clean(db, title=title or t.title, priority=priority or t.priority,
                        due_on=None if clear_due else (due_on or t.due_on), estimate_minutes=(
                            estimate_minutes if estimate_minutes is not None else t.estimate_minutes),
                        note=note if note is not None else t.note, goal_id=t.goal_id)
        plan["values"] = _plain(values)
        diff = [{"label": _LABELS[k], "old": _fmt(k, current[k]), "new": _fmt(k, plan["values"][k])}
                for k in _LABELS if current[k] != plan["values"][k]]
        if not diff:
            raise MutationRefused("no_change", "Úkol už má tyto hodnoty.")
    elif act == "complete" and (done or t.archived_at is not None):
        raise MutationRefused("invalid_changes", "Úkol už je hotový." if done else "Úkol je archivovaný.")
    elif act == "reopen" and not done:
        raise MutationRefused("invalid_changes", "Úkol není hotový.")
    elif act == "archive" and t.archived_at is not None:
        raise MutationRefused("invalid_changes", "Úkol už je archivovaný.")
    elif act == "set_reminder":
        if t.archived_at is not None:
            raise MutationRefused("invalid_changes", "Úkol je archivovaný.")
        if remind_at_local:
            import reminder_service
            try:
                reminder_service.build_spec("x", due_local=remind_at_local)
            except reminder_service.ReminderError as err:
                raise MutationRefused("invalid_changes", str(err)) from None
        old = reminder_service_label(reminder)
        diff = [{"label": "Připomínka", "old": old, "new": remind_at_local.replace("T", " ") if remind_at_local
                 else "bez připomínky"}]
        plan["remind_at_local"] = remind_at_local or None
    warnings = []
    if act == "complete" and service.reminder_active(reminder):
        warnings.append("Navázaná připomínka se zároveň označí jako hotová.")
    if act == "archive" and service.reminder_active(reminder):
        warnings.append("Navázaná připomínka se zruší.")
    plan["preview"] = {"kind": _PREVIEW_KIND[act], "entity": "personal_task", "title": _TITLES[act], "count": 1,
                       "items": [{"id": t.id, "label": t.title, "changes": diff}], "warnings": warnings}
    return plan


def reminder_service_label(reminder) -> str:
    if not service.reminder_active(reminder):
        return "bez připomínky"
    import reminder_service
    return reminder_service.format_local(reminder_service.effective_due(reminder))


def execute_manage_task(plan: dict, user_context: str = "ai_confirm") -> dict:
    if not isinstance(plan, dict) or plan.get("version") != 1 or plan.get("kind") != "task_manage":
        raise ValueError("Neplatný plán úkolu")
    act = plan.get("action")
    if act not in ACTIONS:
        raise ValueError("Neplatná akce úkolu")
    task_id, stamp = int(plan["task_id"]), plan.get("stamp")
    db = SessionLocal()
    try:
        t = db.get(PersonalTask, task_id)
        if t is None:
            raise StaleTarget("Úkol mezitím zmizel – nic jsem nezměnil.")
        if service.stamp(t) != stamp:
            raise StaleTarget("Úkol se od návrhu změnil – nic jsem nezměnil.")
        try:
            if act == "update":
                t = service.update_task(db, task_id, service.clean_values(db, **plan["values"]),
                                        expected_updated_at=stamp, user_context=user_context)
            elif act == "complete":
                t = service.complete_task(db, task_id, expected_updated_at=stamp, user_context=user_context)
            elif act == "reopen":
                t = service.reopen_task(db, task_id, expected_updated_at=stamp, user_context=user_context)
            elif act in ("archive", "restore"):
                t = service.set_archived(db, task_id, act == "archive", expected_updated_at=stamp,
                                         user_context=user_context)
            else:
                t = service.set_reminder(db, task_id, plan.get("remind_at_local"), user_context=user_context)
        except service.TaskError as err:
            raise StaleTarget(f"{err.message} Nic jsem nezměnil.") from None
        db.commit()
        return {"id": t.id, "title": t.title, "action": act}
    except Exception:
        db.rollback()
        raise
    finally:
        db.close()
