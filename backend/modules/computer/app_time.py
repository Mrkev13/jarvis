"""MRK-164: čas v aplikacích (hrách) z PC – deterministicky z heartbeatu agenta, bez AI.

- Ukládají se jen intervaly běhu (`DeviceAppSession`): začátek, poslední heartbeat s běžící aplikací, konec. Nový
  řádek vzniká jen při změně `running`, jinak se posune `last_seen_at`.
- Výpadek heartbeatu delší než `GAP` (PC vypnuté, offline, uspané) interval ukončí v čase posledního heartbeatu.
- Souhrn rozdělí intervaly podle pražských dnů (přes půlnoc se čas rozdělí do obou dnů).

Je to provozní telemetrie jako heartbeat sám (`service.heartbeat`): bez Aktivity.
"""
from __future__ import annotations

from datetime import date, datetime, timedelta

from sqlalchemy import func
from sqlalchemy.orm import Session

from modules.computer.models import Device, DeviceAppSession
from time_utils import local_day_bounds_utc, local_week_bounds_utc, today_local

GAP = timedelta(minutes=2)
DAYS = 7
# MRK-171: aplikace, které NEJSOU hry – launchery a chat (agent je sám najde a často běží celý den na pozadí).
# Hlídání hraní před zkouškou jejich čas nepočítá; souhrn „Čas v aplikacích“ je ukazuje dál.
NON_GAME_APP_IDS = frozenset({"discord", "steam", "wgc", "epic", "battlenet", "spotify"})


def track(db: Session, device: Device, running: list[str], apps: list[dict], now: datetime) -> None:
    """Promítne aktuální `running` z heartbeatu do intervalů (volá `service.heartbeat` ve stejné transakci)."""
    names = {a["id"]: a["name"] for a in apps}
    running_set = set(running)
    still_open = set()
    open_rows = (db.query(DeviceAppSession)
                 .filter(DeviceAppSession.device_id == device.id, DeviceAppSession.ended_at.is_(None)).all())
    for s in open_rows:
        if now - s.last_seen_at > GAP:
            s.ended_at = s.last_seen_at  # PC zmlklo – čas mezi tím se nepočítá
        elif s.app_id in running_set and s.app_id not in still_open:
            s.last_seen_at = now
            still_open.add(s.app_id)
        else:
            s.ended_at = now
    for app_id in running:
        if app_id not in still_open:
            db.add(DeviceAppSession(device_id=device.id, app_id=app_id, app_name=names.get(app_id, app_id)[:80],
                                    started_at=now, last_seen_at=now))
            still_open.add(app_id)


def _overlap(start: datetime, end: datetime, lo: datetime, hi: datetime) -> float:
    return max(0.0, (min(end, hi) - max(start, lo)).total_seconds())


def _apps(seconds: dict[str, float]) -> list[dict]:
    rows = [{"name": n, "minutes": round(s / 60)} for n, s in seconds.items()]
    rows = [r for r in rows if r["minutes"] > 0]
    return sorted(rows, key=lambda r: (-r["minutes"], r["name"]))


def _block(seconds: dict[str, float]) -> dict:
    apps = _apps(seconds)
    return {"minutes": sum(a["minutes"] for a in apps), "apps": apps}


def summary(db: Session, now: datetime, days: int = DAYS, exclude_app_ids: frozenset[str] = frozenset()) -> dict:
    """Čas v aplikacích za posledních `days` pražských dnů (graf), dnes a tento týden (po–ne), přes aktivní PC.
    `exclude_app_ids` vynechá aplikace podle id (např. `NON_GAME_APP_IDS` pro čas her)."""
    today = today_local(now)
    day_list = [today - timedelta(days=i) for i in range(days - 1, -1, -1)]
    week_lo, week_hi = local_week_bounds_utc(today)
    lo = min(local_day_bounds_utc(day_list[0])[0], week_lo)
    end_col = func.coalesce(DeviceAppSession.ended_at, DeviceAppSession.last_seen_at)
    rows = (db.query(DeviceAppSession)
            .join(Device, Device.id == DeviceAppSession.device_id)
            .filter(Device.revoked_at.is_(None), DeviceAppSession.started_at < now,
                    end_col > lo)
            .all())
    intervals = [(r.app_name, r.started_at, min(r.ended_at or r.last_seen_at, now)) for r in rows
                 if r.app_id not in exclude_app_ids]

    def per_app(a: datetime, b: datetime) -> dict[str, float]:
        out: dict[str, float] = {}
        for name, s, e in intervals:
            sec = _overlap(s, e, a, b)
            if sec:
                out[name] = out.get(name, 0.0) + sec
        return out

    def day(d: date) -> dict:
        return {"date": d.isoformat(), **_block(per_app(*local_day_bounds_utc(d)))}

    return {
        "days": [day(d) for d in day_list],
        "today": _block(per_app(*local_day_bounds_utc(today))),
        "week": _block(per_app(week_lo, week_hi)),
    }


def duration_label(minutes: int) -> str:
    """„45 min“, „2 h“, „2 h 10 min“."""
    h, m = divmod(max(0, int(minutes)), 60)
    if not h:
        return f"{m} min"
    return f"{h} h {m} min" if m else f"{h} h"
