"""MRK-170 Proactive Engine: deduplikace, automatické vyřešení, výpadek pravidla, vypnutí, interval, cooldown po ručním
vyřešení, odložení, převzetí starých upozornění, vypnutý modul, push a první pravidla Školy (absence, kolize termínů).
Bez sítě a bez AI."""
import json
from dataclasses import replace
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

import bcrypt  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402
from sqlalchemy import create_engine  # noqa: E402
from sqlalchemy.orm import sessionmaker  # noqa: E402
from sqlalchemy.pool import StaticPool  # noqa: E402

import auth_service  # noqa: E402
import database  # noqa: E402
import delivery_service  # noqa: E402
import main  # noqa: E402
import proactive_engine as engine  # noqa: E402
import tools  # noqa: E402
from database import Base  # noqa: E402
from models import ActivityLog, Assignment, Delivery, Exam, Notification, Subject, WatchRuleSetting  # noqa: E402
from module_contracts import WatchAlert, WatchRule  # noqa: E402
from module_registry import ModuleAccess  # noqa: E402
from modules.school import watch as school_watch  # noqa: E402
from modules.school.models import SchoolAttendance  # noqa: E402
from notifications_service import list_notifications, notifications_summary  # noqa: E402

NOW = datetime(2026, 12, 14, 8, 0)  # pondělí 9:00 Praha
TODAY = date(2026, 12, 14)
PIN = "4821"


def alert(key="k1", severity="warning", ntype="custom", title="Problém"):
    return WatchAlert(dedupe_key=key, area="school", title=title, message="zpráva", severity=severity,
                      notification_type=ntype, source_type="test", source_id=None, action_url="/school",
                      expires_at=None)


class FakeAccess:
    """Dostupná pravidla bez registru modulů (contributions jako ModuleAccess)."""

    def __init__(self, *rules):
        self.rules = rules

    def contributions(self, kind):
        return [(None, r) for r in self.rules] if kind == "watch_rules" else []


class DbCase(unittest.TestCase):
    def setUp(self):
        self.engine = create_engine("sqlite+pysqlite:///:memory:", connect_args={"check_same_thread": False},
                                    poolclass=StaticPool)
        Base.metadata.create_all(bind=self.engine)
        self.db = sessionmaker(bind=self.engine, autocommit=False, autoflush=False)()

    def tearDown(self):
        self.db.close()
        self.engine.dispose()

    def open(self):
        return self.db.query(Notification).filter(Notification.resolved == False).all()  # noqa: E712


class EngineTestCase(DbCase):
    def setUp(self):
        super().setUp()
        self.current = [alert()]
        self.fail = False

        def evaluate(ctx):
            if self.fail:
                raise RuntimeError("secret-canary")
            return list(self.current)

        self.rule = WatchRule(id="test.rule", label="Test", description="d", area="school", evaluate=evaluate,
                              interval_minutes=60, cooldown_hours=24, push=True, params={"limit": 3, "on": True})
        self.access = FakeAccess(self.rule)
        self._p = patch.object(engine, "all_rules", lambda: [(None, self.rule)])
        self._p.start()

    def tearDown(self):
        self._p.stop()
        super().tearDown()

    def run_engine(self, now=NOW, force=False):
        stats = engine.run(self.db, today=TODAY, now=now, force=force, access=self.access)
        self.db.commit()
        return stats

    def test_dedupe_updates_one_open_alert(self):
        self.assertEqual(self.run_engine()["created"], 1)
        self.current = [alert(title="Změněný titulek")]
        stats = self.run_engine(NOW + timedelta(hours=1))
        self.assertEqual((stats["created"], stats["updated"]), (0, 1))
        rows = self.open()
        self.assertEqual(len(rows), 1)
        self.assertEqual((rows[0].title, rows[0].rule_id, rows[0].last_triggered_at),
                         ("Změněný titulek", "test.rule", NOW + timedelta(hours=1)))

    def test_alert_that_disappears_is_auto_resolved_and_kept_as_history(self):
        self.run_engine()
        self.current = []
        self.assertEqual(self.run_engine(NOW + timedelta(hours=1))["resolved_irrelevant"], 1)
        n = self.db.query(Notification).one()
        self.assertEqual((n.resolved, n.resolution, n.resolved_at), (True, "auto", NOW + timedelta(hours=1)))

    def test_failing_rule_resolves_nothing_and_records_only_the_error_category(self):
        self.run_engine()
        self.fail = True
        stats = self.run_engine(NOW + timedelta(hours=1))
        self.assertEqual((stats["failed"], stats["resolved_irrelevant"]), (1, 0))
        self.assertEqual(len(self.open()), 1, "výpadek pravidla není zotavení")
        st = self.db.get(WatchRuleSetting, "test.rule")
        self.assertEqual(st.last_error, "evaluate_failed:RuntimeError")
        self.assertNotIn("secret", st.last_error)
        self.fail = False
        self.run_engine(NOW + timedelta(hours=2))
        self.assertIsNone(self.db.get(WatchRuleSetting, "test.rule").last_error)

    def test_interval_skips_until_due_and_force_overrides(self):
        self.run_engine()
        self.current = []
        self.assertEqual(self.run_engine(NOW + timedelta(minutes=20))["skipped"], 1)
        self.assertEqual(len(self.open()), 1)
        self.assertEqual(self.run_engine(NOW + timedelta(minutes=20), force=True)["evaluated"], 1)
        self.assertEqual(len(self.open()), 0)

    def test_hourly_job_a_few_seconds_early_still_counts_as_due(self):
        self.run_engine()
        self.assertEqual(self.run_engine(NOW + timedelta(minutes=59, seconds=50))["evaluated"], 1)

    def test_disabled_rule_is_not_evaluated_and_its_alerts_are_resolved(self):
        self.run_engine()
        engine.update_rule(self.db, "test.rule", enabled=False, now=NOW)
        self.db.commit()
        n = self.db.query(Notification).one()
        self.assertEqual((n.resolved, n.resolution), (True, "rule_disabled"))
        stats = self.run_engine(NOW + timedelta(hours=2), force=True)
        self.assertEqual((stats["evaluated"], stats["created"]), (0, 0))
        engine.update_rule(self.db, "test.rule", enabled=True, now=NOW + timedelta(hours=3))
        self.db.commit()
        self.assertEqual(self.run_engine(NOW + timedelta(hours=3))["created"], 1, "zapnutí = hned nový běh")

    def test_manual_resolution_holds_for_the_cooldown(self):
        self.run_engine()
        n = self.db.query(Notification).one()
        self.assertTrue(engine.resolve_manually(self.db, n.id, now=NOW))
        self.db.commit()
        self.assertEqual((n.resolution, n.resolved_at), ("manual", NOW))
        stats = self.run_engine(NOW + timedelta(hours=1))
        self.assertEqual((stats["created"], stats["cooldown"]), (0, 1))
        self.assertEqual(self.run_engine(NOW + timedelta(hours=25))["created"], 1, "po cooldownu znovu")
        self.assertEqual(self.db.query(ActivityLog).filter_by(action_type="notification_resolved").count(), 1)

    def test_snooze_hides_until_the_time_and_is_logged(self):
        self.run_engine()
        n = self.db.query(Notification).one()
        engine.snooze(self.db, n.id, 24, now=NOW)
        self.db.commit()
        self.assertEqual(list_notifications(self.db, now=NOW + timedelta(hours=1)), [])
        self.assertEqual(notifications_summary(self.db, now=NOW + timedelta(hours=1))["unread"], 0)
        self.assertEqual(len(list_notifications(self.db, now=NOW + timedelta(hours=1), include_snoozed=True)), 1)
        self.run_engine(NOW + timedelta(hours=2))
        self.assertEqual(self.db.query(Notification).one().snoozed_until, NOW + timedelta(hours=24),
                         "běh pravidla odložení nezruší")
        shown = list_notifications(self.db, now=NOW + timedelta(hours=25))
        self.assertEqual([x["id"] for x in shown], [n.id])
        self.assertEqual(shown[0]["snoozed_until"], (NOW + timedelta(hours=24)).isoformat())
        log = self.db.query(ActivityLog).filter_by(action_type="notification_snoozed").one()
        self.assertIn("odloženo o 24 h", log.summary)

    def test_finance_alert_audit_stays_out_of_ai(self):
        """MRK-60: titulek finančního upozornění v Aktivitě jen pod oblastí Finance (AI ji filtruje)."""
        from finance_ai_policy import is_finance_activity
        self.current = [alert(key="fin", ntype="finance_goal_stagnation", title="Úspory: 12 345 Kč")]
        self.run_engine()
        n = self.db.query(Notification).one()
        engine.snooze(self.db, n.id, 2, now=NOW)
        engine.resolve_manually(self.db, n.id, now=NOW)
        self.db.commit()
        rows = self.db.query(ActivityLog).filter(ActivityLog.action_type.in_(
            ["notification_snoozed", "notification_resolved"])).all()
        self.assertEqual(len(rows), 2)
        self.assertTrue(all(is_finance_activity(r.area) for r in rows), [r.area for r in rows])

    def test_snooze_validation(self):
        self.run_engine()
        n = self.db.query(Notification).one()
        for hours in (0, -1, 24 * 15, "5", True):
            with self.assertRaises(engine.WatchError):
                engine.snooze(self.db, n.id, hours, now=NOW)
        with self.assertRaises(engine.WatchError) as missing:
            engine.snooze(self.db, 999, 1, now=NOW)
        self.assertEqual(missing.exception.status, 404)
        engine.resolve_manually(self.db, n.id, now=NOW)
        with self.assertRaises(engine.WatchError) as resolved:
            engine.snooze(self.db, n.id, 1, now=NOW)
        self.assertEqual(resolved.exception.status, 409)

    def test_params_are_validated_merged_and_logged(self):
        engine.update_rule(self.db, "test.rule", params={"limit": 5}, now=NOW)
        self.db.commit()
        st = self.db.get(WatchRuleSetting, "test.rule")
        self.assertEqual(engine.params_for(self.rule, st), {"limit": 5, "on": True})
        for bad in ({"nope": 1}, {"limit": "5"}, {"limit": True}, {"on": 1}, {"limit": -2}):
            with self.assertRaises(engine.WatchError, msg=bad):
                engine.update_rule(self.db, "test.rule", params=bad, now=NOW)
        with self.assertRaises(engine.WatchError):
            engine.update_rule(self.db, "test.rule", now=NOW)
        with self.assertRaises(engine.WatchError) as unknown:
            engine.update_rule(self.db, "nope.rule", enabled=False, now=NOW)
        self.assertEqual(unknown.exception.status, 404)
        st.params = json.dumps({"limit": "x", "gone": 1})  # staré/neplatné uložené hodnoty se ignorují
        self.assertEqual(engine.params_for(self.rule, st), {"limit": 3, "on": True})
        log = self.db.query(ActivityLog).filter_by(action_type="watch_rule_updated").one()
        self.assertEqual(log.summary, "Hlídání „Test“: parametry upraveny")

    def test_every_settings_change_gets_its_own_activity_row(self):
        engine.update_rule(self.db, "test.rule", enabled=False, now=NOW)
        engine.update_rule(self.db, "test.rule", enabled=True, now=NOW + timedelta(seconds=1))
        engine.update_rule(self.db, "test.rule", enabled=False, now=NOW + timedelta(seconds=2))
        self.db.commit()
        self.assertEqual(self.db.query(ActivityLog).filter_by(action_type="watch_rule_updated").count(), 3)

    def test_legacy_notifications_are_adopted_or_resolved(self):
        rule = WatchRule(id="test.rule", label="Test", description="d", area="school",
                         evaluate=lambda ctx: [alert("old:1", ntype="old")], legacy=(("old", "test"),))
        self.rule = rule
        self.access = FakeAccess(rule)
        for key in ("old:1", "old:2"):
            self.db.add(Notification(area="school", title="t", message="m", severity="info",
                                     notification_type="old", source_type="test", dedupe_key=key,
                                     created_at=NOW - timedelta(days=1), last_triggered_at=NOW - timedelta(days=1)))
        self.db.add(Notification(area="school", title="t", message="m", severity="info", notification_type="old",
                                 source_type="other", dedupe_key="old:3", created_at=NOW, last_triggered_at=NOW))
        self.db.commit()
        self.run_engine()
        by_key = {n.dedupe_key: n for n in self.db.query(Notification).all()}
        self.assertEqual((by_key["old:1"].resolved, by_key["old:1"].rule_id), (False, "test.rule"))
        self.assertEqual((by_key["old:2"].resolved, by_key["old:2"].resolution), (True, "auto"))
        self.assertFalse(by_key["old:3"].resolved, "jiný source_type pravidlu nepatří")

    def test_auto_resolve_types_limit_what_the_engine_closes(self):
        rule = WatchRule(id="test.rule", label="Test", description="d", area="finance",
                         evaluate=lambda ctx: list(self.current), auto_resolve_types=frozenset({"health"}))
        self.rule = rule
        self.access = FakeAccess(rule)
        self.current = [alert("report", ntype="report"), alert("health", ntype="health")]
        self.run_engine()
        self.current = []
        self.run_engine(NOW + timedelta(hours=1))
        self.assertEqual([n.dedupe_key for n in self.open()], ["report"], "report jen vyprší, health se vyřeší")

    def test_push_only_for_important_alerts_of_push_enabled_rules(self):
        self.current = [alert("imp", severity="important"), alert("warn", severity="warning")]
        self.run_engine()
        with patch.object(engine, "available_rules", lambda access=None: [(None, self.rule)]):
            self.assertEqual(delivery_service.watch_push_rules(self.db), {"test.rule"})

            class Provider:
                channel = "webpush"

                def targets(self, db):
                    return [(1, None)]

            self.assertEqual(delivery_service.enqueue_deliveries(self.db, [Provider()], now=NOW), 1)
            pushed = self.db.get(Notification, self.db.query(Delivery).one().notification_id)
            self.assertEqual(pushed.dedupe_key, "imp")
            engine.update_rule(self.db, "test.rule", push=False, now=NOW)
            self.db.commit()
            self.assertEqual(delivery_service.watch_push_rules(self.db), set())
            with patch.dict(os.environ, {"WATCH_ALERT_PUSH": "false"}):
                engine.update_rule(self.db, "test.rule", push=True, now=NOW + timedelta(seconds=1))
                self.assertEqual(delivery_service.watch_push_rules(self.db), set())

    def test_snoozed_alert_is_not_pushed(self):
        self.current = [alert("imp", severity="important")]
        self.run_engine()
        engine.snooze(self.db, self.db.query(Notification).one().id, 2, now=NOW)
        self.db.commit()

        class Provider:
            channel = "webpush"

            def targets(self, db):
                return [(1, None)]

        with patch.object(engine, "available_rules", lambda access=None: [(None, self.rule)]):
            self.assertEqual(delivery_service.enqueue_deliveries(self.db, [Provider()], now=NOW), 0)

    def test_snooze_after_enqueue_postpones_the_queued_push(self):
        """Review #158: odložení po založení fronty – pending pokus se neodešle, posune se na konec odložení."""
        self.current = [alert("imp", severity="important")]
        self.run_engine()
        sent = []

        class Provider:
            channel = "webpush"

            def targets(self, db):
                return [(1, None)]

            def send(self, db, target_id, message, key):
                sent.append(message["title"])
                return delivery_service.DeliveryResult(True)

        with patch.object(engine, "available_rules", lambda access=None: [(None, self.rule)]):
            self.assertEqual(delivery_service.enqueue_deliveries(self.db, [Provider()], now=NOW), 1)
            n = self.db.query(Notification).one()
            engine.snooze(self.db, n.id, 24, now=NOW)
            self.db.commit()
            stats = delivery_service.process_deliveries(self.db, [Provider()], now=NOW + timedelta(seconds=1))
            self.assertEqual((stats["sent"], stats["postponed"], sent), (0, 1, []))
            d = self.db.query(Delivery).one()
            self.assertEqual((d.status, d.next_attempt_at), ("pending", NOW + timedelta(hours=24)))
            self.assertEqual(delivery_service.process_deliveries(self.db, [Provider()], now=NOW + timedelta(hours=2))["sent"], 0)
            stats = delivery_service.process_deliveries(self.db, [Provider()], now=NOW + timedelta(hours=24, seconds=1))
            self.assertEqual((stats["sent"], sent), (1, ["Problém"]), "po odložení se pošle (není zastaralé)")

    def test_snooze_does_not_extend_validity_of_an_expiring_alert(self):
        """Review #158: odložené upozornění, které mezitím propadlo, se po odložení neodešle ani nezaloží."""
        self.current = [replace(alert("exp", severity="important"), expires_at=NOW + timedelta(hours=1))]
        self.run_engine()
        sent = []

        class Provider:
            channel = "webpush"

            def targets(self, db):
                return [(1, None)]

            def send(self, db, target_id, message, key):
                sent.append(key)
                return delivery_service.DeliveryResult(True)

        with patch.object(engine, "available_rules", lambda access=None: [(None, self.rule)]):
            self.assertEqual(delivery_service.enqueue_deliveries(self.db, [Provider()], now=NOW), 1)
            n = self.db.query(Notification).one()
            engine.snooze(self.db, n.id, 24, now=NOW)
            self.db.commit()
            self.assertEqual(delivery_service.process_deliveries(self.db, [Provider()], now=NOW)["postponed"], 1)
            after = NOW + timedelta(hours=24, seconds=1)
            stats = delivery_service.process_deliveries(self.db, [Provider()], now=after)
            self.assertEqual((stats["sent"], stats["skipped"], sent), (0, 1, []))
            self.assertEqual(self.db.query(Delivery).one().last_error, "expired")
            self.db.query(Delivery).delete()
            self.db.commit()
            self.assertEqual(delivery_service.enqueue_deliveries(self.db, [Provider()], now=after), 0,
                             "prošlé upozornění se ani nezaloží")

    def test_escalation_to_important_is_pushed_even_for_an_old_alert(self):
        """Review #158: upozornění vzniklé jako warning před 14 dny se po eskalaci na important pushne."""
        self.current = [alert("col", severity="warning")]
        self.run_engine()

        class Provider:
            channel = "webpush"

            def targets(self, db):
                return [(1, NOW)]

        later = NOW + timedelta(days=14)
        with patch.object(engine, "available_rules", lambda access=None: [(None, self.rule)]):
            self.assertEqual(delivery_service.enqueue_deliveries(self.db, [Provider()], now=NOW), 0, "warning ne")
            self.current = [alert("col", severity="important")]
            self.run_engine(later)
            n = self.db.query(Notification).one()
            self.assertEqual((n.severity, n.created_at, n.raised_at), ("important", NOW, later))
            self.assertEqual(delivery_service.enqueue_deliveries(self.db, [Provider()], now=later + timedelta(minutes=5)), 1)
            self.current = [alert("col", severity="warning")]
            self.run_engine(later + timedelta(hours=1))
            self.assertEqual(self.db.query(Notification).one().raised_at, later, "pokles závažnosti nic neposouvá")

    def test_overview_lists_rules_with_state(self):
        self.run_engine()
        rules = engine.rules_overview(self.db, now=NOW, access=self.access)
        self.assertEqual(len(rules), 1)
        r = rules[0]
        self.assertEqual((r["id"], r["enabled"], r["push"], r["open"], r["available"], r["params"]),
                         ("test.rule", True, True, 1, True, {"limit": 3, "on": True}))
        self.assertEqual(r["last_evaluated_at"], NOW.isoformat())


class RegistryTestCase(DbCase):
    def test_registered_rules_have_unique_ids_and_valid_defaults(self):
        rules = [r for _o, r in engine.all_rules()]
        ids = [r.id for r in rules]
        self.assertEqual(len(ids), len(set(ids)), ids)
        self.assertTrue({"school.deadlines", "school.absence_limit", "school.deadline_collision",
                         "goals.deadlines", "goals.stagnation", "work.behind_plan", "finance.goal_stagnation",
                         "trading.paper"} <= set(ids))
        for r in rules:
            self.assertIn(r.severity, engine.SEVERITIES, r.id)
            self.assertRegex(r.id, r"^[a-z_]+\.[a-z_]+$")
            for v in r.params.values():
                self.assertIsInstance(v, (bool, int, float), r.id)

    def test_disabled_module_does_not_watch_and_its_open_alerts_are_resolved(self):
        self.db.add(Notification(area="school", title="t", message="m", severity="important",
                                 notification_type="overdue", source_type="assignment", source_id=1,
                                 dedupe_key="assignment_overdue:1", created_at=NOW, last_triggered_at=NOW))
        self.db.commit()
        engine.run(self.db, today=TODAY, now=NOW, force=True, access=ModuleAccess({"school": False}))
        n = self.db.query(Notification).one()
        self.assertEqual((n.resolved, n.resolution), (True, "module_disabled"))


class SchoolRulesTestCase(DbCase):
    def setUp(self):
        super().setUp()
        self.subject = Subject(name="Fyzika", code="FY", active=True, absence_limit=2)
        self.db.add(self.subject)
        self.db.commit()

    def absences(self, n):
        done = self.db.query(SchoolAttendance).count()
        for i in range(done, done + n):
            self.db.add(SchoolAttendance(subject_id=self.subject.id, week_start=date(2026, 11, 2) + timedelta(weeks=i),
                                         present=False, updated_at=NOW))
        self.db.commit()

    def run_school(self, now=NOW, today=TODAY):
        stats = engine.run(self.db, today=today, now=now, force=True, access=ModuleAccess({}))
        self.db.commit()
        return stats

    def by_type(self, ntype):
        return [n for n in self.open() if n.notification_type == ntype]

    def test_absence_levels_escalate_and_resolve(self):
        self.absences(1)
        self.run_school()
        [n] = self.by_type("absence_limit")
        self.assertEqual((n.title, n.severity, n.source_type, n.source_id, n.rule_id),
                         ("Zbývá poslední absence: Fyzika", "warning", "subject", self.subject.id,
                          "school.absence_limit"))
        self.assertEqual(n.message, "Fyzika: zbývá poslední povolená absence (1 z max. 2)")
        self.absences(1)
        self.run_school(NOW + timedelta(hours=1))
        [n] = self.by_type("absence_limit")
        self.assertEqual((n.title, n.severity), ("Vyčerpané absence: Fyzika", "important"))
        self.subject.credit_status = "passed"
        self.db.commit()
        self.run_school(NOW + timedelta(hours=2))
        self.assertEqual(self.by_type("absence_limit"), [], "splněný zápočet se nehlídá")

    def test_absence_alert_is_pushed_and_joins_the_subject_on_today(self):
        self.absences(3)
        self.run_school()
        [n] = self.by_type("absence_limit")
        self.assertEqual((n.title, n.severity), ("Překročený limit absencí: Fyzika", "important"))
        self.assertIn("school.absence_limit", delivery_service.watch_push_rules(self.db))

    def exam(self, title, day, status="upcoming"):
        e = Exam(title=title, subject_id=self.subject.id, exam_date=day, status=status)
        self.db.add(e)
        self.db.commit()
        return e

    def test_two_exams_on_one_day_collide(self):
        a = self.exam("Fyzika – zkouška", date(2026, 12, 18))
        self.exam("Matika – test", date(2026, 12, 18))
        self.exam("Chemie", date(2026, 12, 19))
        self.run_school()
        [n] = self.by_type("deadline_collision")
        self.assertEqual((n.dedupe_key, n.severity, n.source_id, n.action_url),
                         ("school_collision:2026-12-18", "important", a.id, f"/school?exam={a.id}"))
        self.assertTrue(n.title.startswith("2 zkoušky ve stejný den"), n.title)
        self.assertIn("Fyzika – zkouška, Matika – test", n.message)

    def test_exam_and_assignment_on_one_day_is_a_warning_and_far_or_closed_ones_are_ignored(self):
        self.exam("Fyzika – zkouška", date(2026, 12, 30))
        self.db.add(Assignment(title="Protokol", subject_id=self.subject.id, due_date=date(2026, 12, 30), status="todo"))
        self.db.add(Assignment(title="Hotový", subject_id=self.subject.id, due_date=date(2026, 12, 30), status="done"))
        self.exam("Daleko A", date(2027, 2, 1))
        self.exam("Daleko B", date(2027, 2, 1))
        self.exam("Složená", date(2026, 12, 16), status="passed")
        self.exam("Otevřená", date(2026, 12, 16))
        self.run_school()
        [n] = self.by_type("deadline_collision")
        self.assertEqual((n.dedupe_key, n.severity), ("school_collision:2026-12-30", "warning"))
        self.assertIn("odevzdání: Protokol", n.message)
        self.assertNotIn("Hotový", n.message)

    def test_collision_horizon_is_a_parameter_and_resolves_when_moved(self):
        far = self.exam("Daleko A", date(2027, 1, 20))
        self.exam("Daleko B", date(2027, 1, 20))
        self.run_school()
        self.assertEqual(self.by_type("deadline_collision"), [])
        engine.update_rule(self.db, "school.deadline_collision", params={"horizon_days": 60}, now=NOW)
        self.db.commit()
        self.run_school(NOW + timedelta(minutes=5))
        self.assertEqual(len(self.by_type("deadline_collision")), 1)
        far.exam_date = date(2027, 1, 21)
        self.db.commit()
        self.run_school(NOW + timedelta(minutes=10))
        self.assertEqual(self.by_type("deadline_collision"), [])


class WatchApiTestCase(unittest.TestCase):
    def setUp(self):
        self.engine = create_engine("sqlite+pysqlite:///:memory:", connect_args={"check_same_thread": False},
                                    poolclass=StaticPool)
        Base.metadata.create_all(bind=self.engine)
        self.Session = sessionmaker(bind=self.engine, autocommit=False, autoflush=False)
        self._patches = [patch.object(m, "SessionLocal", self.Session) for m in (auth_service, main, tools, database)]
        self._patches += [patch.object(auth_service, "_failed_attempts", {}),
                          patch.object(auth_service, "AUTH_PIN_HASH",
                                       bcrypt.hashpw(PIN.encode(), bcrypt.gensalt(rounds=4)).decode())]
        for p in self._patches:
            p.start()
        self.client = TestClient(main.app)
        self.assertEqual(self.client.post("/auth/login", json={"pin": PIN}).status_code, 200)

    def tearDown(self):
        for p in reversed(self._patches):
            p.stop()
        self.engine.dispose()

    def test_requires_login(self):
        anon = TestClient(main.app)
        self.assertEqual(anon.get("/watch/rules").status_code, 401)
        self.assertEqual(anon.patch("/watch/rules/school.absence_limit", json={"enabled": False}).status_code, 401)

    def test_list_toggle_and_errors(self):
        rules = {r["id"]: r for r in self.client.get("/watch/rules").json()["rules"]}
        self.assertTrue(rules["school.absence_limit"]["enabled"])
        self.assertEqual(rules["school.deadline_collision"]["params"], {"horizon_days": 21})
        r = self.client.patch("/watch/rules/school.absence_limit", json={"enabled": False, "push": False})
        self.assertEqual(r.status_code, 200)
        after = {x["id"]: x for x in r.json()["rules"]}["school.absence_limit"]
        self.assertEqual((after["enabled"], after["push"]), (False, False))
        self.assertEqual(self.client.patch("/watch/rules/nope.rule", json={"enabled": False}).status_code, 404)
        bad = self.client.patch("/watch/rules/school.deadline_collision", json={"params": {"horizon_days": "x"}})
        self.assertEqual((bad.status_code, bad.json()["detail"]["code"]), (422, "invalid_param"))
        self.assertEqual(self.client.patch("/watch/rules/school.absence_limit", json=[1]).status_code, 422)

    def test_snooze_and_resolve_endpoints(self):
        db = self.Session()
        n = Notification(area="school", title="t", message="m", severity="warning", notification_type="custom",
                         source_type="test", dedupe_key="k", created_at=datetime.utcnow(),
                         last_triggered_at=datetime.utcnow())
        db.add(n)
        db.commit()
        nid = n.id
        db.close()
        r = self.client.post(f"/notifications/{nid}/snooze", json={"hours": 3})
        self.assertEqual(r.status_code, 200)
        self.assertEqual(self.client.get("/notifications").json(), [])
        self.assertEqual(self.client.post(f"/notifications/{nid}/snooze", json={"hours": 0}).status_code, 422)
        self.assertEqual(self.client.patch(f"/notifications/{nid}/resolve").status_code, 200)
        db = self.Session()
        self.assertEqual(db.get(Notification, nid).resolution, "manual")
        self.assertEqual(db.query(ActivityLog).filter(ActivityLog.action_type.in_(
            ["notification_snoozed", "notification_resolved"])).count(), 2)
        db.close()


if __name__ == "__main__":
    unittest.main()
