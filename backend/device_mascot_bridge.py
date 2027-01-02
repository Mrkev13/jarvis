"""MRK-181: události Hubu pro draka na PC (stejný vzor jako `device_greeting_bridge`).

Agent se jednou za minutu zeptá `GET /device/agent/events`. Hub vrátí krátký seznam toho, co se právě děje – bez
stavu na serveru: každá událost má stabilní `id` a agent si sám pamatuje, co už ukázal (každou jen jednou). Co a kdy
hlásit, počítá kód (deterministicky z Dneška, návyků, M-ek, času ve hrách a provozních oznámení), ne LLM.

- Termíny (připomínky, události kalendáře, plán, zkoušky, úkoly) z `today_service.build_today` – brány vypnutých
  modulů už platí. 15 min předem klidně, 5 min předem neklidně (`warning`): čím blíž, tím neklidnější. Text nese
  absolutní čas („V 10:12: …“), takže nezestárne, i když ho agent ukáže o chvíli později.
- Návyky: večer (od 19:00) připomene nesplněné, po splnění všech radost.
- Nové M-ko (WoT, posledních 6 h) = radost. Jen když je modul WoT zapnutý.
- Čas ve hrách: od 2 h za den jednou za každou celou hodinu (bublina se ukáže až po hře – ve hře je drak schovaný).
- MRK-215: odměna za úspěšný minulý týden (návyky, hry – pravidla v `device_mascot_rewards`): jednou radost,
  pole `reward` ({kind, until}) pak drží odznak na drakovi do konce tohoto týdne.
- Ranní rituál (`morning_ritual`): dopoledne (5–11 h) bez vybraných priorit dne jednou pobídne k výběru; vybrané
  priority jednou ukáže (nové id při změně výběru), po splnění všech radost.
- Provoz: nevyřešené provozní oznámení (zastavené nasazení, selhaná záloha mimo server) = `warning`. Text je pevný
  titulek oznámení (bez tajemství, viz `deploy_notice`).

Bez limitu počtu: Hub nezná, co agent už ukázal, takže limit před deduplikací na agentovi by mohl trvale zablokovat
další události. Velikost drží skupiny – všechna provozní oznámení i všechna čerstvá M-ka jsou vždy jedna událost
(nové id jen když přibude novější záznam) – a zbytek je omezený dnem (termíny v 15min okně, jeden návyk, jedny hry).

MRK-203: termín, který jde vyřídit (připomínka, školní úkol), nese `ref` („reminder:5“), `actions` („done“, u
připomínky i „snooze“) a volby odložení (stejné jako na Dnešku). Agent pak volá `POST /device/agent/events/act`
(`device_mascot_actions`) – zápis jde přes stávající služby s auditem. Vyřízené jinde (telefon, Hub) z kanálu samo
zmizí a agent bublinu zavře.

Finance sem nejdou (MRK-60): Dnešek Finance nepřidává a jiný zdroj se tu nečte. Text nese jen časy, názvy a počty.
Importy jsou líné (registr importuje integrace modulů → cyklus).
"""
from __future__ import annotations

from datetime import date, datetime, timedelta

SOON_MINUTES = 15
URGENT_MINUTES = 5
TIMED_TYPES = ("reminder", "calendar_event", "planner", "exam", "assignment")
HABIT_EVENING_HOUR = 19
MASTERY_FRESH = timedelta(hours=6)
GAME_HOURS_FROM = 2
RITUAL_HOURS = (5, 11)  # ranní okno pro pobídku k výběru priorit dne
OPS_SEVERITIES = ("warning", "important", "critical")
MAX_TEXT = 110  # bublina postavičky (desktop BUBBLE_MAX)

# priorita: vyšší vyhrává, když čeká víc událostí najednou
# MRK-203: co jde z bubliny vyřídit (typ položky Dneška → akce)
ACTIONS = {"reminder": ("done", "snooze"), "assignment": ("done",)}

PRIORITY = {"ops": 90, "urgent": 80, "soon": 60, "mastery": 50, "habits": 40, "priorities": 35, "ritual": 32,
            "games": 30, "reward": 25, "priorities_done": 22, "habits_done": 20}


def _cut(text: str) -> str:
    text = " ".join(text.split())
    return text if len(text) <= MAX_TEXT else text[:MAX_TEXT - 1].rstrip() + "…"


def _event(kind: str, ident: str, mood: str, text: str) -> dict:
    return {"id": ident, "kind": kind, "mood": mood, "text": _cut(text), "priority": PRIORITY[kind]}


def _minutes_until(hhmm: str, now_hhmm: str) -> int:
    h, m = map(int, hhmm.split(":"))
    nh, nm = map(int, now_hhmm.split(":"))
    return (h * 60 + m) - (nh * 60 + nm)


def _with_actions(event: dict, item: dict, day: date) -> dict:
    """MRK-203: připne k termínu odkaz a akce (jen u typů z `ACTIONS` se správným id „typ:číslo“)."""
    kind, _, raw = str(item.get("id") or "").partition(":")
    actions = ACTIONS.get(item.get("type"))
    if not actions or kind != item.get("type") or not raw.isdigit():
        return event
    event = {**event, "ref": f"{kind}:{raw}", "actions": list(actions)}
    if "snooze" in actions:
        from today_service import snooze_options
        event["snooze"] = [{"id": o["id"], "label": o["label"]} for o in snooze_options(day)]
    return event


def _deadlines(today: dict) -> list[dict]:
    out = []
    day = date.fromisoformat(today["date"])
    now = today.get("now_local") or "00:00"
    for it in today.get("timeline", []):
        if it.get("type") not in TIMED_TYPES or not it.get("time") or not it.get("title"):
            continue
        if it.get("status") not in ("upcoming", "due"):
            continue
        left = _minutes_until(it["time"], now)
        if left < 0 or left > SOON_MINUTES:
            continue
        urgent = left <= URGENT_MINUTES
        stage = URGENT_MINUTES if urgent else SOON_MINUTES
        title = it["title"].strip()
        text = f"Teď: {title}" if left == 0 else f"{'Už v' if urgent else 'V'} {it['time']}: {title}"
        out.append(_with_actions(_event("urgent" if urgent else "soon", f"soon:{it['id']}:{today['date']}:{it['time']}:{stage}",
                                        "warning" if urgent else "idle", text), it, day))
    return out


def _habits(today: dict, hour: int) -> list[dict]:
    from text_utils import plural_cz
    habits = [it for it in today.get("timeline", []) if it.get("type") == "habit" and it.get("title")]
    if not habits:
        return []
    open_ = [it["title"].strip() for it in habits if it.get("status") == "open"]
    if all(it.get("status") == "done" for it in habits):
        return [_event("habits_done", f"habits-done:{today['date']}", "success", "Návyky na dnes splněné. Pěkně!")]
    if hour < HABIT_EVENING_HOUR or not open_:
        return []
    if len(open_) == 1:
        text = f"Ještě dnes: {open_[0]}"
    else:
        text = f"Ještě {len(open_)} {plural_cz(len(open_), 'návyk', 'návyky', 'návyků')}: {', '.join(open_)}"
    return [_event("habits", f"habits:{today['date']}", "idle", text)]


def _games(minutes: int, date_iso: str) -> list[dict]:
    hours = minutes // 60
    if hours < GAME_HOURS_FROM:
        return []
    from modules.computer.app_time import duration_label
    return [_event("games", f"games:{date_iso}:{hours}", "idle", f"Dnes už {duration_label(minutes)} ve hrách.")]


def _ops(ops) -> list[dict]:
    """Všechna nevyřešená provozní oznámení = jedna událost (nejnovější titulek + počet ostatních). Id podle
    nejnovějšího oznámení: nové oznámení drak ohlásí, vyřešení staršího ne."""
    from text_utils import plural_cz
    if not ops:
        return []
    nid, title = max(ops)
    rest = len(ops) - 1
    if rest:
        title += f" (+{rest} {plural_cz(rest, 'další', 'další', 'dalších')})"
    return [_event("ops", f"ops:{nid}", "warning", title)]


def _masteries(masteries) -> list[dict]:
    """Čerstvá M-ka = jedna událost; id podle nejnovějšího (další M-ko ji ohlásí znovu i s ostatními)."""
    if not masteries:
        return []
    ordered = sorted(masteries, reverse=True)
    if len(ordered) == 1:
        text = f"Nové M-ko: {ordered[0][1]}!"
    else:
        text = f"Nová M-ka ({len(ordered)}): " + ", ".join(tank for _, tank in ordered)
    return [_event("mastery", f"mastery:{ordered[0][0]}", "success", text)]


def _rewards(rewards) -> list[dict]:
    """MRK-215: odměna = radostná událost (id za druh a týden – ukáže se jednou) s `reward` pro odznak."""
    from device_mascot_rewards import TEXT
    return [{**_event("reward", f"reward:{r['kind']}:{r['week']}", "success", TEXT[r["kind"]]),
             "reward": {"kind": r["kind"], "until": r["until"]}} for r in rewards]


def _priorities(today: dict, hour: int, priorities: dict | None) -> list[dict]:
    """Ranní rituál: `priorities` = `morning_ritual.for_today` ({items, done, total}); None = nezjištěno → nic."""
    if priorities is None:
        return []
    day = today["date"]
    items = priorities.get("items") or []
    if not items:
        from morning_ritual import candidates
        if RITUAL_HOURS[0] <= hour < RITUAL_HOURS[1] and any(candidates(today).values()):
            return [_event("ritual", f"ritual:{day}", "idle", "Dobré ráno! Vyber si na Dnešku 3 priority dne.")]
        return []
    if all(p.get("done") for p in items):
        return [_event("priorities_done", f"priorities-done:{day}", "success", "Všechny priority dne splněné. Paráda!")]
    refs = ",".join(p["ref"] for p in items)
    open_titles = [p["title"].strip() for p in items if not p.get("done")]
    return [_event("priorities", f"priorities:{day}:{refs}", "idle", "Priority dne: " + ", ".join(open_titles))]


def compose(today: dict, hour: int, *, masteries=(), game_minutes: int = 0, ops=(), rewards=(),
            priorities: dict | None = None) -> list[dict]:
    """Čistá funkce: Dnešek + doplňky → události seřazené podle priority (bez limitu počtu, viz výše).

    `masteries` = [(id, tank)], `ops` = [(id, titulek)], `rewards` = [{kind, week, until}],
    `priorities` = vyhodnocené priority dne (ranní rituál)."""
    events = []
    events += _ops(list(ops))
    events += _deadlines(today)
    events += _masteries(list(masteries))
    events += _habits(today, hour)
    events += _priorities(today, hour, priorities)
    events += _games(game_minutes, today["date"])
    events += _rewards(list(rewards))
    events.sort(key=lambda e: (-e["priority"], e["id"]))
    return events


def _load_masteries(db, now_utc: datetime, access) -> list[tuple[int, str]]:
    if not access.is_available("wot"):
        return []
    from models import WotMilestone
    rows = (db.query(WotMilestone)
            .filter(WotMilestone.milestone_type == "mastery", WotMilestone.created_at >= now_utc - MASTERY_FRESH)
            .order_by(WotMilestone.id).all())
    return [(r.id, r.tank) for r in rows if r.tank]


def _load_ops(db) -> list[tuple[int, str]]:
    from models import Notification
    rows = (db.query(Notification)
            .filter(Notification.notification_type == "ops_alert", Notification.resolved == False,  # noqa: E712
                    Notification.severity.in_(OPS_SEVERITIES))
            .order_by(Notification.id).all())
    return [(n.id, n.title) for n in rows if n.title]


def _game_minutes(db, now_utc: datetime) -> int:
    from modules.computer import app_time
    return app_time.summary(db, now_utc, days=1, exclude_app_ids=app_time.NON_GAME_APP_IDS)["today"]["minutes"]


def events(db, now_utc: datetime | None = None) -> dict:
    """{date: pražské datum, events: [{id, kind, mood, text, priority, (ref, actions, snooze), (reward)}]}."""
    import device_mascot_rewards
    import morning_ritual
    import today_service
    from module_registry import current_access
    from time_utils import now_local, utc_now
    now_utc = now_utc or utc_now()
    access = current_access()
    today = today_service.build_today(db, now_utc, access=access)
    return {"date": today["date"], "events": compose(
        today, now_local(now_utc).hour, masteries=_load_masteries(db, now_utc, access),
        game_minutes=_game_minutes(db, now_utc), ops=_load_ops(db),
        rewards=device_mascot_rewards.rewards(db, now_utc, access),
        priorities=morning_ritual.for_today(db, now_utc, today=today, access=access))}
