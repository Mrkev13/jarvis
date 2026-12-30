"""MRK-249: Systém → Provozní chyby – aktivní selhání po zdrojích, zotavení, bezpečné opakování bez duplicit,
žádné secrets / texty výjimek / obsah v odpovědi. Bez sítě a bez AI; čas se injektuje."""
import json
import os
import sys
import unittest
from datetime import date, datetime, timedelta
from unittest.mock import patch

os.environ.setdefault("DATABASE_URL", "sqlite+pysqlite:///:memory:")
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
import delivery_service as ds  # noqa: E402
import main  # noqa: E402
import ops_center  # noqa: E402
from database import Base  # noqa: E402
from models import (ActivityLog, AiCallMetric, BackupLog, DailyBriefing, Delivery, Notification,  # noqa: E402
                    OffsiteBackupRun, WatchRuleSetting)
from module_contracts import WatchRule  # noqa: E402
from ops_contracts import OpsSource, safe_code  # noqa: E402
from tests.fakes import FakeProvider  # noqa: E402

NOW = datetime(2026, 12, 30, 10, 0)  # středa 11:00 Praha
SECRET = "TAJNE-https://fcm.googleapis.com/send/abc token=xyz"
PIN = "4821"


class FakeAccess:
    def __init__(self, *rules):
        self.rules = rules

    def contributions(self, kind):
        return [(None, r) for r in self.rules] if kind == "watch_rules" else []


class OpsTestCase(unittest.TestCase):
    def setUp(self):
        self.engine = create_engine("sqlite+pysqlite:///:memory:", connect_args={"check_same_thread": False},
                                    poolclass=StaticPool)
        Base.metadata.create_all(bind=self.engine)
        self.db = sessionmaker(bind=self.engine, autocommit=False, autoflush=False)()
        self.rule_ok = True

        def evaluate(ctx):
            if not self.rule_ok:
                raise RuntimeError(SECRET)
            return []
        self.access = FakeAccess(WatchRule(id="test.rule", label="Testovací pravidlo", description="d",
                                           area="school", evaluate=evaluate))

    def tearDown(self):
        self.db.close()
        self.engine.dispose()

    def overview(self, now=NOW, scheduler=None):
        return ops_center.overview(self.db, now, scheduler, access=self.access)

    def issues(self, now=NOW, scheduler=None):
        return {i["key"]: i for g in self.overview(now, scheduler)["groups"] for i in g["issues"]}

    def notification(self, key="n1", **kw):
        n = Notification(area="system", title=SECRET, message=SECRET, severity=kw.pop("severity", "warning"),
                         read=False, created_at=kw.pop("created_at", NOW - timedelta(hours=1)),
                         notification_type=kw.pop("notification_type", "reminder"),
                         source_type=kw.pop("source_type", "reminder"), dedupe_key=key,
                         last_triggered_at=kw.pop("last_triggered_at", NOW - timedelta(hours=1)),
                         resolved=kw.pop("resolved", False), **kw)
        self.db.add(n)
        self.db.flush()
        return n

    def delivery(self, n, status="failed", error="exhausted:http_503", at=NOW - timedelta(minutes=30), **kw):
        d = Delivery(notification_id=n.id, channel="webpush", target_id=1, dedupe_key=f"{n.dedupe_key}|{status}|{at}",
                     status=status, attempts=kw.pop("attempts", ds.MAX_ATTEMPTS), next_attempt_at=at,
                     last_attempt_at=at, last_error=error, created_at=at - timedelta(minutes=5), **kw)
        self.db.add(d)
        self.db.commit()
        return d


class OverviewTests(OpsTestCase):
    def test_empty_is_ok(self):
        out = self.overview()
        self.assertEqual((out["status"], out["total"], out["groups"], out["recovered"]), ("ok", 0, [], []))
        self.assertEqual(set(out["retry_actions"]), {"watch_rules", "deliveries"})

    def test_failing_source_is_isolated(self):
        def boom(req):
            raise RuntimeError(SECRET)
        out = ops_center.overview(self.db, NOW, None, sources=(OpsSource("boom", boom),), access=self.access)
        self.assertEqual(out["groups"][0]["issues"][0]["key"], "ops:boom")
        self.assertNotIn("TAJNE", json.dumps(out))

    def test_safe_code_rejects_free_text(self):
        self.assertEqual(safe_code("exhausted:http_503"), "exhausted:http_503")
        for bad in (SECRET, "Connection refused to 10.0.0.1", "", None, "x" * 100, "/srv/backup"):
            self.assertIsNone(safe_code(bad))

    def test_no_secrets_or_content_in_output(self):
        n = self.notification()
        self.delivery(n, error=SECRET)
        self.notification("a1", notification_type="ops_alert", source_type="server_disk")
        self.notification("a2", notification_type="ops_alert", source_type="mystery")
        self.db.add(BackupLog(started_at=NOW - timedelta(hours=2), status="failed", filename="/srv/" + SECRET,
                              error_message=SECRET))
        self.db.add(WatchRuleSetting(rule_id="test.rule", last_error=f"evaluate_failed:{SECRET}"[:80]))
        self.db.add(DailyBriefing(briefing_date=date(2026, 12, 30), status="failed", trigger="scheduler",
                                  attempts=2, error_category=SECRET[:60], created_at=NOW, updated_at=NOW))
        self.db.commit()
        out = self.overview()
        text = json.dumps(out)
        for leak in ("TAJNE", "fcm.googleapis", "token", "/srv/"):
            self.assertNotIn(leak, text)
        self.assertEqual(out["total"], 6)
        self.assertEqual(self.issues()["delivery:webpush"]["detail"], None)


class DeliveryTests(OpsTestCase):
    def test_failure_then_recovery(self):
        n = self.notification()
        self.delivery(n)
        issue = self.issues()["delivery:webpush"]
        self.assertEqual((issue["source"], issue["count"], issue["retry"], issue["detail"]),
                         ("delivery", 1, "deliveries", "exhausted:http_503"))
        self.assertEqual(issue["last_seen_at"], "2026-12-30T09:30:00Z")
        # pozdější úspěšné doručení na stejném kanálu = obnoveno
        later = self.notification("n2")
        self.delivery(later, status="sent", error=None, sent_at=NOW - timedelta(minutes=5),
                      at=NOW - timedelta(minutes=5))
        self.assertNotIn("delivery:webpush", self.issues())

    def test_old_failure_outside_window_is_not_active(self):
        self.delivery(self.notification(), at=NOW - timedelta(days=8))
        self.assertEqual(self.issues(), {})

    def test_permanent_failure_has_no_retry(self):
        self.delivery(self.notification(), error="http_403")
        self.assertIsNone(self.issues()["delivery:webpush"]["retry"])
        with self.assertRaises(ops_center.RetryError) as ctx:
            ops_center.retry(self.db, "deliveries", NOW, access=self.access)
        self.assertEqual(ctx.exception.code, "nothing_to_retry")

    def test_retry_requeues_same_row_once_and_sends_once(self):
        n = self.notification()
        d = self.delivery(n)
        out = ops_center.retry(self.db, "deliveries", NOW, access=self.access)
        self.assertEqual(out["affected"], 1)
        self.db.expire_all()
        row = self.db.get(Delivery, d.id)
        self.assertEqual((row.status, row.next_attempt_at), ("pending", NOW))
        self.assertEqual(self.db.query(Delivery).count(), 1)
        act = self.db.query(ActivityLog).one()
        self.assertEqual((act.area, act.entity_type), ("system", "OpsRetry"))
        # druhé opakování: nic k opakování, žádný další záznam
        with self.assertRaises(ops_center.RetryError):
            ops_center.retry(self.db, "deliveries", NOW, access=self.access)
        self.assertEqual(self.db.query(ActivityLog).count(), 1)
        # cyklus doručení: přesně jedno odeslání, žádný nový řádek; pak je chyba pryč
        provider = FakeProvider(channel="webpush")
        ds.process_deliveries(self.db, [provider], now=NOW + timedelta(minutes=1))
        self.assertEqual(len(provider.calls), 1)
        ds.process_deliveries(self.db, [provider], now=NOW + timedelta(minutes=2))
        self.assertEqual(len(provider.calls), 1)
        self.assertEqual(self.db.query(Delivery).count(), 1)
        self.assertNotIn("delivery:webpush", self.issues(NOW + timedelta(minutes=3)))

    def test_retry_failing_again_is_bounded(self):
        d = self.delivery(self.notification())
        ops_center.retry(self.db, "deliveries", NOW, access=self.access)
        provider = FakeProvider(channel="webpush", results=[ds.DeliveryResult(False, error="http_503")])
        ds.process_deliveries(self.db, [provider], now=NOW + timedelta(minutes=1))
        self.db.expire_all()
        self.assertEqual(self.db.get(Delivery, d.id).status, "failed")  # jen jeden pokus navíc

    def test_resolved_or_stale_notification_is_not_retried(self):
        self.delivery(self.notification(resolved=True))
        self.delivery(self.notification("old", created_at=NOW - timedelta(hours=13)))
        self.assertEqual(ds.retryable_failed(self.db, NOW), [])

    def test_many_stale_failures_do_not_block_valid_retry(self):
        """Regrese review #265: víc než BATCH prošlých / starých selhání nesmí vytlačit platné doručení z dávky."""
        for i in range(ds.BATCH):
            self.delivery(self.notification(f"exp{i}", expires_at=NOW - timedelta(minutes=1)))
        for i in range(5):
            self.delivery(self.notification(f"old{i}", created_at=NOW - timedelta(hours=13)))
        fresh = self.delivery(self.notification("fresh", expires_at=NOW + timedelta(days=1)))
        self.assertEqual([d.id for d in ds.retryable_failed(self.db, NOW)], [fresh.id])
        self.assertEqual(self.issues()["delivery:webpush"]["retry"], "deliveries")
        self.assertEqual(ops_center.retry(self.db, "deliveries", NOW, access=self.access)["affected"], 1)
        self.db.expire_all()
        self.assertEqual(self.db.get(Delivery, fresh.id).status, "pending")

    def test_unknown_action_is_refused(self):
        with self.assertRaises(ops_center.RetryError) as ctx:
            ops_center.retry(self.db, "rm_rf", NOW, access=self.access)
        self.assertEqual(ctx.exception.status, 404)


class WatchAndSchedulerTests(OpsTestCase):
    def test_watch_rule_failure_retry_and_recovery(self):
        self.db.add(WatchRuleSetting(rule_id="test.rule", last_error="evaluate_failed:RuntimeError",
                                     last_evaluated_at=NOW - timedelta(hours=3)))
        self.db.add(WatchRuleSetting(rule_id="gone.rule", last_error="evaluate_failed:X"))  # modul vypnutý
        self.db.commit()
        issues = self.issues()
        self.assertEqual(set(issues), {"watch:test.rule"})
        self.assertEqual((issues["watch:test.rule"]["detail"], issues["watch:test.rule"]["retry"]),
                         ("evaluate_failed", "watch_rules"))
        out = ops_center.retry(self.db, "watch_rules", NOW, access=self.access)
        self.assertEqual(out["affected"], 1)
        self.assertEqual(self.issues(), {})
        self.assertEqual(self.db.query(ActivityLog).count(), 1)

    def test_watch_retry_still_failing_keeps_issue(self):
        self.rule_ok = False
        self.db.add(WatchRuleSetting(rule_id="test.rule", last_error="evaluate_failed:RuntimeError"))
        self.db.commit()
        ops_center.retry(self.db, "watch_rules", NOW, access=self.access)
        self.assertIn("watch:test.rule", self.issues())

    def test_scheduler_failure_and_recovery(self):
        job = {"id": "standa_hub_hourly", "enabled": True, "last_result": "failed", "status": "warning",
               "consecutive_failures": 3, "last_failure_at": "2026-12-30T09:00:00+00:00",
               "last_success_at": "2026-12-30T06:00:00+00:00"}
        issue = self.issues(scheduler={"jobs": [job]})["scheduler:standa_hub_hourly"]
        self.assertEqual((issue["severity"], issue["count"], issue["retry"]), ("critical", 3, None))
        self.assertEqual(issue["last_ok_at"], "2026-12-30T06:00:00Z")
        job.update(last_result="success", status="ok", consecutive_failures=0)
        self.assertEqual(self.issues(scheduler={"jobs": [job]}), {})
        job.update(last_result="failed", enabled=False)
        self.assertEqual(self.issues(scheduler={"jobs": [job]}), {})


class BackupAndAiTests(OpsTestCase):
    def test_backup_failure_streak_and_recovery(self):
        for hours, status in ((50, "success"), (26, "failed"), (2, "failed")):
            self.db.add(BackupLog(started_at=NOW - timedelta(hours=hours), status=status,
                                  finished_at=NOW - timedelta(hours=hours) + timedelta(minutes=1)))
        self.db.commit()
        issue = self.issues()["backup:local"]
        self.assertEqual((issue["count"], issue["severity"]), (2, "critical"))
        self.assertEqual(issue["first_seen_at"], "2026-12-29T08:00:00Z")
        self.assertEqual(issue["last_ok_at"], "2026-12-28T08:01:00Z")
        self.db.add(BackupLog(started_at=NOW - timedelta(minutes=10), status="success",
                              finished_at=NOW - timedelta(minutes=9)))
        self.db.commit()
        self.assertNotIn("backup:local", self.issues())

    def test_stale_backup_only_when_enabled(self):
        self.db.add(BackupLog(started_at=NOW - timedelta(hours=30), status="success",
                              finished_at=NOW - timedelta(hours=30)))
        self.db.commit()
        self.assertEqual(self.issues(), {})
        with patch.dict(os.environ, {"BACKUP_ENABLED": "true"}):
            self.assertEqual(self.issues()["backup:local"]["detail"], "stale")

    def test_offsite_failure_hides_duplicate_alert(self):
        self.db.add(OffsiteBackupRun(operation="backup", status="failed", outcome="network_error",
                                     started_at=NOW - timedelta(hours=1)))
        self.notification("off", notification_type="ops_alert", source_type="offsite_backup")
        self.db.commit()
        issues = self.issues()
        self.assertEqual(issues["backup:offsite:backup"]["detail"], "network_error")
        self.assertNotIn("alert:offsite_backup", issues)

    def test_ai_chat_only_while_last_request_fails(self):
        def call(minutes, failed):
            self.db.add(AiCallMetric(created_at=NOW - timedelta(minutes=minutes), latency_ms=10, failed=failed))
            self.db.commit()
        call(30, False)
        call(20, True)
        call(10, True)
        issue = self.issues()["ai:chat"]
        self.assertEqual((issue["count"], issue["first_seen_at"]), (2, "2026-12-30T09:40:00Z"))
        call(5, False)
        self.assertNotIn("ai:chat", self.issues())

    def test_failed_daily_briefing_today_only(self):
        self.db.add(DailyBriefing(briefing_date=date(2026, 12, 29), status="failed", trigger="scheduler",
                                  attempts=3, created_at=NOW - timedelta(days=1), updated_at=NOW - timedelta(days=1)))
        self.db.commit()
        self.assertEqual(self.issues(), {})
        self.db.add(DailyBriefing(briefing_date=date(2026, 12, 30), status="failed", trigger="scheduler", attempts=1,
                                  error_category="rate_limited", next_retry_at=NOW + timedelta(minutes=30),
                                  created_at=NOW, updated_at=NOW))
        self.db.commit()
        issue = self.issues()["ai:daily_briefing"]
        self.assertEqual((issue["detail"], issue["next_attempt_at"]), ("rate_limited", "2026-12-30T10:30:00Z"))


class AlertTests(OpsTestCase):
    def test_alerts_grouped_and_watchdog_recoveries(self):
        self.notification("d1", notification_type="ops_alert", source_type="server_disk", severity="important")
        self.notification("x1", notification_type="ops_alert", source_type="mystery")
        self.notification("x2", notification_type="ops_alert", source_type="other_mystery")
        self.notification("deploy:abc", notification_type="ops_alert", source_type="deploy")
        self.notification("watchdog:net-1767000000", notification_type="ops_alert", source_type="server_watchdog")
        self.notification("r1", notification_type="ops_alert", source_type="server_disk", resolved=True)
        self.db.commit()
        out = self.overview()
        issues = {i["key"]: i for g in out["groups"] for i in g["issues"]}
        self.assertEqual(set(issues), {"alert:server_disk", "alert:other"})
        self.assertEqual((issues["alert:server_disk"]["severity"], issues["alert:other"]["count"]), ("critical", 2))
        self.assertEqual(out["status"], "critical")
        self.assertEqual([r["label"] for r in out["recovered"]], ["Výpadek sítě serveru"])


class ApiTests(unittest.TestCase):
    def setUp(self):
        self.engine = create_engine("sqlite+pysqlite:///:memory:", connect_args={"check_same_thread": False},
                                    poolclass=StaticPool)
        Base.metadata.create_all(bind=self.engine)
        self.Session = sessionmaker(bind=self.engine, autocommit=False, autoflush=False)
        self._patches = [patch.object(m, "SessionLocal", self.Session) for m in (auth_service, main, database)]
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
        self.assertEqual(anon.get("/system/errors").status_code, 401)
        self.assertEqual(anon.post("/system/errors/retry", json={"action": "deliveries"}).status_code, 401)

    def test_get_and_retry_errors(self):
        r = self.client.get("/system/errors")
        self.assertEqual(r.status_code, 200)
        self.assertEqual(r.headers["cache-control"], "no-store")
        self.assertEqual(r.json()["status"], "ok")
        bad = self.client.post("/system/errors/retry", json={"action": "drop_db"})
        self.assertEqual((bad.status_code, bad.json()["code"]), (404, "not_allowed"))
        none = self.client.post("/system/errors/retry", json={"action": "deliveries"})
        self.assertEqual((none.status_code, none.json()["code"]), (409, "nothing_to_retry"))


if __name__ == "__main__":
    unittest.main()
