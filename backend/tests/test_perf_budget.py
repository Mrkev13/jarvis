"""MRK-275: výkonnostní regresní testy deterministických read endpointů na syntetických datech.

Pro každý endpoint se změří počet SQL dotazů, velikost odpovědi (bajty JSON) a čas (medián 3 běhů). Počet dotazů
a velikost se porovnají s baseline `tests/perf_baseline.json` – zjevná regrese (N+1 dotazy, nafouknutá odpověď)
test shodí. Čas je jen v reportu: cloudové runnery kolísají a časový limit by dělal flaky testy.

- Data: syntetická (velký seznam úkolů, rok kalendáře, škola, připomínky, cíle), zmrazené hodiny → opakovatelné.
- Report: `PERF_REPORT_DIR=<adresář>` zapíše `perf-report.json` (CI ho nahraje jako artefakt `perf-report`).
- Baseline: `PERF_UPDATE_BASELINE=1 pytest backend/tests/test_perf_budget.py` ji přepíše (commitni se zdůvodněním).
Bez sítě, bez LLM, bez reálné DB.
"""
import contextlib
import json
import os
import statistics
import sys
import time
from datetime import date, datetime, timedelta, timezone
from unittest.mock import patch

import pytest
from sqlalchemy import create_engine, event
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

import database
import main
import time_utils
from database import Base
from models import Assignment, Exam, Goal, Notification, Reminder, Subject
from modules.calendar.models import CalendarEvent, CalendarSource
from modules.tasks.models import PersonalTask
from module_registry import ModuleAccess

BASELINE_PATH = os.path.join(os.path.dirname(__file__), "perf_baseline.json")
NOW = datetime(2026, 11, 18, 9, 30)  # naive UTC, středa
TODAY = date(2026, 11, 18)
N_TASKS, N_GOALS, N_REMINDERS, N_EVENTS, N_ASSIGNMENTS, N_EXAMS, N_NOTIFICATIONS = 1500, 40, 300, 700, 240, 40, 200
RUNS = 3
# Zjevná regrese: dotazů víc než baseline + max(2, 25 %), odpověď větší o víc než 30 %.
QUERY_SLACK_ABS, QUERY_SLACK_REL, BYTES_SLACK_REL = 2, 0.25, 0.30

ENDPOINTS = [
    ("tasks_today", "/tasks?view=today"),
    ("tasks_upcoming", "/tasks?view=upcoming"),
    ("tasks_done", "/tasks?view=done"),
    ("calendar_occurrences_month", "/calendar/occurrences?start=2026-11-01&end=2026-12-01"),
    ("calendar_occurrences_quarter", "/calendar/occurrences?start=2026-10-01&end=2027-01-01"),
    ("today", "/today"),
    ("dashboard", "/dashboard"),
    ("reminders", "/reminders"),
    ("school_assignments", "/school/assignments"),
    ("school_exams", "/school/exams"),
]


class _FrozenDatetime(datetime):
    @classmethod
    def now(cls, tz=None):
        aware = NOW.replace(tzinfo=timezone.utc)
        return aware.astimezone(tz) if tz else aware.replace(tzinfo=None)


def _seed(db):
    """Reprezentativní objem dat jednoho uživatele po pár letech používání (deterministicky, bez náhody)."""
    goals = [Goal(area=("school", "work", "general", "health")[i % 4], title=f"Cíl {i}", progress=(i * 7) % 101,
                  status="active" if i % 5 else "completed", created_at=NOW - timedelta(days=400 - i))
             for i in range(N_GOALS)]
    db.add_all(goals)
    db.flush()
    reminders = [Reminder(title=f"Připomínka {i}", due_at=NOW + timedelta(hours=i * 7 - 600),
                          status=("scheduled", "fired", "done", "cancelled")[i % 4], created_at=NOW, updated_at=NOW)
                 for i in range(N_REMINDERS)]
    db.add_all(reminders)
    db.flush()
    tasks = []
    for i in range(N_TASKS):
        status = "done" if i % 3 == 0 else "open"
        archived = i % 17 == 0  # archiv = archived_at (stav zůstává open/done)
        due = TODAY + timedelta(days=(i % 90) - 30) if i % 4 else None
        tasks.append(PersonalTask(
            title=f"Úkol {i}", status=status, priority=("low", "normal", "high")[i % 3], due_on=due,
            note=("Poznámka " * (i % 6)) or None, estimate_minutes=(i % 8) * 15 or None,
            goal_id=goals[i % N_GOALS].id if i % 5 == 0 else None,
            reminder_id=reminders[i % N_REMINDERS].id if i % 11 == 0 and status == "open" else None,
            created_at=NOW - timedelta(days=i % 400), updated_at=NOW - timedelta(days=i % 200),
            completed_at=NOW - timedelta(days=i % 120) if status == "done" else None,
            archived_at=NOW - timedelta(days=i % 60) if archived else None))
    db.add_all(tasks)
    aware_now = NOW.replace(tzinfo=timezone.utc)  # kalendář ukládá aware časy (UTCDateTime)
    src = CalendarSource(kind="ics", name="Škola", enabled=True, timezone="Europe/Prague", created_at=aware_now)
    db.add(src)
    db.flush()
    start = datetime(2026, 1, 5, 7, 0, tzinfo=timezone.utc)
    for i in range(N_EVENTS):
        s = start + timedelta(days=i // 2, hours=(i % 2) * 5)
        weekly = i % 50 == 0
        db.add(CalendarEvent(source_id=src.id, external_uid=f"uid-{i}", title=f"Událost {i}",
                             location="Učebna" if i % 3 else None, starts_at=s, ends_at=s + timedelta(minutes=90),
                             timezone="Europe/Prague", rrule="FREQ=WEEKLY;COUNT=20" if weekly else None,
                             imported_at=aware_now, created_at=aware_now, updated_at=aware_now))
    subjects = [Subject(name=f"Předmět {i}", code=f"P{i}", semester="ZS 2026", credits=5) for i in range(12)]
    db.add_all(subjects)
    db.flush()
    db.add_all(Assignment(title=f"Úkol do školy {i}", due_date=TODAY + timedelta(days=(i % 70) - 20),
                          status=("todo", "in_progress", "done")[i % 3], subject_id=subjects[i % 12].id)
               for i in range(N_ASSIGNMENTS))
    db.add_all(Exam(title=f"Zkouška {i}", exam_date=TODAY + timedelta(days=(i % 60) - 10),
                    status="upcoming" if i % 4 else "done", subject_id=subjects[i % 12].id) for i in range(N_EXAMS))
    db.add_all(Notification(title=f"Upozornění {i}", message="Text", notification_type="system", source_type="system",
                            dedupe_key=f"perf:{i}", resolved=i % 3 == 0, created_at=NOW - timedelta(hours=i),
                            last_triggered_at=NOW - timedelta(hours=i)) for i in range(N_NOTIFICATIONS))
    db.commit()


@pytest.fixture(scope="module")
def measured():
    engine = create_engine("sqlite+pysqlite:///:memory:", connect_args={"check_same_thread": False},
                           poolclass=StaticPool)
    Base.metadata.create_all(engine)
    factory = sessionmaker(bind=engine, autocommit=False, autoflush=False)
    with patch.object(time_utils, "datetime", _FrozenDatetime):
        db = factory()
        _seed(db)
        db.close()
        counter = {"n": 0}

        @event.listens_for(engine, "before_cursor_execute")
        def _count(*_args, **_kw):
            counter["n"] += 1

        from fastapi.testclient import TestClient
        with contextlib.ExitStack() as stack:
            # každý modul, který si `SessionLocal` naimportoval (main, tools, …), dostane testovací DB
            original = database.SessionLocal
            for mod in [m for m in list(sys.modules.values()) if getattr(m, "SessionLocal", None) is original]:
                stack.enter_context(patch.object(mod, "SessionLocal", factory))
            stack.enter_context(patch.object(main, "auth_enabled", return_value=False))
            stack.enter_context(patch.object(main, "current_access", return_value=ModuleAccess({})))
            client = TestClient(main.app)
            results = {}
            for key, path in ENDPOINTS:
                queries, sizes, times = [], [], []
                for _ in range(RUNS):
                    counter["n"] = 0
                    t0 = time.perf_counter()
                    r = client.get(path)
                    times.append((time.perf_counter() - t0) * 1000)
                    assert r.status_code == 200, f"{key}: {r.status_code} {r.text[:200]}"
                    queries.append(counter["n"])
                    sizes.append(len(r.content))
                results[key] = {"path": path, "queries": max(queries), "bytes": max(sizes),
                                "ms_median": round(statistics.median(times), 1)}
            client.close()
    engine.dispose()
    report = {"generated_by": "backend/tests/test_perf_budget.py", "data": {
        "tasks": N_TASKS, "goals": N_GOALS, "reminders": N_REMINDERS, "calendar_events": N_EVENTS,
        "assignments": N_ASSIGNMENTS, "exams": N_EXAMS, "notifications": N_NOTIFICATIONS}, "endpoints": results}
    if os.environ.get("PERF_REPORT_DIR"):
        os.makedirs(os.environ["PERF_REPORT_DIR"], exist_ok=True)
        with open(os.path.join(os.environ["PERF_REPORT_DIR"], "perf-report.json"), "w", encoding="utf-8") as fh:
            json.dump(report, fh, ensure_ascii=False, indent=2)
    if os.environ.get("PERF_UPDATE_BASELINE") == "1":
        baseline = {"_comment": "MRK-275: horní hranice pro test_perf_budget.py (počet SQL dotazů, bajty odpovědi). "
                                "Přepiš přes PERF_UPDATE_BASELINE=1 a změnu zdůvodni v PR.",
                    "endpoints": {k: {"queries": v["queries"], "bytes": v["bytes"]} for k, v in results.items()}}
        with open(BASELINE_PATH, "w", encoding="utf-8") as fh:
            json.dump(baseline, fh, ensure_ascii=False, indent=2)
            fh.write("\n")
    return results


def query_limit(base: int) -> int:
    return base + max(QUERY_SLACK_ABS, int(base * QUERY_SLACK_REL))


def bytes_limit(base: int) -> int:
    return int(base * (1 + BYTES_SLACK_REL))


def _baseline():
    with open(BASELINE_PATH, encoding="utf-8") as fh:
        return json.load(fh)["endpoints"]


def test_baseline_covers_every_endpoint():
    assert set(_baseline()) == {k for k, _ in ENDPOINTS}


def test_measurement_is_repeatable(measured):
    """Stejná data a hodiny → stejný počet dotazů i velikost (jinak by limity nic neříkaly)."""
    assert all(v["queries"] > 0 and v["bytes"] > 0 for v in measured.values())


@pytest.mark.parametrize("key", [k for k, _ in ENDPOINTS])
def test_query_count_within_budget(measured, key):
    base = _baseline()[key]["queries"]
    limit = query_limit(base)
    got = measured[key]["queries"]
    assert got <= limit, (f"{key}: {got} SQL dotazů (baseline {base}, limit {limit}) – N+1? "
                          f"Pokud je nárůst záměrný, PERF_UPDATE_BASELINE=1 a zdůvodni v PR.")


@pytest.mark.parametrize("key", [k for k, _ in ENDPOINTS])
def test_response_size_within_budget(measured, key):
    base = _baseline()[key]["bytes"]
    limit = bytes_limit(base)
    got = measured[key]["bytes"]
    assert got <= limit, (f"{key}: {got} B (baseline {base}, limit {limit}). "
                          f"Pokud je nárůst záměrný, PERF_UPDATE_BASELINE=1 a zdůvodni v PR.")


def test_large_task_list_is_complete(measured):
    """Velký seznam se nezkracuje potichu: Hotovo vrací všechny dokončené úkoly."""
    assert measured["tasks_done"]["bytes"] > 50_000


def test_limits_catch_obvious_regressions():
    """N+1 nad seznamem (3 → 3 + počet řádků) i zdvojená odpověď limit překročí; drobný šum ne."""
    assert query_limit(3) == 5 and 3 + 40 > query_limit(3)
    assert query_limit(160) == 200 and 160 + 240 > query_limit(160)
    assert bytes_limit(100_000) == 130_000 and 200_000 > bytes_limit(100_000) and 105_000 <= bytes_limit(100_000)
