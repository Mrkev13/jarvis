"""MRK-254: most mezi knihovnou her (`modules/games`) a časem aplikací z PC (`modules/computer`, MRK-164).

Moduly se navzájem neimportují (MRK-21), proto čtení leží v jádře (stejný vzor jako `device_mascot_bridge`).
Jen čte existující intervaly `device_app_sessions`: hra se s aplikací spojí přes `app_id`, čas se nikam nekopíruje
a počítá se při každém čtení (zdroj pravdy zůstává v modulu Počítač). Vypnutý modul Počítač = hry čas nemají,
stav a hodnocení fungují dál. Import registru je líný (registr importuje integrace modulů → cyklus).
"""
from __future__ import annotations

from datetime import datetime, timedelta

from sqlalchemy.orm import Session

from modules.computer.app_time import NON_GAME_APP_IDS
from modules.computer.models import Device, DeviceAppSession

RECENT_DAYS = 7


def time_available() -> bool:
    """Smí knihovna her ukazovat čas z PC? Jen když je zapnutý modul Počítač."""
    import module_registry

    return module_registry.current_access().is_available("computer")


def playtime(db: Session, app_ids, now: datetime, recent_days: int = RECENT_DAYS) -> dict[str, dict]:
    """{app_id: {total_minutes, recent_minutes, last_played_at}} přes aktivní (neodvolaná) PC."""
    ids = sorted({a for a in app_ids if a})
    if not ids:
        return {}
    lo = now - timedelta(days=recent_days)
    rows = (db.query(DeviceAppSession.app_id, DeviceAppSession.started_at, DeviceAppSession.ended_at,
                     DeviceAppSession.last_seen_at)
            .join(Device, Device.id == DeviceAppSession.device_id)
            .filter(Device.revoked_at.is_(None), DeviceAppSession.app_id.in_(ids), DeviceAppSession.started_at < now)
            .all())
    acc: dict[str, dict] = {}
    for app_id, start, ended, seen in rows:
        end = min(ended or seen, now)
        if end <= start:
            continue
        a = acc.setdefault(app_id, {"total": 0.0, "recent": 0.0, "last": None})
        a["total"] += (end - start).total_seconds()
        a["recent"] += max(0.0, (end - max(start, lo)).total_seconds())
        a["last"] = end if a["last"] is None or end > a["last"] else a["last"]
    return {k: {"total_minutes": round(v["total"] / 60), "recent_minutes": round(v["recent"] / 60),
                "last_played_at": v["last"]} for k, v in acc.items()}


def known_apps(db: Session) -> list[dict]:
    """Aplikace, které PC agent zná (pro výběr spojení) – bez launcherů a chatu (`NON_GAME_APP_IDS`)."""
    seen: dict[str, str] = {}
    for d in db.query(Device).filter(Device.revoked_at.is_(None)).all():
        for a in d.apps or []:
            if isinstance(a, dict) and a.get("id") and a.get("name"):
                seen.setdefault(str(a["id"]), str(a["name"]))
    for app_id, name in db.query(DeviceAppSession.app_id, DeviceAppSession.app_name).distinct().all():
        seen.setdefault(app_id, name)
    return sorted(({"id": k, "name": v} for k, v in seen.items() if k not in NON_GAME_APP_IDS),
                  key=lambda a: a["name"].lower())
