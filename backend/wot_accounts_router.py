"""REST dalších WoT účtů – `/wot/accounts`. Auth a brána vypnutého modulu WoT platí automaticky (router se připojuje
přes `ModuleIntegrations.routers`). Odpovědi neobsahují application_id ani Wargaming account_id."""
from __future__ import annotations

from fastapi import APIRouter, Body, HTTPException

import database
import wot_accounts_service as service
import wot_mastery_service
import wot_wargaming

router = APIRouter(prefix="/wot/accounts", tags=["wot"])


@router.get("")
def wot_accounts_list():
    db = database.SessionLocal()
    try:
        return {"accounts": wot_mastery_service.accounts(db)}
    finally:
        db.close()


@router.post("")
def wot_accounts_add(body: dict = Body(default_factory=dict)):
    db = database.SessionLocal()
    try:
        a = service.add(db, str(body.get("nickname") or ""), wot_wargaming.client())
        db.commit()
        return {"id": a.id, "accounts": wot_mastery_service.accounts(db)}
    except service.AccountsError as exc:
        db.rollback()
        raise HTTPException(status_code=exc.status, detail={"code": exc.code, "message": exc.message}) from None
    except Exception:
        db.rollback()
        raise
    finally:
        db.close()


@router.delete("/{account_id}")
def wot_accounts_remove(account_id: int):
    db = database.SessionLocal()
    try:
        service.remove(db, account_id)
        db.commit()
        return {"accounts": wot_mastery_service.accounts(db)}
    except service.AccountsError as exc:
        db.rollback()
        raise HTTPException(status_code=exc.status, detail={"code": exc.code, "message": exc.message}) from None
    except Exception:
        db.rollback()
        raise
    finally:
        db.close()
