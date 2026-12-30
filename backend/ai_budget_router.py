"""MRK-258: REST pro Nastavení → Limity AI (`GET/PUT /ai/budget`). Logika a pravidla v `llm_guard`."""
from __future__ import annotations

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

import database
import llm_guard

router = APIRouter(prefix="/ai/budget", tags=["ai"])


class BudgetBody(BaseModel):
    daily_calls: int
    daily_tokens: int
    monthly_calls: int
    monthly_tokens: int
    allowed_models: list[str]


@router.get("")
def get_budget():
    db = database.SessionLocal()
    try:
        return llm_guard.status(db)
    finally:
        db.close()


@router.put("")
def put_budget(body: BudgetBody):
    db = database.SessionLocal()
    try:
        try:
            out = llm_guard.save_settings(db, body.model_dump())
        except ValueError as exc:
            field = str(exc)
            label = llm_guard.LIMIT_LABELS.get(field)
            msg = (f"Neplatný {label} (celé číslo 0–{llm_guard.MAX_LIMITS[field]:,})".replace(",", " ")
                   if label else f"Neplatný seznam modelů (max. {llm_guard.MAX_MODELS}, bez mezer).")
            raise HTTPException(status_code=422, detail=msg) from None
        db.commit()
        return out
    except Exception:
        db.rollback()
        raise
    finally:
        db.close()
