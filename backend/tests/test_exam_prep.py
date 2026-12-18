"""MRK-172: Study Planner – návrh bloků učení, potvrzení do připomínek, plnění, stav a hlídání skluzu."""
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

import bcrypt  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402
from sqlalchemy import create_engine  # noqa: E402
from sqlalchemy.orm import sessionmaker  # noqa: E402
from sqlalchemy.pool import StaticPool  # noqa: E402

import auth_service  # noqa: E402
import database  # noqa: E402
import main  # noqa: E402
import reminder_service  # noqa: E402
from database import Base  # noqa: E402
from models import ActivityLog, DomainEvent, Exam, Reminder, Subject  # noqa: E402
from module_contracts import WatchContext  # noqa: E402
from modules.school import exam_prep  # noqa: E402
from modules.school.exam_prep import plan_blocks, prep_status  # noqa: E402
from modules.school.models import ExamPrep, ExamPrepBlock, StudyCourse, StudyMaterial  # noqa: E402
from school_integrations import INTEGRATIONS  # noqa: E402

PIN = "4821"
# 10. 11. 2026 08:00 UTC = 9:00 v Praze (pondělí) – připomínky v 17:00 ještě dnes
NOW = datetime(2026, 11, 9, 8, 0)
TODAY = date(2026, 11, 9)


def d(day: int) -> date:
    return date(2026, 11, day)


class PlannerTest(unittest.TestCase):
    def test_even_spread_and_last_block_smaller(self):
        plan = plan_blocks(first_day=d(9), exam_date=d(15), hours=5.5, max_per_day=2, block_hours=1)
        self.assertEqual(plan.shortfall_hours, 0)
        self.assertEqual(plan.free_days, 6)
        self.assertEqual([b.hours for b in plan.blocks], [1, 1, 1, 1, 1, 0.5])
        self.assertEqual([b.day for b in plan.blocks], [d(9), d(10), d(11), d(12), d(13), d(14)])

    def test_skips_busy_days_and_exam_day(self):
        plan = plan_blocks(first_day=d(9), exam_date=d(12), hours=3, max_per_day=2, block_hours=1, busy_days={d(10)})
        days = [b.day for b in plan.blocks]
        self.assertNotIn(d(10), days)
        self.assertNotIn(d(12), days, "v den zkoušky se neplánuje")
        self.assertEqual(sorted(set(days)), [d(9), d(11)])
        self.assertEqual(len(days), 3)

    def test_respects_max_per_day_and_reports_shortfall(self):
        plan = plan_blocks(first_day=d(9), exam_date=d(11), hours=6, max_per_day=2, block_hours=1)
        self.assertEqual(len(plan.blocks), 4)
        self.assertEqual(plan.shortfall_hours, 2)
        per_day = {}
        for b in plan.blocks:
            per_day[b.day] = per_day.get(b.day, 0) + b.hours
        self.assertTrue(all(h <= 2 for h in per_day.values()))

    def test_extra_blocks_spread_not_bunched(self):
        plan = plan_blocks(first_day=d(1), exam_date=d(11), hours=12, max_per_day=3, block_hours=1)
        counts = [sum(1 for b in plan.blocks if b.day == d(i)) for i in range(1, 11)]
        self.assertEqual(sum(counts), 12)
        self.assertEqual(max(counts) - min(counts), 1)
        self.assertNotEqual(counts[:2], [2, 2], "zbylé bloky nejsou natlačené na začátek")

    def test_no_days_or_no_hours(self):
        self.assertEqual(plan_blocks(first_day=d(12), exam_date=d(12), hours=3, max_per_day=2, block_hours=1).shortfall_hours, 3)
        self.assertEqual(plan_blocks(first_day=d(9), exam_date=d(12), hours=0, max_per_day=2, block_hours=1).blocks, ())

    def test_used_hours_count_against_daily_max(self):
        """Codex #179: splněné bloky dne zabírají jeho denní maximum (i částečný zbytek)."""
        plan = plan_blocks(first_day=d(9), exam_date=d(12), hours=4, max_per_day=2, block_hours=1,
                           used_hours={d(9): 2})
        self.assertNotIn(d(9), [b.day for b in plan.blocks])
        self.assertEqual(sorted(b.day for b in plan.blocks), [d(10), d(10), d(11), d(11)])
        plan = plan_blocks(first_day=d(9), exam_date=d(11), hours=3, max_per_day=2, block_hours=1,
                           used_hours={d(9): 1.5})
        self.assertEqual([b.day for b in plan.blocks], [d(10), d(10)], "0,5 h zbytku na celý blok nestačí")
        self.assertEqual(plan.shortfall_hours, 1)
        # Codex #179: kratší poslední blok se vejde do zbytku dne (0,5 h volna po 1,5 h splněných)
        plan = plan_blocks(first_day=d(9), exam_date=d(10), hours=0.5, max_per_day=2, block_hours=1,
                           used_hours={d(9): 1.5})
        self.assertEqual([(b.day, b.hours) for b in plan.blocks], [(d(9), 0.5)])
        self.assertEqual(plan.shortfall_hours, 0)
        plan = plan_blocks(first_day=d(9), exam_date=d(11), hours=2.5, max_per_day=2, block_hours=1,
                           used_hours={d(9): 1.5, d(10): 1})
        self.assertEqual([(b.day, b.hours) for b in plan.blocks], [(d(9), 0.5), (d(10), 1)])
        self.assertEqual(plan.shortfall_hours, 1, "celý blok se nevejde nikam, kratší ano")
        for used in ({}, {d(9): 0.0}):  # bez splněných bloků beze změny
            self.assertEqual(plan_blocks(first_day=d(1), exam_date=d(11), hours=12, max_per_day=3, block_hours=1,
                                         used_hours=used),
                             plan_blocks(first_day=d(1), exam_date=d(11), hours=12, max_per_day=3, block_hours=1))

    def test_topics_in_order(self):
        plan = plan_blocks(first_day=d(9), exam_date=d(13), hours=4, max_per_day=1, block_hours=1, topics=["A", "B"])
        self.assertEqual([b.topic for b in plan.blocks], ["A", "A", "B", "B"])
        plan = plan_blocks(first_day=d(9), exam_date=d(11), hours=2, max_per_day=1, block_hours=1,
                           topics=["A", "B", "C", "D", "E"])
        self.assertEqual([b.topic for b in plan.blocks], ["A, B", "C, D, E"])

    def test_status_labels(self):
        self.assertEqual(prep_status([], d(10))["state"], "none")
        blocks = [(d(7), 1, True), (d(8), 1, False), (d(9), 1, False), (d(10), 1, False), (d(11), 1, False)]
        st = prep_status(blocks, d(10))
        self.assertEqual((st["state"], st["behind"], st["label"]), ("behind", 2, "1/5 bloků, pozadu o 2 bloky"))
        st = prep_status([(d(9), 1, True), (d(10), 1, False), (d(12), 1, False)], d(10))
        self.assertEqual(st["label"], "1/3 bloků, v plánu")
        st = prep_status([(d(9), 1.5, True), (d(10), 1, True)], d(10))
        self.assertEqual((st["state"], st["done_hours"]), ("done", 2.5))

    def test_validation(self):
        with self.assertRaises(exam_prep.PrepError):
            exam_prep.clean_settings({"hours_needed": 0})
        with self.assertRaises(exam_prep.PrepError):
            exam_prep.clean_settings({"hours_needed": 5, "max_hours_per_day": 1, "block_hours": 2})
        with self.assertRaises(exam_prep.PrepError):
            exam_prep.clean_settings({"hours_needed": "nan"})
        clean = exam_prep.clean_settings({"hours_needed": 5, "topics": [" Úvod  ", "", "Kap. 2"], "reminder_time": "8:30"})
        self.assertEqual((clean["topics"], clean["reminder_time"]), (["Úvod", "Kap. 2"], "08:30"))


class ExamPrepApiTest(unittest.TestCase):
    def setUp(self):
        self.engine = create_engine("sqlite+pysqlite:///:memory:", connect_args={"check_same_thread": False},
                                    poolclass=StaticPool)
        Base.metadata.create_all(bind=self.engine)
        self.Session = sessionmaker(bind=self.engine, autocommit=False, autoflush=False)
        self.now = NOW
        self._patches = [patch.object(m, "SessionLocal", self.Session) for m in (auth_service, main, database)]
        self._patches += [patch.object(auth_service, "_failed_attempts", {}),
                          patch.object(auth_service, "AUTH_PIN_HASH",
                                       bcrypt.hashpw(PIN.encode(), bcrypt.gensalt(rounds=4)).decode()),
                          patch.object(exam_prep, "utc_now", lambda: self.now),
                          patch.object(reminder_service, "utc_now", lambda: self.now)]
        for p in self._patches:
            p.start()
        self.client = TestClient(main.app)
        self.assertEqual(self.client.post("/auth/login", json={"pin": PIN}).status_code, 200)
        db = self.Session()
        try:
            law = Subject(name="Právo", code="PRA", semester="ZS", credits=5, active=True)
            db.add(law)
            db.flush()
            exam = Exam(title="Zkouška z práva", subject_id=law.id, exam_date=d(15), status="upcoming")
            other = Exam(title="Test", subject_id=law.id, exam_date=d(11), status="upcoming")
            closed = Exam(title="Starý", subject_id=law.id, exam_date=d(12), status="passed")
            course = StudyCourse(external_id="77", name="Právo – Moodle", subject_id=law.id)
            db.add_all([exam, other, closed, course])
            db.flush()
            for i, title in enumerate(["Skripta", "Prezentace 1", "Smazaný"]):
                db.add(StudyMaterial(course_id=course.id, external_id=f"m{i}", module_external_id=str(i), title=title,
                                     file_name=f"{i}.pdf", material_type="pdf",
                                     source_missing_at=NOW if title == "Smazaný" else None))
            db.commit()
            self.exam, self.other = exam.id, other.id
        finally:
            db.close()

    def tearDown(self):
        for p in self._patches:
            p.stop()
        self.engine.dispose()

    def q(self, fn):
        db = self.Session()
        try:
            return fn(db)
        finally:
            db.close()

    def setup_prep(self, **extra):
        body = {"hours_needed": 4, "max_hours_per_day": 2, "block_hours": 1, "topics": ["Ústava", "Smlouvy"], **extra}
        r = self.client.put(f"/school/exam-prep/{self.exam}", json=body)
        self.assertEqual(r.status_code, 200, r.text)
        return r.json()

    def apply(self):
        data = self.client.get(f"/school/exam-prep/{self.exam}").json()
        r = self.client.post(f"/school/exam-prep/{self.exam}/apply", json={"proposal_key": data["proposal"]["key"]})
        self.assertEqual(r.status_code, 200, r.text)
        return r.json()

    def test_proposal_then_apply_creates_reminders(self):
        data = self.setup_prep()
        self.assertEqual(data["status"]["state"], "none")
        prop = data["proposal"]
        days = [b["day"] for b in prop["blocks"]]
        self.assertNotIn("2026-11-11", days, "den jiné otevřené zkoušky se vynechá")
        self.assertEqual(prop["free_days"], 5, "9.–14. bez 11. – uzavřená zkouška 12. den neblokuje")
        self.assertEqual(days[0], "2026-11-09", "dnes, protože 17:00 ještě nebylo")
        self.assertEqual(prop["hours"], 4)
        self.assertEqual(self.q(lambda db: db.query(Reminder).count()), 0, "návrh nic nezapisuje")
        self.assertEqual([m["title"] for m in data["materials"]], ["Prezentace 1", "Skripta"])
        self.assertTrue(data["materials"][0]["href"].startswith("/school/materials?material="))

        data = self.apply()
        self.assertEqual(data["status"]["label"], "0/4 bloků, v plánu")
        reminders = self.q(lambda db: db.query(Reminder).order_by(Reminder.due_at).all())
        self.assertEqual(len(reminders), 4)
        self.assertEqual(reminders[0].due_at, datetime(2026, 11, 9, 16, 0), "17:00 Praha = 16:00 UTC")
        self.assertTrue(reminders[0].title.startswith("Učení: Zkouška z práva – Ústava"))
        self.assertEqual({b["reminder_id"] for b in data["blocks"]}, {r.id for r in reminders})
        self.assertTrue(self.q(lambda db: db.query(ActivityLog).filter(ActivityLog.entity_type == "ExamPrep").count()) >= 2)

    def test_after_reminder_time_starts_tomorrow(self):
        self.now = datetime(2026, 11, 9, 17, 0)  # 18:00 Praha
        data = self.setup_prep()
        self.assertEqual(data["proposal"]["blocks"][0]["day"], "2026-11-10")

    def test_stale_key_rejected(self):
        data = self.setup_prep()
        key = data["proposal"]["key"]
        self.setup_prep(hours_needed=6)
        r = self.client.post(f"/school/exam-prep/{self.exam}/apply", json={"proposal_key": key})
        self.assertEqual(r.status_code, 409)
        self.assertEqual(r.json()["detail"]["code"], "stale")
        self.assertEqual(self.q(lambda db: db.query(Reminder).count()), 0)

    def test_complete_block_event_and_reminder(self):
        self.setup_prep()
        block = self.apply()["blocks"][0]
        r = self.client.post(f"/school/exam-prep/blocks/{block['id']}/complete")
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(r.json()["status"]["label"], "1/4 bloků, v plánu")
        self.assertEqual(self.q(lambda db: db.get(Reminder, block["reminder_id"]).status), "done")
        ev = self.q(lambda db: db.query(DomainEvent).filter(DomainEvent.event_type == "school.prep_block.completed").one())
        self.assertEqual(ev.payload["exam_id"], self.exam)
        self.assertEqual(self.client.post(f"/school/exam-prep/blocks/{block['id']}/complete").status_code, 409)
        r = self.client.post(f"/school/exam-prep/blocks/{block['id']}/reopen")
        self.assertEqual(r.json()["status"]["done"], 0)
        self.assertIsNone(r.json()["blocks"][0]["reminder_id"], "hotová připomínka se znovu neotevírá")

    def test_reminder_done_counts_and_behind(self):
        self.setup_prep()
        blocks = self.apply()["blocks"]
        def finish(db):
            reminder_service.complete(db, db.get(Reminder, blocks[0]["reminder_id"]))
            db.commit()
        self.q(finish)
        self.now = datetime(2026, 11, 13, 8, 0)  # pátek: bloky z 9., 10. a 12. už měly proběhnout
        data = self.client.get(f"/school/exam-prep/{self.exam}").json()
        self.assertTrue(data["blocks"][0]["done"], "hotová připomínka = splněný blok")
        due = sum(1 for b in blocks if b["day"] < "2026-11-13")
        self.assertEqual(data["status"]["behind"], due - 1)
        self.assertEqual(self.client.get("/school/exam-prep").json()[str(self.exam)]["state"], "behind")

        alerts = self.q(lambda db: exam_prep.behind_alerts(WatchContext(db, d(13), self.now, {"min_blocks": 1})))
        self.assertEqual(len(alerts), 1)
        self.assertEqual(alerts[0].dedupe_key, f"exam_prep_behind:{self.exam}:{due - 1}")
        self.assertEqual(alerts[0].action_url, f"/school?exam={self.exam}")
        self.assertIn("pozadu", alerts[0].message)

    def test_replan_keeps_done_and_replaces_rest(self):
        self.setup_prep()
        blocks = self.apply()["blocks"]
        self.client.post(f"/school/exam-prep/blocks/{blocks[0]['id']}/complete")
        data = self.setup_prep(hours_needed=6)
        self.assertEqual(data["proposal"]["hours"], 5, "splněná hodina se odečte")
        self.assertEqual(data["proposal"]["replaces"], 3)
        data = self.apply()
        self.assertEqual(data["status"]["total"], 6)
        statuses = self.q(lambda db: sorted(r.status for r in db.query(Reminder).all()))
        self.assertEqual(statuses.count("cancelled"), 3)
        self.assertEqual(statuses.count("done"), 1)
        self.assertEqual(statuses.count("scheduled"), 5)

    def complete_today(self, blocks):
        for b in blocks:
            if b["day"] == "2026-11-09":
                self.assertEqual(self.client.post(f"/school/exam-prep/blocks/{b['id']}/complete").status_code, 200)

    def test_replan_respects_daily_max_with_done_blocks_today(self):
        """Codex #179: dnes 2 h splněno při max 2 h → přeplánování na dnešek nic nepřidá."""
        self.setup_prep(hours_needed=10)
        blocks = self.apply()["blocks"]
        self.assertEqual(sum(1 for b in blocks if b["day"] == "2026-11-09"), 2)
        self.complete_today(blocks)
        data = self.setup_prep(hours_needed=12)
        self.assertNotIn("2026-11-09", [b["day"] for b in data["proposal"]["blocks"]])
        data = self.apply()
        per_day = {}
        for b in data["blocks"]:
            per_day[b["day"]] = per_day.get(b["day"], 0) + b["hours"]
        self.assertLessEqual(max(per_day.values()), 2, per_day)

    def test_replan_short_last_block_fits_partial_day(self):
        """Codex #179: zkouška zítra, dnes 1,5 h splněno při max 2 h → zbylá 0,5 h jde do dneška."""
        self.now = datetime(2026, 11, 14, 8, 0)  # sobota, zkouška zítra (15. 11.)
        self.setup_prep(hours_needed=1.5, block_hours=0.5)
        blocks = self.apply()["blocks"]
        self.assertEqual([b["day"] for b in blocks], ["2026-11-14"] * 3)
        for b in blocks:
            self.client.post(f"/school/exam-prep/blocks/{b['id']}/complete")
        prop = self.setup_prep(hours_needed=2, block_hours=1)["proposal"]
        self.assertEqual([(b["day"], b["hours"]) for b in prop["blocks"]], [("2026-11-14", 0.5)])
        self.assertEqual((prop["shortfall_hours"], prop["remaining_hours"]), (0, 0.5))

    def test_replan_to_zero_removes_unfinished_rest(self):
        """Codex #179: požadavek snížený na odučené hodiny → potvrzení odebere nesplněný zbytek, splněné zůstanou."""
        self.setup_prep(hours_needed=10)
        blocks = self.apply()["blocks"]
        self.complete_today(blocks)
        data = self.setup_prep(hours_needed=2)
        prop = data["proposal"]
        self.assertEqual((prop["blocks"], prop["hours"], prop["remaining_hours"], prop["replaces"]), ([], 0, 0, 8))
        data = self.apply()
        self.assertEqual(data["status"]["label"], "2/2 bloků, hotovo")
        statuses = self.q(lambda db: sorted(r.status for r in db.query(Reminder).all()))
        self.assertEqual((statuses.count("done"), statuses.count("cancelled"), statuses.count("scheduled")), (2, 8, 0))
        log = self.q(lambda db: db.query(ActivityLog).filter(ActivityLog.entity_type == "ExamPrep")
                     .order_by(ActivityLog.id.desc()).first().summary)
        self.assertIn("odebráno 8 bloků", log)
        r = self.client.post(f"/school/exam-prep/{self.exam}/apply",
                             json={"proposal_key": self.client.get(f"/school/exam-prep/{self.exam}").json()["proposal"]["key"]})
        self.assertEqual(r.json()["detail"]["code"], "empty", "podruhé už není co odebrat")

    def test_delete_prep_and_exam_cancel_reminders(self):
        self.setup_prep()
        self.apply()
        r = self.client.delete(f"/school/exam-prep/{self.exam}")
        self.assertTrue(r.json()["deleted"])
        self.assertEqual(self.q(lambda db: db.query(ExamPrepBlock).count()), 0)
        self.assertEqual({x.status for x in self.q(lambda db: db.query(Reminder).all())}, {"cancelled"})

        self.setup_prep()
        self.apply()
        self.assertEqual(self.client.delete(f"/school/exam/{self.exam}").status_code, 200)
        self.assertEqual(self.q(lambda db: db.query(ExamPrep).count()), 0)
        self.assertEqual(self.q(lambda db: db.query(Reminder).filter(Reminder.status == "scheduled").count()), 0)

    def test_errors(self):
        self.assertEqual(self.client.get("/school/exam-prep/9999").status_code, 404)
        r = self.client.put(f"/school/exam-prep/{self.exam}", json={"hours_needed": 500})
        self.assertEqual((r.status_code, r.json()["detail"]["code"]), (400, "invalid"))
        r = self.client.post(f"/school/exam-prep/{self.exam}/apply", json={"proposal_key": "x"})
        self.assertEqual(r.json()["detail"]["code"], "no_prep")
        self.now = datetime(2026, 11, 14, 20, 0)  # po 17:00 den před zkouškou → už žádný den
        data = self.setup_prep()
        self.assertEqual(data["proposal"]["blocks"], [])
        r = self.client.post(f"/school/exam-prep/{self.exam}/apply", json={"proposal_key": data["proposal"]["key"]})
        self.assertEqual(r.json()["detail"]["code"], "empty")

    def test_integration_registered(self):
        self.assertIn("school.exam_prep_behind", {r.id for r in INTEGRATIONS.watch_rules})
        paths = {route.path for router in INTEGRATIONS.routers for route in router.routes}
        self.assertIn("/school/exam-prep/{exam_id}/apply", paths)


if __name__ == "__main__":
    unittest.main()
