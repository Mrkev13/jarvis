"""MRK-233: osobní úkoly – termíny (pražský den), audit a události ve stejné transakci, synchronizace s navázanou
připomínkou (bez duplicity v Dnes), stale check, finanční cíle zakázané, REST a feature flag. Žádný reálný Groq."""
import json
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

import auth_service  # noqa: E402
import database  # noqa: E402
import main  # noqa: E402
import module_registry as mr  # noqa: E402
import reminder_service  # noqa: E402
import search_service as ss  # noqa: E402
import today_service as ts  # noqa: E402
from context_service import build_current_context  # noqa: E402
from database import Base  # noqa: E402
from models import ActivityLog, DomainEvent, Goal, Reminder  # noqa: E402
from module_contracts import BriefingRequest, WatchContext  # noqa: E402
from module_registry import ModuleAccess  # noqa: E402
from modules.tasks import ai_actions  # noqa: E402
from modules.tasks import integrations as tasks_integrations  # noqa: E402
from mutation_service import MutationRefused, StaleTarget  # noqa: E402
from modules.tasks import service  # noqa: E402
from modules.tasks.models import PersonalTask  # noqa: E402

TODAY = date(2027, 1, 10)
NOW_UTC = datetime(2027, 1, 10, 8, 0)  # 9:00 Praha
MODULE_ENV = [m.env_name for m in mr.MODULES]


def _session():
    engine = create_engine("sqlite+pysqlite:///:memory:", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    Base.metadata.create_all(bind=engine)
    return engine, sessionmaker(bind=engine, autocommit=False, autoflush=False)


class PureHelpersTestCase(unittest.TestCase):
    def test_bucket_and_due_label(self):
        t = PersonalTask(title="X", status="open", priority="normal")
        self.assertEqual(service.bucket(t, None, TODAY), "today", "bez termínu = Dnes na stránce úkolů")
        t.due_on = date(2027, 1, 11)
        self.assertEqual(service.bucket(t, None, TODAY), "upcoming")
        t.due_on = date(2027, 1, 9)
        self.assertEqual(service.bucket(t, None, TODAY), "today")
        self.assertEqual(service.bucket(t, Reminder(status=reminder_service.STATUS_DONE), TODAY), "done")
        t.archived_at = NOW_UTC
        self.assertEqual(service.bucket(t, None, TODAY), "archived")
        self.assertEqual([service.due_label(date(2027, 1, d), TODAY) for d in (10, 11, 9)], ["dnes", "zítra", "včera"])
        self.assertEqual(service.due_label(date(2027, 1, 5), TODAY), "po termínu (5. 1. 2027)")
        self.assertIsNone(service.due_label(None, TODAY))


class TasksServiceTestCase(unittest.TestCase):
    def setUp(self):
        self.engine, Session = _session()
        self.db = Session()

    def tearDown(self):
        self.db.close()
        self.engine.dispose()

    def _task(self, title="Zavolat pojišťovnu", **kw):
        t = service.create_task(self.db, service.clean_values(self.db, title=title, **kw), now=NOW_UTC)
        self.db.commit()
        return t

    def test_bulk_complete_and_archive_partial_failure_and_repeat(self):
        """MRK-268: po položkách done / already / failed, odmítnutá nic nezapíše, opakování nevytvoří duplicity."""
        a, b, c = self._task("A"), self._task("B"), self._task("C")
        archived = self._task("Archivovaný")
        service.set_archived(self.db, archived.id, True)
        self.db.commit()
        stale_version = service.stamp(c)
        service.update_task(self.db, c.id, service.clean_values(self.db, title="C upraveno"))
        self.db.commit()
        items = [{"id": a.id, "expected_updated_at": service.stamp(a)}, {"id": b.id}, {"id": b.id},
                 {"id": c.id, "expected_updated_at": stale_version}, {"id": archived.id}, {"id": 999}]
        out = service.bulk_action(self.db, "complete", items)
        self.db.commit()
        self.assertEqual(out["counts"], {"done": 2, "already": 0, "failed": 3})
        self.assertFalse(out["ok"], "částečné selhání se nehlásí jako úspěch")
        self.assertEqual([r["id"] for r in out["results"]], [a.id, b.id, c.id, archived.id, 999], "duplicitní id jednou")
        by_id = {r["id"]: r for r in out["results"]}
        self.assertIn("změnil", by_id[c.id]["error"])
        self.assertIn("archiv", by_id[archived.id]["error"])
        self.assertEqual(self.db.get(PersonalTask, c.id).status, "open", "odmítnutý úkol zůstal otevřený")
        events = lambda: self.db.query(DomainEvent).filter(DomainEvent.event_type == "tasks.task.completed").count()  # noqa: E731
        self.assertEqual(events(), 2)
        again = service.bulk_action(self.db, "complete", items[:2])  # stejný požadavek znovu (stará verze)
        self.db.commit()
        self.assertEqual((again["counts"], again["ok"]), ({"done": 0, "already": 2, "failed": 0}, True))
        self.assertEqual(events(), 2, "opakovaný požadavek nic nezapíše")
        arch = service.bulk_action(self.db, "archive", [{"id": a.id}, {"id": archived.id}])
        self.db.commit()
        self.assertEqual(arch["counts"], {"done": 1, "already": 1, "failed": 0})
        for bad in (("delete", [{"id": a.id}]), ("complete", []), ("complete", [{"id": i} for i in range(1, 102)])):
            with self.assertRaises(service.TaskError):
                service.bulk_action(self.db, *bad)

    def test_urgency_sort_groups_boundaries_and_stable_ties(self):
        """MRK-263: po termínu → brzy končí (do SOON_DAYS včetně) → vysoká priorita → s termínem → bez termínu;
        při shodě termín, priorita, id. Odhad se do pořadí nepočítá; hotové/archivované nemají doporučení."""
        d = lambda n: (TODAY + timedelta(days=n)).isoformat()  # noqa: E731
        late = self._task("Po termínu", due_on=d(-1))
        later_overdue = self._task("Dávno po termínu", due_on=d(-5))
        today_t = self._task("Dnes", due_on=d(0))
        edge = self._task("Hranice soon", due_on=d(service.SOON_DAYS))
        beyond = self._task("Za hranicí", due_on=d(service.SOON_DAYS + 1))
        high = self._task("Vysoká bez termínu", priority="high", estimate_minutes=5)
        high_far = self._task("Vysoká daleko", priority="high", due_on=d(30))
        tie_a = self._task("Bez termínu A", estimate_minutes=600)
        tie_b = self._task("Bez termínu B")
        low = self._task("Nízká bez termínu", priority="low")
        done = self._task("Hotový po termínu", due_on=d(-3))
        service.complete_task(self.db, done.id)
        self.db.commit()

        def order(view):
            body = service.list_tasks(self.db, view, today=TODAY, sort="urgency")
            return body, [t["title"] for t in body["tasks"]]

        body, today_order = order("today")
        self.assertEqual(body["sort"], "urgency")
        self.assertEqual(today_order, ["Dávno po termínu", "Po termínu", "Dnes", "Vysoká bez termínu",
                                       "Bez termínu A", "Bez termínu B", "Nízká bez termínu"])
        by_title = {t["title"]: t for t in body["tasks"]}
        self.assertEqual(by_title["Po termínu"]["urgency"]["key"], "overdue")
        self.assertEqual(by_title["Dnes"]["urgency"]["key"], "soon")
        self.assertEqual(by_title["Vysoká bez termínu"]["urgency"]["label"], "vysoká priorita")
        self.assertEqual(by_title["Bez termínu A"]["urgency"]["key"], "undated", "odhad 600 min pořadí nemění")
        _, upcoming = order("upcoming")
        self.assertEqual(upcoming, ["Hranice soon", "Vysoká daleko", "Za hranicí"])
        upcoming_body = service.list_tasks(self.db, "upcoming", today=TODAY, sort="urgency")["tasks"]
        self.assertEqual([t["urgency"]["key"] for t in upcoming_body], ["soon", "high", "dated"])
        done_body = service.list_tasks(self.db, "done", today=TODAY, sort="urgency")
        self.assertEqual((done_body["sort"], done_body["tasks"][0]["urgency"]), ("due", None),
                         "dokončené mimo aktivní doporučení")
        # stabilita: opakované volání = stejné pořadí; výchozí řazení se nezměnilo
        self.assertEqual(order("today")[1], today_order)
        default = [t["title"] for t in service.list_tasks(self.db, "today", today=TODAY)["tasks"]]
        self.assertEqual(default[:3], ["Dávno po termínu", "Po termínu", "Dnes"])
        with self.assertRaises(service.TaskError):
            service.list_tasks(self.db, "today", today=TODAY, sort="score")
        self.assertTrue({late.id, later_overdue.id, today_t.id, edge.id, beyond.id, high.id, high_far.id,
                         tie_a.id, tie_b.id, low.id})

    def test_create_validation_and_audit(self):
        t = self._task(due_on="2027-01-12", priority="high", estimate_minutes=30, note=" poznámka ")
        self.assertEqual((t.status, t.priority, t.due_on, t.note), ("open", "high", date(2027, 1, 12), "poznámka"))
        log = self.db.query(ActivityLog).filter_by(area="tasks", action_type="create").one()
        self.assertEqual((log.entity_type, log.entity_id), ("personal_task", t.id))
        for bad in ({"title": "  "}, {"title": "x", "priority": "urgent"}, {"title": "x", "due_on": "zítra"},
                    {"title": "x", "estimate_minutes": 0}, {"title": "x", "goal_id": 999}):
            with self.assertRaises(service.TaskError):
                service.clean_values(self.db, **bad)

    def test_finance_goal_is_refused(self):
        fin = Goal(title="Spořit", area="finance", status="active")
        ok = Goal(title="Maturita", area="school", status="active")
        self.db.add_all([fin, ok])
        self.db.commit()
        with self.assertRaises(service.TaskError) as err:
            service.clean_values(self.db, title="x", goal_id=fin.id)
        self.assertIn("finanční", err.exception.message)
        self.assertEqual(self._task(goal_id=ok.id).goal_id, ok.id)

    def test_update_logs_delta_and_stale_check(self):
        t = self._task()
        version = service.stamp(t)
        service.update_task(self.db, t.id, service.clean_values(self.db, title=t.title), now=NOW_UTC)
        self.db.commit()
        self.assertEqual(self.db.query(ActivityLog).filter_by(action_type="update").count(), 0, "beze změny nic")
        service.update_task(self.db, t.id, service.clean_values(self.db, title="Zavolat pojišťovně", due_on="2027-01-15"),
                            expected_updated_at=version, now=datetime(2027, 1, 10, 9, 0))
        self.db.commit()
        log = self.db.query(ActivityLog).filter_by(action_type="update").one()
        self.assertEqual(set(json.loads(log.delta_json)), {"title", "due_on"})
        with self.assertRaises(service.TaskError) as err:
            service.update_task(self.db, t.id, service.clean_values(self.db, title="Jinak"), expected_updated_at=version)
        self.assertEqual(err.exception.status, 409)

    def test_complete_reopen_archive_events_and_activity(self):
        t = self._task()
        service.complete_task(self.db, t.id, now=NOW_UTC)
        self.db.commit()
        with self.assertRaises(service.TaskError) as again:
            service.complete_task(self.db, t.id)
        self.assertEqual(again.exception.status, 409, "dvojklik nic nezapíše")
        service.reopen_task(self.db, t.id)
        service.set_archived(self.db, t.id, True, now=NOW_UTC)
        service.set_archived(self.db, t.id, False)
        self.db.commit()
        events = [e.event_type for e in self.db.query(DomainEvent).order_by(DomainEvent.id)]
        self.assertEqual(events, ["tasks.task.completed", "tasks.task.reopened", "tasks.task.archived",
                                  "tasks.task.restored"])
        actions = [a.action_type for a in self.db.query(ActivityLog).filter_by(area="tasks").order_by(ActivityLog.id)]
        self.assertEqual(actions, ["create", "complete", "update", "archive", "restore"])
        self.assertEqual(self.db.query(PersonalTask).count(), 1, "nic se nemaže")

    def test_complete_rolls_back_together(self):
        t = self._task()
        with patch("modules.tasks.service.append_domain_event", side_effect=RuntimeError("boom")):
            with self.assertRaises(RuntimeError):
                service.complete_task(self.db, t.id)
        self.db.rollback()
        self.assertEqual(self.db.get(PersonalTask, t.id).status, "open")
        self.assertEqual(self.db.query(ActivityLog).filter_by(action_type="complete").count(), 0)

    def test_reminder_sync_both_ways(self):
        t = service.create_task(self.db, service.clean_values(self.db, title="Vrátit knihu", due_on="2027-01-12"),
                                remind_at_local="2027-01-12T09:00", now=NOW_UTC)
        self.db.commit()
        r = self.db.get(Reminder, t.reminder_id)
        self.assertEqual((r.status, r.title), (reminder_service.STATUS_SCHEDULED, "Úkol: Vrátit knihu"))
        # splnění úkolu dokončí i jeho připomínku
        service.complete_task(self.db, t.id, now=NOW_UTC)
        self.db.commit()
        self.assertEqual(self.db.get(Reminder, r.id).status, reminder_service.STATUS_DONE)
        # hotová připomínka (z Dnes / telefonu) dělá úkol hotovým bez kopírování stavu
        t2 = service.create_task(self.db, service.clean_values(self.db, title="Koupit lístky"),
                                 remind_at_local="2027-01-11T18:00", now=NOW_UTC)
        self.db.commit()
        reminder_service.complete(self.db, self.db.get(Reminder, t2.reminder_id))
        self.db.commit()
        row = service.list_tasks(self.db, "done", today=TODAY)["tasks"]
        self.assertEqual({x["id"]: x["done_via_reminder"] for x in row}, {t.id: False, t2.id: True})
        # znovuotevření hotovou připomínku odpojí; archivace zruší aktivní připomínku
        service.reopen_task(self.db, t2.id)
        service.set_reminder(self.db, t2.id, "2027-01-13T08:00", now=NOW_UTC)
        self.db.commit()
        rid = self.db.get(PersonalTask, t2.id).reminder_id
        service.set_archived(self.db, t2.id, True, now=NOW_UTC)
        self.db.commit()
        self.assertEqual(self.db.get(Reminder, rid).status, reminder_service.STATUS_CANCELLED)
        with self.assertRaises(service.TaskError):
            service.set_reminder(self.db, t2.id, "2027-01-13T08:00")

    def test_bad_reminder_time_writes_nothing(self):
        t = self._task()
        with self.assertRaises(service.TaskError):
            service.set_reminder(self.db, t.id, "včera")
        self.db.rollback()
        self.assertEqual(self.db.query(Reminder).count(), 0)

    def test_list_views_and_counts(self):
        a = self._task("Dnes", due_on="2027-01-10")
        b = self._task("Pozdě", due_on="2027-01-08", priority="low")
        c = self._task("Bez termínu")
        d = self._task("Příští týden", due_on="2027-01-17")
        e = self._task("Hotovo")
        service.complete_task(self.db, e.id, now=NOW_UTC)
        self.db.commit()
        out = service.list_tasks(self.db, "today", today=TODAY)
        self.assertEqual([x["id"] for x in out["tasks"]], [b.id, a.id, c.id])
        self.assertTrue(out["tasks"][0]["overdue"])
        self.assertEqual(out["counts"], {"today": 3, "upcoming": 1, "done": 1, "archived": 0})
        self.assertEqual([x["id"] for x in service.list_tasks(self.db, "upcoming", today=TODAY)["tasks"]], [d.id])
        with self.assertRaises(service.TaskError):
            service.list_tasks(self.db, "all")


class TasksIntegrationsTestCase(unittest.TestCase):
    def setUp(self):
        self.engine, Session = _session()
        self.db = Session()
        mk = lambda title, **kw: service.create_task(self.db, service.clean_values(self.db, title=title, **kw),  # noqa: E731
                                                     now=NOW_UTC)
        self.due = mk("Zaplatit nájem", due_on="2027-01-10")
        self.late = mk("Odeslat formulář", due_on="2027-01-07", priority="high")
        self.soon = mk("Koupit dárek", due_on="2027-01-14")
        self.far = mk("Přihláška", due_on="2027-03-01")
        self.loose = mk("Uklidit sklep")
        self.with_reminder = service.create_task(self.db, service.clean_values(self.db, title="Vyzvednout balík",
                                                                               due_on="2027-01-10"),
                                                 remind_at_local="2027-01-10T16:00", now=NOW_UTC)
        self.db.commit()

    def tearDown(self):
        self.db.close()
        self.engine.dispose()

    def _today(self, access):
        with patch.object(ts, "generate_plan", return_value={"actions": []}):
            return ts.build_today(self.db, now_utc=NOW_UTC, access=access)

    def _ids(self, out):
        return {it["id"] for sec in ("timeline", "attention", "upcoming") for it in out[sec]}

    def test_today_without_duplicates(self):
        on = self._today(ModuleAccess({}))
        timeline = {it["id"]: it for it in on["timeline"]}
        due = timeline[f"personal_task:{self.due.id}"]
        self.assertEqual((due["status"], due["actions"], due["href"]),
                         ("due", ["complete"], f"/tasks?task={self.due.id}"))
        ids = self._ids(on)
        self.assertIn(f"personal_task:{self.late.id}", {it["id"] for it in on["attention"]})
        self.assertIn(f"personal_task:{self.soon.id}", ids)
        for hidden in (self.far, self.loose, self.with_reminder):
            self.assertNotIn(f"personal_task:{hidden.id}", ids)
        self.assertIn(f"reminder:{self.with_reminder.reminder_id}", ids, "úkol s připomínkou jen jednou – jako připomínka")
        off = self._today(ModuleAccess({"tasks": False}))
        self.assertFalse(any(i.startswith("personal_task:") for i in self._ids(off)))

    def test_search_and_briefing(self):
        hits = ss.search(self.db, "najem", access=ModuleAccess({}))["results"]
        self.assertEqual([(r["type"], r["href"]) for r in hits], [("personal_task", f"/tasks?task={self.due.id}")])
        self.assertEqual(ss.search(self.db, "najem", access=ModuleAccess({"tasks": False}))["results"], [])
        items = {i.ref: i for i in tasks_integrations.briefing_items(BriefingRequest(db=self.db, today=TODAY, now=NOW_UTC))}
        self.assertEqual(items[f"personal_task:{self.late.id}"].section, "overdue")
        self.assertEqual(items[f"personal_task:{self.due.id}"].section, "today")
        self.assertEqual(items[f"personal_task:{self.soon.id}"].section, "soon")
        self.assertNotIn(f"personal_task:{self.with_reminder.id}", items)

    def test_watch_rule_overdue_with_grace(self):
        ctx = lambda grace: WatchContext(db=self.db, today=TODAY, now=NOW_UTC, params={"grace_days": grace})  # noqa: E731
        alerts = tasks_integrations.overdue_alerts(ctx(1))
        self.assertEqual([a.source_id for a in alerts], [self.late.id])
        self.assertEqual((alerts[0].severity, alerts[0].dedupe_key), ("important", f"task_overdue:{self.late.id}:2027-01-07"))
        self.assertEqual(tasks_integrations.overdue_alerts(ctx(5)), [], "3 dny po termínu < 5 dní tolerance")
        service.complete_task(self.db, self.late.id)
        self.db.commit()
        self.assertEqual(tasks_integrations.overdue_alerts(ctx(1)), [])

    def test_ai_context_lists_open_tasks(self):
        ctx = build_current_context(self.db, "jaké mám osobní úkoly?", now_utc=NOW_UTC, access=ModuleAccess({}))
        self.assertIn("tasks", ctx.sections)
        self.assertIn(f"id {self.late.id}, Odeslat formulář", ctx.text)
        by_name = build_current_context(self.db, "kdy mám zaplatit nájem", now_utc=NOW_UTC, access=ModuleAccess({}))
        self.assertIn("tasks", by_name.sections, "název otevřeného úkolu stačí (name_hints)")
        off = build_current_context(self.db, "jaké mám osobní úkoly?", now_utc=NOW_UTC, access=ModuleAccess({"tasks": False}))
        self.assertNotIn("tasks", off.sections)

    def test_registered_only_through_the_registry(self):
        m = mr.ModuleAccess({}).get("tasks")
        self.assertTrue(m.implemented)
        self.assertEqual(len(m.integrations.routers), 1)
        self.assertEqual(set(m.event_types), set(service.EVENTS))


class TasksAiActionsTestCase(unittest.TestCase):
    """AI nikdy nezapisuje přímo: návrh (plán + náhled) → potvrzení → stale check → stejná cesta jako REST."""

    def setUp(self):
        self.engine, self.Session = _session()
        self.db = self.Session()
        self._patch = patch.object(ai_actions, "SessionLocal", self.Session)
        self._patch.start()

    def tearDown(self):
        self._patch.stop()
        self.db.close()
        self.engine.dispose()

    def test_add_task_preview_then_execute(self):
        plan = ai_actions.propose_add_task(self.db, "Koupit mléko", due_on="2027-01-12", priority="high",
                                           remind_at_local="2030-01-12T08:00")
        self.assertEqual(self.db.query(PersonalTask).count(), 0, "návrh nic nezapíše")
        self.assertEqual((plan["preview"]["kind"], plan["preview"]["items"][0]["label"]), ("create", "Koupit mléko"))
        self.assertIn({"label": "Priorita", "old": "", "new": "vysoká"}, plan["preview"]["items"][0]["changes"])
        out = ai_actions.execute_add_task(plan)
        t = self.Session().get(PersonalTask, out["id"])
        self.assertEqual((t.title, t.priority, t.due_on), ("Koupit mléko", "high", date(2027, 1, 12)))
        self.assertIsNotNone(t.reminder_id)
        log = self.Session().query(ActivityLog).filter_by(area="tasks", action_type="create").one()
        self.assertEqual(log.user_context, "ai_confirm")
        with self.assertRaises(MutationRefused):
            ai_actions.propose_add_task(self.db, " ")
        with self.assertRaises(MutationRefused):
            ai_actions.propose_add_task(self.db, "x", remind_at_local="zítra")

    def test_manage_task_target_preview_and_stale_check(self):
        a = service.create_task(self.db, service.clean_values(self.db, title="Zavolat babičce"))
        service.create_task(self.db, service.clean_values(self.db, title="Zavolat do banky"))
        self.db.commit()
        with self.assertRaises(MutationRefused) as amb:
            ai_actions.propose_manage_task(self.db, "complete", {"text": "zavolat"})
        self.assertEqual((amb.exception.code, len(amb.exception.candidates)), ("ambiguous_target", 2))
        plan = ai_actions.propose_manage_task(self.db, "update", {"text": "babicce"}, due_on="2027-01-15")
        self.assertEqual(plan["preview"]["items"][0]["changes"], [{"label": "Termín", "old": "", "new": "15. 1. 2027"}])
        with self.assertRaises(MutationRefused):
            ai_actions.propose_manage_task(self.db, "complete", {"id": a.id}, title="jinak")
        # mezi návrhem a potvrzením se úkol změnil (ručně ze stránky) → nic se neprovede
        service.update_task(self.db, a.id, service.clean_values(self.db, title="Zavolat babičce v neděli"),
                            now=datetime(2030, 1, 1, 10, 0))
        self.db.commit()
        with self.assertRaises(StaleTarget):
            ai_actions.execute_manage_task(plan)
        fresh = ai_actions.propose_manage_task(self.db, "complete", {"id": a.id})
        ai_actions.execute_manage_task(fresh)
        self.assertEqual(self.Session().get(PersonalTask, a.id).status, "done")
        with self.assertRaises(StaleTarget):
            ai_actions.execute_manage_task(fresh)
        self.db.expire_all()
        with self.assertRaises(MutationRefused):
            ai_actions.propose_manage_task(self.db, "complete", {"id": a.id})

    def test_registered_as_write_tools(self):
        import tool_registry as reg
        self.assertEqual(reg.TOOLS_BY_NAME["add_task"].write_intent, "create")
        self.assertEqual(reg.TOOLS_BY_NAME["manage_task"].write_intent, "mutate")
        self.assertIs(reg.TOOLS_BY_NAME["manage_task"].resolver, ai_actions.propose_manage_task)


class TasksApiTestCase(unittest.TestCase):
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
        today = service.today_local().isoformat()
        r = self.client.post("/tasks?source=today", json={"title": "Napsat mail", "due_on": today, "priority": "high"})
        self.assertEqual(r.status_code, 200)
        task = r.json()["task"]
        self.assertEqual((task["bucket"], task["priority_label"]), ("today", "vysoká"))
        self.assertEqual(self.client.post("/tasks", json={"title": ""}).status_code, 422)
        upd = self.client.put(f"/tasks/{task['id']}", json={"title": "Napsat mail šéfovi", "due_on": today,
                                                              "expected_updated_at": task["version"]})
        self.assertEqual(upd.status_code, 200)
        stale = self.client.put(f"/tasks/{task['id']}", json={"title": "Jinak", "expected_updated_at": task["version"]})
        self.assertEqual(stale.status_code, 409)
        done = self.client.post(f"/tasks/{task['id']}/complete?source=today")
        self.assertEqual(done.json()["task"]["status"], "done")
        self.assertEqual(self.client.post(f"/tasks/{task['id']}/complete?source=today").status_code, 409)
        log = self.Session().query(ActivityLog).filter_by(area="tasks", action_type="complete").one()
        self.assertEqual(log.user_context, "today")
        body = self.client.get("/tasks?view=done").json()
        self.assertEqual(([t["id"] for t in body["tasks"]], body["counts"]["done"]), ([task["id"]], 1))
        self.assertEqual(self.client.get("/tasks?view=nope").status_code, 422)
        bulk = self.client.post("/tasks/bulk", json={"action": "complete", "items": [{"id": 999}]})  # MRK-268
        self.assertEqual((bulk.status_code, bulk.json()["counts"]["failed"]), (200, 1))
        self.assertEqual(self.client.post("/tasks/bulk", json={"action": "x", "items": [{"id": 1}]}).status_code, 422)
        self.assertEqual(self.client.get("/tasks?sort=urgency").json()["sort"], "urgency")  # MRK-263
        self.assertEqual(self.client.get("/tasks?sort=nope").status_code, 422)
        self.assertEqual(self.client.post("/tasks/999/archive").status_code, 404)
        self.assertEqual(self.client.get("/tasks/goals").status_code, 200)

    def test_target_link_resolves_view(self):
        # regrese (review #274): /tasks?task={id} musí jít otevřít i pro úkol mimo výchozí pohled Dnes
        later = (service.today_local() + timedelta(days=3)).isoformat()
        task = self.client.post("/tasks", json={"title": "Koupit lístky", "due_on": later}).json()["task"]
        self.assertEqual(self.client.get(f"/tasks/{task['id']}").json()["task"]["bucket"], "upcoming")
        self.client.post(f"/tasks/{task['id']}/archive")
        self.assertEqual(self.client.get(f"/tasks/{task['id']}").json()["task"]["bucket"], "archived")
        self.assertEqual(self.client.get("/tasks/999").status_code, 404)

    def test_disable_keeps_data(self):
        self.client.post("/tasks", json={"title": "Něco"})
        self.assertEqual(self.client.put("/modules/tasks", json={"enabled": False}).status_code, 200)
        self.assertEqual(self.client.get("/tasks").status_code, 404)
        self.assertEqual(self.Session().query(PersonalTask).count(), 1)
        self.assertEqual(self.client.put("/modules/tasks", json={"enabled": True}).status_code, 200)
        self.assertEqual(self.client.get("/tasks").json()["counts"]["today"], 1)


if __name__ == "__main__":
    unittest.main()
