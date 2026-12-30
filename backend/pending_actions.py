"""Stavový automat čekajících akcí (PendingAction) – MRK-222, vyčleněno z `ai.py`.

pending → executing (atomický claim, commit hned) → executed / failed; pending → rejected / expired.
Doménový kód hází vlastní výjimky (`PendingActionError`); na HTTP je převádí až aplikace
(`error_handlers.install`) – odpověď je stejná jako dřív (`{"detail": "…"}` + 404 / 409).
"""
from __future__ import annotations

import json
import zlib

from sqlalchemy import update as sql_update

from models import PendingAction
from time_utils import utc_now


class PendingActionError(Exception):
    status_code = 400
    detail = "Pending action error"

    def __init__(self, detail: str | None = None):
        super().__init__(detail or self.detail)
        if detail:
            self.detail = detail


class PendingNotFound(PendingActionError):
    status_code = 404
    detail = "Pending action not found"


class PendingAlreadyProcessed(PendingActionError):
    status_code = 409
    detail = "Pending already processed"


def _pid(pending_id) -> int | None:
    try:
        return int(pending_id)
    except (ValueError, TypeError):
        return None


def _as_dict(pa: PendingAction) -> dict:
    try:
        args = json.loads(pa.arguments) if pa.arguments else {}
    except Exception:
        args = {}
    return {
        "id": str(pa.id),
        "tool": pa.tool,
        "arguments": args,
        "status": pa.status,
        "created_at": pa.created_at,
        "expires_at": pa.expires_at,
    }


def get_pending_action(db, pending_id: str) -> dict | None:
    pid = _pid(pending_id)
    if pid is None:
        return None
    pa = db.query(PendingAction).filter(PendingAction.id == pid).first()
    return None if pa is None else _as_dict(pa)


def check_pending_expired(db) -> int:
    stmt = (
        sql_update(PendingAction)
        .where(PendingAction.status == "pending")
        .where(PendingAction.expires_at.is_not(None))
        .where(PendingAction.expires_at < utc_now())
        .values(status="expired")
    )
    result = db.execute(stmt)
    affected = int(result.rowcount or 0)
    if affected:
        db.commit()
    return affected


def audit_entity_id(action_id) -> int:
    """Stabilní id pro audit: id PendingAction. (Dřív hash() – v Pythonu se mění s každým startem.)"""
    try:
        return int(action_id)
    except (TypeError, ValueError):
        return zlib.crc32(str(action_id).encode("utf-8")) % (10**8)


def _open_row(db, pending_id) -> PendingAction:
    pid = _pid(pending_id)
    if pid is None:
        raise PendingNotFound()
    pa = db.query(PendingAction).filter(PendingAction.id == pid).first()
    if pa is None:
        raise PendingNotFound()
    if pa.status != "pending":
        raise PendingAlreadyProcessed()
    return pa


def claim_pending_action(db, pending_id: str) -> dict:
    """Atomicky pending → executing. Claim se commitne hned (AGENTS.md §4.2): executor zapisuje ve vlastní
    session; kdyby proces spadl uprostřed, zůstane „executing" a start ho označí jako failed – akce se nedá
    potvrdit podruhé."""
    pa = _open_row(db, pending_id)
    result = db.execute(
        sql_update(PendingAction)
        .where(PendingAction.id == pa.id)
        .where(PendingAction.status == "pending")
        .values(status="executing")
    )
    if result.rowcount != 1:
        db.rollback()
        raise PendingAlreadyProcessed()
    db.commit()
    db.refresh(pa)
    return _as_dict(pa)


def finalize_pending_status(db, pending_id: str, new_status: str) -> None:
    pid = _pid(pending_id)
    if pid is None:
        return
    pa = db.query(PendingAction).filter(PendingAction.id == pid).first()
    if pa:
        pa.status = new_status
        db.commit()


def finalize_executed_with_undo(db, pending_id: str, undo_record: dict) -> None:
    pa = db.query(PendingAction).filter(PendingAction.id == int(pending_id)).first()
    if pa is None:
        return
    try:
        args = json.loads(pa.arguments) if pa.arguments else {}
    except json.JSONDecodeError:
        args = {}
    args["undo"] = undo_record
    pa.arguments = json.dumps(args, ensure_ascii=False, default=str)
    pa.status = "executed"
    db.commit()


def reject_pending(db, pending_id: str) -> None:
    pa = _open_row(db, pending_id)
    pa.status = "rejected"
    db.commit()
