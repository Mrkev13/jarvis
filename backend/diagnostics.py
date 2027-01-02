"""MRK-85: read-only diagnostika pro Nastavení → Systém (stránka /server).

`GET /system/diagnostics` (vyžaduje přihlášení – globální `require_auth`) vrací jen čísla, stavy a časy:

- `health` – stejný bezpečný výstup jako veřejné `/health` (DB, migrace, plánovač, záloha, off-site);
- `backups` – posledních 7 místních záloh: začátek, stav, velikost, trvání (bez názvu souboru a textu chyby);
- `activity` – počty záznamů Aktivity po oblastech za posledních 8 týdnů (týdny po–ne v Europe/Prague);
- `notifications` – počet otevřených systémových upozornění (`ops_alert`);
- `ai` – AI chat za 24 h a 7 dní: požadavky, volání LLM, chyby, 429, tokeny, latence průměr / p95 (`ai_metrics.py`).

Nikdy žádný obsah záznamů (shrnutí, delta), dotazy, cesty, chyby ani data Financí – u Financí jen počet změn, jako
u ostatních oblastí. Nic nezapisuje.
"""
from __future__ import annotations

from datetime import date, timedelta

from fastapi import APIRouter
from fastapi.responses import JSONResponse
from sqlalchemy.orm import Session

import access_log
import ai_metrics
import consistency_checks
import database
import delivery_history
import integration_status
import ops_center
from models import ActivityLog, BackupLog, Notification
from time_utils import local_week_bounds_utc, to_local, today_local, utc_now

access_log.install()

router = APIRouter()
# MRK-249: Provozní chyby (`ops_center.py`) – stejná sekce Systém, připojené tady, ať main.py neroste.
router.include_router(ops_center.router)
router.include_router(integration_status.router)  # MRK-247: Systém → Integrace
router.include_router(delivery_history.router)  # MRK-248: historie doručení podle zařízení
router.include_router(consistency_checks.router)  # MRK-273: read-only kontrola konzistence dat

WEEKS = 8
BACKUP_ROWS = 7
BACKUP_STATUSES = {"running", "success", "failed"}


def _iso(value):
    return value.isoformat() + "Z" if value else None


def _week_start(d: date) -> date:
    return d - timedelta(days=d.weekday())


def activity_weeks(db: Session, today: date, weeks: int = WEEKS) -> list[dict]:
    """[{week: '2026-W51', start: '2026-12-14', total, areas: {area: n}}] od nejnovějšího; prázdné týdny taky."""
    first = _week_start(today) - timedelta(weeks=weeks - 1)
    since, _ = local_week_bounds_utc(first)
    buckets = {}
    for i in range(weeks):
        start = first + timedelta(weeks=i)
        iso_year, iso_week, _ = start.isocalendar()
        buckets[start] = {"week": f"{iso_year}-W{iso_week:02d}", "start": start.isoformat(), "total": 0, "areas": {}}
    rows = db.query(ActivityLog.area, ActivityLog.timestamp).filter(ActivityLog.timestamp >= since)
    for area, ts in rows.yield_per(1000):
        bucket = buckets.get(_week_start(to_local(ts).date()))
        if bucket is None:  # budoucí čas (posunuté hodiny) – nepočítat
            continue
        bucket["total"] += 1
        key = (area or "unknown")[:50]
        bucket["areas"][key] = bucket["areas"].get(key, 0) + 1
    return [buckets[k] for k in sorted(buckets, reverse=True)]


def recent_backups(db: Session, limit: int = BACKUP_ROWS) -> list[dict]:
    rows = db.query(BackupLog.started_at, BackupLog.status, BackupLog.size_bytes, BackupLog.duration_seconds) \
        .order_by(BackupLog.started_at.desc(), BackupLog.id.desc()).limit(limit)
    return [{"started_at": _iso(r.started_at), "status": r.status if r.status in BACKUP_STATUSES else "unknown",
             "size_bytes": r.size_bytes, "duration_seconds": round(r.duration_seconds, 1) if r.duration_seconds else None}
            for r in rows]


def collect(db: Session, health: dict, now=None) -> dict:
    now = now or utc_now()
    open_ops = db.query(Notification.id).filter(Notification.notification_type == "ops_alert",
                                                Notification.resolved == False).count()  # noqa: E712
    return {
        "checked_at": _iso(now),
        "health": health,
        "backups": recent_backups(db),
        "activity": {"weeks": activity_weeks(db, today_local(now))},
        "notifications": {"open_ops_alerts": open_ops},
        "ai": ai_metrics.summary(db, now),
    }


@router.get("/system/diagnostics")
def system_diagnostics():
    from health_service import runtime_health
    health = runtime_health()
    db = database.SessionLocal()
    try:
        return JSONResponse(collect(db, health), headers={"Cache-Control": "no-store"})
    finally:
        db.close()


# MRK-258: Nastavení → Limity AI (`/ai/budget`) – počítadla AI patří k diagnostice; main.py se nemění.
from ai_budget_router import router as _ai_budget_router  # noqa: E402

router.include_router(_ai_budget_router)

# Systém → Zdraví Hubu (`/system/hub-health`) – jeden přehled provozu nad stejnými zdroji.
from hub_health import router as _hub_health_router  # noqa: E402

router.include_router(_hub_health_router)
