"""MRK-212 (Vision 6): termín ze snímku → **jen návrh** připomínky. Návrh: docs/vision-spike.md kap. 5.

Vision model (bez toolů) smí podle pravidla v `vision_service.SYSTEM_PROMPT` na konec odpovědi přidat jeden pevný blok

    ```jarvis-termin
    {"title": "Odevzdat referát", "due": "2027-01-15T12:00"}
    ```

Tady se blok deterministicky vyjme z textu odpovědi (do konverzace ani do UI se nedostane) a přísně zkontroluje:
přesně klíče `title` a `due`, krátký titulek bez řídicích znaků, datum `YYYY-MM-DD` nebo `YYYY-MM-DDTHH:MM`
v rozumném rozsahu. Cokoliv jiného (jiné klíče, „tool“, víc bloků, nesmyslné datum) = žádný návrh.

Hub z návrhu **nic neprovede a nic neuloží** – vrátí ho agentovi jako kartu „Chceš z toho udělat připomínku?“. Teprve
kliknutí pošle běžnou textovou zprávu do chatu (`message`), která jde stávající cestou: resolver → pending action →
potvrzení → stale check → audit → undo. Obsah obrázku tak nikdy přímo neplní argumenty toolů.
"""
from __future__ import annotations

import json
import re
from datetime import date, datetime, timedelta

BLOCK_RE = re.compile(r"```\s*jarvis-termin\s*\n?(.*?)```", re.S | re.I)
# blok, který model nedokončil (chybí závěrečné ```) – taky pryč z textu, návrh z něj žádný
OPEN_BLOCK_RE = re.compile(r"```\s*jarvis-termin.*\Z", re.S | re.I)
MAX_TITLE = 120
WEEKDAYS = ("po", "út", "st", "čt", "pá", "so", "ne")



def _clean_title(value: object) -> str | None:
    if not isinstance(value, str):
        return None
    text = "".join(ch if ch.isprintable() else " " for ch in value)
    text = " ".join(text.replace("„", "").replace("“", "").replace('"', "").split())
    if not text or len(text) > MAX_TITLE:
        return None
    return text


def _parse_due(value: object, today: date) -> tuple[str, str] | None:
    """→ (normalizované `due`, český popisek). Jen datum, nebo datum a čas bez zóny (Praha). Rozsah: od včerejška
    do dvou let dopředu – starší termín připomínku nepotřebuje, vzdálenější je nejspíš špatně přečtený."""
    if not isinstance(value, str):
        return None
    raw = value.strip()
    try:
        if re.fullmatch(r"\d{4}-\d{2}-\d{2}", raw):
            day, at = date.fromisoformat(raw), None
        elif re.fullmatch(r"\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}", raw):
            dt = datetime.fromisoformat(raw.replace(" ", "T"))
            day, at = dt.date(), dt.strftime("%H:%M")
        else:
            return None
    except ValueError:
        return None
    if not today - timedelta(days=1) <= day <= today + timedelta(days=730):
        return None
    label = f"{WEEKDAYS[day.weekday()]} {day.day}. {day.month}. {day.year}" + (f" {at}" if at else "")
    return (day.isoformat() + (f"T{at}" if at else "")), label


def extract(answer: str, today: date) -> tuple[str, dict | None]:
    """Odpověď modelu → (text bez bloků, návrh nebo None). Návrh jen z právě jednoho platného bloku."""
    blocks = BLOCK_RE.findall(answer)
    text = OPEN_BLOCK_RE.sub("", BLOCK_RE.sub("", answer)).strip()
    if len(blocks) != 1:
        return text, None
    try:
        data = json.loads(blocks[0].strip())
    except ValueError:
        return text, None
    if not isinstance(data, dict) or set(data) != {"title", "due"}:
        return text, None
    title = _clean_title(data["title"])
    due = _parse_due(data["due"], today)
    if title is None or due is None:
        return text, None
    due_iso, label = due
    return text, {
        "title": title,
        "due": due_iso,
        "due_label": label,
        # běžná zpráva do chatu po kliknutí – jde přes resolver a pending action jako cokoliv napsaného ručně
        "message": f"Vytvoř připomínku „{title}“ na {label}.",
    }
