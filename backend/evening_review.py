"""MRK-256: Denní uzávěrka – večerní protějšek Denního přehledu (dokončení dne a příprava na zítřek).

Fakta počítá Hub, bez LLM: uzávěrka je jen jiný pohled na data režimu Dnes (`today_service.build_today` – stejné
položky, stejné moduly, stejné gating vypnutých modulů), rozdělené na:
- **hotovo dnes** (stav `done`),
- **zůstává otevřené** – povinnosti dne a věci po termínu (úkoly, připomínky, zkoušky, návyky; události kalendáře
  a upozornění nejsou povinnosti),
- **zítra** – nejbližší termíny dalšího pražského dne,
- **návrhy odložení** – jen nabídka u položek, které jde odložit stávající akcí (připomínka → „Zítra 8:00“).
  Nic se samo nepřepisuje: odložení provede až uživatel kliknutím (stávající endpoint s auditem).

Nastavení (zapnutí, čas) je v `jarvis_settings` pod klíčem `evening_review`; uložení jde do Aktivity ve stejné
transakci. Scheduler po nastaveném čase vytvoří **nejvýš jednu** notifikaci za den (`dedupe_key`), Web Push ji
vezme stávající frontou doručení (typ `evening_review`, `EVENING_REVIEW_PUSH`). Finance tu nejsou (Dnes je nemá).
"""
from __future__ import annotations

import json
import logging
import re
from datetime import date, datetime, time as dtime, timedelta

from activity_service import log_activity
from env_config import env_bool
from models import JarvisSetting, Notification
from time_utils import local_day_bounds_utc, to_local, utc_now

log = logging.getLogger("standa_hub.evening_review")

KEY = "evening_review"
DEFAULT_SETTINGS = {"enabled": True, "time": "21:00"}
NOTIFICATION_TYPE = "evening_review"
ACTION_URL = "/today#uzaverka"
# Povinnosti dne (ne události kalendáře ani upozornění); stav „otevřené“ podle režimu Dnes.
OBLIGATION_TYPES = frozenset({"reminder", "assignment", "exam", "habit", "planner"})
OPEN_STATUSES = frozenset({"open", "due", "upcoming", "overdue"})
MAX_ITEMS = 12
_TIME = re.compile(r"^([01]\d|2[0-3]):([0-5]\d)$")


def feature_enabled() -> bool:
    """Hlavní vypínač z prostředí (vedle nastavení uživatele)."""
    return env_bool("EVENING_REVIEW_ENABLED", True)


# ===== nastavení =====

def validate_settings(raw) -> dict:
    if not isinstance(raw, dict):
        raise ValueError("Nastavení musí být objekt.")
    enabled, time_text = raw.get("enabled"), raw.get("time")
    if not isinstance(enabled, bool):
        raise ValueError("„enabled“ musí být true/false.")
    if not isinstance(time_text, str) or not _TIME.match(time_text):
        raise ValueError("Čas musí být HH:MM (00:00–23:59).")
    return {"enabled": enabled, "time": time_text}


def load_settings(db) -> dict:
    row = db.get(JarvisSetting, KEY)
    if row is None:
        return dict(DEFAULT_SETTINGS)
    try:
        return validate_settings(json.loads(row.value))
    except (ValueError, TypeError):
        log.warning("evening_review: invalid stored settings → defaults")
        return dict(DEFAULT_SETTINGS)


def save_settings(db, raw, *, now: datetime | None = None) -> dict:
    """Uloží nastavení + Aktivita v jedné transakci (commit dělá volající). Nezměněné = žádný zápis."""
    settings = validate_settings(raw)
    now = now or utc_now()
    row = db.get(JarvisSetting, KEY)
    before = load_settings(db)
    if row is not None and before == settings:
        return settings
    value = json.dumps(settings, separators=(",", ":"))
    if row is None:
        db.add(JarvisSetting(key=KEY, value=value, updated_at=now))
    else:
        row.value, row.updated_at = value, now
    state = f"zapnutá v {settings['time']}" if settings["enabled"] else "vypnutá"
    log_activity(db, "system", "update", f"Denní uzávěrka {state}", entity_type="JarvisSetting",
                 user_context="manual", delta={k: {"old": before[k], "new": settings[k]} for k in settings
                                               if before[k] != settings[k]},
                 dedupe_key=f"jarvis-setting:{KEY}:{now.isoformat()}")  # každá skutečná změna vlastní řádek
    return settings


def review_time(settings: dict) -> dtime:
    h, m = settings["time"].split(":")
    return dtime(int(h), int(m))


# ===== obsah =====

def _short(item: dict) -> dict:
    keep = ("id", "type", "title", "subtitle", "area", "date", "time", "status", "href", "source_id", "actions")
    return {k: item.get(k) for k in keep}


def build(db, now: datetime | None = None, *, access=None) -> dict:
    """Deterministický obsah uzávěrky pro DNEŠNÍ pražský den (bez LLM, bez zápisu)."""
    from today_service import build_today  # líně: režim Dnes táhne registr modulů

    now = now or utc_now()
    local = to_local(now)
    today, tomorrow = local.date(), local.date() + timedelta(days=1)
    data = build_today(db, now, access=access)
    seen: set[str] = set()
    done, still_open = [], []
    for it in [*data["timeline"], *data["attention"]]:
        if it["id"] in seen or it.get("type") not in OBLIGATION_TYPES:
            continue
        seen.add(it["id"])
        if it.get("status") == "done":
            done.append(_short(it))
        elif it.get("status") in OPEN_STATUSES:
            still_open.append(_short(it))
    tomorrow_items = [_short(it) for it in _upcoming(db, now, access) if it.get("date") == tomorrow.isoformat()]
    # ranní rituál: vyhodnocení priorit dne (hotová / otevřená) nad týmiž daty Dneška
    import morning_ritual
    try:
        priorities = morning_ritual.for_today(db, now, today=data, access=access)
    except Exception:  # noqa: BLE001 – priority nesmí shodit uzávěrku
        log.exception("evening_review: priorities failed")
        db.rollback()
        priorities = {"items": [], "done": 0, "total": 0}
    suggestions = [{"ref": it["id"], "title": it["title"], "action": "snooze", "option": "tomorrow",
                    "label": "Odložit na zítra 8:00"}
                   for it in still_open if "snooze" in (it.get("actions") or [])]
    return {
        "date": today.isoformat(),
        "summary": summary_text(len(done), len(still_open), len(tomorrow_items), priorities),
        "priorities": priorities,
        "done": done[:MAX_ITEMS], "done_count": len(done),
        "open": still_open[:MAX_ITEMS], "open_count": len(still_open),
        "tomorrow": tomorrow_items[:MAX_ITEMS], "tomorrow_count": len(tomorrow_items),
        "suggestions": suggestions[:MAX_ITEMS],
        "snooze_options": [o for o in data.get("snooze_options", []) if o.get("id") == "tomorrow"],
        "errors": data.get("errors", {}),
    }


def _upcoming(db, now: datetime, access) -> list[dict]:
    """Nadcházející položky režimu Dnes PŘED deduplikací (Dnes přesune zítřejší úkol do „plánu“, uzávěrka ho chce
    vidět jako zítřejší termín). Selhání zdroje = jen chybějící část."""
    import today_service as ts
    from module_registry import current_access
    from time_utils import now_local
    from today_types import TodayContext

    access = access or current_access()
    local = now_local(now)
    c = TodayContext(db=db, now_utc=now, today=local.date(), now_local_naive=local.replace(tzinfo=None))
    try:
        items = ts.build_upcoming(c, access)
    except ts.SourceFailed as partial:
        items = partial.partial
    except Exception:  # noqa: BLE001
        log.exception("evening_review: upcoming failed")
        db.rollback()
        return []
    return [it.as_dict() for it in ts.gate_items(items, access)]


def _plural(n: int, one: str, few: str, many: str) -> str:
    return one if n == 1 else few if 2 <= n <= 4 else many


def summary_text(done: int, still_open: int, tomorrow: int, priorities: dict | None = None) -> str:
    """Krátká věta pro kartu i notifikaci – jen čísla, která spočítal Hub. Priority dne (ranní rituál) jen když
    byly ráno vybrané."""
    parts = [f"hotovo {done} {_plural(done, 'věc', 'věci', 'věcí')}" if done else "dnes nic odškrtnutého"]
    parts.append(f"otevřené {still_open}" if still_open else "nic otevřeného")
    parts.append(f"zítra {tomorrow} {_plural(tomorrow, 'termín', 'termíny', 'termínů')}" if tomorrow else "zítra volno")
    if priorities and priorities.get("total"):
        parts.append(f"priority dne {priorities['done']}/{priorities['total']}")
    return "Uzávěrka: " + ", ".join(parts) + "."


def payload(db, now: datetime | None = None) -> dict:
    now = now or utc_now()
    settings = load_settings(db)
    local = to_local(now)
    due = feature_enabled() and settings["enabled"] and local.time().replace(tzinfo=None) >= review_time(settings)
    key = notification_key(local.date())
    notified = db.query(Notification.created_at).filter(Notification.dedupe_key == key).scalar()
    return {
        "feature_enabled": feature_enabled(), "settings": settings, "due": bool(due),
        "notified_at": to_local(notified).isoformat() if notified else None,
        "review": build(db, now),
    }


# ===== scheduler =====

def notification_key(d: date) -> str:
    return f"evening_review:{d.isoformat()}"


def run_scheduled(db, now: datetime | None = None) -> str:
    """Periodicky: po nastaveném pražském čase vytvoří nejvýš jednu notifikaci za den. Nic jiného nemění."""
    if not feature_enabled():
        return "disabled"
    settings = load_settings(db)
    if not settings["enabled"]:
        return "off"
    now = now or utc_now()
    local = to_local(now)
    if local.time().replace(tzinfo=None) < review_time(settings):
        return "not_yet"
    key = notification_key(local.date())
    if db.query(Notification.id).filter(Notification.dedupe_key == key).first():
        return "exists"
    content = build(db, now)
    for old in (db.query(Notification)
                .filter(Notification.notification_type == NOTIFICATION_TYPE, Notification.resolved == False)  # noqa: E712
                .all()):
        old.resolved = True
    _start, end = local_day_bounds_utc(local.date())
    db.add(Notification(
        area="briefing", title="🌙 Denní uzávěrka", message=content["summary"], severity="info", read=False,
        created_at=now, expires_at=end, notification_type=NOTIFICATION_TYPE, source_type=NOTIFICATION_TYPE,
        dedupe_key=key, last_triggered_at=now, resolved=False, action_url=ACTION_URL,
    ))
    db.commit()  # scheduler je single-worker (backend/AGENTS.md §6.4) → kontrola dedupe_key výše stačí
    return "notified"
