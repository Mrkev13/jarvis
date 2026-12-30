"""MRK-256: REST Denní uzávěrky – `GET /evening-review` (obsah + nastavení), `PUT /evening-review/settings`."""
from __future__ import annotations

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

import database

router = APIRouter(prefix="/evening-review", tags=["evening-review"])


class SettingsBody(BaseModel):
    enabled: bool
    time: str


@router.get("")
def get_evening_review():
    import evening_review as er

    db = database.SessionLocal()
    try:
        return er.payload(db)
    finally:
        db.close()


@router.put("/settings")
def put_settings(body: SettingsBody):
    import evening_review as er

    db = database.SessionLocal()
    try:
        try:
            settings = er.save_settings(db, body.model_dump())
        except ValueError as exc:
            raise HTTPException(status_code=422, detail={"category": "invalid_settings", "message": str(exc)}) from None
        db.commit()
        return {"settings": settings}
    finally:
        db.close()
