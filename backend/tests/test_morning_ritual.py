"""Ranní rituál: kandidáti z Dneška, výběr nejvýš 3 priorit s auditem, vyhodnocení v Denní uzávěrce a u draka."""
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
import device_mascot_bridge as bridge  # noqa: E402
import evening_review as er  # noqa: E402
import morning_ritual as mr  # noqa: E402
import today_service  # noqa: E402
from database import Base  # noqa: E402
from module_registry import ModuleAccess  # noqa: E402
from models import ActivityLog, Assignment, JarvisSetting, Reminder, Subject  # noqa: E402
from time_utils import local_to_utc, now_local  # noqa: E402

# So 10. 10. 2026, Praha (CEST = UTC+2)
MORNING = local_to_utc(datetime(2026, 10, 10, 7, 30))
EVENING = local_to_utc(datetime(2026, 10, 10, 21, 30))
NEXT_DAY = local_to_utc(datetime(2026, 10, 11, 7, 30))


def utc(h, mi=0, day=10):
    return local_to_utc(datetime(2026, 10, day, h, mi))


class RitualBase(unittest.TestCase):
    def setUp(self):
        self.engine = create_engine("sqlite+pysqlite:///:memory:", connect_args={"check_same_thread": False},
                                    poolclass=StaticPool)
        Base.metadata.create_all(bind=self.engine)
        self.Session = sessionmaker(bind=self.engine)
        self.db = self.Session()
        self.db.add_all([
            Subject(id=1, name="Fyzika"),
            Reminder(id=1, title="Zavolat doktorovi", due_at=utc(18), status="scheduled"),
            Assignment(id=1, title="Laboratorní protokol", subject_id=1, due_date=date(2026, 10, 10), status="todo"),
            Assignment(id=2, title="Prošlý úkol", subject_id=1, due_date=date(2026, 10, 8), status="todo"),
            Assignment(id=3, title="Hotová sada", subject_id=1, due_date=date(2026, 10, 10), status="done",
                       completed_at=utc(6)),
        ])
        self.db.commit()
        self.access = ModuleAccess({"calendar": False})

    def tearDown(self):
        self.db.close()
        self.engine.dispose()

    def today(self, now=MORNING):
        return today_service.build_today(self.db, now, access=self.access)

    def save(self, refs, now=MORNING):
        out = mr.save_selection(self.db, refs, self.today(now), now=now)
        self.db.commit()
        return out


class CandidatesTestCase(RitualBase):
    def test_burning_today_and_plan_without_llm(self):
        with patch("structured_llm.call_structured", side_effect=AssertionError("LLM se nesmí volat")):
            c = mr.payload(self.db, MORNING, access=self.access)["candidates"]
        self.assertEqual([x["ref"] for x in c["burning"]], ["assignment:2"], "po termínu = hoří")
        self.assertEqual(sorted(x["ref"] for x in c["today"]), ["assignment:1", "reminder:1"],
                         "termíny dnes jen otevřené (hotová sada ne)")
        self.assertTrue(all(x["group"] == "today" for x in c["today"]))

    def test_notifications_and_free_blocks_are_not_candidates(self):
        data = {"attention": [{"id": "notification:9", "type": "notification", "title": "Upozornění"}],
                "timeline": [{"id": "calendar_free_block:1", "type": "calendar_free_block", "title": "Volno", "status": "open"},
                             {"id": "calendar_event:abc", "type": "calendar_event", "title": "Bez čísla", "status": "open"}],
                "priorities": []}
        self.assertEqual(mr.candidates(data), {"burning": [], "today": [], "plan": []})


class SelectionTestCase(RitualBase):
    def test_save_up_to_three_with_audit_in_same_transaction(self):
        items = self.save(["assignment:2", "reminder:1"])
        self.assertEqual([p["title"] for p in items], ["Prošlý úkol", "Zavolat doktorovi"])
        logs = self.db.query(ActivityLog).filter_by(entity_type="JarvisSetting").all()
        self.assertEqual([x.summary for x in logs], ["Ranní rituál: 2 priority dne"])
        self.save(["assignment:2", "reminder:1"])  # beze změny = bez zápisu
        self.assertEqual(self.db.query(ActivityLog).filter_by(entity_type="JarvisSetting").count(), 1)
        self.assertEqual([p["ref"] for p in mr.load_selection(self.db, date(2026, 10, 10))], ["assignment:2", "reminder:1"])

    def test_invalid_selection_writes_nothing(self):
        for refs in (["assignment:1", "assignment:2", "reminder:1", "assignment:3"],  # víc než 3
                     ["assignment:1", "assignment:1"],                                 # duplicita
                     ["assignment:3"],                                                 # hotové = není kandidát
                     ["assignment:999"], "assignment:1"):
            with self.assertRaises(mr.RitualError, msg=refs):
                mr.save_selection(self.db, refs, self.today(), now=MORNING)
        self.db.rollback()
        self.assertIsNone(self.db.get(JarvisSetting, mr.KEY))
        self.assertEqual(self.db.query(ActivityLog).count(), 0)

    def test_new_day_starts_empty_and_clearing_is_audited(self):
        self.save(["assignment:1"])
        self.assertEqual(mr.load_selection(self.db, date(2026, 10, 11)), [], "výběr platí jen pro svůj den")
        self.save([])
        self.assertEqual(mr.load_selection(self.db, date(2026, 10, 10)), [])
        self.assertEqual(self.db.query(ActivityLog).order_by(ActivityLog.id.desc()).first().summary,
                         "Ranní rituál: priority dne zrušeny")

    def test_corrupted_stored_value_is_ignored(self):
        self.db.add(JarvisSetting(key=mr.KEY, value='{"date": 5}', updated_at=MORNING))
        self.db.commit()
        self.assertEqual(mr.load_selection(self.db, date(2026, 10, 10)), [])


class EvaluationTestCase(RitualBase):
    def test_priorities_done_after_completion_and_in_evening_review(self):
        self.save(["assignment:1", "reminder:1"])
        self.assertEqual(mr.for_today(self.db, MORNING, access=self.access)["done"], 0)
        a = self.db.get(Assignment, 1)
        a.status, a.completed_at = "done", utc(12)
        self.db.commit()
        out = er.build(self.db, EVENING, access=self.access)
        self.assertEqual(out["priorities"]["total"], 2)
        self.assertEqual([(p["ref"], p["done"]) for p in out["priorities"]["items"]],
                         [("assignment:1", True), ("reminder:1", False)])
        self.assertTrue(out["summary"].endswith("priority dne 1/2."), out["summary"])

    def test_evening_summary_unchanged_without_selection(self):
        out = er.build(self.db, EVENING, access=self.access)
        self.assertEqual(out["priorities"], {"items": [], "done": 0, "total": 0})
        self.assertNotIn("priority", out["summary"])

    def test_pure_evaluate(self):
        sel = [{"ref": "reminder:1", "title": "A"}, {"ref": "exam:2", "title": "B"}]
        today = {"timeline": [{"id": "reminder:1", "status": "done"}]}
        self.assertEqual(mr.evaluate(sel, today, {"exam:2"})["done"], 2)
        self.assertEqual(mr.evaluate(sel, today, set())["done"], 1)


class DisabledModuleTestCase(RitualBase):
    def test_priority_of_disabled_module_is_hidden_everywhere(self):
        self.save(["assignment:1", "reminder:1"])
        off = ModuleAccess({"calendar": False, "school": False})
        empty = {"date": "2026-10-10", "timeline": [], "attention": [], "priorities": []}
        with patch("today_service.build_today", return_value=empty):
            body = mr.payload(self.db, MORNING, access=off)
        self.assertEqual([p["ref"] for p in body["priorities"]["items"]], ["reminder:1"], "školní priorita skrytá")
        self.assertNotIn("Laboratorní protokol", str(body))
        evening = er.build(self.db, EVENING, access=off)
        self.assertEqual([p["ref"] for p in evening["priorities"]["items"]], ["reminder:1"])
        self.assertTrue(evening["summary"].endswith("priority dne 0/1."), evening["summary"])
        with patch("module_registry.current_access", return_value=off), \
                patch("device_mascot_bridge._game_minutes", return_value=0):
            texts = [e["text"] for e in bridge.events(self.db, MORNING)["events"]]
        self.assertFalse(any("Laboratorní protokol" in t for t in texts), texts)
        # po zapnutí se uložený výběr vrátí
        self.assertEqual(mr.for_today(self.db, MORNING, access=self.access)["total"], 2)


class DragonTestCase(RitualBase):
    def events(self, now):
        with patch("module_registry.current_access", return_value=self.access), \
                patch.object(bridge, "_game_minutes", return_value=0):
            return [e for e in bridge.events(self.db, now)["events"] if e["kind"] in ("ritual", "priorities", "priorities_done")]

    def test_morning_nudge_then_priorities_then_joy(self):
        self.assertEqual([e["kind"] for e in self.events(MORNING)], ["ritual"])
        self.assertEqual(self.events(utc(14)), [], "pobídka jen ráno")
        self.save(["assignment:1"])
        ev = self.events(MORNING)
        self.assertEqual([(e["kind"], e["text"]) for e in ev], [("priorities", "Priority dne: Laboratorní protokol")])
        a = self.db.get(Assignment, 1)
        a.status, a.completed_at = "done", utc(8)
        self.db.commit()
        self.assertEqual([(e["kind"], e["mood"]) for e in self.events(utc(9))], [("priorities_done", "success")])

    def test_compose_without_priorities_is_unchanged(self):
        self.assertEqual(bridge.compose({"date": "2026-10-10", "timeline": []}, 8), [])


class ApiTestCase(RitualBase):
    def test_get_put_and_validation(self):
        today = now_local().date()
        self.db.add(Assignment(id=10, title="Dnešní úkol", subject_id=1, due_date=today, status="todo"))
        self.db.add(Assignment(id=11, title="Včerejší", subject_id=1, due_date=today - timedelta(days=1), status="todo"))
        self.db.commit()
        import main
        with patch.object(database, "SessionLocal", self.Session):
            c = TestClient(main.app)
            body = c.get("/morning-ritual").json()
            self.assertEqual(body["max_priorities"], 3)
            self.assertIn("assignment:10", [x["ref"] for x in body["candidates"]["today"]])
            self.assertEqual(c.put("/morning-ritual/priorities", json={"refs": ["assignment:999"]}).status_code, 422)
            r = c.put("/morning-ritual/priorities", json={"refs": ["assignment:10", "assignment:11"]})
            self.assertEqual(r.status_code, 200, r.text)
            self.assertEqual([p["ref"] for p in r.json()["priorities"]["items"]], ["assignment:10", "assignment:11"])


if __name__ == "__main__":
    unittest.main()
