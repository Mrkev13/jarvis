"""MRK-240: časovač směny z draka (`/device/agent/work-timer`) – stejná služba jako Hub (`work_timer`).

Zápis se audituje se zdrojem „desktop“ (jako akce z bubliny, MRK-203). Vypnutý modul Práce = 404 s českou
hláškou pro bublinu. Žádné AI, žádné Finance.
"""
from __future__ import annotations

import work_timer
from device_mascot_actions import USER_CONTEXT, ActionError


def _require_work() -> None:
    from module_registry import current_access

    if not current_access().is_available("work"):
        raise ActionError(404, "Modul Práce je vypnutý.")


def state(db) -> dict:
    _require_work()
    return work_timer.view(db)


def command(db, action: str, timer_id: str | None = None, **finish_args) -> dict:
    _require_work()
    if action != "finish":
        finish_args = {}
    try:
        return work_timer.command(db, action, timer_id, user_context=USER_CONTEXT, **finish_args)
    except work_timer.TimerError as err:
        raise ActionError(err.status, err.message) from None
