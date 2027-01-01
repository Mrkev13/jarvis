"""Mapa vytíženosti (MRK-264) – „jak plné jsou příští dva týdny". Deterministická projekce, nikdy se neukládá.

Pro každý pražský den rozsahu:
- obsazeno = sloučené časové položky denní osy s `busy` (dnes jen Kalendář – celodenní události čas neobsazují,
  stejný kontrakt jako volné bloky MRK-32), oříznuté na plánovací okno 07:00–22:00. Překryvy a vnořené události
  se počítají jednou; událost přes půlnoc se rozdělí podle dnů (každý den bere jen svůj kus);
- volno = odvozené volné bloky denní osy (≥ MIN_FREE_MINUTES) ve stejném okně;
- termíny = otevřené položky modulů (`ModuleIntegrations.workload`) – jeden dotaz na celý rozsah za zdroj;
- odhad zbývající práce = součet odhadů termínů dne, ukazuje se ZVLÁŠŤ, nikdy jako obsazený čas; termíny bez
  odhadu se počítají (`unestimated`), ať chybějící údaj není vidět jako nula.

Chybějící údaje se označují: žádný zdroj obsazenosti (Kalendář vypnutý) → `busy_known` False a úroveň „unknown";
osa narazila na limit → `truncated`. Nic se nezapisuje (Aktivita, události, hledání, Co se změnilo) a nic se
nepřiděluje (bloky práce = MRK-35). Čas a dny: Europe/Prague přes zoneinfo, DST dny mají skutečnou délku dne,
okno 07–22 je vždy 15 h (přechod je ve 2–3 h).
"""
from __future__ import annotations

import logging
from datetime import date, datetime, time, timedelta, timezone

from module_contracts import WorkloadItem, WorkloadRequest
from time_utils import APP_TZ
from timeline_service import get_day_timeline

log = logging.getLogger(__name__)

UTC = timezone.utc
DEFAULT_DAYS = 14
MAX_DAYS = 31
MIN_FREE_MINUTES = 30
# Stejné okno jako výchozí volné bloky Kalendáře (modules/calendar/free_blocks.py; hlídá test).
WINDOW_START = time(7, 0)
WINDOW_END = time(22, 0)
# Úroveň podle podílu obsazeného okna – jen pro barvu dlaždice, čísla jsou vždy vedle.
LEVELS = ((0.15, "free", "volno"), (0.4, "light", "lehce"), (0.7, "medium", "středně"), (1.01, "full", "plno"))
UNKNOWN_LEVEL = ("unknown", "obsazenost neznámá")
_KIND_RANK = {"exam": 0, "assignment": 1, "task": 2}


class LoadMapError(ValueError):
    """Neplatný rozsah (→ 422)."""


def _window(day: date) -> tuple[datetime, datetime]:
    return (datetime.combine(day, WINDOW_START, APP_TZ).astimezone(UTC),
            datetime.combine(day, WINDOW_END, APP_TZ).astimezone(UTC))


def _parse(value) -> datetime | None:
    if not value:
        return None
    parsed = datetime.fromisoformat(value) if isinstance(value, str) else value
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=UTC)


def busy_minutes(items: list[dict], lo: datetime, hi: datetime) -> int:
    """Sloučený obsazený čas `busy` položek v [lo, hi) – překryvy jednou, okamžiky (bez konce) nic."""
    spans = []
    for it in items:
        if not it.get("busy") or it.get("all_day"):
            continue
        start, end = _parse(it.get("starts_at")), _parse(it.get("ends_at"))
        if start is None or end is None:
            continue
        start, end = max(start, lo), min(end, hi)
        if end > start:
            spans.append((start, end))
    total, cursor = timedelta(0), None
    for start, end in sorted(spans):
        if cursor is not None and start < cursor:
            start = cursor
        if end > start:
            total += end - start
        cursor = end if cursor is None else max(cursor, end)
    return int(total.total_seconds() // 60)


def _level(busy: int, window: int, known: bool) -> tuple[str, str]:
    if not known:
        return UNKNOWN_LEVEL
    ratio = busy / window if window else 0
    return next((key, label) for limit, key, label in LEVELS if ratio < limit)


def _event(it: dict) -> dict:
    return {"id": it["id"], "title": it["title"], "kind": it["kind"], "href": it.get("href"),
            "local_start": it.get("local_start"), "local_end": it.get("local_end")}


def _workload(db, access, start: date, end: date) -> tuple[dict[str, list[WorkloadItem]], bool]:
    """Termíny ze všech povolených zdrojů podle dne. Druhá hodnota: některý zdroj selhal (= neúplné)."""
    req = WorkloadRequest(db=db, start=start, end=end)
    by_day: dict[str, list[WorkloadItem]] = {}
    failed = False
    for _owner, source in sorted(access.contributions("workload"), key=lambda p: (p[1].order, p[1].name)):
        try:
            for item in source.build(req):
                by_day.setdefault(item.date, []).append(item)
        except Exception as exc:  # noqa: BLE001 - jeden zdroj nesmí shodit mapu (loguje se jen typ)
            log.warning("load map: workload %s failed (%s)", source.name, type(exc).__name__)
            db.rollback()
            failed = True
    for items in by_day.values():
        items.sort(key=lambda i: (_KIND_RANK.get(i.kind, 3), i.title.casefold(), i.id))
    return by_day, failed


def _deadline(item: WorkloadItem) -> dict:
    return {"id": item.id, "kind": item.kind, "title": item.title, "href": item.href,
            "estimate_minutes": item.estimate_minutes, "estimable": item.estimable}


def build_load_map(db, access, *, start: date, days: int = DEFAULT_DAYS, now: datetime | None = None) -> dict:
    if not 1 <= days <= MAX_DAYS:
        raise LoadMapError("days must be 1–31")
    end = start + timedelta(days=days)
    workload, workload_failed = _workload(db, access, start, end)
    out_days, busy_known_any, truncated = [], False, workload_failed
    for i in range(days):
        day = start + timedelta(days=i)
        tl = get_day_timeline(db, access, day=day, include_free_blocks=True, min_minutes=MIN_FREE_MINUTES, now=now)
        lo, hi = _window(day)
        window = int((hi - lo).total_seconds() // 60)
        known = bool(tl["free_blocks_from"])
        busy_known_any = busy_known_any or known
        truncated = truncated or tl["truncated"]
        busy = busy_minutes(tl["timed_items"], lo, hi) if known else None
        free = [b for b in tl["free_blocks"] if _parse(b["starts_at"]) < hi and _parse(b["ends_at"]) > lo]
        deadlines = [_deadline(it) for it in workload.get(day.isoformat(), [])]
        level, level_label = _level(busy or 0, window, known)
        out_days.append({
            "date": day.isoformat(),
            "window_minutes": window,
            "busy_known": known,
            "busy_minutes": busy,
            "free_minutes": sum(b["duration_minutes"] for b in free) if known else None,
            "longest_free_minutes": max((b["duration_minutes"] for b in free), default=0) if known else None,
            "free_blocks": free,
            "events": [_event(it) for it in tl["timed_items"] if it.get("busy")],
            "all_day": [_event(it) for it in tl["all_day_items"] if it["kind"] == "calendar_event"],
            "deadlines": deadlines,
            "estimate_minutes": sum(d["estimate_minutes"] or 0 for d in deadlines),
            "unestimated": sum(1 for d in deadlines if d["estimable"] and not d["estimate_minutes"]),
            "level": level,
            "level_label": level_label,
            "truncated": tl["truncated"],
        })
    return {
        "start": start.isoformat(),
        "end": end.isoformat(),
        "days": out_days,
        "window": {"start": WINDOW_START.strftime("%H:%M"), "end": WINDOW_END.strftime("%H:%M")},
        "min_free_minutes": MIN_FREE_MINUTES,
        "busy_known": busy_known_any,
        "workload_complete": not workload_failed,
        "truncated": truncated,
    }
