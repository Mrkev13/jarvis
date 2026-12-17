"""REST statistik WoT (MRK-153) – `/wot/stats`. Auth a brána vypnutého modulu WoT platí automaticky (router se
připojuje přes `ModuleIntegrations.routers`). Jen čtení uložených snímků, žádné volání Wargaming API."""
from __future__ import annotations

from fastapi import APIRouter

import database
import wot_mastery_service
import wot_stats_service as service

router = APIRouter(prefix="/wot/stats", tags=["wot"])


@router.get("")
def wot_stats(period: str = "week", account: int = 0):
    db = database.SessionLocal()
    try:
        return service.stats(db, period, account=wot_mastery_service.account_ref(db, account))
    finally:
        db.close()
