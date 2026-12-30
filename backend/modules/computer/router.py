"""REST modulu Počítač (MRK-155).

- `/devices/*` – pro uživatele (session auth a brána vypnutého modulu platí automaticky, viz main.require_auth).
- `/device/agent/*` – pro agenta na PC. Session cookie tu nestačí: každý požadavek kromě párování musí nést
  `Authorization: Bearer <token zařízení>`. main.require_auth tuhle cestu propouští právě proto, že ji hlídá
  `require_device` níže; token zařízení naopak jinde neplatí (require_auth čte jen session cookie).
"""
from __future__ import annotations

import asyncio
import json
import time
from collections import defaultdict, deque

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.concurrency import run_in_threadpool
from pydantic import BaseModel

import database
import device_chat_bridge
import device_greeting_bridge
import device_mascot_actions
import device_mascot_bridge
import device_work_timer_bridge
import jarvis_personality
import device_replay_bridge
from auth_service import client_ip
from upload_limits import read_body_limited
from modules.computer import app_time, service, vision
from time_utils import utc_now

AGENT_PREFIX = "/device/agent"
router = APIRouter(prefix="/devices", tags=["computer"])
agent_router = APIRouter(prefix=AGENT_PREFIX, tags=["computer-agent"])

PAIR_FAILURES_MAX = 5
PAIR_FAILURE_WINDOW = 600.0
MAX_WAIT_SECONDS = 25
_pair_failures: dict[str, deque] = defaultdict(deque)


def _run(fn):
    db = database.SessionLocal()
    try:
        result = fn(db)
        db.commit()
        return result
    except service.DeviceError as err:
        db.rollback()
        raise HTTPException(status_code=err.status, detail=err.message)
    except Exception:
        db.rollback()
        raise
    finally:
        db.close()


# ---------- uživatel (session) ----------


class RenameBody(BaseModel):
    name: str


class CommandBody(BaseModel):
    kind: str
    payload: dict | None = None


@router.get("")
def devices_list():
    def go(db):
        now = utc_now()
        service.expire_stale(db, now)
        return {"devices": service.list_devices(db, now), "app_time": app_time.summary(db, now)}
    return _run(go)


@router.post("/pairing-code")
def devices_pairing_code():
    return _run(lambda db: service.create_pairing_code(db))


@router.patch("/{device_id}")
def devices_rename(device_id: int, body: RenameBody):
    return _run(lambda db: {"ok": True, "device": service.device_dict(service.rename(db, device_id, body.name), utc_now())})


@router.post("/{device_id}/revoke")
def devices_revoke(device_id: int):
    return _run(lambda db: {"ok": True, "revoked": service.revoke(db, device_id).revoked_at is not None})


@router.get("/{device_id}/commands")
def devices_commands(device_id: int, limit: int = 20):
    def go(db):
        service.expire_stale(db)
        service.get_device(db, device_id, active=False)
        return {"commands": service.list_commands(db, device_id, limit)}
    return _run(go)


@router.post("/{device_id}/commands")
def devices_command_create(device_id: int, body: CommandBody):
    return _run(lambda db: {"ok": True, "command": service.command_dict(
        service.create_command(db, device_id, body.kind, body.payload, user_context="manual"))})


@router.post("/{device_id}/wake")
def devices_wake(device_id: int):
    """MRK-161: zapnout PC přes Wake-on-LAN (tlačítko s potvrzením na stránce Počítač)."""
    return _run(lambda db: {"ok": True, **service.wake_device(db, device_id, user_context="manual")})


class VisionSettingsBody(BaseModel):
    enabled: bool
    daily_limit: int | None = None


def _vision_run(fn):
    try:
        return _run(fn)
    except vision.VisionError as err:
        raise HTTPException(status_code=err.status, detail={"error": err.code, "message": err.message}) from None


@router.get("/vision")
def devices_vision_settings():
    """MRK-207: nastavení „Analýza obrazovky z PC“ (výchozí vypnuto) + dnešní využití limitu."""
    return _vision_run(vision.settings)


@router.put("/vision")
def devices_vision_settings_put(body: VisionSettingsBody):
    return _vision_run(lambda db: vision.save_settings(db, body.enabled, body.daily_limit))


# ---------- agent (token zařízení) ----------


def _bearer(request: Request) -> str | None:
    header = request.headers.get("authorization") or ""
    scheme, _, token = header.partition(" ")
    return token.strip() if scheme.lower() == "bearer" and token.strip() else None


def require_device(request: Request) -> str:
    """Ověří token zařízení (bez něj 401). Vrací token – handler si zařízení načte ve vlastní session."""
    token = _bearer(request)
    db = database.SessionLocal()
    try:
        if service.authenticate(db, token) is None:
            raise HTTPException(status_code=401, detail="Neplatný nebo odvolaný token zařízení.")
    finally:
        db.close()
    return token


def _device(db, token: str):
    device = service.authenticate(db, token)
    if device is None:  # odvoláno mezi ověřením a zápisem
        raise service.DeviceError(401, "Neplatný nebo odvolaný token zařízení.")
    return device


class PairBody(BaseModel):
    code: str
    name: str = ""
    platform: str = "windows"
    agent_version: str | None = None


class HeartbeatBody(BaseModel):
    status: dict | None = None
    apps: list | None = None
    agent_version: str | None = None


class ResultBody(BaseModel):
    ok: bool
    message: str | None = None


def _pair_limited(ip: str, now: float) -> bool:
    q = _pair_failures[ip]
    while q and now - q[0] > PAIR_FAILURE_WINDOW:
        q.popleft()
    return len(q) >= PAIR_FAILURES_MAX


@agent_router.post("/pair")
def agent_pair(body: PairBody, request: Request):
    ip = client_ip(getattr(request.client, "host", None) if request.client else None,
                   request.headers.get("x-forwarded-for"))
    now = time.monotonic()
    if _pair_limited(ip, now):
        raise HTTPException(status_code=429, detail="Příliš mnoho neplatných kódů – zkus to za 10 minut.")

    def go(db):
        device, token = service.pair(db, body.code, body.name, body.platform, body.agent_version)
        return {"device_id": device.id, "name": device.name, "token": token}

    try:
        result = _run(go)
    except HTTPException as err:
        if err.status_code == 401:
            _pair_failures[ip].append(now)
        raise
    _pair_failures.pop(ip, None)
    return result


@agent_router.post("/heartbeat")
def agent_heartbeat(body: HeartbeatBody, token: str = Depends(require_device)):
    def go(db):
        service.heartbeat(db, _device(db, token), body.status, body.apps, body.agent_version)
        return {"ok": True, "server_time": utc_now().isoformat() + "Z"}
    return _run(go)


@agent_router.get("/greeting")
def agent_greeting(token: str = Depends(require_device)):
    """MRK-163: krátký pozdrav pro bublinu postavičky (jednou denně, agent si hlídá datum sám)."""
    def go(db):
        _device(db, token)
        return device_greeting_bridge.greeting(db)
    return _run(go)


@agent_router.get("/events")
def agent_events(token: str = Depends(require_device)):
    """MRK-181: krátké události pro draka (termíny, návyky, M-ko, čas ve hrách, provoz). Bez stavu – agent si
    pamatuje, co už ukázal. Deterministicky, bez AI a bez Financí."""
    def go(db):
        _device(db, token)
        return device_mascot_bridge.events(db)
    return _run(go)


class EventActionBody(BaseModel):
    ref: str
    action: str
    option: str | None = None


@agent_router.post("/events/act")
def agent_event_act(body: EventActionBody, token: str = Depends(require_device)):
    """MRK-203: „Hotovo“ / „Odložit“ z bubliny draka. Zápis přes stávající služby s auditem (zdroj „desktop“)."""
    def go(db):
        _device(db, token)
        try:
            return device_mascot_actions.act(db, body.ref, body.action, body.option)
        except device_mascot_actions.ActionError as err:
            raise service.DeviceError(err.status, err.message) from None
    return _run(go)


class WorkTimerBody(BaseModel):
    action: str
    timer_id: str | None = None
    project: str = ""
    hourly_rate: float = 0.0
    description: str = ""
    hours: float | None = None


def _work_timer(db, token: str, fn):
    """MRK-240: časovač směny z draka – logika v `device_work_timer_bridge` (stejná služba jako Hub)."""
    _device(db, token)
    try:
        return fn()
    except device_mascot_actions.ActionError as err:
        raise service.DeviceError(err.status, err.message) from None


@agent_router.get("/work-timer")
def agent_work_timer(token: str = Depends(require_device)):
    return _run(lambda db: _work_timer(db, token, lambda: device_work_timer_bridge.state(db)))


@agent_router.post("/work-timer")
def agent_work_timer_command(body: WorkTimerBody, token: str = Depends(require_device)):
    return _run(lambda db: _work_timer(db, token, lambda: device_work_timer_bridge.command(
        db, body.action, body.timer_id, project=body.project, hourly_rate=body.hourly_rate,
        description=body.description, hours=body.hours)))


class AgentChatBody(BaseModel):
    conversation_id: int | None = None
    message: str


class AgentActionBody(BaseModel):
    action_id: str


def _chat_call(fn):
    try:
        return fn()
    except device_chat_bridge.ChatBridgeError as err:
        raise HTTPException(status_code=err.status, detail=err.message) from None


@agent_router.get("/chat")
def agent_chat_current(conversation_id: int | None = None, token: str = Depends(require_device)):
    """MRK-204: konverzace pro chat u draka (zadaná, jinak naposledy použitá) – tatáž jako v Hubu."""
    def go(db):
        _device(db, token)
        return _chat_call(lambda: device_chat_bridge.current(db, conversation_id))
    return _run(go)


@agent_router.post("/chat/new")
def agent_chat_new(token: str = Depends(require_device)):
    def go(db):
        _device(db, token)
        return device_chat_bridge.new_conversation(db)
    return _run(go)


@agent_router.post("/chat")
def agent_chat_send(body: AgentChatBody, token: str = Depends(require_device)):
    """MRK-204: zpráva Jarvisovi z draka – stejná cesta jako chat v Hubu (`main.chat`), návrhy změn jen jako karty."""
    _run(lambda db: _device(db, token))
    return _chat_call(lambda: device_chat_bridge.send(body.conversation_id, body.message))


@agent_router.post("/chat/confirm")
def agent_chat_confirm(body: AgentActionBody, token: str = Depends(require_device)):
    """MRK-204: potvrzení návrhu z karty u draka – `execute_confirm_action` (stale check, provedení, audit)."""
    _run(lambda db: _device(db, token))
    return device_chat_bridge.confirm(body.action_id)


@agent_router.post("/chat/reject")
def agent_chat_reject(body: AgentActionBody, token: str = Depends(require_device)):
    def go(db):
        _device(db, token)
        return _chat_call(lambda: device_chat_bridge.reject(db, body.action_id))
    return _run(go)


@agent_router.get("/vision")
def agent_vision_settings(token: str = Depends(require_device)):
    """MRK-207: jestli agent smí nabídnout „Zeptat se na obrazovku“ a s jakými limity (bez zapnutí položku neukáže)."""
    def go(db):
        _device(db, token)
        s = vision.settings(db)
        return {"enabled": s["enabled"] and s["model_configured"], "remaining_today": s["remaining_today"],
                "limits": s["limits"]}
    return _vision_run(go)


@agent_router.post("/vision")
async def agent_vision(request: Request, token: str = Depends(require_device)):
    """MRK-207: jeden snímek obrazovky + otázka → odpověď vision modelu (bez toolů) do konverzace jako text.
    Tělo `{conversation_id?, question, image: base64, guard: {rules_version, redactions}}`; snímek se nikam neukládá
    a tělo se nikde neloguje. 413 velký snímek, 400 vadný vstup / chybí guard, 403 vypnuto, 429 denní limit."""
    body = await read_body_limited(request, vision.MAX_BODY, "Snímek je moc velký (max. 1,5 MB).")
    try:
        data = json.loads(body)
    except ValueError:
        raise HTTPException(status_code=400, detail={"error": "bad_request", "message": "Tělo musí být JSON."}) from None
    del body
    if not isinstance(data, dict):
        raise HTTPException(status_code=400, detail={"error": "bad_request", "message": "Tělo musí být JSON objekt."})
    conversation_id = data.get("conversation_id")
    if conversation_id is not None and (isinstance(conversation_id, bool) or not isinstance(conversation_id, int)):
        raise HTTPException(status_code=400, detail={"error": "bad_request", "message": "Neplatné conversation_id."})

    def go():
        device_name = _run(lambda db: _device(db, token).name) or "PC"
        try:
            return vision.analyze(database.SessionLocal, question=data.get("question"), image=data.get("image"),
                                  guard=data.get("guard"), conversation_id=conversation_id, device_name=device_name)
        except vision.VisionError as err:
            raise HTTPException(status_code=err.status, detail={"error": err.code, "message": err.message}) from None
        finally:
            data.clear()

    return await run_in_threadpool(go)


@agent_router.get("/personality")
def agent_personality(token: str = Depends(require_device)):
    """MRK-184: profil osobnosti Jarvise pro draka (jen styl projevu). Agent si ho drží v cache, když Hub nejde."""
    def go(db):
        _device(db, token)
        return jarvis_personality.profile(db)
    return _run(go)


@agent_router.get("/commands")
async def agent_commands(wait: int = 0, token: str = Depends(require_device)):
    """Long-poll: vrátí čekající příkazy hned, jinak čeká nejvýš `wait` s (0–25) a kontroluje každou sekundu."""
    deadline = time.monotonic() + max(0, min(int(wait), MAX_WAIT_SECONDS))
    while True:
        commands = await run_in_threadpool(_run, lambda db: service.take_commands(db, _device(db, token)))
        if commands or time.monotonic() >= deadline:
            return {"commands": commands}
        await asyncio.sleep(1)


@agent_router.post("/commands/{command_id}/result")
def agent_command_result(command_id: int, body: ResultBody, token: str = Depends(require_device)):
    def go(db):
        cmd = service.complete_command(db, _device(db, token), command_id, body.ok, body.message)
        return {"ok": True, "status": cmd.status}
    return _run(go)


@agent_router.post("/replays")
async def agent_replay_upload(request: Request, filename: str | None = None, token: str = Depends(require_device)):
    """MRK-158: nový .wotreplay z PC jako surové tělo (`filename` jen metadata). Stejné zpracování jako ruční upload
    (validace, duplicita podle SHA-256 → 409 `duplicate`, parser); vypnutý modul WoT → 409 `module_unavailable`."""
    body = await read_body_limited(request, device_replay_bridge.max_bytes(), "Replay je moc velký.")  # MRK-87

    def go():
        db = database.SessionLocal()
        try:
            device = service.authenticate(db, token)
            if device is None:
                raise HTTPException(status_code=401, detail="Neplatný nebo odvolaný token zařízení.")
            try:
                out = device_replay_bridge.upload_from_device(db, body, filename, device.name)
            except device_replay_bridge.ReplayRejected as exc:
                db.rollback()
                detail = {"error": exc.code, "message": exc.message}
                if exc.replay_id is not None:
                    detail["replay_id"] = exc.replay_id
                raise HTTPException(status_code=exc.status, detail=detail) from None
            try:
                db.commit()
            except Exception:
                db.rollback()
                device_replay_bridge.discard(out["stored_filename"])
                existing = device_replay_bridge.find_by_sha(db, out["sha256"])
                if existing is not None:  # souběžný upload stejného souboru
                    raise HTTPException(status_code=409, detail={"error": "duplicate", "message": "Tenhle replay už v knihovně je.",
                                                                 "replay_id": existing}) from None
                raise
            return {"ok": True, "replay_id": out["replay_id"]}
        finally:
            db.close()

    return await run_in_threadpool(go)
