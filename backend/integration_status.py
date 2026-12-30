"""MRK-247: Systém → Integrace – stav a čerstvost dat z externích služeb (jednotný adaptér, ne další logování).

- Moduly hlásí své zdroje jako `ModuleIntegrations.connectors` (`module_contracts.Connector`); vypnutý modul se
  neukazuje. Zdroje, které stav samy neukládají (kalendáře ICS, Moodle materiály, trading, hlavní účet WoT), ho
  zapisují sem přes `note` (ve stejné session) nebo `record` (vlastní krátká transakce – když hlavní operace
  skončí rollbackem). WoW a propojený účet WoT mají stav ve vlastních tabulkách a jen se čtou (žádná duplikace).
- Čerstvost se počítá **jen z posledního úspěchu**: selhání posune jen `last_attempt_at` / `last_failure_at`, takže
  stará data nikdy nevypadají čerstvě (`classify`).
- `GET /system/integrations` – stav každého zdroje; chybějící a zastaralé zdroje jdou i do Provozních chyb
  (`ops_sources.connector_issues`) a bezpečné read-only obnovení přes `POST /system/errors/retry`
  (`connector:<key>`).

Ven jde jen pevný text, časy, počty a kód kategorie (`ops_contracts.safe_code`) – nikdy URL, klíč, token, hostname
ani odpověď API.
"""
from __future__ import annotations

import logging
from datetime import datetime

from fastapi import APIRouter
from fastapi.responses import JSONResponse
from sqlalchemy.orm import Session

import database
from integration_models import IntegrationSyncState
from module_contracts import Connector, ConnectorStatus
from ops_contracts import iso, safe_code
from time_utils import utc_now

log = logging.getLogger("standa_hub.integrations")
router = APIRouter()

STATES = ("fresh", "stale", "failing", "never", "not_configured")
STATE_RANK = {"failing": 0, "stale": 1, "never": 2, "fresh": 3, "not_configured": 4}


# ---------- zápis stavu ----------


def note(db: Session, key: str, ok: bool, error: str | None = None, now: datetime | None = None) -> None:
    """Zapíše výsledek pokusu do session (commit dělá volající). Neúspěch nikdy neposune `last_success_at`."""
    now = now or utc_now()
    row = db.get(IntegrationSyncState, key)
    if row is None:
        row = IntegrationSyncState(key=key, consecutive_failures=0)
        db.add(row)
        db.flush()  # další `note` ve stejné session řádek najde (autoflush může být vypnutý)
    row.last_attempt_at = now
    if ok:
        row.last_success_at, row.last_error, row.consecutive_failures = now, None, 0
    else:
        row.last_failure_at = now
        row.last_error = safe_code(error) or "error"
        row.consecutive_failures = int(row.consecutive_failures or 0) + 1


def record(key: str, ok: bool, error: str | None = None, now: datetime | None = None, session_factory=None) -> bool:
    """Totéž ve vlastní krátké transakci (po rollbacku hlavní operace). Nikdy nevyhodí výjimku."""
    try:
        db = (session_factory or database.SessionLocal)()
    except Exception:  # noqa: BLE001
        return False
    try:
        note(db, key, ok, error, now)
        db.commit()
        return True
    except Exception as exc:  # noqa: BLE001 - stav integrace nesmí shodit synchronizaci
        db.rollback()
        log.warning("integration status %s not recorded: %s", key, type(exc).__name__)
        return False
    finally:
        db.close()


def stored_status(db: Session, key: str, configured: bool, interval=None) -> ConnectorStatus:
    """Stav ze `integration_sync_states`. `interval` (timedelta) = plánovaný běh → odhad dalšího běhu."""
    row = db.get(IntegrationSyncState, key)
    if row is None:
        return ConnectorStatus(configured=configured)
    nxt = row.last_attempt_at + interval if interval is not None and row.last_attempt_at and configured else None
    return ConnectorStatus(configured=configured, last_success_at=row.last_success_at,
                           last_attempt_at=row.last_attempt_at, last_error=row.last_error,
                           consecutive_failures=int(row.consecutive_failures or 0), next_run_at=nxt)


# ---------- čtení ----------


def classify(conn: Connector, st: ConnectorStatus, now: datetime) -> str:
    if not st.configured:
        return "not_configured"
    if st.last_error:
        return "failing"
    if st.last_success_at is None:
        return "never"
    return "stale" if now - st.last_success_at > conn.max_age else "fresh"


def _connectors(access=None) -> list[tuple[str | None, Connector]]:
    if access is None:
        from module_registry import current_access
        access = current_access()
    return list(access.contributions("connectors"))


def connector(key: str, access=None) -> tuple[str | None, Connector] | None:
    return next(((o, c) for o, c in _connectors(access) if c.key == key), None)


def statuses(db: Session, now: datetime | None = None, access=None) -> list[dict]:
    """[{owner, connector, status, state, age_seconds}] – chyba jednoho zdroje = stav „failing“ s `status_failed`."""
    now = now or utc_now()
    out = []
    for owner, conn in _connectors(access):
        try:
            with db.begin_nested():
                st = conn.status(db, now)
        except Exception as exc:  # noqa: BLE001 - jeden zdroj nesmí shodit přehled
            log.warning("connector %s status failed: %s", conn.key, type(exc).__name__)
            st = ConnectorStatus(configured=True, last_error="status_failed")
        age = (now - st.last_success_at).total_seconds() if st.last_success_at else None
        out.append({"owner": owner, "connector": conn, "status": st, "state": classify(conn, st, now),
                    "age_seconds": round(age) if age is not None and age >= 0 else None})
    return out


def _view(item: dict) -> dict:
    conn, st = item["connector"], item["status"]
    return {
        "key": conn.key, "module": item["owner"], "label": conn.label, "schedule": conn.schedule,
        "state": item["state"], "max_age_seconds": int(conn.max_age.total_seconds()),
        "last_success_at": iso(st.last_success_at), "last_attempt_at": iso(st.last_attempt_at),
        "next_run_at": iso(st.next_run_at), "age_seconds": item["age_seconds"],
        "error": safe_code(st.last_error), "consecutive_failures": max(0, int(st.consecutive_failures or 0)),
        "href": conn.href if conn.href.startswith("/") else None,
        # stejná podmínka jako položka v Provozních chybách (ops_sources.connector_issues) – jinak by retry vrátil 409
        "retry": f"connector:{conn.key}" if conn.retry is not None and item["state"] in ("failing", "stale") else None,
    }


def overview(db: Session, now: datetime | None = None, access=None) -> dict:
    now = now or utc_now()
    items = sorted(statuses(db, now, access), key=lambda i: (STATE_RANK[i["state"]], i["connector"].label))
    views = [_view(i) for i in items]
    counts = {s: sum(1 for v in views if v["state"] == s) for s in STATES}
    return {"checked_at": iso(now), "counts": counts, "integrations": views}


def run_retry(db: Session, key: str, now: datetime | None = None, access=None) -> int:
    """Bezpečné read-only obnovení jednoho zdroje (volá ho `ops_center.retry`). Výsledek se zapíše přes `note`
    zdroje samotného; výjimka = selhání se zapíše tady a nic dalšího se nezmění."""
    found = connector(key, access)
    if found is None or found[1].retry is None:
        raise LookupError(key)
    now = now or utc_now()
    try:
        with db.begin_nested():
            return int(found[1].retry(db, now) or 0)
    except Exception as exc:  # noqa: BLE001 - selhání = zapsaný stav, ne 500
        note(db, key, False, getattr(exc, "category", None) or getattr(exc, "code", None) or "retry_failed", now)
        return 0


@router.get("/system/integrations")
def system_integrations():
    db = database.SessionLocal()
    try:
        return JSONResponse(overview(db), headers={"Cache-Control": "no-store"})
    finally:
        db.close()
