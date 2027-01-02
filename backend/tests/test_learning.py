"""MRK-253: vzdělávání mimo školu – položky (dovednost/kurz/certifikace), stavy se stale checkem, milníky
(postup počítá kód), ruční čas, propojení s cílem, události + Aktivita ve stejné transakci, vyhledávání, export,
REST, vypnutí modulu a auth. Školní tabulky se nemění. Žádný reálný Groq."""
import os
import sys
import unittest
from datetime import date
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
import module_registry as mr  # noqa: E402
import search_service as ss  # noqa: E402
from database import Base  # noqa: E402
from models import (  # noqa: E402
    ActivityLog, DomainEvent, Exam, Goal, LearningItem, LearningMilestone, LearningTimeEntry, Subject,
)
from module_contracts import ExportRequest  # noqa: E402
from module_registry import ModuleAccess  # noqa: E402
from modules.learning import exports, service  # noqa: E402

TODAY = date(2027, 1, 10)
MODULE_ENV = [m.env_name for m in mr.MODULES]


def _session():
    engine = create_engine("sqlite+pysqlite:///:memory:", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    Base.metadata.create_all(bind=engine)
    return engine, sessionmaker(bind=engine, autocommit=False, autoflush=False)


class PureHelpersTestCase(unittest.TestCase):
    def test_minutes_and_progress(self):
        self.assertEqual([service.format_minutes(m) for m in (45, 60, 195)], ["45 min", "1 h", "3 h 15 min"])
        ms = [LearningMilestone(done_on=TODAY), LearningMilestone(), LearningMilestone()]
        self.assertEqual(service.progress(ms), (1, 3, 33))
        self.assertEqual(service.progress([]), (0, 0, None), "bez milníků se procenta neodhadují")


class LearningServiceTestCase(unittest.TestCase):
    def setUp(self):
        self.engine, Session = _session()
        self.db = Session()

    def tearDown(self):
        self.db.close()
        self.engine.dispose()

    def _item(self, title="CCNA 1", **kw):
        item = service.save_item(self.db, None, title=title, today=TODAY, **kw)
        self.db.commit()
        return item

    def test_create_validation_and_audit(self):
        item = self._item("  Python   pro   data ", kind="course", provider=" Coursera ",
                          url="https://coursera.org/learn/python")
        self.assertEqual((item.title, item.provider, item.status, item.completed_on),
                         ("Python pro data", "Coursera", "planned", None))
        bad = [dict(title=""), dict(title="X", kind="degree"), dict(title="X", status="done"),
               dict(title="X", url="javascript:alert(1)"), dict(title="X", url="ftp://x"),
               dict(title="X", goal_id=999), dict(title="X", started_on="2027-01-05", status="completed",
                                                  completed_on="2027-01-01"),
               dict(title="X" * 201)]
        for kw in bad:
            with self.subTest(kw=kw), self.assertRaises(service.LearningError):
                service.save_item(self.db, None, today=TODAY, **kw)
        log = self.db.query(ActivityLog).filter_by(area="learning", action_type="create").one()
        self.assertEqual((log.entity_type, log.entity_id), ("learning_item", item.id))

    def test_created_as_completed_records_past_course_without_event(self):
        item = self._item("Linux Essentials", kind="certification", status="completed", credential_id="LE-123")
        self.assertEqual(item.completed_on, TODAY)
        self.assertEqual(self.db.query(DomainEvent).count(), 0, "zápis dřívějšího kurzu není nová událost")
        started = self._item("Rust", status="in_progress")
        self.assertEqual(started.started_on, TODAY)

    def test_update_logs_delta_only_when_changed_and_keeps_status(self):
        item = self._item()
        service.save_item(self.db, item.id, title="CCNA 1", provider="Cisco NetAcad", today=TODAY)
        service.save_item(self.db, item.id, title="CCNA 1", provider="Cisco NetAcad", today=TODAY)
        self.db.commit()
        logs = self.db.query(ActivityLog).filter_by(area="learning", action_type="update").all()
        self.assertEqual(len(logs), 1, "beze změny žádný záznam")
        self.assertIn("provider", logs[0].delta_json)
        self.assertEqual(item.status, "planned")

    def test_repeated_distinct_changes_each_get_activity(self):
        """Regrese (review #321): druhá úprava se stejným textem Aktivity se nesmí ztratit (výchozí dedupe klíč)."""
        item = self._item("Synthetic")
        for provider in ("A", "B", "B"):  # poslední = beze změny → žádný zápis
            service.save_item(self.db, item.id, title="Synthetic", provider=provider, today=TODAY)
            self.db.commit()
        updates = self.db.query(ActivityLog).filter_by(area="learning", action_type="update").all()
        self.assertEqual(len(updates), 2)
        self.assertEqual(self.db.get(LearningItem, item.id).provider, "B")
        for _ in range(2):
            service.add_time(self.db, item.id, minutes=30, day=TODAY, today=TODAY)
            service.set_archived(self.db, item.id, True)
            service.set_archived(self.db, item.id, False)
            self.db.commit()
        counts = {a: self.db.query(ActivityLog).filter_by(area="learning", action_type=a).count()
                  for a in ("archive", "restore")}
        self.assertEqual(counts, {"archive": 2, "restore": 2})
        self.assertEqual(self.db.query(ActivityLog).filter(ActivityLog.summary.like("%30 min%")).count(), 2)

    def test_goal_link_only_to_non_finance_goal(self):
        ok = Goal(title="Práce v IT", area="career", status="active")
        fin = Goal(title="Spořit", area="finance", status="active")
        done = Goal(title="Starý", area="career", status="completed")
        self.db.add_all([ok, fin, done])
        self.db.commit()
        with self.assertRaises(service.LearningError):
            service.save_item(self.db, None, title="X", goal_id=fin.id, today=TODAY)
        item = self._item(goal_id=ok.id)
        data = service.overview(self.db, TODAY)
        self.assertEqual(data["items"][0]["goal_title"], "Práce v IT")
        self.assertEqual([g["id"] for g in data["goals"]], [ok.id], "jen otevřené, nefinanční cíle")
        self.assertEqual(ok.progress, 0, "postup cíle se nepřepisuje")
        self.assertEqual(item.goal_id, ok.id)

    def test_status_change_stale_check_event_and_activity(self):
        item = self._item()
        with self.assertRaises(service.LearningError) as cm:
            service.set_status(self.db, item.id, "in_progress", expected_status=None, today=TODAY)
        self.assertEqual(cm.exception.status, 422)
        service.set_status(self.db, item.id, "in_progress", expected_status="planned", today=date(2027, 1, 8))
        self.db.commit()
        self.assertEqual(item.started_on, date(2027, 1, 8))
        with self.assertRaises(service.LearningError) as cm:
            service.set_status(self.db, item.id, "completed", expected_status="in_progress", today=TODAY,
                               completed_on=date(2027, 1, 7))
        self.assertEqual((cm.exception.status, item.status), (422, "in_progress"), "dokončení před začátkem")
        with self.assertRaises(service.LearningError) as cm:
            service.set_status(self.db, item.id, "completed", expected_status="planned", today=TODAY)
        self.assertEqual(cm.exception.status, 409, "zastaralý pohled / druhá karta")
        service.set_status(self.db, item.id, "completed", expected_status="in_progress", today=TODAY,
                           completed_on=date(2027, 1, 9))
        self.db.commit()
        self.assertEqual(item.completed_on, date(2027, 1, 9))
        ev = self.db.query(DomainEvent).filter_by(event_type="learning.item.completed").one()
        self.assertEqual((ev.module_id, ev.payload["completed_on"], ev.payload["previous_status"]),
                         ("learning", "2027-01-09", "in_progress"))
        log = self.db.query(ActivityLog).filter_by(area="learning", action_type="complete").one()
        self.assertEqual(log.dedupe_key, f"event:{ev.id}")
        service.set_status(self.db, item.id, "in_progress", expected_status="completed", today=TODAY)
        self.db.commit()
        self.assertIsNone(item.completed_on, "znovu otevřený kurz nemá den dokončení")
        self.assertEqual(self.db.query(DomainEvent).count(), 1)

    def test_complete_rolls_back_together(self):
        item = self._item()
        service.set_status(self.db, item.id, "completed", expected_status="planned", today=TODAY)
        self.db.rollback()
        self.assertEqual(self.db.get(LearningItem, item.id).status, "planned")
        self.assertEqual(self.db.query(DomainEvent).count(), 0)
        self.assertEqual(self.db.query(ActivityLog).filter_by(action_type="complete").count(), 0)

    def test_milestones_progress_and_events(self):
        item = self._item()
        a = service.add_milestone(self.db, item.id, title="Modul 1–3")
        b = service.add_milestone(self.db, item.id, title="Závěrečný test", evidence_url="https://netacad.com/x")
        self.db.commit()
        service.set_milestone_done(self.db, a.id, True, today=TODAY)
        service.set_milestone_done(self.db, a.id, True, today=TODAY)  # opakované „splněno" nic nemění
        self.db.commit()
        self.assertEqual(self.db.query(DomainEvent).filter_by(event_type="learning.milestone.completed").count(), 1)
        d = service.overview(self.db, TODAY)["items"][0]
        self.assertEqual((d["milestones_done"], d["milestones_total"], d["progress_pct"]), (1, 2, 50))
        self.assertEqual([m["position"] for m in d["milestones"]], [0, 1])
        service.set_milestone_done(self.db, a.id, False, today=TODAY)
        service.delete_milestone(self.db, b.id)
        self.db.commit()
        d = service.overview(self.db, TODAY)["items"][0]
        self.assertEqual((d["milestones_done"], d["milestones_total"]), (0, 1))
        actions = [r.action_type for r in self.db.query(ActivityLog).filter_by(area="learning").order_by(ActivityLog.id)]
        self.assertEqual(actions, ["create", "create", "create", "complete", "reopen", "delete"])
        with self.assertRaises(service.LearningError):
            service.add_milestone(self.db, item.id, title="X", evidence_url="javascript:x")

    def test_time_entries(self):
        item = self._item()
        service.add_time(self.db, item.id, minutes=90, day=date(2027, 1, 9), today=TODAY)
        e = service.add_time(self.db, item.id, minutes=30, today=TODAY, note="labka")
        service.add_time(self.db, item.id, minutes=60, day=date(2026, 11, 1), today=TODAY)
        self.db.commit()
        for kw in (dict(minutes=0), dict(minutes=1441), dict(minutes="x"), dict(minutes=10, day=date(2027, 1, 11))):
            with self.subTest(kw=kw), self.assertRaises(service.LearningError):
                service.add_time(self.db, item.id, today=TODAY, **kw)
        data = service.overview(self.db, TODAY)
        d = data["items"][0]
        self.assertEqual((d["minutes_total"], d["minutes_recent"], d["minutes_total_label"]), (180, 120, "3 h"))
        self.assertEqual(data["summary"]["minutes_recent"], 120)
        service.delete_time(self.db, e.id)
        self.db.commit()
        self.assertEqual(self.db.query(LearningTimeEntry).count(), 2)
        self.assertEqual(self.db.query(ActivityLog).filter_by(area="learning", action_type="delete").count(), 1)

    def test_archive_restore_and_overview_order(self):
        a = self._item("Běží", status="in_progress")
        b = self._item("Hotovo", status="completed", completed_on=date(2026, 5, 1))
        c = self._item("Plán")
        service.set_archived(self.db, c.id, True)
        self.db.commit()
        with self.assertRaises(service.LearningError) as cm:
            service.set_status(self.db, c.id, "in_progress", expected_status="planned", today=TODAY)
        self.assertEqual(cm.exception.status, 409)
        data = service.overview(self.db, TODAY)
        self.assertEqual([x["id"] for x in data["items"]], [a.id, b.id])
        self.assertEqual([x["id"] for x in data["archived"]], [c.id])
        self.assertEqual((data["summary"]["completed"], data["summary"]["completed_this_year"]), (1, 0))
        service.set_archived(self.db, c.id, False)
        self.db.commit()
        self.assertEqual(len(service.overview(self.db, TODAY)["items"]), 3)

    def test_certificate_validity(self):
        self._item("AWS CP", kind="certification", status="completed", valid_until=date(2027, 1, 5))
        d = service.overview(self.db, TODAY)["items"][0]
        self.assertEqual((d["valid_days"], d["expired"]), (-5, True))

    def test_school_data_untouched(self):
        s = Subject(name="Matematika", semester="ZS")
        self.db.add(s)
        self.db.flush()
        self.db.add(Exam(subject_id=s.id, title="Zkouška", status="upcoming"))
        self.db.commit()
        item = self._item("Matematika pro ML")
        service.set_status(self.db, item.id, "completed", expected_status="planned", today=TODAY)
        self.db.commit()
        self.assertEqual(self.db.query(Exam).one().status, "upcoming")
        self.assertEqual(self.db.query(Subject).count(), 1)

    def test_search_and_export(self):
        item = self._item("CCNA 1", provider="Cisco", credential_id="CSCO-42")
        service.add_milestone(self.db, item.id, title="Subnetting")
        self.db.commit()
        for q in ("ccna", "subnetting", "csco-42"):
            hits = ss.search(self.db, q, access=ModuleAccess({}))["results"]
            self.assertEqual([(r["type"], r["href"]) for r in hits], [("learning_item", f"/learning?item={item.id}")], q)
        self.assertEqual(ss.search(self.db, "ccna", access=ModuleAccess({"learning": False}))["results"], [])
        rows = {d.key: list(d.rows(ExportRequest(db=self.db))) for d in exports.EXPORTS}
        self.assertEqual(rows["learning_items"][0]["credential_id"], "CSCO-42")
        self.assertEqual(rows["learning_milestones"][0]["title"], "Subnetting")
        self.assertEqual(set(rows["learning_items"][0]), set(exports.ITEM_COLUMNS))

    def test_registered_only_through_the_registry(self):
        m = mr.ModuleAccess({}).get("learning")
        self.assertTrue(m.implemented)
        self.assertNotIn("ai_context", m.capabilities)
        self.assertEqual(len(m.integrations.routers), 1)
        self.assertEqual(m.event_types, frozenset({"learning.item.completed", "learning.milestone.completed"}))


class LearningApiTestCase(unittest.TestCase):
    PIN = "4821"

    def setUp(self):
        self.engine, self.Session = _session()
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
        self.client = TestClient(main.app)

    def tearDown(self):
        self._db_patch.stop()
        self._env.stop()
        mr.invalidate_cache()
        (auth_service.SessionLocal, main.SessionLocal, database.SessionLocal, auth_service.AUTH_PIN_HASH,
         auth_service._failed_attempts) = self._orig
        self.engine.dispose()

    def test_crud_flow(self):
        r = self.client.post("/learning/items", json={"title": "CCNA 1", "kind": "certification", "provider": "Cisco"})
        self.assertEqual(r.status_code, 200)
        iid = r.json()["id"]
        self.assertEqual(self.client.post("/learning/items", json={"title": ""}).status_code, 422)
        self.assertEqual(self.client.post("/learning/items", json={"title": "X", "url": "javascript:1"}).status_code, 422)
        mid = self.client.post(f"/learning/items/{iid}/milestones", json={"title": "Modul 1"}).json()["id"]
        done = self.client.post(f"/learning/milestones/{mid}/done", json={"done": True, "evidence_url": "https://x.cz/a"})
        self.assertEqual((done.status_code, done.json()["milestone"]["done"]), (200, True))
        self.assertEqual(self.client.post(f"/learning/items/{iid}/time", json={"minutes": 45}).status_code, 200)
        self.assertEqual(self.client.post(f"/learning/items/{iid}/status",
                                          json={"status": "in_progress", "expected_status": "planned"}).status_code, 200)
        stale = self.client.post(f"/learning/items/{iid}/status", json={"status": "completed", "expected_status": "planned"})
        self.assertEqual(stale.status_code, 409)
        upd = self.client.put(f"/learning/items/{iid}", json={"title": "CCNA 1 ITN", "kind": "certification",
                                                              "status": "dropped"})
        self.assertEqual(upd.status_code, 200)
        body = self.client.get("/learning").json()
        it = body["items"][0]
        self.assertEqual((it["title"], it["status"], it["progress_pct"], it["minutes_total"]),
                         ("CCNA 1 ITN", "in_progress", 100, 45), "PUT stav nemění")
        self.assertEqual(self.client.get(f"/learning/items/{iid}").json()["id"], iid)
        self.assertEqual(self.client.delete(f"/learning/milestones/{mid}").status_code, 200)
        entry = it["time_entries"][0]["id"]
        self.assertEqual(self.client.delete(f"/learning/time/{entry}").status_code, 200)
        self.assertTrue(self.client.post(f"/learning/items/{iid}/archive").json()["archived"])
        self.assertEqual(self.client.get("/learning").json()["archived"][0]["id"], iid)
        self.assertEqual(self.client.post("/learning/items/999/archive").status_code, 404)
        self.assertEqual(self.client.delete("/learning/time/999").status_code, 404)

    def test_disable_keeps_data(self):
        self.client.post("/learning/items", json={"title": "Rust"})
        self.assertEqual(self.client.put("/modules/learning", json={"enabled": False}).status_code, 200)
        self.assertEqual(self.client.get("/learning").status_code, 404)
        self.assertEqual(self.Session().query(LearningItem).count(), 1)
        self.assertEqual(self.client.put("/modules/learning", json={"enabled": True}).status_code, 200)
        self.assertEqual(len(self.client.get("/learning").json()["items"]), 1)

    def test_auth_still_applies(self):
        auth_service.AUTH_PIN_HASH = bcrypt.hashpw(self.PIN.encode(), bcrypt.gensalt(rounds=4)).decode()
        self.assertEqual(self.client.get("/learning").status_code, 401)


if __name__ == "__main__":
    unittest.main()
