"""MRK-203: akce z bubliny draka – „Hotovo“ a „Odložit“ u termínu, který drak právě ukázal.

Agent pošle `ref` z události (`device_mascot_bridge`, např. „reminder:5“), akci a u odložení id volby. Hub sám
dopočítá čas odložení ze stejných pevných voleb jako Dnešek (`today_service.snooze_options`), takže agent nemůže
poslat libovolný čas. Zápis jde výhradně přes stávající služby:

- připomínka: `reminder_service.complete` / `snooze` – audit (`log_activity`, zdroj „desktop“) a vyřízení oznámení
  na telefonu (`_resolve_notifications`) ve stejné transakci;
- školní úkol: `school_service.complete_assignment` – doménová událost + projekce do Aktivity.

Commit dělá volající (`router._run`). Vyřízená položka z kanálu událostí sama zmizí, takže bublina zmizí i u draka.
Žádné AI, žádné Finance.
"""
from __future__ import annotations

from datetime import datetime

USER_CONTEXT = "desktop"


class ActionError(Exception):
    """Akci nejde provést (`status` = HTTP kód, `message` česky pro bublinu)."""

    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status
        self.message = message


def _parse_ref(ref: str) -> tuple[str, int]:
    kind, _, raw = str(ref or "").partition(":")
    if kind not in ("reminder", "assignment") or not raw.isdigit():
        raise ActionError(400, "Tohle z bubliny vyřídit nejde.")
    return kind, int(raw)


def _reminder(db, item_id: int, action: str, option: str | None, now_utc: datetime) -> str:
    import reminder_service
    from models import Reminder
    from time_utils import to_local, today_local
    from today_service import snooze_options

    r = db.get(Reminder, item_id)
    if r is None:
        raise ActionError(404, "Připomínka už neexistuje.")
    try:
        if action == "done":
            reminder_service.complete(db, r, user_context=USER_CONTEXT)
            return "Hotovo, odškrtnuto."
        choice = next((o for o in snooze_options(today_local(now_utc)) if o["id"] == option), None)
        if choice is None:
            raise ActionError(400, "Neznámá volba odložení.")
        until = reminder_service.snooze_target(r, minutes=choice.get("minutes"), until_local=choice.get("until_local"),
                                               now=now_utc)
        reminder_service.snooze(db, r, until, user_context=USER_CONTEXT)
        local = to_local(until)
        day = "zítra " if local.date() > today_local(now_utc) else ""
        return f"Odloženo na {day}{local:%H:%M}."
    except reminder_service.ReminderError as err:
        raise ActionError(409, str(err)) from None


def _assignment(db, item_id: int, now_utc: datetime) -> str:
    import school_service
    from module_registry import current_access

    if not current_access().is_available("school"):
        raise ActionError(404, "Modul Škola je vypnutý.")
    try:
        school_service.complete_assignment(db, item_id, now=now_utc)
    except school_service.SchoolError as err:
        raise ActionError(err.status, str(err)) from None
    return "Úkol splněný. Pěkně!"


def act(db, ref: str, action: str, option: str | None = None, now_utc: datetime | None = None) -> dict:
    """Provede akci z bubliny. Vrací {ok, text} – text je krátká odpověď draka."""
    from time_utils import utc_now

    now_utc = now_utc or utc_now()
    kind, item_id = _parse_ref(ref)
    if action not in ("done", "snooze") or (kind == "assignment" and action != "done"):
        raise ActionError(400, "Tohle z bubliny vyřídit nejde.")
    if kind == "reminder":
        text = _reminder(db, item_id, action, option, now_utc)
    else:
        text = _assignment(db, item_id, now_utc)
    return {"ok": True, "text": text}
