"""Ranní rituál – `GET /morning-ritual` (kandidáti + vyhodnocené priority), `PUT /morning-ritual/priorities`."""
from __future__ import annotations

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

import database

router = APIRouter(prefix="/morning-ritual", tags=["morning-ritual"])


class PrioritiesBody(BaseModel):
    refs: list[str]


@router.get("")
def get_morning_ritual():
    import morning_ritual as mr

    db = database.SessionLocal()
    try:
        from module_registry import current_access
        return mr.payload(db, access=current_access())
    finally:
        db.close()


@router.put("/priorities")
def put_priorities(body: PrioritiesBody):
    import morning_ritual as mr
    import today_service
    from module_registry import current_access

    db = database.SessionLocal()
    try:
        access = current_access()
        today = today_service.build_today(db, access=access)
        try:
            mr.save_selection(db, body.refs, today, access=access)
        except mr.RitualError as exc:
            raise HTTPException(status_code=422, detail={"category": "invalid_priorities", "message": str(exc)}) from None
        db.commit()
        return mr.payload(db, access=access)
    finally:
        db.close()
