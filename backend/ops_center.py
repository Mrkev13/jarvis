"""MRK-249: Systém → Provozní chyby – přehled aktivních selhání a bezpečné opakování.

Nad existující diagnostikou (`ops_sources.CORE_SOURCES`), ne další logovací systém:

- `GET /system/errors` – aktivní chyby seskupené podle zdroje (server, zálohy, plánovač, doručování, hlídání, AI):
  první / poslední výskyt, počet, dopad, bezpečný detail (kód kategorie) a odkaz; nedávno vyřešené výpadky.
- `POST /system/errors/retry {"action": id}` – jen akce z `RETRY_ACTIONS` (explicitní allowlist idempotentních
  operací) a jen když je k ní aktivní chyba. Zápis + Aktivita v jedné transakci. Ostatní chyby jsou jen diagnostika
  s odkazem – žádné automatické destruktivní opravy.

Chyba jednoho zdroje nerozbije ostatní (zdroj se ohlásí jako `ops:<name>` bez detailu). Vyžaduje přihlášení
(globální `require_auth`). Odpověď neobsahuje secrets, texty výjimek, obsah záznamů ani hostname.
"""
from __future__ import annotations

import logging

from fastapi import APIRouter
from fastapi.responses import JSONResponse
from pydantic import BaseModel
from sqlalchemy.orm import Session

import database
from activity_service import log_activity
from ops_contracts import SOURCE_LABELS, OpsIssue, OpsRequest, RetryAction, iso
from ops_sources import CORE_SOURCES, watchdog_recoveries
from time_utils import utc_now

log = logging.getLogger("standa_hub.ops")
router = APIRouter()


class RetryError(Exception):
    def __init__(self, message: str, status: int = 400, code: str = "invalid"):
        super().__init__(message)
        self.message, self.status, self.code = message, status, code


# ---------- allowlist opakování ----------


def _retry_watch_rules(db: Session, now, access=None) -> int:
    # Proactive Engine je idempotentní (dedupe klíče, cooldown) – stejný běh, jaký dělá plánovač.
    from proactive_engine import run
    return int(run(db, now=now, force=True, access=access).get("evaluated", 0))


def _retry_deliveries(db: Session, now, access=None) -> int:
    from delivery_service import requeue_failed
    return requeue_failed(db, now)


RETRY_ACTIONS = {a.id: a for a in (
    RetryAction("watch_rules", "Znovu vyhodnotit hlídání", _retry_watch_rules),
    RetryAction("deliveries", "Znovu odeslat nedoručená upozornění", _retry_deliveries),
)}


def _connector_action(action_id: str, access=None) -> RetryAction | None:
    """MRK-247: `connector:<key>` = bezpečné read-only obnovení zdroje, jen když ho konektor nabízí."""
    if not isinstance(action_id, str) or not action_id.startswith("connector:"):
        return None
    from integration_status import connector, run_retry
    key = action_id.split(":", 1)[1]
    found = connector(key, access)
    if found is None or found[1].retry is None:
        return None
    return RetryAction(action_id, f"Znovu načíst: {found[1].label}",
                       lambda db, now, acc=None: run_retry(db, key, now, access))


# ---------- sběr ----------


def _sort_key(issue: OpsIssue):
    last = issue.last_seen_at or issue.first_seen_at
    return (0 if issue.severity == "critical" else 1, -(last.timestamp() if last else 0), issue.key)


def collect_issues(db: Session, now=None, scheduler: dict | None = None, sources=CORE_SOURCES,
                   access=None) -> list[OpsIssue]:
    now = now or utc_now()
    req = OpsRequest(db=db, now=now, scheduler=scheduler, access=access)
    issues: list[OpsIssue] = []
    for source in sources:
        try:
            with db.begin_nested():
                issues.extend(source.collect(req))
        except Exception as exc:  # noqa: BLE001 - jeden zdroj nesmí shodit přehled
            log.warning("ops source %s failed: %s", source.name, type(exc).__name__)
            issues.append(OpsIssue(key=f"ops:{source.name}", source="server", label="Diagnostika",
                                   impact="Část stavu se nepodařilo zjistit.", detail="source_failed",
                                   last_seen_at=now))
    if any(i.key.startswith("backup:offsite:") for i in issues):  # podrobnější zdroj než upozornění
        issues = [i for i in issues if i.key != "alert:offsite_backup"]
    return sorted(issues, key=_sort_key)


def overview(db: Session, now=None, scheduler: dict | None = None, sources=CORE_SOURCES, access=None) -> dict:
    now = now or utc_now()
    issues = collect_issues(db, now, scheduler, sources, access)
    groups = []
    for source, label in SOURCE_LABELS.items():
        items = [i.view() for i in issues if i.source == source]
        if items:
            groups.append({"source": source, "label": label, "issues": items})
    try:
        recovered = [r.view() for r in watchdog_recoveries(OpsRequest(db=db, now=now))]
    except Exception:  # noqa: BLE001
        recovered = []
    status = "critical" if any(i.severity == "critical" for i in issues) else "warning" if issues else "ok"
    return {
        "checked_at": iso(now), "status": status, "total": len(issues), "groups": groups, "recovered": recovered,
        "retry_actions": {**{a.id: a.label for a in RETRY_ACTIONS.values()},
                          **{i.retry: f"Znovu načíst: {i.label}" for i in issues
                             if i.retry and i.retry.startswith("connector:")}},
    }


def retry(db: Session, action_id: str, now=None, scheduler: dict | None = None, sources=CORE_SOURCES,
          access=None) -> dict:
    """Spustí povolenou akci, pokud k ní existuje aktivní chyba. Jeden commit se záznamem v Aktivitě."""
    action = RETRY_ACTIONS.get(action_id) or _connector_action(action_id, access)
    if action is None:
        raise RetryError("Tuhle operaci nejde opakovat.", 404, "not_allowed")
    now = now or utc_now()
    if not any(i.retry == action.id for i in collect_issues(db, now, scheduler, sources, access)):
        raise RetryError("Není co opakovat – chyba už zmizela.", 409, "nothing_to_retry")
    try:
        affected = action.run(db, now, access)
        log_activity(db, "system", "update", f"Provozní chyby: {action.label} ({affected})"[:250],
                     entity_type="OpsRetry", delta={"action": action.id, "affected": affected})
        db.commit()
    except Exception:
        db.rollback()
        raise
    return {"ok": True, "action": action.id, "affected": affected}


# ---------- REST ----------


class RetryRequest(BaseModel):
    action: str


def _scheduler() -> dict | None:
    try:
        from scheduler_service import scheduler_snapshot
        return scheduler_snapshot()
    except Exception:  # noqa: BLE001
        return None


@router.get("/system/errors")
def system_errors():
    db = database.SessionLocal()
    try:
        return JSONResponse(overview(db, scheduler=_scheduler()), headers={"Cache-Control": "no-store"})
    finally:
        db.close()


@router.post("/system/errors/retry")
def system_errors_retry(request: RetryRequest):
    db = database.SessionLocal()
    try:
        return retry(db, request.action, scheduler=_scheduler())
    except RetryError as exc:
        return JSONResponse({"detail": exc.message, "code": exc.code}, status_code=exc.status)
    finally:
        db.close()
