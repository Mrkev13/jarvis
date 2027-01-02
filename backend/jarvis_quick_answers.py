"""MRK-262: deterministické rychlé dotazy Jarvise bez LLM.

Úzká sada jednoznačných dotazů, na které stačí existující read služby – odpověď sestaví kód, Groq se nevolá:

- `open_tasks`  – „kolik mám otevřených úkolů" → počet nesplněných osobních úkolů (po termínu / dnes),
- `next_deadline` – „jaký je můj nejbližší termín" → nejbližší nesplněná položka z režimu Dnes
  (připomínka, zkouška, školní úkol, osobní úkol…).

„Co mám dnes" už bez LLM řeší denní plán (planner fast-path v /chat), tady se neopakuje.

Pravidla: cokoli nejasného (víc témat, zápisový záměr, Finance, dlouhá věta, datum/čas) vrátí None a jde
normální cestou chatu (tam platí rozpočet `llm_guard`). Finance se do odpovědi nikdy nedostanou – položky
oblasti Finance se vynechají, protože odpověď se ukládá do historie konverzace (vstup pro LLM). Žádné zápisy
kromě uložení odpovědi do konverzace (stejně jako planner fast-path).
"""
from __future__ import annotations

import re
from datetime import date

from finance_ai_policy import AI_EXCLUDED_AREAS
from text_utils import fold_text, format_date_cz
from time_utils import today_local, utc_now

MAX_WORDS = 9
_DONE = ("done", "past")

# Fráze (bez diakritiky, malými písmeny). Záměr musí sedět CELÝ (fullmatch bez interpunkce): jen povolená slova
# v povoleném pořadí. Jakýkoli filtr navíc (hotových, školních, zítra, v práci…) = jiný dotaz → chat (review #288).
_OPEN_WORD = r"(?:otevrenych|nesplnenych|nedokoncenych|nehotovych)"
_OPEN_TASKS = re.compile(
    rf"(?:a\s+)?kolik(?:\s+(?:ted|jeste|vlastne))?(?:\s+(?:mam|je|jsou))?(?:\s+(?:ted|jeste))?"
    rf"(?:\s+{_OPEN_WORD})?(?:\s+osobnich)?\s+ukolu(?:\s+(?:mam|je|jsou))?(?:\s+(?:ted|jeste))?(?:\s+{_OPEN_WORD})?")
_NEXT_DEADLINE = re.compile(
    r"(?:(?:jaky|kdy|co)\s+(?:je|mam)\s+)?(?:muj\s+)?(?:nejblizsi|dalsi)\s+(?:termin|deadline|uzaverka)"
    r"|co\s+me\s+ceka\s+nejdriv|co\s+mam\s+nejdriv")
# Cokoli z toho = nejasné / jiný záměr → chat (zápis, Finance, škola zvlášť, čas, srovnání…)
_BLOCKERS = re.compile(
    r"\b(oznac|smaz|pridej|zaloz|vytvor|zmen|uprav|presun|dokonc|archiv|posun|odloz|udelej|napis)"
    r"|financ|penez|penize|utrat|plat|vydaj|prijm|ucet|uctu|rozpoc|koruny|kc\b"
    r"|\bproc\b|\bjak\b|\bkdyz\b|\bale\b|\bminul|\bvcera\b|\btyden|\bmesic")


def detect(prompt: str | None) -> str | None:
    """Jednoznačný rychlý dotaz → jeho id, jinak None (nejasné jde do chatu)."""
    text = " ".join(fold_text(prompt or "").split())
    if not text or len(text.split()) > MAX_WORDS or text.count("?") > 1 or _BLOCKERS.search(text):
        return None
    phrase = " ".join(re.sub(r"[^a-z0-9 ]", " ", text).split())
    hits = [name for name, pat in (("open_tasks", _OPEN_TASKS), ("next_deadline", _NEXT_DEADLINE))
            if pat.fullmatch(phrase)]
    return hits[0] if len(hits) == 1 else None


def _day_label(d: date, today: date) -> str:
    delta = (d - today).days
    if delta == 0:
        return "dnes"
    if delta == 1:
        return "zítra"
    if delta < 0:
        return f"po termínu ({format_date_cz(d)})"
    return format_date_cz(d)


def _plural(n: int, one: str, few: str, many: str) -> str:
    return one if n == 1 else few if 2 <= n <= 4 else many


def open_tasks_answer(db, *, access, today: date) -> str:
    if not access.is_available("tasks"):
        return "Modul Úkoly je vypnutý, takže otevřené úkoly nepočítám."
    from modules.tasks import service as tasks

    rows = tasks.open_tasks(db)
    n = len(rows)
    if n == 0:
        return "Nemáš žádný otevřený osobní úkol."
    overdue = sum(1 for t, _r in rows if t.due_on and t.due_on < today)
    due_today = sum(1 for t, _r in rows if t.due_on == today)
    parts = [f"Otevřených osobních úkolů: {n}."]
    extra = []
    if overdue:
        extra.append(f"{overdue} po termínu")
    if due_today:
        extra.append(f"{due_today} na dnes")
    if extra:
        parts.append("Z toho " + " a ".join(extra) + ".")
    parts.append("Seznam: /tasks")
    return " ".join(parts)


def next_deadline_answer(db, *, access, now_utc) -> str:
    from today_service import build_today

    payload = build_today(db, now_utc, access=access)
    today = date.fromisoformat(payload["date"])
    seen: set[str] = set()
    items = []
    for part in ("timeline", "attention", "upcoming"):
        for it in payload.get(part) or []:
            if it["id"] in seen or it.get("type") == "notification" or not it.get("date"):
                continue
            if (it.get("area") or "") in AI_EXCLUDED_AREAS or it.get("status") in _DONE:
                continue
            seen.add(it["id"])
            items.append(it)
    if not items:
        return "V nejbližších dnech nevidím žádný otevřený termín."
    it = min(items, key=lambda x: (x["date"], x.get("time") or "99:99", x["title"]))
    when = _day_label(date.fromisoformat(it["date"]), today)
    if it.get("time"):
        when += f" v {it['time']}"
    line = f"Nejbližší termín: {it['title']} – {when}."
    if it.get("href"):
        line += f" Otevřít: {it['href']}"
    return line


def answer(db, intent: str, *, access=None, now_utc=None) -> str:
    from module_registry import current_access

    access = access or current_access()
    now_utc = now_utc or utc_now()
    if intent == "open_tasks":
        return open_tasks_answer(db, access=access, today=today_local(now_utc))
    if intent == "next_deadline":
        return next_deadline_answer(db, access=access, now_utc=now_utc)
    raise ValueError(intent)


def respond(prompt: str | None, conversation_id: int | None) -> dict | None:
    """Hook pro /chat: rychlá odpověď (0 volání LLM) nebo None → běžná cesta. Odpověď se uloží do konverzace."""
    intent = detect(prompt)
    if intent is None:
        return None
    import database
    from ai_feedback import trace_json
    from models import Conversation, Message

    db = database.SessionLocal()
    try:
        text = answer(db, intent)
        message_id = None
        if conversation_id is not None:
            conv = db.get(Conversation, conversation_id)
            if conv is not None:
                saved = Message(conversation_id=conversation_id, role="assistant", content=text,
                                ai_trace=trace_json({"v": 1, "path": "quick", "intent": intent}))
                db.add(saved)
                conv.updated_at = utc_now()
                db.commit()
                message_id = saved.id
        return {"answer": text, "message_id": message_id, "pending_actions": [], "quick_answer": {"intent": intent}}
    except Exception as exc:  # noqa: BLE001 – rychlá cesta nesmí shodit chat; spadne do běžné cesty
        db.rollback()
        print(f"[chat] WARNING rychlá odpověď selhala ({type(exc).__name__}) – běžná cesta")
        return None
    finally:
        db.close()
