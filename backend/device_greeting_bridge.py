"""MRK-163: most Počítač → Dnešek pro ranní pozdrav postavičky na PC (stejný vzor jako `device_replay_bridge`).

Modul `modules/computer` neimportuje jiné moduly ani registr (MRK-21). Agent na PC si jednou denně řekne o krátký
text; jádro ho složí z výsledku `today_service.build_today` (rozvrh, úkoly, připomínky, upozornění – co Dnešek
už počítá, s bránami vypnutých modulů). Bez AI a bez Financí: Dnešek Finance nepřidává a text nese jen časy,
názvy a počty. Importy jsou líné (registr importuje integrace modulů → cyklus).
"""
from __future__ import annotations

from datetime import date, datetime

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


def _situation(hour: int) -> str:
    return "greeting.morning" if hour < 10 else "greeting.day" if hour < 18 else "greeting.evening"


def compose(today: dict, hour: int, traits: dict | None = None, day: date | None = None) -> str:
    """Čistá funkce: výstup `build_today` + místní hodina → text bubliny.

    MRK-186: s profilem osobnosti (`traits`) a dnem vybere úvod a případný komentář z katalogu hlášek
    (`jarvis_phrases`). Fakta (časy, názvy, počty) skládá vždy tenhle kód a mají přednost: komentář se přidá
    jen když se vejde, a když by se nevešel ani delší úvod, použije se krátký „Dobré ráno!“."""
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
    facts = " ".join(parts)
    plain = f"{_hello(hour)}! "
    text = plain + facts
    if traits is not None and day is not None:
        import jarvis_phrases as phrases
        opener = phrases.render(phrases.pick(_situation(hour), traits, day))
        if len(opener) + 1 + len(facts) <= MAX_TEXT:
            text = f"{opener} {facts}"
        situation = ("comment.attention" if attention else "comment.busy" if len(ordered) > MAX_ITEMS
                     else "comment.calm" if not ordered else None)
        if situation and phrases.wants_comment(situation, traits, day):
            comment = phrases.render(phrases.pick(situation, traits, day))
            if len(text) + 1 + len(comment) <= MAX_TEXT:
                text = f"{text} {comment}"
    return text if len(text) <= MAX_TEXT else text[:MAX_TEXT - 1].rstrip() + "…"


def greeting(db, now_utc: datetime | None = None) -> dict:
    """{date: pražské datum, text: str | None}. None = ještě moc brzy (agent to zkusí později)."""
    import today_service
    from time_utils import now_local
    local = now_local(now_utc)
    data = today_service.build_today(db, now_utc)
    if local.hour < EARLIEST_HOUR:
        return {"date": data["date"], "text": None}
    import jarvis_personality
    traits = jarvis_personality.profile(db)["traits"]  # MRK-186: styl pozdravu podle osobnosti (jen formulace)
    return {"date": data["date"], "text": compose(data, local.hour, traits, date.fromisoformat(data["date"]))}
