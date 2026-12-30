"""REST Life Admin (MRK-34) – `/life-admin/*`. Auth a brána vypnutého modulu (404) platí automaticky: router se
připojuje přes `ModuleIntegrations.routers` a dědí globální dependencies aplikace."""
from __future__ import annotations

import datetime as dt

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

import database
from modules.life_admin import service
from time_utils import today_local

router = APIRouter(prefix="/life-admin", tags=["life_admin"])


class SubscriptionWrite(BaseModel):
    name: str
    amount_minor: int
    next_charge: dt.date
    currency: str = "CZK"
    interval: str = "monthly"
    category: str | None = None
    cancel_by: dt.date | None = None
    note: str | None = None


class DocumentWrite(BaseModel):
    name: str
    expires_on: dt.date
    kind: str = "other"
    remind_days: int | None = None
    note: str | None = None


class ChargedWrite(BaseModel):
    expected_next: dt.date | None = None


def _ctx(source: str | None) -> str:
    return "today" if source == "today" else "manual"


def _run(fn):
    db = database.SessionLocal()
    try:
        result = fn(db)
        db.commit()
        return result
    except service.LifeAdminError as err:
        db.rollback()
        raise HTTPException(status_code=err.status, detail=err.message)
    finally:
        db.close()


@router.get("")
def life_admin_overview():
    return _run(lambda db: service.overview(db))


@router.post("/subscriptions")
def subscription_create(body: SubscriptionWrite):
    return _run(lambda db: {"ok": True, "id": service.save_subscription(db, None, **body.model_dump(),
                                                                         user_context="manual").id})


@router.put("/subscriptions/{sub_id}")
def subscription_update(sub_id: int, body: SubscriptionWrite):
    return _run(lambda db: {"ok": True, "id": service.save_subscription(db, sub_id, **body.model_dump(),
                                                                         user_context="manual").id})


@router.post("/subscriptions/{sub_id}/charged")
def subscription_charged(sub_id: int, body: ChargedWrite | None = None, source: str | None = None,
                         expected_next: dt.date | None = None):
    """`expected_next` z těla (stránka) nebo z query (akce z Dnes – manifest dosadí datum položky)."""
    expected = (body.expected_next if body else None) or expected_next

    def go(db):
        s = service.mark_charged(db, sub_id, expected_next=expected, user_context=_ctx(source))
        return {"ok": True, "subscription": service.subscription_dict(s, today_local())}
    return _run(go)


@router.post("/subscriptions/{sub_id}/archive")
def subscription_archive(sub_id: int):
    return _run(lambda db: {"ok": True, "active": service.set_subscription_active(db, sub_id, False, user_context="manual").active})


@router.post("/subscriptions/{sub_id}/restore")
def subscription_restore(sub_id: int):
    return _run(lambda db: {"ok": True, "active": service.set_subscription_active(db, sub_id, True, user_context="manual").active})


@router.post("/documents")
def document_create(body: DocumentWrite):
    return _run(lambda db: {"ok": True, "id": service.save_document(db, None, **body.model_dump(),
                                                                     user_context="manual").id})


@router.put("/documents/{doc_id}")
def document_update(doc_id: int, body: DocumentWrite):
    return _run(lambda db: {"ok": True, "id": service.save_document(db, doc_id, **body.model_dump(),
                                                                     user_context="manual").id})


@router.post("/documents/{doc_id}/archive")
def document_archive(doc_id: int):
    return _run(lambda db: {"ok": True, "active": service.set_document_active(db, doc_id, False, user_context="manual").active})


@router.post("/documents/{doc_id}/restore")
def document_restore(doc_id: int):
    return _run(lambda db: {"ok": True, "active": service.set_document_active(db, doc_id, True, user_context="manual").active})
