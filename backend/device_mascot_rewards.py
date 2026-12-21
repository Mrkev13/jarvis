"""MRK-215: drobné odměny draka za úspěšný minulý týden – deterministicky, bez AI.

Týden = ISO týden (pondělí–neděle) v Europe/Prague. Odměna za minulý týden platí celý tento týden (do neděle
včetně) a jde kanálem událostí draka (`device_mascot_bridge`): jednou bublina, pak odznak na drakovi.

Pravidla:
- **Návyky** (`habits`): v minulém týdnu ani jeden vynechaný den (`missed`) a aspoň `HABITS_MIN_DONE` splněných
  dní (součet přes návyky). Přeskočení (`skipped`) není neúspěch – stejně jako v souhrnu Návyků. Stav dne počítá
  `modules.habits.service.day_state` (stejná pravidla jako všude jinde, včetně archivace).
- **Hry** (`games`): aspoň `GAMES_MIN_MASTERY` nové M-ko ve World of Tanks v minulém týdnu (podle dne bitvy,
  jinak podle času záznamu).

Brány modulů: vypnutý modul odměnu nedá. Finance se nečtou (MRK-60).
"""
from __future__ import annotations

from datetime import date, datetime, timedelta

HABITS_MIN_DONE = 5
GAMES_MIN_MASTERY = 1
KINDS = ("habits", "games")
TEXT = {
    "habits": "Minulý týden návyků bez vynechání! Tenhle týden nosím odznak.",
    "games": "Minulý týden M-ko ve hrách! Tenhle týden nosím odznak.",
}


def last_week(today: date) -> tuple[date, date]:
    """Pondělí a neděle minulého ISO týdne."""
    monday = today - timedelta(days=today.weekday() + 7)
    return monday, monday + timedelta(days=6)


def week_label(monday: date) -> str:
    year, week, _ = monday.isocalendar()
    return f"{year}-W{week:02d}"


def habits_week_ok(states: list[str | None]) -> bool:
    """Stavy všech návyků za všechny dny týdne → úspěch? (None = nic se neočekávalo)."""
    if "missed" in states:
        return False
    return states.count("done") >= HABITS_MIN_DONE


def compose(today: date, *, habit_states: list[str | None] = (), masteries: int = 0) -> list[dict]:
    """Čistá funkce: odměny platné dnes [{kind, week, until}]."""
    monday, _ = last_week(today)
    until = (monday + timedelta(days=13)).isoformat()  # neděle tohoto týdne
    out = []
    if habits_week_ok(list(habit_states)):
        out.append({"kind": "habits", "week": week_label(monday), "until": until})
    if masteries >= GAMES_MIN_MASTERY:
        out.append({"kind": "games", "week": week_label(monday), "until": until})
    return out


def _habit_states(db, today: date) -> list[str | None]:
    from modules.habits.models import Habit, HabitEntry
    from modules.habits.service import day_state
    monday, sunday = last_week(today)
    habits = db.query(Habit).all()
    if not habits:
        return []
    rows = (db.query(HabitEntry)
            .filter(HabitEntry.habit_id.in_([h.id for h in habits]), HabitEntry.date >= monday,
                    HabitEntry.date <= sunday).all())
    entries = {(e.habit_id, e.date): e for e in rows}
    days = [monday + timedelta(days=i) for i in range(7)]
    return [day_state(h, d, entries.get((h.id, d)), today) for h in habits for d in days]


def _masteries(db, today: date) -> int:
    from models import WotMilestone
    from time_utils import local_week_bounds_utc, to_local
    monday, sunday = last_week(today)
    start, end = local_week_bounds_utc(monday)
    # den bitvy rozhoduje; bez něj čas záznamu (s rezervou dotazu o den na obě strany kvůli zónám)
    rows = (db.query(WotMilestone)
            .filter(WotMilestone.milestone_type == "mastery",
                    ((WotMilestone.played_on >= monday) & (WotMilestone.played_on <= sunday))
                    | ((WotMilestone.played_on.is_(None)) & (WotMilestone.created_at >= start - timedelta(days=1))
                       & (WotMilestone.created_at < end + timedelta(days=1))))
            .all())
    count = 0
    for r in rows:
        day = r.played_on or (to_local(r.created_at).date() if r.created_at else None)
        count += day is not None and monday <= day <= sunday
    return count


def rewards(db, now_utc: datetime, access) -> list[dict]:
    from time_utils import today_local
    today = today_local(now_utc)
    return compose(
        today,
        habit_states=_habit_states(db, today) if access.is_available("habits") else [],
        masteries=_masteries(db, today) if access.is_available("wot") else 0,
    )
