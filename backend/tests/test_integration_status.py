"""MRK-247: Systém → Integrace – stav a čerstvost externích dat. Simulované selhání nezamění stará data za čerstvá,
stav je ve výstupu bez klíčů / URL / odpovědí API, opakovat jdou jen bezpečné read-only úlohy (přes Provozní chyby).
Bez sítě (feed / API jsou fake), bez AI."""
import json
import os
import sys
import unittest
from datetime import datetime, timedelta
from pathlib import Path
from unittest.mock import patch

os.environ.setdefault("DATABASE_URL", "sqlite+pysqlite:///:memory:")
BACKEND_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
if BACKEND_DIR not in sys.path:
    sys.path.insert(0, BACKEND_DIR)

from fastapi.testclient import TestClient  # noqa: E402
from sqlalchemy import create_engine  # noqa: E402
from sqlalchemy.orm import sessionmaker  # noqa: E402
from sqlalchemy.pool import StaticPool  # noqa: E402

import database  # noqa: E402
import integration_status as ist  # noqa: E402
import main  # noqa: E402
import module_registry as mr  # noqa: E402
import ops_center  # noqa: E402
import ops_sources  # noqa: E402
import wot_connectors  # noqa: E402
from database import Base  # noqa: E402
from integration_models import IntegrationSyncState  # noqa: E402
from models import ActivityLog, WotAccountLink  # noqa: E402
from module_contracts import Connector, ConnectorStatus  # noqa: E402
from module_registry import ModuleAccess  # noqa: E402
from ops_contracts import OpsRequest  # noqa: E402
from modules.calendar import connectors as cal_connectors, service as cal_service  # noqa: E402
from modules.trading import connector as trading_connector  # noqa: E402
from modules.wow import connector as wow_connector  # noqa: E402
from modules.wow.models import WowCharacter  # noqa: E402

NOW = datetime(2026, 12, 30, 10, 0)
SECRET = "https://feed.example.invalid/?token=secret-canary"
FEED = (Path(__file__).parent / "fixtures/calendar/basic.ics").read_bytes()


class FakeAccess:
    def __init__(self, *connectors):
        self.items = connectors

    def contributions(self, kind):
        return [("test", c) for c in self.items] if kind == "connectors" else []


class Case(unittest.TestCase):
    def setUp(self):
        self.engine = create_engine("sqlite+pysqlite:///:memory:", connect_args={"check_same_thread": False},
                                    poolclass=StaticPool)
        Base.metadata.create_all(self.engine)
        self.Session = sessionmaker(bind=self.engine, autocommit=False, autoflush=False)
        self.db = self.Session()
        self.fail_retry = False
        self.retried = 0

        def retry(db, now):
            self.retried += 1
            ist.note(db, "fake", not self.fail_retry, "http_503" if self.fail_retry else None, now)
            return 1

        def status(db, now):
            return ist.stored_status(db, "fake", True, interval=timedelta(hours=1))

        self.fake = Connector(key="fake", label="Falešná služba", schedule="hourly", max_age=timedelta(hours=3),
                              status=status, href="/fake", retry=retry)
        self.access = FakeAccess(self.fake)

    def tearDown(self):
        self.db.close()
        self.engine.dispose()

    def view(self, now=NOW, access=None):
        out = ist.overview(self.db, now, access or self.access)
        return {i["key"]: i for i in out["integrations"]}, out


class StateTests(Case):
    def test_failure_never_moves_last_success(self):
        ist.note(self.db, "fake", True, now=NOW - timedelta(hours=1))
        ist.note(self.db, "fake", False, "http_503", now=NOW - timedelta(minutes=30))
        ist.note(self.db, "fake", False, "http_503", now=NOW - timedelta(minutes=10))
        self.db.commit()
        row = self.db.get(IntegrationSyncState, "fake")
        self.assertEqual((row.last_success_at, row.consecutive_failures), (NOW - timedelta(hours=1), 2))
        item = self.view()[0]["fake"]
        # data jsou hodinu stará (v limitu 3 h), ale poslední pokus selhal → NE čerstvé
        self.assertEqual((item["state"], item["error"], item["age_seconds"]), ("failing", "http_503", 3600))
        self.assertEqual(item["last_success_at"], "2026-12-30T09:00:00Z")
        self.assertEqual(item["last_attempt_at"], "2026-12-30T09:50:00Z")
        self.assertEqual(item["next_run_at"], "2026-12-30T10:50:00Z")
        ist.note(self.db, "fake", True, now=NOW)
        self.db.commit()
        item = self.view()[0]["fake"]
        self.assertEqual((item["state"], item["error"], item["consecutive_failures"]), ("fresh", None, 0))

    def test_stale_never_and_not_configured(self):
        self.assertEqual(self.view()[0]["fake"]["state"], "never")
        ist.note(self.db, "fake", True, now=NOW - timedelta(hours=4))
        self.db.commit()
        self.assertEqual(self.view()[0]["fake"]["state"], "stale")
        off = Connector(key="off", label="Off", schedule="manual", max_age=timedelta(days=1),
                        status=lambda db, now: ConnectorStatus(configured=False), href="/off", retry=lambda d, n: 1)
        item = self.view(access=FakeAccess(off))[0]["off"]
        self.assertEqual((item["state"], item["retry"]), ("not_configured", None))

    def test_unsafe_error_text_is_not_stored_or_returned(self):
        ist.note(self.db, "fake", False, f"Connection refused {SECRET}", now=NOW)
        self.db.commit()
        self.assertEqual(self.db.get(IntegrationSyncState, "fake").last_error, "error")
        self.assertNotIn("secret-canary", json.dumps(self.view()[1]))

    def test_failing_status_is_isolated(self):
        def boom(db, now):
            raise RuntimeError(SECRET)
        bad = Connector(key="bad", label="Bad", schedule="manual", max_age=timedelta(days=1), status=boom, href="/b")
        items, out = self.view(access=FakeAccess(bad, self.fake))
        self.assertEqual((items["bad"]["state"], items["bad"]["error"]), ("failing", "status_failed"))
        self.assertNotIn("secret-canary", json.dumps(out))
        self.assertEqual(out["counts"]["failing"], 1)

    def test_record_own_transaction_and_broken_factory(self):
        self.assertTrue(ist.record("fake", False, "http_503", NOW, session_factory=self.Session))
        self.assertEqual(self.Session().get(IntegrationSyncState, "fake").last_error, "http_503")

        def broken():
            raise RuntimeError("db down")
        self.assertFalse(ist.record("fake", True, now=NOW, session_factory=broken))


class OpsRetryTests(Case):
    def test_failing_connector_in_ops_center_and_safe_retry(self):
        ist.note(self.db, "fake", False, "http_503", now=NOW - timedelta(minutes=5))
        self.db.commit()
        issues = {i["key"]: i for g in ops_center.overview(self.db, NOW, access=self.access)["groups"]
                  for i in g["issues"]}
        issue = issues["integration:fake"]
        self.assertEqual((issue["source"], issue["detail"], issue["retry"]), ("integration", "http_503", "connector:fake"))
        self.assertEqual(self.view()[0]["fake"]["retry"], "connector:fake")
        out = ops_center.retry(self.db, "connector:fake", NOW, access=self.access)
        self.assertEqual((out["affected"], self.retried), (1, 1))
        self.assertEqual(self.view()[0]["fake"]["state"], "fresh")
        self.assertEqual(self.db.query(ActivityLog).count(), 1)
        # čerstvé = nic k opakování (žádné další volání služby ani záznam)
        with self.assertRaises(ops_center.RetryError) as ctx:
            ops_center.retry(self.db, "connector:fake", NOW, access=self.access)
        self.assertEqual((ctx.exception.code, self.retried), ("nothing_to_retry", 1))
        self.assertIsNone(self.view()[0]["fake"]["retry"])

    def test_retry_still_failing_keeps_old_success(self):
        ist.note(self.db, "fake", True, now=NOW - timedelta(hours=5))
        self.db.commit()
        self.fail_retry = True
        ops_center.retry(self.db, "connector:fake", NOW, access=self.access)
        item = self.view()[0]["fake"]
        self.assertEqual((item["state"], item["last_success_at"]), ("failing", "2026-12-30T05:00:00Z"))

    def test_unknown_or_non_retryable_connector_refused(self):
        plain = Connector(key="plain", label="P", schedule="manual", max_age=timedelta(days=1),
                          status=lambda db, now: ConnectorStatus(configured=True, last_error="x"), href="/p")
        for action in ("connector:nope", "connector:plain", "connector:"):
            with self.assertRaises(ops_center.RetryError) as ctx:
                ops_center.retry(self.db, action, NOW, access=FakeAccess(self.fake, plain))
            self.assertEqual(ctx.exception.status, 404, action)

    def test_retry_exception_is_recorded_not_raised(self):
        def explode(db, now):
            raise RuntimeError(SECRET)
        conn = Connector(key="fake", label="F", schedule="manual", max_age=timedelta(hours=1),
                         status=lambda db, now: ist.stored_status(db, "fake", True), href="/f", retry=explode)
        ist.note(self.db, "fake", False, "http_503", now=NOW)
        self.db.commit()
        out = ops_center.retry(self.db, "connector:fake", NOW, access=FakeAccess(conn))
        self.assertEqual(out["affected"], 0)
        self.assertEqual(self.db.get(IntegrationSyncState, "fake").last_error, "retry_failed")


class ModuleConnectorTests(Case):
    def test_registry_keys_unique_and_gated(self):
        keys = [c.key for _o, c in mr.all_contributions("connectors")]
        self.assertEqual(len(keys), len(set(keys)))
        self.assertTrue({"calendar:moodle", "calendar:google", "moodle_materials", "trading", "wot", "wow"} <= set(keys))
        off = ModuleAccess({"calendar": False, "wow": False})
        visible = {c.key for _o, c in off.contributions("connectors")}
        self.assertNotIn("calendar:moodle", visible)
        self.assertNotIn("wow", visible)

    def test_calendar_retry_success_and_failure(self):
        conn = next(c for c in cal_connectors.CONNECTORS if c.key == "calendar:moodle")
        access = FakeAccess(conn)
        with patch.dict(os.environ, {"MOODLE_ICS_URL": SECRET}):
            with patch.object(cal_service, "fetch_feed", side_effect=RuntimeError(SECRET)):
                self.assertEqual(conn.retry(self.db, NOW), 0)
            self.db.commit()
            item = self.view(access=access)[0]["calendar:moodle"]
            self.assertEqual((item["state"], item["error"]), ("failing", "feed_unavailable"))
            with patch.object(cal_service, "fetch_feed", return_value=FEED):
                out = ops_center.retry(self.db, "connector:calendar:moodle", NOW, access=access)
            self.assertEqual(out["affected"], 3)
            item, raw = self.view(access=access)
            self.assertEqual(item["calendar:moodle"]["state"], "fresh")
            self.assertNotIn("secret-canary", json.dumps(raw))
        self.assertEqual(self.view(access=access)[0]["calendar:moodle"]["state"], "not_configured")

    def test_trading_record_mapping(self):
        for status, expected in (("ok", None), ("unavailable", "unavailable"), ("invalid", "response_invalid")):
            trading_connector.record_overview({"status": status, "message": SECRET}, db=self.db, now=NOW)
            self.assertEqual(self.db.get(IntegrationSyncState, "trading").last_error, expected)
        trading_connector.record_overview({"status": "not_configured"}, db=self.db, now=NOW + timedelta(hours=1))
        self.assertEqual(self.db.get(IntegrationSyncState, "trading").last_attempt_at, NOW)

    def test_wot_primary_note_and_link_status(self):
        wot_connectors.note_primary(self.db, "skipped", NOW)
        self.assertIsNone(self.db.get(IntegrationSyncState, "wot"))
        wot_connectors.note_primary(self.db, "REQUEST_LIMIT_EXCEEDED", NOW)
        self.assertEqual(self.db.get(IntegrationSyncState, "wot").last_error, "request_limit_exceeded")
        link_conn = wot_connectors.CONNECTORS[1]
        self.assertFalse(link_conn.status(self.db, NOW).configured)
        self.db.add(WotAccountLink(account_id=1, token_enc=SECRET, expires_at=NOW + timedelta(days=9), status="expired",
                                   connected_at=NOW - timedelta(days=1), last_sync_at=NOW - timedelta(hours=1)))
        self.db.commit()
        st = link_conn.status(self.db, NOW)
        self.assertEqual((st.last_error, st.last_success_at), ("expired", NOW - timedelta(hours=1)))

    def test_wow_status_from_character_rows(self):
        with patch.object(wow_connector.battlenet, "client", return_value=None):
            self.assertFalse(wow_connector.CONNECTOR.status(self.db, NOW).configured)
        self.db.add(WowCharacter(name="A", name_key="a", realm_slug="r", sync_status="ok",
                                 last_synced_at=NOW - timedelta(hours=2), last_attempt_at=NOW - timedelta(hours=2)))
        self.db.add(WowCharacter(name="B", name_key="b", realm_slug="r", sync_status="error",
                                 last_synced_at=NOW - timedelta(days=3), last_attempt_at=NOW - timedelta(hours=1)))
        self.db.commit()
        with patch.object(wow_connector.battlenet, "client", return_value=object()):
            st = wow_connector.CONNECTOR.status(self.db, NOW)
        self.assertEqual((st.last_success_at, st.last_error, st.consecutive_failures),
                         (NOW - timedelta(days=3), "error", 1), "čerstvost = postava s nejstaršími daty")
        self.assertEqual(st.next_run_at, NOW - timedelta(hours=2) + timedelta(hours=6))

    def test_wow_failure_not_masked_by_newer_success_of_other_character(self):
        """Regrese review #269: A selže, o minutu později B uspěje → konektor pořád selhává a nabízí opakování."""
        self.db.add(WowCharacter(name="A", name_key="a", realm_slug="r", sync_status="error",
                                 last_synced_at=NOW - timedelta(days=5), last_attempt_at=NOW - timedelta(minutes=2)))
        self.db.add(WowCharacter(name="B", name_key="b", realm_slug="r", sync_status="ok",
                                 last_synced_at=NOW - timedelta(minutes=1), last_attempt_at=NOW - timedelta(minutes=1)))
        self.db.commit()
        with patch.object(wow_connector.battlenet, "client", return_value=object()):
            st = wow_connector.CONNECTOR.status(self.db, NOW)
            self.assertEqual((st.last_error, st.consecutive_failures, st.last_attempt_at),
                             ("error", 1, NOW - timedelta(minutes=1)))
            self.assertEqual(ist.classify(wow_connector.CONNECTOR, st, NOW), "failing")
            with patch.object(ist, "_connectors", lambda access=None: [("wow", wow_connector.CONNECTOR)]):
                view = ist.overview(self.db, NOW)["integrations"][0]
                issues = ops_sources.connector_issues(OpsRequest(db=self.db, now=NOW))
        self.assertEqual((view["key"], view["state"], view["retry"]), ("wow", "failing", "connector:wow"))
        self.assertEqual([i.retry for i in issues], ["connector:wow"], "aktivní selhání je v Provozních chybách")


class ApiTests(Case):
    def test_calendar_sync_endpoint_records_status_without_secrets(self):
        db = self.Session()
        with patch.object(database, "SessionLocal", lambda: db), patch.object(db, "close", lambda: None), \
                patch.dict(os.environ, {"MOODLE_ICS_URL": SECRET}), \
                patch.object(main, "auth_enabled", return_value=False), \
                patch.object(main, "current_access", return_value=ModuleAccess({})):
            client = TestClient(main.app)
            with patch.object(cal_service, "fetch_feed", side_effect=RuntimeError(SECRET)):
                self.assertEqual(client.post("/calendar/sync").status_code, 503)
            with patch.object(ist, "_connectors", lambda access=None: [("calendar", c) for c in cal_connectors.CONNECTORS]):
                r = client.get("/system/integrations")
                item = {i["key"]: i for i in r.json()["integrations"]}["calendar:moodle"]
                self.assertEqual((item["state"], item["error"]), ("failing", "feed_unavailable"))
                self.assertNotIn("secret-canary", r.text)
                self.assertEqual(r.headers["cache-control"], "no-store")
                with patch.object(cal_service, "fetch_feed", return_value=FEED):
                    self.assertEqual(client.post("/calendar/sync/moodle").status_code, 200)
                item = {i["key"]: i for i in client.get("/system/integrations").json()["integrations"]}["calendar:moodle"]
                self.assertEqual(item["state"], "fresh")


if __name__ == "__main__":
    unittest.main()
