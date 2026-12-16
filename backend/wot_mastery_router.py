"""REST tabulky M-ek (MRK-106) – `/wot/mastery`. Auth a brána vypnutého modulu WoT (404) platí automaticky
(router se připojuje přes `ModuleIntegrations.routers`)."""
from __future__ import annotations

from fastapi import APIRouter

import database
import wot_mastery_service as service
import wot_wargaming
from models import WotAccount

router = APIRouter(prefix="/wot/mastery", tags=["wot"])


@router.get("")
def wot_mastery_overview(account: int = 0):
    db = database.SessionLocal()
    try:
        return service.overview(db, service.account_ref(db, account))
    finally:
        db.close()


@router.post("/refresh")
def wot_mastery_refresh(account: int = 0):
    db = database.SessionLocal()
    try:
        ref = service.account_ref(db, account)
        acc = db.get(WotAccount, ref) if ref else None
        out = service.sync(db, wot_wargaming.client(), account=acc, force=True, user_context="manual")
        db.commit()
        return {**out, "message": service.ERROR_TEXT.get(out["result"]), "mastery": service.overview(db, ref)}
    except Exception:
        db.rollback()
        raise
    finally:
        db.close()
