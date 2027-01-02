"""Zdraví Hubu: jeden read-only přehled provozu (Systém → Zdraví Hubu).

`GET /system/hub-health` (vyžaduje přihlášení – globální `require_auth`) skládá existující bezpečné zdroje, nic
nového nesbírá a nic nezapisuje:

- `backup` – místní záloha (`/health` → `backup`, posledních pár běhů z `diagnostics.recent_backups`), off-site kopie
  (`/health` → `offsite`: poslední záloha a kontrola repozitáře) a obnova: Hub ověřenou obnovu neeviduje (drill je
  ruční postup v docs/backups.md), proto `restore.tracked = false` – UI to řekne, nic si nevymýšlí;
- `scheduler` – stav plánovače a jeho úloh (pevné české názvy, časy posledního běhu, počet selhání po sobě);
- `errors` – aktivní provozní chyby z `ops_center.overview` (jen počty podle skupin a nejzávažnější stav);
- `database` – dostupnost, migrace a velikost DB (PostgreSQL `pg_database_size`, SQLite `page_count × page_size`).

Jen stavy, čísla a časy – žádné secrets, URL, cesty, hostname, texty výjimek ani business data (Finance nikde).
"""
from __future__ import annotations

import logging

from fastapi import APIRouter
from fastapi.responses import JSONResponse
from sqlalchemy import text
from sqlalchemy.orm import Session

import database
from time_utils import utc_now

log = logging.getLogger("standa_hub.hub_health")
router = APIRouter()

BACKUP_ROWS = 5
JOB_LABELS = {
    "standa_hub_hourly": "Hodinová údržba a záloha",
    "standa_hub_reminders": "Připomínky a doručení",
    "standa_hub_briefing": "Denní přehled",
    "standa_hub_weekly_review": "Týdenní přehled",
    "standa_hub_evening_review": "Denní uzávěrka",
}
JOB_STATUSES = {"ok", "warning", "failed", "unknown"}
# Nezjištěný zdroj není úspěšná kontrola: bez warning/critical je celkový stav „unknown“, ne „ok“.
_RANK = {"ok": 0, "unknown": 1, "warning": 2, "critical": 3}


def _iso(value):
    return value.isoformat() + "Z" if value else None


def database_size(db: Session) -> int | None:
    """Velikost celé databáze v bajtech; None, když ji nejde zjistit (nikdy výjimka ani text chyby ven)."""
    try:
        with db.begin_nested():
            dialect = db.get_bind().dialect.name
            if dialect == "postgresql":
                value = db.execute(text("SELECT pg_database_size(current_database())")).scalar()
            elif dialect == "sqlite":
                pages = db.execute(text("PRAGMA page_count")).scalar()
                size = db.execute(text("PRAGMA page_size")).scalar()
                value = int(pages) * int(size) if pages is not None and size is not None else None
            else:
                return None
        return int(value) if value is not None and int(value) >= 0 else None
    except Exception as exc:  # noqa: BLE001 - diagnostika nesmí shodit přehled
        log.warning("database size failed: %s", type(exc).__name__)
        return None


def _when(value):
    return value if isinstance(value, str) else None


def scheduler_section(snapshot: dict | None) -> dict:
    if not isinstance(snapshot, dict):
        return {"status": "unknown", "jobs": []}
    jobs = []
    for job in snapshot.get("jobs") or []:
        job_id = job.get("id")
        if job_id not in JOB_LABELS:
            continue
        status = job.get("status") if job.get("status") in JOB_STATUSES else "unknown"
        failures = job.get("consecutive_failures")
        jobs.append({
            "id": job_id, "label": JOB_LABELS[job_id], "enabled": bool(job.get("enabled")),
            "status": status if job.get("enabled") else "disabled", "running": bool(job.get("running")),
            "last_success_at": _when(job.get("last_success_at")), "last_failure_at": _when(job.get("last_failure_at")),
            "last_finished_at": _when(job.get("last_finished_at")),
            "consecutive_failures": failures if isinstance(failures, int) and failures >= 0 else 0,
        })
    status = snapshot.get("status")
    return {"status": status if status in {"running", "disabled", "degraded", "stopped"} else "unknown", "jobs": jobs}


def errors_section(overview: dict | None) -> dict:
    if not isinstance(overview, dict):
        return {"status": "unknown", "total": None, "critical": None, "groups": []}
    groups, critical = [], 0
    for g in overview.get("groups") or []:
        issues = g.get("issues") or []
        critical += sum(1 for i in issues if i.get("severity") == "critical")
        groups.append({"source": g.get("source"), "label": g.get("label"), "count": len(issues)})
    status = overview.get("status")
    return {"status": status if status in {"ok", "warning", "critical"} else "unknown",
            "total": overview.get("total") if isinstance(overview.get("total"), int) else None,
            "critical": critical, "groups": groups}


def _backup_level(health: dict) -> str:
    local = health.get("backup") or {}
    offsite = health.get("offsite") or {}
    if local.get("last_attempt_status") == "failed" or offsite.get("status") == "check_failed":
        return "critical"
    if local.get("state") not in (None, "ok", "disabled") or offsite.get("degraded"):
        return "warning"
    return "ok"


def collect(db: Session, health: dict, scheduler: dict | None, overview: dict | None, now=None) -> dict:
    """Čistá skladba přehledu z již bezpečných výstupů (testovatelné bez HTTP)."""
    from diagnostics import recent_backups  # diagnostics tenhle router připojuje – import až tady (bez cyklu)
    now = now or utc_now()
    health = health if isinstance(health, dict) else {}
    sched = scheduler_section(scheduler)
    errors = errors_section(overview)
    reachable = (health.get("database") or {}).get("status") == "reachable"
    migrations = (health.get("migrations") or {}).get("status") or "unknown"
    db_level = "critical" if not reachable or migrations == "mismatch" else "ok"
    sched_level = {"stopped": "critical", "degraded": "warning", "unknown": "unknown"}.get(sched["status"], "ok")
    levels = {
        "database": db_level, "backup": _backup_level(health), "scheduler": sched_level,
        "errors": errors["status"],
    }
    worst = max(levels.values(), key=lambda v: _RANK.get(v, 1))
    offsite = health.get("offsite") or {"configured": False, "status": "disabled"}
    return {
        "checked_at": _iso(now),
        "status": worst,
        "levels": levels,
        "database": {"status": "reachable" if reachable else "unreachable", "migrations": migrations,
                     "size_bytes": database_size(db) if reachable else None},
        "backup": {
            "local": {k: (health.get("backup") or {}).get(k) for k in
                      ("state", "last_success_at", "last_attempt_at", "last_attempt_status", "age_seconds")},
            "recent": recent_backups(db, BACKUP_ROWS) if reachable else [],
            "offsite": {k: offsite.get(k) for k in
                        ("configured", "status", "last_success_at", "last_attempt_at", "last_attempt_outcome",
                         "last_check_at", "last_check_status", "age_seconds")},
            # Hub obnovu neeviduje: restore drill je ruční postup (docs/backups.md) a jeho výsledek není v DB.
            "restore": {"tracked": False, "last_verified_at": None},
        },
        "scheduler": sched,
        "errors": errors,
    }


def _scheduler_snapshot() -> dict | None:
    try:
        from scheduler_service import scheduler_snapshot
        return scheduler_snapshot()
    except Exception:  # noqa: BLE001
        return None


@router.get("/system/hub-health")
def system_hub_health():
    from health_service import runtime_health
    import ops_center
    health = runtime_health()
    scheduler = _scheduler_snapshot()
    db = database.SessionLocal()
    try:
        try:
            overview = ops_center.overview(db, scheduler=scheduler)
        except Exception as exc:  # noqa: BLE001 - chyby zdroje = neznámý stav, ne pád stránky
            log.warning("ops overview failed: %s", type(exc).__name__)
            db.rollback()
            overview = None
        return JSONResponse(collect(db, health, scheduler, overview), headers={"Cache-Control": "no-store"})
    finally:
        db.close()
