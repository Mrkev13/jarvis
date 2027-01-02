"""REST knihovny her (MRK-254) – `/games/*`. Auth a brána vypnutého modulu (404) platí automaticky (router se
připojuje přes `ModuleIntegrations.routers`). Čas z PC jen když je zapnutý modul Počítač."""
from __future__ import annotations

import datetime as dt

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

import database
import game_time_bridge
from modules.games import service
from time_utils import utc_now

router = APIRouter(prefix="/games", tags=["games"])


class GameWrite(BaseModel):
    name: str
    platform: str | None = None
    status: str | None = None
    started_on: dt.date | None = None
    finished_on: dt.date | None = None
    rating: int | None = None
    note: str | None = None
    app_id: str | None = None
    expected_updated_at: str | None = None  # jen při úpravě: stale check


class VersionBody(BaseModel):
    expected_updated_at: str | None = None


def _time_available() -> bool:
    return game_time_bridge.time_available()


def _run(fn):
    db = database.SessionLocal()
    try:
        result = fn(db)
        db.commit()
        return result
    except service.GameError as err:
        db.rollback()
        raise HTTPException(status_code=err.status, detail=err.message)
    finally:
        db.close()


def _values(body: GameWrite) -> service.GameValues:
    return service.clean_game(name=body.name, platform=body.platform, status=body.status, started_on=body.started_on,
                              finished_on=body.finished_on, rating=body.rating, note=body.note, app_id=body.app_id)


def _detail(db, game_id: int) -> dict:
    db.flush()
    return {"ok": True, "game": service.game_detail(db, game_id, utc_now(), time_available=_time_available())}


@router.get("")
def games_list(view: str = "active", status: str | None = None, platform: str | None = None, q: str | None = None,
               sort: str = "recent"):
    """Knihovna her s filtrem (stav, platforma, text), řazením a časem z PC (je-li modul Počítač zapnutý)."""
    available = _time_available()
    return _run(lambda db: service.list_games(db, utc_now(), view=view, status=status or None,
                                              platform=platform or None, q=q or None, sort=sort,
                                              time_available=available))


@router.get("/apps")
def games_apps():
    """Aplikace PC agenta, se kterými jde hru spojit (bez launcherů). Prázdné, když je modul Počítač vypnutý."""
    if not _time_available():
        return {"apps": [], "time_available": False}
    return _run(lambda db: {"apps": game_time_bridge.known_apps(db), "time_available": True})


@router.post("")
def games_create(body: GameWrite):
    return _run(lambda db: _detail(db, service.create_game(db, _values(body)).id))


@router.get("/{game_id}")
def games_get(game_id: int):
    return _run(lambda db: {"game": service.game_detail(db, game_id, utc_now(), time_available=_time_available())})


@router.put("/{game_id}")
def games_update(game_id: int, body: GameWrite):
    return _run(lambda db: _detail(db, service.update_game(db, game_id, _values(body),
                                                           expected_updated_at=body.expected_updated_at).id))


@router.post("/{game_id}/archive")
def games_archive(game_id: int, body: VersionBody | None = None):
    version = body.expected_updated_at if body else None
    return _run(lambda db: _detail(db, service.set_archived(db, game_id, True, expected_updated_at=version).id))


@router.post("/{game_id}/restore")
def games_restore(game_id: int, body: VersionBody | None = None):
    version = body.expected_updated_at if body else None
    return _run(lambda db: _detail(db, service.set_archived(db, game_id, False, expected_updated_at=version).id))
