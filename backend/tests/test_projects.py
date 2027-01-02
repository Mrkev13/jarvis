"""MRK-234: osobní projekty – postup a nejbližší krok počítané z milníků a úkolů (přepočet při změně úkolu),
archivace bez ztráty dat (úkoly nedotčené), odkaz úkolu jen do jednoho projektu, finanční cíl zakázaný, stale check,
události, REST a feature flag. Žádný reálný Groq."""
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
import project_links  # noqa: E402
import search_service as ss  # noqa: E402
from context_service import build_current_context  # noqa: E402
from database import Base  # noqa: E402
from models import ActivityLog, DomainEvent, Goal  # noqa: E402
from module_registry import ModuleAccess  # noqa: E402
from modules.projects import service  # noqa: E402
from modules.projects.models import ProjectMilestone, ProjectTaskLink  # noqa: E402
from modules.tasks import service as tasks  # noqa: E402
from modules.tasks.models import PersonalTask  # noqa: E402

TODAY = date(2027, 1, 10)
MODULE_ENV = [m.env_name for m in mr.MODULES]


def _session():
    engine = create_engine("sqlite+pysqlite:///:memory:", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    Base.metadata.create_all(bind=engine)
    return engine, sessionmaker(bind=engine, autocommit=False, autoflush=False)


class PureTestCase(unittest.TestCase):
    def test_progress_and_next_step(self):
        m1 = ProjectMilestone(id=1, title="Autoškola", position=0, due_on=None, done_at=datetime(2027, 1, 1))
        m2 = ProjectMilestone(id=2, title="Testy", position=1, due_on=date(2027, 2, 1))
        m3 = ProjectMilestone(id=3, title="Jízdy", position=2, due_on=date(2027, 1, 20))
        refs = [service.TaskRef(5, "Lékař", True, False, None), service.TaskRef(6, "Staré", False, True, None),
                service.TaskRef(7, "Foto", False, False, date(2027, 1, 11))]
        self.assertEqual(service.progress([m1, m2, m3], refs), {"done": 2, "total": 5, "percent": 40},
                         "archivovaný úkol se nepočítá")
        step = service.next_step([m1, m2, m3], refs, TODAY)
        self.assertEqual((step["type"], step["title"]), ("milestone", "Jízdy"), "nejdřív milník s nejbližším termínem")
        m2.done_at = m3.done_at = datetime(2027, 1, 2)
        step = service.next_step([m1, m2, m3], refs, TODAY)
        self.assertEqual((step["type"], step["id"], step["due_label"]), ("personal_task", 7, "zítra"))
        self.assertIsNone(service.next_step([], [], TODAY))
        self.assertEqual(service.progress([], []), {"done": 0, "total": 0, "percent": 0})


class ServiceTestCase(unittest.TestCase):
    def setUp(self):
        self.engine, self.Session = _session()
        self.db = self.Session()

    def tearDown(self):
        self.db.close()
        self.engine.dispose()

    def _task(self, title, **kw):
        t = tasks.create_task(self.db, tasks.clean_values(self.db, title=title, **kw))
        self.db.commit()
        return t

    def test_progress_follows_task_changes_and_archive_keeps_data(self):
        p = service.create_project(self.db, title="Řidičák", due_on="2027-06-30")
        m = service.add_milestone(self.db, p.id, title="Přihláška")
        t = self._task("Lékařská prohlídka")
        project_links.link_task(self.db, p.id, t.id)
        self.db.commit()
        self.assertEqual(project_links.detail(self.db, p.id)["progress"], {"done": 0, "total": 2, "percent": 0})
        tasks.complete_task(self.db, t.id)
        self.db.commit()
        d = project_links.detail(self.db, p.id)
        self.assertEqual(d["progress"]["done"], 1, "postup se přepočítá hned po dokončení úkolu")
        self.assertEqual(d["next_step"]["title"], "Přihláška")
        service.set_milestone_done(self.db, m.id, True)
        service.set_archived(self.db, p.id, True)
        self.db.commit()
        self.assertEqual(self.db.query(PersonalTask).count(), 1, "archivace projektu úkol nesmaže")
        self.assertIsNone(self.db.get(PersonalTask, t.id).archived_at, "ani nearchivuje")
        self.assertEqual((self.db.query(ProjectMilestone).count(), self.db.query(ProjectTaskLink).count()), (1, 1))
        self.assertEqual(project_links.listing(self.db, "archived")["projects"][0]["progress"]["percent"], 100)
        types = [e.event_type for e in self.db.query(DomainEvent).filter(DomainEvent.event_type.like("projects.%"))]
        self.assertEqual(types, ["projects.milestone.completed", "projects.project.archived"])
        with self.assertRaises(service.ProjectError):
            service.set_done(self.db, p.id, True)

    def test_link_rules_and_stale(self):
        a = service.create_project(self.db, title="A")
        b = service.create_project(self.db, title="B")
        t = self._task("Úkol")
        project_links.link_task(self.db, a.id, t.id)
        project_links.link_task(self.db, a.id, t.id)  # idempotentní
        with self.assertRaises(service.ProjectError) as err:
            project_links.link_task(self.db, b.id, t.id)
        self.assertEqual(err.exception.status, 409)
        with self.assertRaises(service.ProjectError):
            project_links.link_task(self.db, a.id, 999)
        self.assertNotIn(t.id, [o["id"] for o in project_links.task_options(self.db)])
        service.unlink_task(self.db, a.id, t.id)
        self.db.commit()
        self.assertIsNotNone(self.db.get(PersonalTask, t.id), "odpojení úkol nesmaže")
        version = service.stamp(a)
        service.update_project(self.db, a.id, title="A2", expected_updated_at=version)
        with self.assertRaises(service.ProjectError):
            service.update_project(self.db, a.id, title="A3", expected_updated_at=version)
        logs = self.db.query(ActivityLog).filter_by(area="projects").count()
        self.assertGreaterEqual(logs, 4)

    def test_finance_goal_refused_and_validation(self):
        fin = Goal(title="Spořit", status="active", area="finance")
        ok = Goal(title="Řídit", status="active", area="osobní")
        self.db.add_all([fin, ok])
        self.db.commit()
        with self.assertRaises(service.ProjectError):
            service.create_project(self.db, title="X", goal_id=fin.id)
        self.assertEqual(service.create_project(self.db, title="Y", goal_id=ok.id).goal_id, ok.id)
        with self.assertRaises(service.ProjectError):
            service.create_project(self.db, title=" ")
        with self.assertRaises(service.ProjectError):
            service.create_project(self.db, title="Z", due_on="31.1.2027")

    def test_each_real_change_has_its_own_audit(self):
        """Review #286: dvě různé úpravy poznámky a dvě vazby = čtyři audity (žádná deduplikace stejným souhrnem)."""
        p = service.create_project(self.db, title="Synthetic")
        self.db.commit()
        for note in ("first", "second"):
            service.update_project(self.db, p.id, title="Synthetic", note=note)
            self.db.commit()
        for title in ("U1", "U2"):
            project_links.link_task(self.db, p.id, self._task(title).id)
            self.db.commit()
        self.assertEqual(self.db.get(type(p), p.id).note, "second")
        count = self.db.query(ActivityLog).filter(ActivityLog.area == "projects", ActivityLog.action_type == "update").count()
        self.assertEqual(count, 4)

    def test_context_next_milestone_matches_next_step(self):
        """Review #286: AI kontext bere stejný další milník jako stránka (termín, ne pořadí založení)."""
        p = service.create_project(self.db, title="Termíny")
        service.add_milestone(self.db, p.id, title="Later", due_on="2030-12-20")
        service.add_milestone(self.db, p.id, title="Earlier", due_on="2030-01-10")
        self.db.commit()
        ms = service.milestones_of(self.db, [p.id])[p.id]
        self.assertEqual(service.next_step(ms, [], date(2029, 1, 1))["title"], "Earlier")
        ctx = build_current_context(self.db, "jak jsem daleko s projektem?", access=ModuleAccess({}))
        self.assertIn("další milník Earlier", ctx.text)
        self.assertNotIn("další milník Later", ctx.text)

    def test_search_and_context(self):
        p = service.create_project(self.db, title="Vlastní web")
        service.add_milestone(self.db, p.id, title="Návrh")
        self.db.commit()
        hits = ss.search(self.db, "web", access=ModuleAccess({}))["results"]
        self.assertIn(("personal_project", f"/projects?project={p.id}"), [(h["type"], h["href"]) for h in hits])
        self.assertEqual(ss.search(self.db, "web", access=ModuleAccess({"projects": False}))["results"], [])
        ctx = build_current_context(self.db, "jak jsem daleko s projektem?", access=ModuleAccess({}))
        self.assertIn("projects", ctx.sections)
        self.assertIn(f"id {p.id}, Vlastní web (milníky 0/1, další milník Návrh)", ctx.text)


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
        p = self.client.post("/projects", json={"title": "Řidičák"}).json()["project"]
        p = self.client.post(f"/projects/{p['id']}/milestones", json={"title": "Testy"}).json()["project"]
        task = self.client.post("/tasks", json={"title": "Foto na průkaz"}).json()["task"]
        self.assertIn(task["id"], [o["id"] for o in self.client.get("/projects/options").json()["tasks"]])
        p = self.client.post(f"/projects/{p['id']}/tasks", json={"task_id": task["id"]}).json()["project"]
        self.assertEqual(p["progress"]["total"], 2)
        self.client.post(f"/tasks/{task['id']}/complete")
        self.assertEqual(self.client.get(f"/projects/{p['id']}").json()["project"]["progress"]["done"], 1)
        m = p["milestones"][0]
        done = self.client.post(f"/projects/milestones/{m['id']}/complete", json={"expected_updated_at": m["version"]})
        self.assertEqual(done.json()["project"]["progress"]["percent"], 100)
        self.assertEqual(self.client.post(f"/projects/milestones/{m['id']}/complete").status_code, 409)
        p = done.json()["project"]
        self.assertEqual(self.client.post(f"/projects/{p['id']}/complete", json={"expected_updated_at": "x"}).status_code, 409)
        self.assertEqual(self.client.post(f"/projects/{p['id']}/complete").json()["project"]["bucket"], "done")
        self.assertEqual(self.client.get("/projects?view=done").json()["counts"], {"active": 0, "done": 1, "archived": 0})
        self.assertEqual(self.client.delete(f"/projects/{p['id']}/tasks/{task['id']}").status_code, 200)
        self.assertEqual(self.client.get("/projects?view=nope").status_code, 422)
        self.assertEqual(self.client.get("/projects/999").status_code, 404)

    def test_tasks_module_off_hides_links_but_keeps_data(self):
        p = self.client.post("/projects", json={"title": "P"}).json()["project"]
        task = self.client.post("/tasks", json={"title": "T"}).json()["task"]
        self.client.post(f"/projects/{p['id']}/tasks", json={"task_id": task["id"]})
        self.assertEqual(self.client.put("/modules/tasks", json={"enabled": False}).status_code, 200)
        self.assertEqual(self.client.get(f"/projects/{p['id']}").json()["project"]["tasks"], [])
        self.assertEqual(self.client.post(f"/projects/{p['id']}/tasks", json={"task_id": task["id"]}).status_code, 409)
        self.assertEqual(self.Session().query(ProjectTaskLink).count(), 1)
        self.assertEqual(self.client.put("/modules/projects", json={"enabled": False}).status_code, 200)
        self.assertEqual(self.client.get("/projects").status_code, 404)


if __name__ == "__main__":
    unittest.main()
