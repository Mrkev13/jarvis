"""MRK-170 Proactive Engine – REST: přehled hlídacích pravidel, jejich zapnutí / push / parametry a odložení
upozornění. Auth platí globálně (main.py). Odpovědi obsahují jen popis pravidel a počty, ne data modulů."""
from __future__ import annotations

from fastapi import APIRouter, Body, HTTPException

import database
import proactive_engine as engine

router = APIRouter(tags=["watch"])


def _error(exc: engine.WatchError) -> HTTPException:
    return HTTPException(status_code=exc.status, detail={"code": exc.code, "message": exc.message})


@router.get("/watch/rules")
def watch_rules_list():
    db = database.SessionLocal()
    try:
        return {"rules": engine.rules_overview(db)}
    finally:
        db.close()


@router.patch("/watch/rules/{rule_id}")
def watch_rule_update(rule_id: str, body: dict = Body(default_factory=dict)):
    db = database.SessionLocal()
    try:
        engine.update_rule(db, rule_id, enabled=body.get("enabled"), push=body.get("push"),
                           params=body.get("params"))
        db.commit()
        return {"rules": engine.rules_overview(db)}
    except engine.WatchError as exc:
        db.rollback()
        raise _error(exc) from None
    except Exception:
        db.rollback()
        raise
    finally:
        db.close()


@router.post("/notifications/{notification_id}/snooze")
def notification_snooze(notification_id: int, body: dict = Body(default_factory=dict)):
    db = database.SessionLocal()
    try:
        n = engine.snooze(db, notification_id, body.get("hours", 24))
        db.commit()
        return {"status": "ok", "id": n.id, "snoozed_until": n.snoozed_until.isoformat()}
    except engine.WatchError as exc:
        db.rollback()
        raise _error(exc) from None
    except Exception:
        db.rollback()
        raise
    finally:
        db.close()
