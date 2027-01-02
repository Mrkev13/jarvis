"""Týdenní statistiky: hodiny práce / studia / her, návyky, termíny včas, trend; jen zapnuté moduly; bez Financí."""
import os
import sys
import unittest
from datetime import date, datetime, timedelta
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

import database  # noqa: E402
import weekly_review_service as wrs  # noqa: E402
import weekly_stats as ws  # noqa: E402
from database import Base  # noqa: E402
from module_registry import ModuleAccess  # noqa: E402
from models import Assignment, Exam, Subject, WorkSession  # noqa: E402
from modules.computer.models import Device, DeviceAppSession  # noqa: E402
from modules.habits.models import Habit, HabitEntry  # noqa: E402
from modules.quizzes.models import QuizAttempt  # noqa: E402
from modules.school.models import ExamPrep, ExamPrepBlock  # noqa: E402
from modules.tasks.models import PersonalTask  # noqa: E402
from time_utils import local_to_utc  # noqa: E402

WEEK = date(2026, 10, 5)  # pondělí
NOW = local_to_utc(datetime(2026, 10, 11, 19, 0))  # neděle 19:00 Praha


def utc(day, h, mi=0):
    return local_to_utc(datetime(2026, 10, day, h, mi))


class StatsBase(unittest.TestCase):
    def setUp(self):
        self.engine = create_engine("sqlite+pysqlite:///:memory:", connect_args={"check_same_thread": False},
                                    poolclass=StaticPool)
        Base.metadata.create_all(bind=self.engine)
        self.Session = sessionmaker(bind=self.engine)
        self.db = self.Session()
        db = self.db
        db.add_all([
            Subject(id=1, name="Fyzika"),
            # práce: tento týden 6 h, minulý 2 h (a 9 h mimo rozsah – pondělí za týden)
            WorkSession(date=date(2026, 10, 6), hours=4, hourly_rate=200),
            WorkSession(date=date(2026, 10, 10), hours=2, hourly_rate=200),
            WorkSession(date=date(2026, 9, 30), hours=2, hourly_rate=200),
            WorkSession(date=date(2026, 10, 12), hours=9, hourly_rate=200),
            # studium: blok přípravy 1,5 h + test 30 min; minulý týden test 5 h (strop 2 h)
            Exam(id=1, title="Zkouška", subject_id=1, exam_date=date(2026, 10, 20)),
            ExamPrep(id=1, exam_id=1, hours_needed=6),
            ExamPrepBlock(prep_id=1, day=date(2026, 10, 7), hours=1.5, done_at=utc(7, 18)),
            ExamPrepBlock(prep_id=1, day=date(2026, 10, 8), hours=1, done_at=None),
            QuizAttempt(question_count=5, status="finished", started_at=utc(8, 10), finished_at=utc(8, 10, 30)),
            QuizAttempt(question_count=5, status="finished", started_at=utc(1, 10), finished_at=utc(1, 15)),
            # hry: 3 h hry + 2 h Discord (nepočítá se); minulý týden 1 h; zrušené PC se nepočítá
            Device(id=1, name="PC", token_hash="a" * 64),
            Device(id=2, name="Staré", token_hash="b" * 64, revoked_at=utc(1, 0)),
            DeviceAppSession(device_id=1, app_id="wot", app_name="World of Tanks", started_at=utc(9, 18),
                             last_seen_at=utc(9, 21), ended_at=utc(9, 21)),
            DeviceAppSession(device_id=1, app_id="discord", app_name="Discord", started_at=utc(9, 18),
                             last_seen_at=utc(9, 20), ended_at=utc(9, 20)),
            DeviceAppSession(device_id=1, app_id="wot", app_name="World of Tanks", started_at=utc(2, 18),
                             last_seen_at=utc(2, 19), ended_at=utc(2, 19)),
            DeviceAppSession(device_id=2, app_id="wot", app_name="World of Tanks", started_at=utc(9, 10),
                             last_seen_at=utc(9, 15), ended_at=utc(9, 15)),
            # návyky: 3 splněné + 1 vynechaný zapsaný + 2 odvozené (pá, so bez záznamu; neděle běží); minule 1
            Habit(id=1, name="Běh", created_at=utc(1, 8) - timedelta(days=30)),
            *[HabitEntry(habit_id=1, date=date(2026, 10, d), state="done") for d in (5, 6, 7)],
            HabitEntry(habit_id=1, date=date(2026, 10, 8), state="missed"),
            HabitEntry(habit_id=1, date=date(2026, 9, 29), state="done"),
            # termíny: úkol včas, úkol pozdě, osobní úkol včas; minulý týden 1 včas
            Assignment(title="Včas", subject_id=1, due_date=date(2026, 10, 9), status="done", completed_at=utc(8, 12)),
            Assignment(title="Pozdě", subject_id=1, due_date=date(2026, 10, 5), status="done", completed_at=utc(7, 12)),
            Assignment(title="Bez termínu", subject_id=1, due_date=None, status="done", completed_at=utc(7, 12)),
            Assignment(title="Minule", subject_id=1, due_date=date(2026, 10, 2), status="done", completed_at=utc(1, 12)),
            PersonalTask(title="Osobní", status="done", due_on=date(2026, 10, 10), completed_at=utc(10, 23, 30)),
        ])
        db.commit()
        self.access = ModuleAccess({})

    def tearDown(self):
        self.db.close()
        self.engine.dispose()

    def stats(self, access=None, now=NOW):
        cur, prev = ws.ranges(WEEK, now)
        return {m.key: m for m in ws.metrics(self.db, cur, prev, access=access or self.access)}


class StatsTestCase(StatsBase):
    def test_all_stats_with_trend(self):
        s = self.stats()
        self.assertEqual(list(s), list(ws.STAT_KEYS))
        self.assertEqual((s["work_hours"].cur, s["work_hours"].prev), (6, 2))
        self.assertEqual((s["study_hours"].cur, s["study_hours"].prev), (2, 2), "1,5 h blok + 0,5 h test; strop 2 h")
        self.assertEqual((s["game_hours"].cur, s["game_hours"].prev), (3, 1), "bez Discordu a zrušeného PC")
        self.assertEqual((s["habits_done"].cur, s["habits_done"].prev, s["habits_done"].note), (3, 1, "vynecháno 3"))
        self.assertEqual((s["deadlines_met"].cur, s["deadlines_met"].prev, s["deadlines_met"].note), (2, 1, "po termínu 1"))
        self.assertEqual(s["habits_done"].trend, "better")
        self.assertEqual(s["game_hours"].trend, "up", "hry nemají hodnocení lepší/horší")
        self.assertEqual(s["work_hours"].as_dict()["delta_text"], "+4 h (+200 %)")

    def test_same_range_comparison_mid_week(self):
        # středa 7. 10. 12:00: minulý týden jen po–st (práce po dnech: st 30. 9. se počítá celá)
        s = self.stats(now=utc(7, 12))
        self.assertEqual((s["work_hours"].cur, s["work_hours"].prev), (4, 2))
        self.assertNotIn("study_hours", s, "blok přípravy až večer, test minulý týden ve čtvrtek → nic")

    def test_disabled_modules_are_skipped(self):
        s = self.stats(ModuleAccess({"computer": False, "habits": False, "work": False, "quizzes": False,
                                     "tasks": False}))
        self.assertEqual(sorted(s), ["deadlines_met", "study_hours"])
        self.assertEqual(s["study_hours"].cur, 1.5, "jen příprava (Testy vypnuté)")
        self.assertEqual(s["deadlines_met"].cur, 1, "jen škola (Úkoly vypnuté)")

    def test_full_past_week_counts_sunday_as_missed(self):
        cur, prev = ws.ranges(WEEK, utc(20, 12))  # týden už skončil
        self.assertEqual(ws.habits(self.db, cur), (3, 4), "i neděle bez záznamu je vynechaná")

    def test_no_money_in_stats(self):
        for m in self.stats().values():
            self.assertNotEqual(m.unit, "Kč")


class SnapshotTestCase(StatsBase):
    def test_jarvis_gets_finished_numbers_in_snapshot(self):
        with patch("module_registry.current_access", return_value=self.access):
            snap = wrs._snapshot(self.db, WEEK, NOW)
        keys = [m.key for m in snap.metrics]
        self.assertEqual(keys.count("work_hours"), 1, "práci počítá snímek, statistiky ji nepřidají podruhé")
        for key in ("study_hours", "game_hours", "habits_done", "deadlines_met"):
            self.assertIn(key, keys)
        rendered = snap.render()
        self.assertIn("[metric:habits_done] Splněné návyky: 3 · minulý týden 1 · +2 · lepší · vynecháno 3", rendered)
        self.assertIn("[metric:game_hours] Hry na PC: 3 h", rendered)

    def test_fallback_content_compares_stats_without_llm(self):
        with patch("module_registry.current_access", return_value=self.access), \
                patch("structured_llm.call_structured", side_effect=AssertionError("LLM se nesmí volat")):
            out = wrs.week_payload(self.db, WEEK, NOW)
        refs = [c["ref"] for c in out["fallback"]["comparisons"]]
        self.assertIn("metric:habits_done", refs)


class ApiTestCase(StatsBase):
    def test_endpoint(self):
        import main
        with patch.object(database, "SessionLocal", self.Session), \
                patch("time_utils.utc_now", return_value=NOW):
            c = TestClient(main.app)
            r = c.get("/weekly-review/stats", params={"week_start": "2026-10-05"})
            self.assertEqual(r.status_code, 200, r.text)
            body = r.json()
            self.assertEqual(body["week_start"], "2026-10-05")
            self.assertEqual([s["key"] for s in body["stats"]], list(ws.STAT_KEYS))
            self.assertEqual(c.get("/weekly-review/stats", params={"week_start": "2026-10-06"}).status_code, 422)
            self.assertEqual(c.get("/weekly-review/stats", params={"week_start": "2026-10-12"}).status_code, 422)
            past = c.get("/weekly-review/stats", params={"week_start": "2026-09-28"}).json()
            self.assertFalse(past["partial"])


if __name__ == "__main__":
    unittest.main()
