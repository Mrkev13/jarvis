"""MRK-237: propojování záznamů – obousměrnost a jediný řádek na dvojici, idempotence, archivace označená,
nepřístupné (vypnutý modul, smazané, finanční cíl) se nezobrazí, Finance nejde propojit, audit, REST. Žádný Groq."""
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
import main  # noqa: E402
import module_registry as mr  # noqa: E402
import record_links as rl  # noqa: E402
from database import Base  # noqa: E402
from models import ActivityLog, Goal, Reminder  # noqa: E402
from module_registry import ModuleAccess  # noqa: E402
from modules.projects import service as projects  # noqa: E402
from modules.tasks import service as tasks  # noqa: E402
from record_link_models import RecordLink  # noqa: E402
from time_utils import utc_now  # noqa: E402

MODULE_ENV = [m.env_name for m in mr.MODULES]


def _session():
    engine = create_engine("sqlite+pysqlite:///:memory:", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    Base.metadata.create_all(bind=engine)
    return engine, sessionmaker(bind=engine, autocommit=False, autoflush=False)


class ServiceTestCase(unittest.TestCase):
    def setUp(self):
        self.engine, self.Session = _session()
        self.db = self.Session()
        self.goal = Goal(title="Řídit auto", status="active", area="osobní")
        self.fin = Goal(title="Spořit na auto", status="active", area="finance")
        self.db.add_all([self.goal, self.fin])
        self.db.flush()
        self.task = tasks.create_task(self.db, tasks.clean_values(self.db, title="Foto na průkaz"))
        self.project = projects.create_project(self.db, title="Řidičák")
        self.db.commit()
        self.all_on = ModuleAccess({})

    def tearDown(self):
        self.db.close()
        self.engine.dispose()

    def test_bidirectional_single_row_idempotent_and_audited(self):
        rl.add_link(self.db, ("personal_task", self.task.id), ("goal", self.goal.id), access=self.all_on)
        rl.add_link(self.db, ("goal", self.goal.id), ("personal_task", self.task.id), access=self.all_on)
        self.db.commit()
        self.assertEqual(self.db.query(RecordLink).count(), 1, "A↔B jen jednou bez ohledu na směr")
        from_task = rl.linked(self.db, "personal_task", self.task.id, access=self.all_on)["links"]
        from_goal = rl.linked(self.db, "goal", self.goal.id, access=self.all_on)["links"]
        self.assertEqual([(x["type"], x["title"], x["href"]) for x in from_task], [("goal", "Řídit auto", f"/goals?goal={self.goal.id}")])
        self.assertEqual([(x["type"], x["title"]) for x in from_goal], [("personal_task", "Foto na průkaz")])
        rl.remove_link(self.db, from_task[0]["link_id"])
        self.db.commit()
        actions = [a.action_type for a in self.db.query(ActivityLog).filter_by(area="links").order_by(ActivityLog.id)]
        self.assertEqual(actions, ["create", "delete"])
        self.assertEqual(rl.linked(self.db, "goal", self.goal.id, access=self.all_on)["links"], [])

    def test_finance_never_linkable_or_shown(self):
        with self.assertRaises(rl.LinkError):
            rl.add_link(self.db, ("goal", self.fin.id), ("personal_task", self.task.id), access=self.all_on)
        with self.assertRaises(rl.LinkError):
            rl.add_link(self.db, ("finance_transaction", 1), ("personal_task", self.task.id), access=self.all_on)
        self.assertNotIn("finance_transaction", rl.ALLOWED_TYPES)
        self.assertNotIn(self.fin.id, [c["id"] for c in rl.candidates(self.db, "goal", "auto", access=self.all_on)])
        # i kdyby se řádek do DB dostal jinak, finanční cíl se nezobrazí
        self.db.add(RecordLink(a_type="goal", a_id=self.fin.id, b_type="personal_task", b_id=self.task.id, created_at=utc_now()))
        self.db.commit()
        out = rl.linked(self.db, "personal_task", self.task.id, access=self.all_on)
        self.assertEqual((out["links"], out["hidden"]), ([], 1))

    def test_archived_marked_disabled_module_and_deleted_hidden(self):
        r = Reminder(title="Zkouška v autoškole", due_at=utc_now(), status="scheduled", recurrence="none", fire_count=0,
                     created_at=utc_now(), updated_at=utc_now())
        self.db.add(r)
        self.db.flush()
        rl.add_link(self.db, ("personal_project", self.project.id), ("personal_task", self.task.id), access=self.all_on)
        rl.add_link(self.db, ("personal_project", self.project.id), ("reminder", r.id), access=self.all_on)
        tasks.set_archived(self.db, self.task.id, True)
        self.db.commit()
        links = rl.linked(self.db, "personal_project", self.project.id, access=self.all_on)["links"]
        self.assertEqual({x["type"]: x["state"] for x in links}, {"personal_task": "archivovaný", "reminder": None})
        off = rl.linked(self.db, "personal_project", self.project.id, access=ModuleAccess({"tasks": False}))
        self.assertEqual(([x["type"] for x in off["links"]], off["hidden"]), (["reminder"], 1))
        with self.assertRaises(rl.LinkError):
            rl.add_link(self.db, ("personal_task", self.task.id), ("goal", self.goal.id), access=ModuleAccess({"tasks": False}))
        self.db.delete(r)
        self.db.commit()
        gone = rl.linked(self.db, "personal_project", self.project.id, access=self.all_on)
        self.assertEqual(gone["hidden"], 1, "smazaný záznam se nezobrazí")

    def test_validation(self):
        with self.assertRaises(rl.LinkError):
            rl.add_link(self.db, ("goal", self.goal.id), ("goal", self.goal.id), access=self.all_on)
        with self.assertRaises(rl.LinkError):
            rl.add_link(self.db, ("goal", 999), ("personal_task", self.task.id), access=self.all_on)
        with self.assertRaises(rl.LinkError):
            rl.linked(self.db, "nope", 1)
        with self.assertRaises(rl.LinkError):
            rl.remove_link(self.db, 999)


class ApiTestCase(unittest.TestCase):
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
        task = self.client.post("/tasks", json={"title": "Foto"}).json()["task"]
        proj = self.client.post("/projects", json={"title": "Řidičák"}).json()["project"]
        types = [t["type"] for t in self.client.get("/links/types").json()["types"]]
        self.assertIn("personal_task", types)
        self.assertNotIn("finance_transaction", types)
        cands = self.client.get("/links/candidates", params={"type": "personal_task", "q": "fot"}).json()["items"]
        self.assertEqual([c["id"] for c in cands], [task["id"]])
        body = {"a": {"type": "personal_project", "id": proj["id"]}, "b": {"type": "personal_task", "id": task["id"]}}
        out = self.client.post("/links", json=body).json()
        self.assertEqual([x["title"] for x in out["links"]], ["Foto"])
        back = self.client.get("/links", params={"type": "personal_task", "id": task["id"]}).json()["links"]
        self.assertEqual([x["href"] for x in back], [f"/projects?project={proj['id']}"])
        self.assertEqual(self.client.delete(f"/links/{back[0]['link_id']}").status_code, 200)
        self.assertEqual(self.client.delete(f"/links/{back[0]['link_id']}").status_code, 404)
        self.assertEqual(self.client.get("/links", params={"type": "finance_transaction", "id": 1}).status_code, 422)


if __name__ == "__main__":
    unittest.main()
