"""MRK-256: Denní uzávěrka – obsah bez LLM, nejvýš jedna notifikace denně, nic se samo nepřepisuje, nastavení s auditem."""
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

import database  # noqa: E402
import delivery_service  # noqa: E402
import evening_review as er  # noqa: E402
import scheduler_service  # noqa: E402
from database import Base  # noqa: E402
from module_registry import ModuleAccess  # noqa: E402
from models import ActivityLog, Assignment, Notification, Reminder, Subject  # noqa: E402
from time_utils import local_to_utc  # noqa: E402

# So 10. 10. 2026, Praha (CEST = UTC+2)
EVENING = local_to_utc(datetime(2026, 10, 10, 21, 30))
AFTERNOON = local_to_utc(datetime(2026, 10, 10, 15, 0))


def utc(h, mi=0, day=10):
    return local_to_utc(datetime(2026, 10, day, h, mi))


class EveningBase(unittest.TestCase):
    def setUp(self):
        self.engine = create_engine("sqlite+pysqlite:///:memory:", connect_args={"check_same_thread": False},
                                    poolclass=StaticPool)
        Base.metadata.create_all(bind=self.engine)
        self.Session = sessionmaker(bind=self.engine)
        self.db = self.Session()
        self.db.add_all([
            Subject(id=1, name="Fyzika"),
            Reminder(id=1, title="Zavolat doktorovi", due_at=utc(18), status="fired"),
            Reminder(id=2, title="Ranní protažení", due_at=utc(8), status="done"),
            Reminder(id=3, title="Koupit lístky", due_at=utc(9, day=11), status="scheduled"),
            Assignment(id=1, title="Laboratorní protokol", subject_id=1, due_date=date(2026, 10, 10), status="todo"),
            Assignment(id=2, title="Hotová sada", subject_id=1, due_date=date(2026, 10, 10), status="done",
                       completed_at=utc(12)),
            Assignment(id=3, title="Esej na zítra", subject_id=1, due_date=date(2026, 10, 11), status="todo"),
        ])
        self.db.commit()
        self.access = ModuleAccess({"calendar": False})

    def tearDown(self):
        self.db.close()
        self.engine.dispose()

    def build(self, now=EVENING):
        return er.build(self.db, now, access=self.access)


class ContentTestCase(EveningBase):
    def test_done_open_tomorrow_and_suggestions_without_llm(self):
        with patch("structured_llm.call_structured", side_effect=AssertionError("LLM se nesmí volat")):
            out = self.build()
        titles = lambda key: sorted(i["title"] for i in out[key])  # noqa: E731
        self.assertEqual(titles("done"), ["Hotová sada", "Ranní protažení"])
        self.assertEqual(titles("open"), ["Laboratorní protokol", "Zavolat doktorovi"])
        self.assertEqual(titles("tomorrow"), ["Esej na zítra", "Koupit lístky"])
        self.assertEqual([s["ref"] for s in out["suggestions"]], ["reminder:1"], "odložit jde jen připomínka")
        self.assertEqual(out["summary"], "Uzávěrka: hotovo 2 věci, otevřené 2, zítra 2 termíny.")

    def test_building_never_rewrites_unfinished_items(self):
        before = [(r.id, r.status, r.due_at) for r in self.db.query(Reminder).order_by(Reminder.id)]
        self.build()
        er.run_scheduled(self.db, EVENING)
        self.db.expire_all()
        self.assertEqual([(r.id, r.status, r.due_at) for r in self.db.query(Reminder).order_by(Reminder.id)], before)
        self.assertEqual(self.db.query(Assignment).filter_by(id=1).one().status, "todo")
        self.assertEqual(self.db.query(ActivityLog).count(), 0, "uzávěrka nic nezapisuje (kromě notifikace)")


class SchedulerTestCase(EveningBase):
    def notes(self):
        return self.db.query(Notification).filter_by(notification_type="evening_review").all()

    def test_at_most_once_per_day_and_not_before_time(self):
        self.assertEqual(er.run_scheduled(self.db, AFTERNOON), "not_yet")
        self.assertEqual(er.run_scheduled(self.db, EVENING), "notified")
        for minutes in range(5, 150, 5):  # job běží každých 5 min do půlnoci
            self.assertEqual(er.run_scheduled(self.db, local_to_utc(datetime(2026, 10, 10, 21, 30 + minutes % 30))), "exists")
        notes = self.notes()
        self.assertEqual(len(notes), 1)
        self.assertEqual((notes[0].dedupe_key, notes[0].action_url), ("evening_review:2026-10-10", "/today#uzaverka"))
        self.assertIn("Uzávěrka:", notes[0].message)
        # další den nová (a včerejší se uzavře)
        self.assertEqual(er.run_scheduled(self.db, local_to_utc(datetime(2026, 10, 11, 21, 5))), "notified")
        self.assertEqual(sorted((n.dedupe_key, n.resolved) for n in self.notes()),
                         [("evening_review:2026-10-10", True), ("evening_review:2026-10-11", False)])

    def test_user_can_turn_off_or_move_time(self):
        er.save_settings(self.db, {"enabled": False, "time": "21:00"})
        self.db.commit()
        self.assertEqual(er.run_scheduled(self.db, EVENING), "off")
        er.save_settings(self.db, {"enabled": True, "time": "22:15"})
        self.db.commit()
        self.assertEqual(er.run_scheduled(self.db, EVENING), "not_yet")
        self.assertEqual(er.run_scheduled(self.db, local_to_utc(datetime(2026, 10, 10, 22, 20))), "notified")
        with patch.dict(os.environ, {"EVENING_REVIEW_ENABLED": "false"}):
            self.assertEqual(er.run_scheduled(self.db, EVENING), "disabled")

    def test_push_type_and_push_once(self):
        self.assertIn("evening_review", delivery_service.deliverable_types())
        with patch.dict(os.environ, {"EVENING_REVIEW_PUSH": "false"}):
            self.assertNotIn("evening_review", delivery_service.deliverable_types())

    def test_scheduler_job_isolated_and_does_not_mark_disabled_env_as_stopped(self):
        with patch.object(scheduler_service, "SessionLocal", self.Session), \
                patch("evening_review.run_scheduled", side_effect=RuntimeError("boom")):
            scheduler_service._run_evening_review_job()  # nesmí vyhodit
        with patch.object(scheduler_service, "SCHEDULER_ENABLED", False), \
                patch.object(scheduler_service, "REMINDERS_CHECK_ENABLED", False), \
                patch.object(scheduler_service, "DAILY_BRIEFING_ENABLED", False), \
                patch.object(scheduler_service, "WEEKLY_REVIEW_ENABLED", False), \
                patch.object(scheduler_service, "EVENING_REVIEW_ENABLED", True):
            self.assertEqual(scheduler_service.scheduler_snapshot()["status"], "disabled")


class SettingsAuditTestCase(EveningBase):
    def test_two_different_changes_in_one_minute_are_both_audited(self):
        """Regrese (Codex review): audit klíč po minutách spolkl druhou změnu (vypnutí) ve stejné minutě."""
        er.save_settings(self.db, {"enabled": True, "time": "20:30"}, now=local_to_utc(datetime(2026, 10, 10, 21, 30, 0)))
        self.db.commit()
        er.save_settings(self.db, {"enabled": False, "time": "20:30"}, now=local_to_utc(datetime(2026, 10, 10, 21, 30, 10)))
        self.db.commit()
        logs = [r.summary for r in self.db.query(ActivityLog).filter_by(entity_type="JarvisSetting").order_by(ActivityLog.id)]
        self.assertEqual(logs, ["Denní uzávěrka zapnutá v 20:30", "Denní uzávěrka vypnutá"])
        self.assertEqual(er.load_settings(self.db), {"enabled": False, "time": "20:30"})


class SettingsApiTestCase(EveningBase):
    def client(self):
        import main
        return TestClient(main.app)

    def test_settings_validation_audit_and_payload(self):
        with patch.object(database, "SessionLocal", self.Session):
            c = self.client()
            self.assertEqual(c.put("/evening-review/settings", json={"enabled": True, "time": "25:00"}).status_code, 422)
            r = c.put("/evening-review/settings", json={"enabled": True, "time": "20:30"})
            self.assertEqual(r.status_code, 200, r.text)
            self.assertEqual(r.json()["settings"], {"enabled": True, "time": "20:30"})
            c.put("/evening-review/settings", json={"enabled": True, "time": "20:30"})  # beze změny = bez zápisu
            body = c.get("/evening-review").json()
        self.assertEqual(body["settings"], {"enabled": True, "time": "20:30"})
        self.assertIn("review", body)
        logs = self.db.query(ActivityLog).filter_by(entity_type="JarvisSetting").all()
        self.assertEqual(len(logs), 1)
        self.assertIn("20:30", logs[0].summary)
