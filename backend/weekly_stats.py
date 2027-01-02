"""Týdenní statistiky: hodiny práce / studia / her, splněné návyky a termíny, trend proti minulému týdnu.

Všechno počítá kód (deterministicky, bez LLM). Srovnání je s předchozím týdnem **ve stejném rozsahu** (pondělí →
stejná chvíle o týden dřív), stejná sémantika jako `weekly_snapshot`. Čísla jdou:
- do UI týdenního přehledu (`GET /weekly-review/stats`, `weekly_stats_router`),
- do snímku pro Jarvise jako hotové metriky (`stat_metrics` → `WeeklySnapshot.metrics`); Jarvis je jen formuluje.

Moduly: každá statistika jen když je její modul zapnutý (Práce, Škola/Testy, Počítač, Návyky, Škola/Úkoly).
**Finance sem nikdy nejdou (MRK-60)** – žádné částky; Práce tu má jen hodiny (výdělek zůstává ve snímku pod
pravidly `finance_ai_policy`, ne tady).
"""
from __future__ import annotations

from dataclasses import dataclass
from datetime import date, datetime, time, timedelta

from sqlalchemy import func
from sqlalchemy.orm import Session

from models import Assignment, WorkSession
from statuses import ASSIGNMENT_DONE_STATUSES
from time_utils import local_to_utc, to_local
from weekly_snapshot import Metric, week_bounds_utc, week_start_for

QUIZ_MAX = timedelta(hours=2)  # zapomenutý rozdělaný test nesmí nafouknout čas studia
# Pořadí karet v UI; `work_hours` počítá i snímek (tam je už jako metrika), proto do snímku nejde dvakrát.
STAT_KEYS = ("work_hours", "study_hours", "game_hours", "habits_done", "deadlines_met")


@dataclass(frozen=True)
class Range:
    start: datetime  # UTC
    end: datetime  # UTC, exkluzivně
    first_day: date
    last_day: date


def ranges(week_start: date, cutoff_utc: datetime) -> tuple[Range, Range]:
    """(tento týden do `cutoff_utc`, minulý týden ve stejném rozsahu)."""
    week_start = week_start_for(week_start)
    start, week_end = week_bounds_utc(week_start)
    end = min(cutoff_utc, week_end)
    end_local = to_local(end).replace(tzinfo=None)
    last_day = (end_local - timedelta(microseconds=1)).date()
    prev_start = local_to_utc(datetime.combine(week_start - timedelta(days=7), time.min))
    prev_end = local_to_utc(end_local - timedelta(days=7))
    return (Range(start, end, week_start, last_day),
            Range(prev_start, prev_end, week_start - timedelta(days=7), last_day - timedelta(days=7)))


# ===== dílčí výpočty (p = Range nebo weekly_snapshot.Period – stejná pole) =====

def work_hours(db: Session, p) -> float:
    total = (db.query(func.coalesce(func.sum(WorkSession.hours), 0.0))
             .filter(WorkSession.date >= p.first_day, WorkSession.date <= p.last_day).scalar())
    return round(float(total or 0), 2)


def study_hours(db: Session, p, *, school: bool, quizzes: bool) -> float:
    """Splněné bloky přípravy na zkoušky (jejich plánované hodiny) + dokončené testy (skutečná doba, strop 2 h)."""
    seconds = 0.0
    if school:
        from modules.school.models import ExamPrepBlock
        hours = (db.query(func.coalesce(func.sum(ExamPrepBlock.hours), 0.0))
                 .filter(ExamPrepBlock.done_at >= p.start, ExamPrepBlock.done_at < p.end).scalar())
        seconds += float(hours or 0) * 3600
    if quizzes:
        from modules.quizzes.models import QuizAttempt
        for started, finished in (db.query(QuizAttempt.started_at, QuizAttempt.finished_at)
                                  .filter(QuizAttempt.finished_at >= p.start, QuizAttempt.finished_at < p.end)):
            seconds += min(max(finished - started, timedelta(0)), QUIZ_MAX).total_seconds()
    return round(seconds / 3600, 2)


def game_hours(db: Session, p) -> float:
    """Čas ve hrách na spárovaných PC (bez launcherů a chatu – `NON_GAME_APP_IDS`), průnik s rozsahem."""
    from modules.computer.app_time import NON_GAME_APP_IDS
    from modules.computer.models import Device, DeviceAppSession
    end_col = func.coalesce(DeviceAppSession.ended_at, DeviceAppSession.last_seen_at)
    rows = (db.query(DeviceAppSession.app_id, DeviceAppSession.started_at, DeviceAppSession.ended_at,
                     DeviceAppSession.last_seen_at)
            .join(Device, Device.id == DeviceAppSession.device_id)
            .filter(Device.revoked_at.is_(None), DeviceAppSession.started_at < p.end, end_col > p.start))
    seconds = 0.0
    for app_id, started, ended, seen in rows:
        if app_id in NON_GAME_APP_IDS:
            continue
        seconds += max(0.0, (min(ended or seen, p.end) - max(started, p.start)).total_seconds())
    return round(seconds / 3600, 2)


def habits(db: Session, p) -> tuple[int, int]:
    """(splněno, vynecháno) v pražských dnech rozsahu. „Vynecháno“ je v Návycích odvozené (den bez záznamu po
    začátku sledování, `service.day_state`), ne jen uložené; den konce rozsahu, který ještě běží, se nepočítá."""
    from modules.habits.models import Habit, HabitEntry
    from modules.habits.service import day_state
    today = to_local(p.end).date()  # konec o půlnoci = celý poslední den už uplynul
    entries = {(e.habit_id, e.date): e for e in db.query(HabitEntry)
               .filter(HabitEntry.date >= p.first_day, HabitEntry.date <= p.last_day)}
    done = missed = 0
    for h in db.query(Habit).all():
        d = p.first_day
        while d <= p.last_day:
            state = day_state(h, d, entries.get((h.id, d)), today)
            done += state == "done"
            missed += state == "missed"
            d += timedelta(days=1)
    return done, missed


def deadlines(db: Session, p, *, school: bool, tasks: bool) -> tuple[int, int]:
    """(včas, po termínu): úkoly školy a osobní úkoly s termínem dokončené v rozsahu; včas = pražský den dokončení
    ≤ den termínu."""
    done: list[tuple[datetime, date]] = []
    if school:
        done += (db.query(Assignment.completed_at, Assignment.due_date)
                 .filter(Assignment.completed_at >= p.start, Assignment.completed_at < p.end,
                         Assignment.due_date.isnot(None), func.lower(Assignment.status).in_(ASSIGNMENT_DONE_STATUSES))
                 .all())
    if tasks:
        from modules.tasks.models import PersonalTask
        done += (db.query(PersonalTask.completed_at, PersonalTask.due_on)
                 .filter(PersonalTask.completed_at >= p.start, PersonalTask.completed_at < p.end,
                         PersonalTask.due_on.isnot(None), PersonalTask.status == "done")
                 .all())
    on_time = sum(1 for at, due in done if to_local(at).date() <= due)
    return on_time, len(done) - on_time


# ===== metriky =====

def _access(access):
    if access is None:
        from module_registry import current_access
        access = current_access()
    return access


def metrics(db: Session, cur, prev, *, access=None, keys=STAT_KEYS) -> list[Metric]:
    """Metriky (jen zapnuté moduly, jen kde je v jednom z týdnů nějaká hodnota)."""
    access = _access(access)
    on = access.is_available
    out: list[Metric] = []
    if "work_hours" in keys and on("work"):
        c, pv = work_hours(db, cur), work_hours(db, prev)
        if c or pv:
            out.append(Metric("work_hours", "Odpracováno", c, pv, unit="h", min_delta=1.0, url="/work"))
    if "study_hours" in keys and (on("school") or on("quizzes")):
        kw = {"school": on("school"), "quizzes": on("quizzes")}
        c, pv = study_hours(db, cur, **kw), study_hours(db, prev, **kw)
        if c or pv:
            out.append(Metric("study_hours", "Studium (příprava na zkoušky, testy)", c, pv, unit="h",
                              polarity="up_good", min_delta=0.5, url="/school"))
    if "game_hours" in keys and on("computer"):
        c, pv = game_hours(db, cur), game_hours(db, prev)
        if c or pv:
            out.append(Metric("game_hours", "Hry na PC", c, pv, unit="h", min_delta=1.0, url="/devices"))
    if "habits_done" in keys and on("habits"):
        (c, missed), pv = habits(db, cur), habits(db, prev)[0]
        if c or pv or missed:
            out.append(Metric("habits_done", "Splněné návyky", c, pv, polarity="up_good", url="/habits",
                              note=f"vynecháno {missed}" if missed else ""))
    if "deadlines_met" in keys and (on("school") or on("tasks")):
        kw = {"school": on("school"), "tasks": on("tasks")}
        (c, late), pv = deadlines(db, cur, **kw), deadlines(db, prev, **kw)[0]
        if c or pv or late:
            out.append(Metric("deadlines_met", "Termíny splněné včas", c, pv, polarity="up_good", url="/school",
                              note=f"po termínu {late}" if late else ""))
    return out


def stat_metrics(db: Session, cur, prev, *, access=None) -> list[Metric]:
    """Pro snímek týdenního přehledu (Jarvis): bez `work_hours` – ten snímek počítá sám."""
    return metrics(db, cur, prev, access=access, keys=tuple(k for k in STAT_KEYS if k != "work_hours"))


def payload(db: Session, week_start: date, now: datetime, *, access=None) -> dict:
    """GET /weekly-review/stats: metriky pro UI (jen čtení)."""
    cur, prev = ranges(week_start, now)
    _s, week_end = week_bounds_utc(week_start_for(week_start))
    return {
        "week_start": cur.first_day.isoformat(),
        "partial": cur.end < week_end,
        "stats": [m.as_dict() for m in metrics(db, cur, prev, access=access)],
    }
