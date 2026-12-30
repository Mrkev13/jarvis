"""MRK-250: Nastavení → Bezpečnost – přehled přihlášených relací a jejich odhlášení.

Navazuje na existující PIN přihlášení (`auth_service`, tabulka `auth_sessions`) – žádný druhý systém identit.
Spárované PC agenty (tokeny zařízení) spravuje modul Počítač (`modules/computer`, `POST /devices/{id}/revoke`);
UI je jen zobrazí vedle relací.

- Výpis: jen platné relace (neodvolané, neprošlé), nejnovější aktivita první, označená aktuální relace. Hash tokenu
  ani token se nikdy nevrací; popis zařízení se deterministicky odvodí z User-Agentu.
- Odhlášení relace: CAS (`revoked = false`), audit `log_activity` ve stejné transakci (bez tokenu, hashe a IP).
  **Aktuální relaci** nejde zneplatnit bez `confirm_current: true` (409) – omylem se neodhlásíš.
- „Odhlásit ostatní“: všechny platné relace kromě aktuální, jeden záznam v Aktivitě.
"""
from __future__ import annotations

import re
from datetime import datetime

from fastapi import APIRouter, HTTPException, Request, Response
from pydantic import BaseModel

import auth_service
from activity_service import log_activity
from models import AuthSession
from time_utils import utc_now

router = APIRouter(prefix="/auth/sessions", tags=["auth"])

MAX_LISTED = 50

_BROWSERS = (("Edg/", "Edge"), ("OPR/", "Opera"), ("Firefox/", "Firefox"), ("Chrome/", "Chrome"),
             ("CriOS/", "Chrome"), ("Safari/", "Safari"))
_SYSTEMS = (("iPhone", "iPhone"), ("iPad", "iPad"), ("Android", "Android"), ("Windows", "Windows"),
            ("Mac OS X", "macOS"), ("Linux", "Linux"))


class RevokeBody(BaseModel):
    confirm_current: bool = False


def device_label(user_agent: str | None) -> str:
    """„Chrome · Windows“ z User-Agentu (deterministicky, bez externí knihovny); neznámé → „Neznámé zařízení“."""
    ua = user_agent or ""
    if re.search(r"python-requests|curl/|httpx|testclient", ua, re.I):
        return "Skript / testovací klient"
    browser = next((name for key, name in _BROWSERS if key in ua), None)
    system = next((name for key, name in _SYSTEMS if key in ua), None)
    parts = [p for p in (browser, system) if p]
    return " · ".join(parts) if parts else "Neznámé zařízení"


def _iso(value: datetime | None) -> str | None:
    return value.isoformat() + "Z" if value else None


def _current_id(request: Request) -> int | None:
    info = auth_service.validate_session_token(request.cookies.get(auth_service.AUTH_COOKIE_NAME))
    return (info or {}).get("session_id") if (info or {}).get("is_authenticated") else None


def _active(db, now: datetime):
    return db.query(AuthSession).filter(AuthSession.revoked.is_(False), AuthSession.expires_at > now)


def session_dict(s: AuthSession, current_id: int | None) -> dict:
    return {"id": s.id, "device": device_label(s.user_agent), "ip_address": s.ip_address,
            "created_at": _iso(s.created_at), "last_seen_at": _iso(s.last_seen_at), "expires_at": _iso(s.expires_at),
            "current": s.id == current_id}


def list_sessions(db, current_id: int | None, now: datetime | None = None) -> list[dict]:
    now = now or utc_now()
    rows = (_active(db, now).order_by(AuthSession.last_seen_at.desc().nullslast(), AuthSession.id.desc())
            .limit(MAX_LISTED).all())
    return [session_dict(s, current_id) for s in rows]


def revoke_session(db, session_id: int, current_id: int | None, *, confirm_current: bool,
                   now: datetime | None = None) -> AuthSession:
    """Odhlásí jednu relaci (commit dělá volající). Aktuální jen s potvrzením → jinak HTTP 409."""
    now = now or utc_now()
    if session_id == current_id and not confirm_current:
        raise HTTPException(status_code=409, detail={
            "error": "confirm_current", "message": "Tohle je relace, ve které jsi právě přihlášený – potvrď odhlášení."})
    sess = db.get(AuthSession, session_id)
    updated = 0
    if sess is not None and sess.expires_at and sess.expires_at > now:
        updated = (db.query(AuthSession).filter(AuthSession.id == session_id, AuthSession.revoked.is_(False))
                   .update({AuthSession.revoked: True, AuthSession.expires_at: now}, synchronize_session=False))
    if updated != 1:
        raise HTTPException(status_code=404, detail={"error": "not_found",
                                                     "message": "Relace neexistuje nebo už je odhlášená."})
    db.refresh(sess)
    current = session_id == current_id
    log_activity(db, "system", "update",
                 f"Odhlášena {'aktuální ' if current else ''}relace: {device_label(sess.user_agent)}",
                 entity_type="AuthSession", entity_id=sess.id, user_context="manual",
                 delta={"revoked": {"old": False, "new": True}})
    return sess


def revoke_others(db, current_id: int | None, now: datetime | None = None) -> int:
    """Odhlásí všechny platné relace kromě aktuální (commit dělá volající). → počet."""
    now = now or utc_now()
    q = _active(db, now)
    if current_id is not None:
        q = q.filter(AuthSession.id != current_id)
    count = q.update({AuthSession.revoked: True, AuthSession.expires_at: now}, synchronize_session=False)
    if count:
        log_activity(db, "system", "update", f"Odhlášeny ostatní relace ({count})", entity_type="AuthSession",
                     user_context="manual", delta={"revoked_sessions": count})
    return count


def _clear_cookie(response: Response) -> None:
    params = auth_service.cookie_params()
    response.delete_cookie(key=auth_service.AUTH_COOKIE_NAME, path="/", secure=params.get("secure"),
                           httponly=params.get("httponly"), samesite=params.get("samesite"))


def _run(fn):
    db = auth_service.SessionLocal()
    try:
        out = fn(db)
        db.commit()
        return out
    except Exception:
        db.rollback()
        raise
    finally:
        db.close()


@router.get("")
def get_sessions(request: Request):
    if not auth_service.auth_enabled():
        return {"auth_disabled": True, "sessions": []}
    current_id = _current_id(request)
    return _run(lambda db: {"auth_disabled": False, "sessions": list_sessions(db, current_id)})


@router.post("/{session_id}/revoke")
def post_revoke(session_id: int, body: RevokeBody, request: Request, response: Response):
    if not auth_service.auth_enabled():
        raise HTTPException(status_code=409, detail={"error": "auth_disabled", "message": "Přihlašování je vypnuté."})
    current_id = _current_id(request)
    _run(lambda db: revoke_session(db, session_id, current_id, confirm_current=body.confirm_current))
    current = session_id == current_id
    if current:
        _clear_cookie(response)
    return {"ok": True, "revoked": session_id, "current": current}


@router.post("/revoke-others")
def post_revoke_others(request: Request):
    if not auth_service.auth_enabled():
        raise HTTPException(status_code=409, detail={"error": "auth_disabled", "message": "Přihlašování je vypnuté."})
    current_id = _current_id(request)
    return {"ok": True, "revoked": _run(lambda db: revoke_others(db, current_id))}
