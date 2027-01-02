"""Měsíční archiv „co se stalo" – deterministický souhrn měsíce z faktů, Aktivity a práce; Finance jen čísla a jen
při zapnutém modulu; vypnuté moduly se vynechají; Markdown a HTML k tisku bez injekce. Žádný Groq ani síť."""
import os
import sys
import unittest
from datetime import date, datetime
from unittest.mock import patch

os.environ.setdefault("DATABASE_URL", "sqlite+pysqlite:///:memory:")
os.environ.setdefault("GROQ_API_KEY", "x")
BACKEND_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
if BACKEND_DIR not in sys.path:
    sys.path.insert(0, BACKEND_DIR)

from fastapi.testclient import TestClient  # noqa: E402
from sqlalchemy import create_engine  # noqa: E402
from sqlalchemy.orm import sessionmaker  # noqa: E402
from sqlalchemy.pool import StaticPool  # noqa: E402

import auth_service  # noqa: E402
import database  # noqa: E402
import main  # noqa: E402
import module_registry as mr  # noqa: E402
import monthly_archive as ma  # noqa: E402
from database import Base  # noqa: E402
from domain_events import ActivityProjection, append_domain_event  # noqa: E402
from models import ActivityLog, Goal, WorkSession  # noqa: E402
from module_registry import ModuleAccess  # noqa: E402

MODULE_ENV = [m.env_name for m in mr.MODULES]
NOW = datetime(2027, 2, 3, 9, 0)  # naive UTC
JAN = date(2027, 1, 1)


def _session():
    engine = create_engine("sqlite+pysqlite:///:memory:", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    Base.metadata.create_all(bind=engine)
    return engine, sessionmaker(bind=engine, autocommit=False, autoflush=False)


def _fact(db, event_type, aggregate_type, aggregate_id, when, *, area=None, action="complete", summary=None,
          entity_type=None, payload=None):
    activity = ActivityProjection(area, action, summary, entity_type=entity_type, entity_id=aggregate_id) if area else None
    append_domain_event(db, event_type=event_type, aggregate_type=aggregate_type, aggregate_id=aggregate_id,
                        payload=payload or {}, activity=activity, now=when)
    if activity:
        db.flush()
        db.query(ActivityLog).order_by(ActivityLog.id.desc()).first().timestamp = when
    db.flush()


def _seed(db):
    # škola: úkol 1 splněn, úkol 2 splněn a znovu otevřen (nepočítá se), zkouška uzavřena
    _fact(db, "school.assignment.completed", "assignment", 1, datetime(2027, 1, 5, 10), area="school",
          summary="Úkol splněn: Esej z dějepisu", entity_type="Assignment", payload={"assignment_id": 1})
    _fact(db, "school.assignment.completed", "assignment", 2, datetime(2027, 1, 6, 10), area="school",
          summary="Úkol splněn: Referát", entity_type="Assignment", payload={"assignment_id": 2})
    _fact(db, "school.assignment.reopened", "assignment", 2, datetime(2027, 1, 7, 10), area="school", action="update",
          summary="Úkol znovu otevřen: Referát", entity_type="Assignment", payload={"assignment_id": 2})
    _fact(db, "school.exam.closed", "exam", 4, datetime(2027, 1, 20, 10), area="school",
          summary="Zkouška uzavřena: Matematika", entity_type="Exam", payload={"exam_id": 4, "outcome": "passed"})
    # hranice měsíce v Praze (zimní čas UTC+1): 31. 12. 23:00 UTC = 1. 1. 00:00 → leden; 22:59 UTC = prosinec
    _fact(db, "school.assignment.completed", "assignment", 7, datetime(2026, 12, 31, 23, 0), area="school",
          summary="Úkol splněn: Silvestrovský", entity_type="Assignment", payload={"assignment_id": 7})
    _fact(db, "school.assignment.completed", "assignment", 8, datetime(2026, 12, 31, 22, 59), area="school",
          summary="Úkol splněn: Těsně před půlnocí", entity_type="Assignment", payload={"assignment_id": 8})
    _fact(db, "school.assignment.completed", "assignment", 9, datetime(2027, 2, 1, 8), area="school",
          summary="Úkol splněn: Únorový", entity_type="Assignment", payload={"assignment_id": 9})
    # cíle: běžný splněný, finanční splněný (nesmí se objevit)
    db.add_all([Goal(id=1, area="osobní", title="Přečíst 5 knih", source="manual"), Goal(id=2, area="finance", title="Našetřit", source="finance_balance")])
    db.flush()
    _fact(db, "goals.goal.completed", "goal", 1, datetime(2027, 1, 15, 10), area="goals",
          summary="Cíl 'Přečíst 5 knih' splněn", entity_type="Goal", payload={"goal_id": 1})
    _fact(db, "goals.goal.completed", "goal", 2, datetime(2027, 1, 16, 10), area="goals",
          summary="Cíl 'Našetřit' splněn", entity_type="Goal", payload={"goal_id": 2})
    # návyky a úkoly
    for day in (3, 4, 5):
        _fact(db, "habits.entry.done", "entry", day, datetime(2027, 1, day, 18),
              payload={"habit_id": 1, "date": f"2027-01-{day:02d}"})
    _fact(db, "habits.entry.skipped", "entry", 9, datetime(2027, 1, 9, 18), payload={"habit_id": 1, "date": "2027-01-09"})
    # review #323: přepnutí téhož dne done → skipped → done = jeden splněný den
    for state, hour in (("done", 8), ("skipped", 9), ("done", 10)):
        _fact(db, f"habits.entry.{state}", "entry", 10, datetime(2027, 1, 10, hour),
              payload={"habit_id": 1, "date": "2027-01-10"})
    # zpětný zápis lednového dne až v únoru patří do ledna; prosincový den zapsaný v lednu ne
    _fact(db, "habits.entry.done", "entry", 31, datetime(2027, 2, 2, 8), payload={"habit_id": 1, "date": "2027-01-31"})
    _fact(db, "habits.entry.skipped", "entry", 30, datetime(2027, 1, 2, 8), payload={"habit_id": 1, "date": "2026-12-30"})
    _fact(db, "tasks.task.completed", "task", 3, datetime(2027, 1, 10, 12), area="tasks",
          summary="Dokončen úkol: Zavolat pojišťovně", entity_type="personal_task", payload={"task_id": 3})
    # práce
    db.add_all([WorkSession(date=date(2027, 1, 4), hours=4, project="Brigáda"),
                WorkSession(date=date(2027, 1, 5), hours=3.5, project="Brigáda"),
                WorkSession(date=date(2027, 1, 31), hours=2, project=""),
                WorkSession(date=date(2027, 2, 1), hours=8, project="Brigáda")])
    # finanční Aktivita – nesmí do položek ani počtů
    db.add(ActivityLog(area="finance", action_type="create", summary="Platba 1234 Kč", timestamp=datetime(2027, 1, 8)))
    db.commit()


class ArchiveTestCase(unittest.TestCase):
    def setUp(self):
        self.engine, self.Session = _session()
        self.db = self.Session()
        _seed(self.db)

    def tearDown(self):
        self.db.close()
        self.engine.dispose()

    def _archive(self, flags=None):
        with patch.object(ma, "_finance_numbers", return_value=[("Příjmy", "1 000 Kč")]):
            return ma.build_archive(self.db, JAN, access=ModuleAccess(flags or {}), now=NOW)

    def _section(self, archive, key):
        return next((s for s in archive["sections"] if s["key"] == key), None)

    def test_parse_month(self):
        self.assertEqual(ma.parse_month(None, date(2027, 1, 15)), date(2026, 12, 1), "výchozí = minulý měsíc")
        self.assertEqual(ma.parse_month("2027-01", date(2027, 1, 15)), JAN)
        for bad in ("2027-13", "27-01", "2027-1", "x", "2027-02"):
            with self.assertRaises(ma.ArchiveError, msg=bad):
                ma.parse_month(bad, date(2027, 1, 15))
        self.assertEqual(ma.month_label(JAN), "leden 2027")

    def test_sections_from_facts(self):
        a = self._archive()
        self.assertEqual((a["month"], a["label"], a["partial"]), ("2027-01", "leden 2027", False))
        school = self._section(a, "school")
        self.assertEqual(school["numbers"][0], {"label": "Splněné úkoly", "value": "2"}, "1 a 7 – bez znovu otevřeného a mimo měsíc")
        self.assertEqual(school["numbers"][1]["value"], "složeno 1×")
        self.assertEqual(school["items"][0], "1. 1. Úkol splněn: Silvestrovský", "pražský den")
        joined = " | ".join(school["items"])
        self.assertNotIn("Referát", joined)
        self.assertNotIn("Únorový", joined)
        self.assertNotIn("Těsně před půlnocí", joined)
        self.assertIn("Zkouška uzavřena: Matematika", joined)
        work = self._section(a, "work")
        self.assertEqual(work["numbers"], [{"label": "Odpracováno", "value": "9,5 h"}, {"label": "Dny s prací", "value": "3"}])
        self.assertEqual(work["items"], ["Brigáda: 7,5 h", "bez projektu: 2 h"])
        goals = self._section(a, "goals")
        self.assertEqual(goals["numbers"][0]["value"], "1", "finanční cíl se nepočítá")
        self.assertNotIn("Našetřit", " ".join(goals["items"]))
        self.assertEqual(self._section(a, "habits")["numbers"], [{"label": "Splněno", "value": "5"},
                                                                 {"label": "Přeskočeno", "value": "1"}],
                         "3., 4., 5., 10. (jednou) a zpětně 31.; přeskočeno jen 9.")
        self.assertEqual(self._section(a, "tasks")["items"], ["10. 1. Dokončen úkol: Zavolat pojišťovně"])
        activity = self._section(a, "activity")
        self.assertFalse([i for i in activity["items"] if "Finance" in i or "finance" in i])

    def test_finance_only_numbers_and_only_when_enabled(self):
        a = self._archive()
        fin = self._section(a, "finance")
        self.assertEqual(fin["numbers"], [{"label": "Příjmy", "value": "1 000 Kč"}])
        self.assertEqual(fin["items"], [], "žádné transakce ani položky")
        self.assertNotIn("1234", ma.to_markdown(a))
        off = self._archive({"finance": False})
        self.assertIsNone(self._section(off, "finance"))

    def test_disabled_modules_are_left_out(self):
        a = self._archive({"school": False, "tasks": False})
        self.assertIsNone(self._section(a, "school"))
        self.assertIsNone(self._section(a, "tasks"))
        self.assertFalse([i for i in self._section(a, "activity")["items"] if i.startswith(("Škola", "Úkoly"))])

    def test_real_finance_totals_path(self):
        a = ma.build_archive(self.db, JAN, access=ModuleAccess({}), now=NOW)  # prázdný ledger = nuly, bez chyby
        self.assertEqual([n["value"] for n in self._section(a, "finance")["numbers"]], ["0 Kč", "0 Kč", "+0 Kč"])

    def test_partial_month(self):
        a = ma.build_archive(self.db, date(2027, 2, 1), access=ModuleAccess({"finance": False}), now=NOW)
        self.assertTrue(a["partial"])
        self.assertIn("Měsíc ještě neskončil", ma.to_markdown(a))

    def test_outputs_escape_user_text(self):
        _fact(self.db, "tasks.task.completed", "task", 99, datetime(2027, 1, 11, 12), area="tasks",
              summary="Dokončen úkol: <script>alert(1)</script> *tučně* [odkaz](javascript:x)", entity_type="personal_task",
              payload={"task_id": 99})
        self.db.commit()
        a = self._archive()
        page = ma.to_html(a)
        self.assertNotIn("<script>", page)
        self.assertIn("&lt;script&gt;", page)
        md = ma.to_markdown(a)
        self.assertIn(r"\<script\>", md)
        self.assertIn(r"\[odkaz\]", md)
        self.assertTrue(md.startswith("# Měsíční archiv – leden 2027"))


class ArchiveApiTestCase(unittest.TestCase):
    def setUp(self):
        self.engine, self.Session = _session()
        db = self.Session()
        _seed(db)
        db.close()
        self._orig = (auth_service.SessionLocal, main.SessionLocal, database.SessionLocal, auth_service.AUTH_PIN_HASH,
                      auth_service._failed_attempts)
        auth_service.SessionLocal = main.SessionLocal = database.SessionLocal = self.Session
        auth_service.AUTH_PIN_HASH = ""
        auth_service._failed_attempts = {}
        self._env = patch.dict(os.environ, {k: v for k, v in os.environ.items() if k not in MODULE_ENV}, clear=True)
        self._env.start()
        mr.invalidate_cache()
        self._db_patch = patch.object(mr, "SessionLocal", self.Session)
        self._db_patch.start()
        self._now = patch("monthly_archive_router.utc_now", return_value=NOW)
        self._now.start()
        self.client = TestClient(main.app)

    def tearDown(self):
        self._now.stop()
        self._db_patch.stop()
        self._env.stop()
        mr.invalidate_cache()
        (auth_service.SessionLocal, main.SessionLocal, database.SessionLocal, auth_service.AUTH_PIN_HASH,
         auth_service._failed_attempts) = self._orig
        self.engine.dispose()

    def test_json_markdown_and_print(self):
        body = self.client.get("/archive/monthly").json()
        self.assertEqual(body["month"], "2027-01", "výchozí = minulý měsíc")
        self.assertEqual(self.client.get("/archive/monthly?month=2027-03").status_code, 422)
        self.assertEqual(self.client.get("/archive/monthly?month=leden").status_code, 422)
        md = self.client.get("/archive/monthly/2027-01.md")
        self.assertEqual(md.status_code, 200)
        self.assertIn('filename="archiv-2027-01.md"', md.headers["content-disposition"])
        self.assertTrue(md.headers["content-type"].startswith("text/markdown"))
        self.assertIn("## Škola", md.text)
        page = self.client.get("/archive/monthly/2027-01/print")
        self.assertEqual(page.status_code, 200)
        self.assertIn("default-src 'none'", page.headers["content-security-policy"])
        self.assertIn("<h1>Měsíční archiv – leden 2027</h1>", page.text)
        self.assertEqual(self.client.get("/archive/monthly/2027-13.md").status_code, 422)

    def test_finance_off_in_api(self):
        self.assertEqual(self.client.put("/modules/finance", json={"enabled": False}).status_code, 200)
        keys = [s["key"] for s in self.client.get("/archive/monthly?month=2027-01").json()["sections"]]
        self.assertNotIn("finance", keys)
        self.assertIn("school", keys)


if __name__ == "__main__":
    unittest.main()
