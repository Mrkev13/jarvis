"""MRK-235: Inbox – uložení bez AI (idempotentní client_key), atomický převod na úkol / připomínku bez duplicity,
dohledatelnost zdrojové položky, archivace, stale check, AI jen navrhuje (pending akce), REST a feature flag.
Žádný reálný Groq."""
import os
import sys
import unittest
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
import inbox_ai_actions  # noqa: E402
import inbox_conversions  # noqa: E402
import main  # noqa: E402
import module_registry as mr  # noqa: E402
import search_service as ss  # noqa: E402
from context_service import build_current_context  # noqa: E402
from database import Base  # noqa: E402
from models import ActivityLog, DomainEvent, Reminder  # noqa: E402
from module_registry import ModuleAccess  # noqa: E402
from modules.inbox import service  # noqa: E402
from modules.inbox.models import InboxItem  # noqa: E402
from modules.tasks.models import PersonalTask  # noqa: E402
from mutation_service import MutationRefused, StaleTarget  # noqa: E402

MODULE_ENV = [m.env_name for m in mr.MODULES]
KEY = "qa-2027-01-10-abcdef"


def _session():
    engine = create_engine("sqlite+pysqlite:///:memory:", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    Base.metadata.create_all(bind=engine)
    return engine, sessionmaker(bind=engine, autocommit=False, autoflush=False)


class PureHelpersTestCase(unittest.TestCase):
    def test_text_url_title(self):
        self.assertEqual(service.first_url("koukni https://example.cz/a?b=1, pak"), "https://example.cz/a?b=1")
        self.assertIsNone(service.first_url("bez odkazu"))
        self.assertEqual(service.title_of("  první   řádek \n druhý"), "první řádek")
        self.assertEqual(len(service.title_of("x" * 300)), 200)
        with self.assertRaises(service.InboxError):
            service.clean_text(" a ")
        with self.assertRaises(service.InboxError):
            service.clean_text("x" * 2001)


class InboxServiceTestCase(unittest.TestCase):
    def setUp(self):
        self.engine, self.Session = _session()
        self.db = self.Session()

    def tearDown(self):
        self.db.close()
        self.engine.dispose()

    def _capture(self, text="Koupit nový monitor https://x.cz/m", **kw):
        item, created = service.capture(self.db, text, **kw)
        self.db.commit()
        return item, created

    def test_capture_without_ai_is_idempotent_and_audited(self):
        item, created = self._capture(client_key=KEY, source="quick_add", user_context="quick_add")
        again, created2 = self._capture("jiný text", client_key=KEY)
        self.assertTrue(created)
        self.assertFalse(created2, "stejný client_key nezaloží druhou položku")
        self.assertEqual(again.id, item.id)
        self.assertEqual(self.db.query(InboxItem).count(), 1)
        self.assertEqual((item.status, item.url, item.source), ("new", "https://x.cz/m", "quick_add"))
        log = self.db.query(ActivityLog).filter_by(area="inbox", action_type="create").one()
        self.assertEqual((log.entity_type, log.user_context), ("inbox_item", "quick_add"))
        with self.assertRaises(service.InboxError):
            service.capture(self.db, "text", client_key="short")
        with self.assertRaises(service.InboxError):
            service.capture(self.db, "text", source="nope")

    def test_convert_to_task_is_atomic_and_not_repeatable(self):
        item, _ = self._capture("Zavolat do servisu\nčíslo je v mailu")
        _, task = inbox_conversions.to_task(self.db, item.id, priority="high")
        self.db.commit()
        self.assertEqual((task.title, task.priority, task.note), ("Zavolat do servisu", "high",
                                                                   "Zavolat do servisu\nčíslo je v mailu"))
        self.db.refresh(item)
        self.assertEqual((item.status, item.result_type, item.result_id), ("processed", "personal_task", task.id))
        with self.assertRaises(service.InboxError) as err:
            inbox_conversions.to_task(self.db, item.id)
        self.assertEqual(err.exception.status, 409)
        self.db.rollback()
        self.assertEqual(self.db.query(PersonalTask).count(), 1, "opakovaný pokus nevytvoří duplicitu")
        ev = self.db.query(DomainEvent).filter_by(event_type="inbox.item.processed").one()
        self.assertEqual(ev.payload["result_id"], task.id)
        listing = inbox_conversions.listing(self.db, "processed")
        self.assertEqual(listing["items"][0]["result"]["href"], f"/tasks?task={task.id}")
        self.assertEqual(listing["counts"], {"new": 0, "processed": 1, "archived": 0})

    def test_concurrent_convert_creates_one_result(self):
        """Codex P2 (#284): dvě okna se stejnou verzí – druhé musí dostat 409 bez druhého úkolu i události."""
        item, _ = self._capture("Zavolat do servisu")
        other = self.Session()
        try:
            stale = other.get(InboxItem, item.id)  # druhé okno načetlo položku dřív, než první převod commitnul
            version = service.stamp(stale)
            inbox_conversions.to_task(self.db, item.id, expected_updated_at=version)
            self.db.commit()
            with self.assertRaises(service.InboxError) as err:
                inbox_conversions.to_task(other, item.id, expected_updated_at=version)
            self.assertEqual(err.exception.status, 409)
            other.rollback()
        finally:
            other.close()
        self.assertEqual(self.db.query(PersonalTask).count(), 1)
        self.assertEqual(self.db.query(DomainEvent).filter_by(event_type="inbox.item.processed").count(), 1)
        self.db.refresh(item)
        self.assertEqual(item.result_id, self.db.query(PersonalTask).one().id)

    def test_failed_mark_rolls_back_the_created_record(self):
        item, _ = self._capture("Něco udělat")
        with patch("modules.inbox.service.append_domain_event", side_effect=RuntimeError("boom")):
            with self.assertRaises(RuntimeError):
                inbox_conversions.to_task(self.db, item.id)
        self.db.rollback()
        self.assertEqual(self.db.query(PersonalTask).count(), 0, "bez označení položky nevznikne ani úkol")
        self.assertEqual(self.db.get(InboxItem, item.id).status, "new")

    def test_convert_to_reminder_validates_time(self):
        item, _ = self._capture("Vyzvednout balík")
        with self.assertRaises(service.InboxError):
            inbox_conversions.to_reminder(self.db, item.id, due_local="2000-01-01T10:00")
        self.db.rollback()
        self.assertEqual(self.db.query(Reminder).count(), 0)
        _, r = inbox_conversions.to_reminder(self.db, item.id, due_local="2030-01-12T08:00")
        self.db.commit()
        self.assertEqual((r.title, r.note), ("Vyzvednout balík", None))
        self.assertEqual(self.db.get(InboxItem, item.id).result_type, "reminder")

    def test_archive_restore_done_and_stale(self):
        item, _ = self._capture("Nápad na dárek")
        version = service.stamp(item)
        service.set_archived(self.db, item.id, True, expected_updated_at=version)
        self.db.commit()
        with self.assertRaises(service.InboxError) as err:
            inbox_conversions.to_task(self.db, item.id)
        self.assertEqual(err.exception.status, 409, "archivovanou nejde převést")
        with self.assertRaises(service.InboxError):
            service.set_archived(self.db, item.id, False, expected_updated_at=version)
        service.set_archived(self.db, item.id, False)
        service.mark_done(self.db, item.id)
        self.db.commit()
        self.assertEqual((item.status, item.result_type), ("processed", None))
        types = [e.event_type for e in self.db.query(DomainEvent).order_by(DomainEvent.id)]
        self.assertEqual(types, ["inbox.item.archived", "inbox.item.restored", "inbox.item.processed"])
        with self.assertRaises(service.InboxError):
            service.set_archived(self.db, item.id, True)

    def test_suggestion_is_deterministic(self):
        self.assertEqual(inbox_conversions.suggest(self.db, "Koupit monitor")["target"], "personal_task")
        self.assertEqual(inbox_conversions.suggest(self.db, "oběd 189 Kč"),
                         {"target": "quick_add", "kind": "finance", "label": "Rychlé přidání"})
        rem = inbox_conversions.suggest(self.db, "zítra v 17:00 zavolat mámě")
        self.assertEqual((rem["target"], rem["title"]), ("reminder", "Zavolat mámě"))

    def test_search_and_context(self):
        item, _ = self._capture("Přečíst článek o zahradě")
        hits = ss.search(self.db, "zahrad", access=ModuleAccess({}))["results"]
        self.assertIn(("inbox_item", f"inbox_item:{item.id}", f"/inbox?item={item.id}"), [(h["type"], h["id"], h["href"]) for h in hits])
        self.assertEqual(ss.search(self.db, "zahrad", access=ModuleAccess({"inbox": False}))["results"], [])
        ctx = build_current_context(self.db, "co mám v inboxu?", access=ModuleAccess({}))
        self.assertIn("inbox", ctx.sections)
        self.assertIn(f"id {item.id}, Přečíst článek o zahradě", ctx.text)


class InboxAiActionsTestCase(unittest.TestCase):
    def setUp(self):
        self.engine, self.Session = _session()
        self.db = self.Session()
        self._patch = patch.object(inbox_ai_actions, "SessionLocal", self.Session)
        self._patch.start()
        self.item, _ = service.capture(self.db, "Objednat filtry do vysavače")
        self.db.commit()

    def tearDown(self):
        self._patch.stop()
        self.db.close()
        self.engine.dispose()

    def test_propose_then_execute_to_task(self):
        plan = inbox_ai_actions.propose_manage_inbox(self.db, "to_task", target={"text": "filtry"}, due_on="2030-01-12")
        self.assertEqual(self.db.query(PersonalTask).count(), 0, "návrh nic nezapíše")
        self.assertEqual(plan["preview"]["items"][0]["changes"][0]["new"], "Objednat filtry do vysavače")
        out = inbox_ai_actions.execute_manage_inbox(plan)
        self.assertEqual(out["result_type"], "personal_task")
        log = self.Session().query(ActivityLog).filter_by(area="tasks", action_type="create").one()
        self.assertEqual(log.user_context, "ai_confirm")
        with self.assertRaises(StaleTarget):
            inbox_ai_actions.execute_manage_inbox(plan)
        self.assertEqual(self.Session().query(PersonalTask).count(), 1)

    def test_confirm_after_module_disabled_is_stale(self):
        """Codex P2 (#284): Inbox vypnutý mezi návrhem a potvrzením → StaleTarget, žádný zápis."""
        plan = inbox_ai_actions.propose_manage_inbox(self.db, "archive", self.item.id)
        with patch.object(mr, "current_access", return_value=ModuleAccess({"inbox": False})):
            with self.assertRaises(StaleTarget):
                inbox_ai_actions.execute_manage_inbox(plan)
        fresh = self.Session()
        try:
            self.assertEqual(fresh.get(InboxItem, self.item.id).status, "new")
            self.assertEqual(fresh.query(DomainEvent).filter_by(event_type="inbox.item.archived").count(), 0)
        finally:
            fresh.close()

    def test_stale_and_refusals(self):
        plan = inbox_ai_actions.propose_manage_inbox(self.db, "archive", self.item.id)
        service.set_archived(self.db, self.item.id, True)
        self.db.commit()
        with self.assertRaises(StaleTarget):
            inbox_ai_actions.execute_manage_inbox(plan)
        with self.assertRaises(MutationRefused):
            inbox_ai_actions.propose_manage_inbox(self.db, "to_task", self.item.id)
        with self.assertRaises(MutationRefused):
            inbox_ai_actions.propose_manage_inbox(self.db, "delete", self.item.id)
        with self.assertRaises(MutationRefused):
            inbox_ai_actions.propose_manage_inbox(self.db, "to_task", 999)


class InboxApiTestCase(unittest.TestCase):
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

    def test_flow(self):
        r = self.client.post("/inbox", json={"text": "Opravit kolo", "client_key": KEY})
        self.assertEqual((r.status_code, r.json()["created"]), (200, True))
        self.assertFalse(self.client.post("/inbox", json={"text": "Opravit kolo", "client_key": KEY}).json()["created"])
        self.assertEqual(self.client.post("/inbox", json={"text": "x"}).status_code, 422)
        listing = self.client.get("/inbox").json()
        item = listing["items"][0]
        self.assertEqual((listing["counts"]["new"], item["suggestion"]["target"]), (1, "personal_task"))
        conv = self.client.post(f"/inbox/{item['id']}/convert", json={"target": "personal_task", "due_on": "2030-01-12",
                                                                       "expected_updated_at": item["version"]})
        self.assertEqual(conv.status_code, 200)
        self.assertEqual(conv.json()["item"]["result"]["type"], "personal_task")
        again = self.client.post(f"/inbox/{item['id']}/convert", json={"target": "personal_task"})
        self.assertEqual(again.status_code, 409)
        self.assertEqual(self.Session().query(PersonalTask).count(), 1)
        self.assertEqual(self.client.post("/inbox/999/archive").status_code, 404)
        self.assertEqual(self.client.get("/inbox?view=nope").status_code, 422)
        self.assertEqual(self.client.get("/inbox?view=processed").json()["items"][0]["id"], item["id"])
        # Codex P2 (#284): cílový odkaz – stránka zjistí stav položky a otevře správný pohled
        self.assertEqual(self.client.get(f"/inbox/{item['id']}").json()["item"]["status"], "processed")
        self.assertEqual(self.client.get("/inbox/999").status_code, 404)

    def test_convert_to_task_refused_when_tasks_disabled(self):
        item = self.client.post("/inbox", json={"text": "Něco"}).json()["item"]
        self.assertEqual(self.client.put("/modules/tasks", json={"enabled": False}).status_code, 200)
        self.assertEqual(self.client.post(f"/inbox/{item['id']}/convert", json={"target": "personal_task"}).status_code, 409)
        self.assertEqual(self.client.put("/modules/inbox", json={"enabled": False}).status_code, 200)
        self.assertEqual(self.client.get("/inbox").status_code, 404)
        self.assertEqual(self.Session().query(InboxItem).count(), 1)


if __name__ == "__main__":
    unittest.main()
