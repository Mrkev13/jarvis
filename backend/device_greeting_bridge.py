"""MRK-163: most Počítač → Dnešek pro ranní pozdrav postavičky na PC (stejný vzor jako `device_replay_bridge`).

Modul `modules/computer` neimportuje jiné moduly ani registr (MRK-21). Agent na PC si jednou denně řekne o krátký
text; jádro ho složí z výsledku `today_service.build_today` (rozvrh, úkoly, připomínky, upozornění – co Dnešek
už počítá, s bránami vypnutých modulů). Bez AI a bez Financí: Dnešek Finance nepřidává a text nese jen časy,
názvy a počty. Importy jsou líné (registr importuje integrace modulů → cyklus).
"""
from __future__ import annotations

from datetime import datetime

MAX_ITEMS = 3
MAX_TEXT = 150  # bublina postavičky (desktop GREETING_MAX)
EARLIEST_HOUR = 5  # před 5:00 se „ranní“ pozdrav neposílá (PC zapnuté přes půlnoc)
OPEN_STATUSES = ("upcoming", "due", "open")
SKIP_TYPES = ("calendar_free_block",)  # volné okno není „co mě dnes čeká“


def _hello(hour: int) -> str:
    return "Dobré ráno" if hour < 10 else "Dobrý den" if hour < 18 else "Dobrý večer"


def _item(it: dict) -> str:
    title = (it.get("title") or "").strip()
    return f"{it['time']} {title}" if it.get("time") else title


def compose(today: dict, hour: int) -> str:
    """Čistá funkce: výstup `build_today` + místní hodina → text bubliny."""
    from text_utils import plural_cz
    items = [it for it in today.get("timeline", [])
             if it.get("status") in OPEN_STATUSES and it.get("title") and it.get("type") not in SKIP_TYPES]
    timed = sorted((it for it in items if it.get("time")), key=lambda it: it["time"])
    untimed = [it for it in items if not it.get("time")]
    ordered = timed + untimed
    parts = []
    if ordered:
        shown = ", ".join(_item(it) for it in ordered[:MAX_ITEMS])
        rest = len(ordered) - MAX_ITEMS
        parts.append(f"Dnes: {shown}" + (f" a {rest} {plural_cz(rest, 'další', 'další', 'dalších')}" if rest > 0 else "") + ".")
    attention = len(today.get("attention", []))
    if attention:
        parts.append(f"{attention} {plural_cz(attention, 'věc čeká', 'věci čekají', 'věcí čeká')} na pozornost.")
    if not parts:
        parts.append("Dnes nemáš nic naplánovaného.")
    text = f"{_hello(hour)}! " + " ".join(parts)
    return text if len(text) <= MAX_TEXT else text[:MAX_TEXT - 1].rstrip() + "…"


def greeting(db, now_utc: datetime | None = None) -> dict:
    """{date: pražské datum, text: str | None}. None = ještě moc brzy (agent to zkusí později)."""
    import today_service
    from time_utils import now_local
    local = now_local(now_utc)
    data = today_service.build_today(db, now_utc)
    if local.hour < EARLIEST_HOUR:
        return {"date": data["date"], "text": None}
    return {"date": data["date"], "text": compose(data, local.hour)}
