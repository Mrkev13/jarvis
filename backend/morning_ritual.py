"""Ranní rituál – ranní protějšek Denní uzávěrky (MRK-256): co hoří, termíny dnes a výběr 3 priorit dne.

Deterministicky, bez LLM. Kandidáti jsou položky režimu Dnes (`today_service.build_today` – stejné moduly, stejné
brány vypnutých modulů):
- **hoří** – sekce pozornost (po termínu, důležitá upozornění),
- **termíny dnes** – otevřené položky časové osy,
- **plán** – návrhy denního plánovače.

Uživatel vybere nejvýš 3 priority. Uloží se do stávajícího úložiště nastavení (`jarvis_settings`, klíč
`morning_ritual`, bez migrace) jako výběr pro DNEŠNÍ pražský den i s kopií názvu (aby je šlo ukázat i po
dokončení). Uložení jde do Aktivity ve stejné transakci. Výběr z jiného dne se ignoruje (nový den = nový výběr).

Vyhodnocení (`evaluate`) je čisté: priorita je hotová, když je v časové ose Dneška hotová nebo ji modul hlásí jako
uzavřenou (`today_service.closed_refs`). Priority čte Denní uzávěrka a drak na PC (`device_mascot_bridge`).
Finance tu nejsou (Dnes je nemá).
"""
from __future__ import annotations

import json
import logging
import re
import zlib
from datetime import date, datetime

from activity_service import log_activity
from models import JarvisSetting
from text_utils import plural_cz
from time_utils import to_local, utc_now

log = logging.getLogger("standa_hub.morning_ritual")

KEY = "morning_ritual"
MAX_PRIORITIES = 3
MAX_CANDIDATES = 8  # na skupinu
OPEN_STATUSES = frozenset({"open", "due", "upcoming", "overdue"})
SKIP_TYPES = frozenset({"calendar_free_block"})  # volné okno není úkol dne
_REF = re.compile(r"^[a-z_]{1,40}:\d{1,12}$")
MAX_TITLE = 200


class RitualError(ValueError):
    """Neplatný výběr priorit (doménová výjimka; router z ní udělá 422)."""


# ===== kandidáti =====

def _short(item: dict, group: str) -> dict:
    return {"ref": item["id"], "title": (item.get("title") or "")[:MAX_TITLE], "area": item.get("area"),
            "type": item.get("type"), "time": item.get("time"), "date": item.get("date"),
            "href": item.get("href"), "severity": item.get("severity"), "group": group}


def candidates(today: dict) -> dict[str, list[dict]]:
    """Čistá funkce: výstup `build_today` → {burning, today, plan}. Jen položky s refem záznamu („typ:číslo“),
    které jde dokončit (upozornění bez záznamu ani volná okna ne). Každý ref jen jednou (Dnes už deduplikuje)."""
    def pick(items, group, statuses=None):
        out = []
        for it in items:
            if not _REF.match(str(it.get("id") or "")) or not it.get("title") or it.get("type") in SKIP_TYPES:
                continue
            if it.get("type") == "notification" or (statuses and it.get("status") not in statuses):
                continue
            out.append(_short(it, group))
        return out[:MAX_CANDIDATES]

    return {
        "burning": pick(today.get("attention", []), "burning"),
        "today": pick(today.get("timeline", []), "today", OPEN_STATUSES),
        "plan": pick(today.get("priorities", []), "plan"),
    }


# ===== uložený výběr =====

def _valid_stored(raw) -> dict:
    if not isinstance(raw, dict) or not isinstance(raw.get("date"), str) or not isinstance(raw.get("items"), list):
        raise ValueError("shape")
    date.fromisoformat(raw["date"])
    items = []
    for it in raw["items"][:MAX_PRIORITIES]:
        if not (isinstance(it, dict) and isinstance(it.get("ref"), str) and _REF.match(it["ref"])
                and isinstance(it.get("title"), str)):
            raise ValueError("item")
        href = it.get("href")
        items.append({"ref": it["ref"], "title": it["title"][:MAX_TITLE], "area": it.get("area") if isinstance(it.get("area"), str) else None,
                      "href": href if isinstance(href, str) and href.startswith("/") and not href.startswith("//") else None})
    return {"date": raw["date"], "items": items}


def load_selection(db, day: date) -> list[dict]:
    """Priority vybrané na pražský den `day` (jiný den = prázdné)."""
    row = db.get(JarvisSetting, KEY)
    if row is None:
        return []
    try:
        stored = _valid_stored(json.loads(row.value))
    except (ValueError, TypeError):
        log.warning("morning_ritual: invalid stored selection → ignored")
        return []
    return stored["items"] if stored["date"] == day.isoformat() else []


def visible_selection(db, day: date, access=None) -> list[dict]:
    """Uložené priority jen z modulů, které teď smí do Dnes (vypnutý modul = jeho priorita se nikde neukáže ani
    nevyhodnotí; uložený záznam zůstává, po zapnutí se vrátí)."""
    if access is None:
        from module_registry import current_access
        access = current_access()
    return [p for p in load_selection(db, day) if access.allows_ref(p["ref"], "today")]


def save_selection(db, refs, today: dict, *, now: datetime | None = None, access=None) -> list[dict]:
    """Uloží výběr (nejvýš 3 refy z dnešních kandidátů) + Aktivita v jedné transakci; commit dělá volající.
    Prázdný seznam = výběr zrušen. Nezměněný výběr = žádný zápis."""
    if not isinstance(refs, list) or not all(isinstance(r, str) for r in refs):
        raise RitualError("Priority musí být seznam položek.")
    if len(refs) > MAX_PRIORITIES:
        raise RitualError(f"Vyber nejvýš {MAX_PRIORITIES} priority.")
    if len(set(refs)) != len(refs):
        raise RitualError("Každá priorita jen jednou.")
    now = now or utc_now()
    day = to_local(now).date()
    by_ref = {c["ref"]: c for group in candidates(today).values() for c in group}
    before = visible_selection(db, day, access)
    kept = {p["ref"]: p for p in before}  # už vybraná položka zůstává vybratelná, i když mezitím zmizela z kandidátů
    items = []
    for ref in refs:
        src = by_ref.get(ref) or kept.get(ref)
        if src is None:
            raise RitualError("Položka už mezi dnešními kandidáty není – obnov stránku.")
        items.append({"ref": ref, "title": src["title"], "area": src.get("area"), "href": src.get("href")})
    if [p["ref"] for p in before] == refs:
        return before
    value = json.dumps({"date": day.isoformat(), "items": items}, ensure_ascii=False, separators=(",", ":"))
    row = db.get(JarvisSetting, KEY)
    if row is None:
        db.add(JarvisSetting(key=KEY, value=value, updated_at=now))
    else:
        row.value, row.updated_at = value, now
    summary = (f"Ranní rituál: {len(items)} {plural_cz(len(items), 'priorita', 'priority', 'priorit')} dne"
               if items else "Ranní rituál: priority dne zrušeny")
    log_activity(db, "system", "update", summary, entity_type="JarvisSetting", user_context="manual",
                 delta={"priorities": {"old": [p["ref"] for p in before], "new": refs}},
                 dedupe_key=f"jarvis-setting:{KEY}:{now.isoformat()}:{len(items)}:{zlib.crc32(value.encode())}")
    return items


# ===== vyhodnocení =====

def evaluate(selection: list[dict], today: dict, closed: set[str]) -> dict:
    """Čistá funkce: {items: [{ref, title, area, href, done}], done, total}. Hotovo = hotové v časové ose Dneška
    nebo uzavřené podle modulu."""
    done_refs = {it["id"] for it in today.get("timeline", []) if it.get("status") == "done"} | set(closed)
    items = [{**p, "done": p["ref"] in done_refs} for p in selection]
    return {"items": items, "done": sum(1 for p in items if p["done"]), "total": len(items)}


def for_today(db, now: datetime | None = None, *, today: dict | None = None, access=None) -> dict:
    """Vyhodnocené dnešní priority (pro uzávěrku a draka). `today` = už spočítaný `build_today`, ať se nepočítá 2×."""
    import today_service

    now = now or utc_now()
    selection = visible_selection(db, to_local(now).date(), access)
    if not selection:
        return {"items": [], "done": 0, "total": 0}
    today = today if today is not None else today_service.build_today(db, now, access=access)
    return evaluate(selection, today, today_service.closed_refs(db, now, access=access))


def payload(db, now: datetime | None = None, *, access=None) -> dict:
    """GET /morning-ritual: kandidáti + vyhodnocený výběr. Jen čtení."""
    import today_service

    now = now or utc_now()
    today = today_service.build_today(db, now, access=access)
    selection = visible_selection(db, to_local(now).date(), access)
    closed = today_service.closed_refs(db, now, access=access) if selection else set()
    return {
        "date": today["date"],
        "max_priorities": MAX_PRIORITIES,
        "candidates": candidates(today),
        "priorities": evaluate(selection, today, closed),
        "errors": today.get("errors", {}),
    }
