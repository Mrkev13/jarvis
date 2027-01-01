"""Doménová logika knihovny her (MRK-254) – jediná cesta zápisu pro REST.

- Hra: název, platforma, stav (chci hrát / hraju / dohráno / odloženo), začátek a konec (pražský den), vlastní
  hodnocení 1–10, poznámka a volitelné spojení s aplikací PC agenta (`app_id`). Nic se nemaže – archivace.
- Dohrání (přechod do „dohráno") je fakt `games.game.finished` (Aktivita je jeho projekce). Ostatní zápisy jdou do
  Aktivity přímo. Přechod do „hraju" / „dohráno" doplní chybějící den začátku / konce (dnes, Praha).
- Čas hraní se neukládá: počítá ho `game_time_bridge.playtime` z intervalů modulu Počítač (MRK-164) – jen když je modul zapnutý.
- Stale check: úprava a archivace může poslat `expected_updated_at`; když se hra mezitím změnila → 409.

Commit dělá volající (router). Žádné AI, žádné scrapování ani povinná API.
"""
from __future__ import annotations

import re
from dataclasses import dataclass
from datetime import date, datetime

from sqlalchemy.orm import Session

from activity_service import log_activity
from domain_events import ActivityProjection, append_domain_event
from modules.games.models import Game
from game_time_bridge import playtime
from statuses import GAME_FINISHED, GAME_PLAYING, GAME_STATUSES, GAME_WISHLIST
from text_utils import fold_text
from time_utils import today_local, utc_now

AREA = "games"
ENTITY = "game"
EVENTS = ("games.game.finished",)
MAX_NAME = 200
MAX_PLATFORM = 40
MAX_NOTE = 2000
APP_ID_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,39}$")  # stejný tvar jako id aplikací PC agenta
STATUS_LABELS = {"wishlist": "chci hrát", "playing": "hraju", "finished": "dohráno", "shelved": "odloženo"}
VIEWS = ("active", "archived")
SORTS = ("recent", "name", "rating", "playtime")
FIELDS = ("name", "platform", "status", "started_on", "finished_on", "rating", "note", "app_id")


class GameError(Exception):
    """Neplatný požadavek (`status` = HTTP kód, `message` česky)."""

    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status
        self.message = message


# ---------- čisté pomocníky ----------


def stamp(row) -> str:
    return (row.updated_at or row.created_at).isoformat()


def minutes_label(minutes: int | None) -> str | None:
    if not minutes:
        return None
    h, m = divmod(int(minutes), 60)
    if not h:
        return f"{m} min"
    return f"{h} h" if not m else f"{h} h {m} min"


def game_dict(g: Game, time: dict | None = None, *, time_available: bool = True) -> dict:
    """`time` = výsledek `playtime` pro app_id hry (None = bez spojení nebo bez záznamu)."""
    linked = bool(g.app_id) and time_available
    t = time if linked else None
    return {
        "id": g.id, "name": g.name, "platform": g.platform, "status": g.status,
        "status_label": STATUS_LABELS[g.status],
        "started_on": g.started_on.isoformat() if g.started_on else None,
        "finished_on": g.finished_on.isoformat() if g.finished_on else None,
        "rating": g.rating, "note": g.note, "app_id": g.app_id, "archived": g.archived_at is not None,
        "playtime": None if not linked else {
            "total_minutes": (t or {}).get("total_minutes", 0), "recent_minutes": (t or {}).get("recent_minutes", 0),
            "total_label": minutes_label((t or {}).get("total_minutes")),
            "recent_label": minutes_label((t or {}).get("recent_minutes")),
            "last_played_at": t["last_played_at"].isoformat() if t and t.get("last_played_at") else None,
        },
        "version": stamp(g),
    }


def sort_games(games: list[dict], sort: str) -> list[dict]:
    """Řazení seznamu (čistá funkce nad `game_dict`). `recent` = rozehrané nahoře, pak podle poslední změny."""
    if sort == "name":
        return sorted(games, key=lambda d: (fold_text(d["name"]), d["id"]))
    if sort == "rating":
        return sorted(games, key=lambda d: (-(d["rating"] or 0), fold_text(d["name"])))
    if sort == "playtime":
        return sorted(games, key=lambda d: (-((d["playtime"] or {}).get("total_minutes") or 0), fold_text(d["name"])))
    newest = sorted(games, key=lambda d: (d["version"], d["id"]), reverse=True)
    return sorted(newest, key=lambda d: d["status"] != GAME_PLAYING)  # stabilní: pořadí uvnitř skupin zůstává


# ---------- validace ----------


def _text(value, limit: int, label: str, *, required: bool = False, multiline: bool = False) -> str | None:
    text = str(value or "").strip() if multiline else " ".join(str(value or "").split())
    if not text:
        if required:
            raise GameError(422, f"{label} je povinný.")
        return None
    if len(text) > limit:
        raise GameError(422, f"{label} může mít nejvýš {limit} znaků.")
    return text


def _day(value, label: str) -> date | None:
    if value in (None, ""):
        return None
    if isinstance(value, date):
        return value
    try:
        return date.fromisoformat(str(value))
    except ValueError:
        raise GameError(422, f"{label}: datum musí být ve tvaru RRRR-MM-DD.") from None


def _rating(value) -> int | None:
    if value in (None, ""):
        return None
    try:
        n = int(value)
    except (TypeError, ValueError):
        raise GameError(422, "Hodnocení musí být celé číslo 1–10.") from None
    if not 1 <= n <= 10:
        raise GameError(422, "Hodnocení musí být celé číslo 1–10.")
    return n


def _app_id(value) -> str | None:
    app = str(value or "").strip().lower()
    if not app:
        return None
    if not APP_ID_RE.match(app):
        raise GameError(422, "Neplatná aplikace z PC.")
    return app


@dataclass(frozen=True)
class GameValues:
    name: str
    platform: str | None
    status: str
    started_on: date | None
    finished_on: date | None
    rating: int | None
    note: str | None
    app_id: str | None


def clean_game(*, name, platform=None, status=None, started_on=None, finished_on=None, rating=None, note=None,
               app_id=None) -> GameValues:
    status = status or GAME_WISHLIST
    if status not in GAME_STATUSES:
        raise GameError(422, "Neznámý stav hry.")
    start, end = _day(started_on, "Začátek"), _day(finished_on, "Dohráno")
    if start and end and end < start:
        raise GameError(422, "Den dohrání nemůže být před začátkem.")
    return GameValues(
        name=_text(name, MAX_NAME, "Název", required=True), platform=_text(platform, MAX_PLATFORM, "Platforma"),
        status=status, started_on=start, finished_on=end, rating=_rating(rating),
        note=_text(note, MAX_NOTE, "Poznámka", multiline=True), app_id=_app_id(app_id),
    )


def _check_version(g: Game, expected: str | None) -> None:
    if expected and expected != stamp(g):
        raise GameError(409, "Hra se mezitím změnila – načti ji znovu.")


def _values(g: Game) -> dict:
    return {k: (v.isoformat() if isinstance(v, date) else v) for k in FIELDS for v in [getattr(g, k)]}


# ---------- čtení ----------


def get_game(db: Session, game_id: int) -> Game:
    g = db.get(Game, game_id)
    if g is None:
        raise GameError(404, "Hra neexistuje.")
    return g


def matches(g: Game, *, status: str | None, platform: str | None, q: str | None) -> bool:
    if status and g.status != status:
        return False
    if platform and fold_text(g.platform or "") != fold_text(platform):
        return False
    if q:
        hay = fold_text(" ".join(filter(None, (g.name, g.platform, g.note))))
        if not all(w in hay for w in fold_text(q).split()):
            return False
    return True


def list_games(db: Session, now: datetime, *, view: str = "active", status: str | None = None,
               platform: str | None = None, q: str | None = None, sort: str = "recent",
               time_available: bool = True) -> dict:
    if view not in VIEWS:
        raise GameError(422, "Neznámý pohled.")
    if status and status not in GAME_STATUSES:
        raise GameError(422, "Neznámý stav hry.")
    if sort not in SORTS:
        raise GameError(422, "Neznámé řazení.")
    rows = db.query(Game).order_by(Game.id).all()
    in_view = [g for g in rows if (g.archived_at is not None) == (view == "archived")]
    picked = [g for g in in_view if matches(g, status=status, platform=platform, q=q)]
    times = playtime(db, [g.app_id for g in picked], now) if time_available else {}
    games = sort_games([game_dict(g, times.get(g.app_id), time_available=time_available) for g in picked], sort)
    platforms: dict[str, str] = {}
    for g in rows:
        if g.platform:
            platforms.setdefault(fold_text(g.platform), g.platform)
    counts = {"active": sum(1 for g in rows if g.archived_at is None),
              "archived": sum(1 for g in rows if g.archived_at is not None)}
    counts.update({s: sum(1 for g in in_view if g.status == s) for s in GAME_STATUSES})
    return {"view": view, "games": games, "counts": counts, "platforms": sorted(platforms.values(), key=fold_text),
            "statuses": [{"key": k, "label": v} for k, v in STATUS_LABELS.items()],
            "time_available": time_available}


def game_detail(db: Session, game_id: int, now: datetime, *, time_available: bool = True) -> dict:
    g = get_game(db, game_id)
    times = playtime(db, [g.app_id], now) if time_available else {}
    return game_dict(g, times.get(g.app_id), time_available=time_available)


# ---------- zápis ----------


def _autofill_days(g: Game) -> None:
    if g.status == GAME_PLAYING and g.started_on is None:
        g.started_on = today_local()
    if g.status == GAME_FINISHED and g.finished_on is None:
        g.finished_on = today_local()


def _finished(db: Session, g: Game, previous: str | None, user_context) -> None:
    append_domain_event(
        db, event_type="games.game.finished", aggregate_type=ENTITY, aggregate_id=g.id,
        payload={"game_id": g.id, "previous_status": previous, "finished_on": g.finished_on.isoformat(),
                 "rating": g.rating},
        activity=ActivityProjection(AREA, "complete", f"Dohráno: {g.name}", entity_type=ENTITY, entity_id=g.id,
                                    user_context=user_context),
    )


def create_game(db: Session, values: GameValues, *, user_context: str | None = "manual") -> Game:
    g = Game(**values.__dict__)
    _autofill_days(g)
    db.add(g)
    db.flush()
    log_activity(db, AREA, "create", f"Nová hra: {g.name}", entity_type=ENTITY, entity_id=g.id,
                 user_context=user_context)
    if g.status == GAME_FINISHED:
        _finished(db, g, None, user_context)
    return g


def update_game(db: Session, game_id: int, values: GameValues, *, expected_updated_at: str | None = None,
                user_context: str | None = "manual") -> Game:
    g = get_game(db, game_id)
    _check_version(g, expected_updated_at)
    old = _values(g)
    for k, v in values.__dict__.items():
        setattr(g, k, v)
    _autofill_days(g)
    new = _values(g)
    delta = {k: {"old": old[k], "new": new[k]} for k in new if old[k] != new[k]}
    if delta:
        g.updated_at = utc_now()
        log_activity(db, AREA, "update", f"Upravena hra: {g.name}", entity_type=ENTITY, entity_id=g.id,
                     delta=delta, user_context=user_context,
                     dedupe_key=f"games:{g.id}:update:{g.updated_at.isoformat()}")
    if g.status == GAME_FINISHED and old["status"] != GAME_FINISHED:
        _finished(db, g, old["status"], user_context)
    return g


def set_archived(db: Session, game_id: int, archived: bool, *, expected_updated_at: str | None = None) -> Game:
    g = get_game(db, game_id)
    _check_version(g, expected_updated_at)
    if (g.archived_at is not None) == archived:
        raise GameError(409, "Hra už je v archivu." if archived else "Hra není v archivu.")
    now = utc_now()
    g.archived_at = now if archived else None
    g.updated_at = now
    log_activity(db, AREA, "archive" if archived else "restore",
                 f"{'Archivována' if archived else 'Obnovena'} hra: {g.name}", entity_type=ENTITY, entity_id=g.id,
                 dedupe_key=f"games:{g.id}:{'archive' if archived else 'restore'}:{now.isoformat()}")
    return g
