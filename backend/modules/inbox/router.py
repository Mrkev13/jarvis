"""REST Inboxu (MRK-235) – `/inbox/*`. Auth a brána vypnutého modulu (404) platí automaticky: router se připojuje
přes `ModuleIntegrations.routers`. Převod na záznam jiného modulu jde přes kořenový most `inbox_conversions`."""
from __future__ import annotations

import datetime as dt

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

import database
import inbox_conversions
from modules.inbox import service

router = APIRouter(prefix="/inbox", tags=["inbox"])


class CaptureBody(BaseModel):
    text: str
    source: str = "manual"
    client_key: str | None = None


class ConvertBody(BaseModel):
    target: str  # personal_task | reminder
    title: str | None = None
    due_on: dt.date | None = None
    priority: str | None = None
    due_local: str | None = None  # připomínka: „RRRR-MM-DDTHH:MM" (Praha)
    expected_updated_at: str | None = None


class VersionBody(BaseModel):
    expected_updated_at: str | None = None


def _run(fn):
    db = database.SessionLocal()
    try:
        result = fn(db)
        db.commit()
        return result
    except service.InboxError as err:
        db.rollback()
        raise HTTPException(status_code=err.status, detail=err.message)
    finally:
        db.close()


def _ctx(source: str) -> str:
    return "quick_add" if source == "quick_add" else "manual"


@router.get("")
def inbox_list(view: str = "new"):
    return _run(lambda db: inbox_conversions.listing(db, view))


@router.get("/{item_id}")
def inbox_get(item_id: int):
    """Jedna položka (cílový odkaz z hledání / Změn → stránka otevře pohled, ve kterém položka je)."""
    return _run(lambda db: {"item": service.item_dict(service.get_item(db, item_id))})


@router.post("")
def inbox_capture(body: CaptureBody):
    def go(db):
        item, created = service.capture(db, body.text, source=body.source, client_key=body.client_key,
                                        user_context=_ctx(body.source))
        return {"ok": True, "created": created, "item": service.item_dict(item)}
    return _run(go)


@router.post("/{item_id}/convert")
def inbox_convert(item_id: int, body: ConvertBody):
    def go(db):
        item, record = inbox_conversions.convert(
            db, item_id, body.target, expected_updated_at=body.expected_updated_at, title=body.title,
            due_on=body.due_on, priority=body.priority, due_local=body.due_local)
        return {"ok": True, "item": service.item_dict(item, inbox_conversions.results(db, [item]).get(item.id)),
                "result": {"type": body.target, "id": record.id}}
    return _run(go)


@router.post("/{item_id}/done")
def inbox_done(item_id: int, body: VersionBody | None = None):
    expected = body.expected_updated_at if body else None
    return _run(lambda db: {"ok": True, "item": service.item_dict(
        service.mark_done(db, item_id, expected_updated_at=expected))})


@router.post("/{item_id}/archive")
def inbox_archive(item_id: int, body: VersionBody | None = None):
    expected = body.expected_updated_at if body else None
    return _run(lambda db: {"ok": True, "item": service.item_dict(
        service.set_archived(db, item_id, True, expected_updated_at=expected))})


@router.post("/{item_id}/restore")
def inbox_restore(item_id: int, body: VersionBody | None = None):
    expected = body.expected_updated_at if body else None
    return _run(lambda db: {"ok": True, "item": service.item_dict(
        service.set_archived(db, item_id, False, expected_updated_at=expected))})
