"""Týdenní statistiky – `GET /weekly-review/stats?week_start=YYYY-MM-DD` (jen čtení; bez parametru = tento týden)."""
from __future__ import annotations

from datetime import date

from fastapi import APIRouter, HTTPException

import database

router = APIRouter(prefix="/weekly-review", tags=["weekly-review"])


@router.get("/stats")
def get_weekly_stats(week_start: date | None = None):
    import weekly_stats
    from time_utils import today_local, utc_now

    now = utc_now()
    current = weekly_stats.week_start_for(today_local(now))
    if week_start is not None and week_start.weekday() != 0:
        raise HTTPException(status_code=422, detail={"category": "invalid_week", "message": "week_start musí být pondělí."})
    ws = week_start or current
    if ws > current:
        raise HTTPException(status_code=422, detail={"category": "future_week", "message": "Budoucí týden nemá statistiky."})
    db = database.SessionLocal()
    try:
        return weekly_stats.payload(db, ws, now)
    finally:
        db.close()
