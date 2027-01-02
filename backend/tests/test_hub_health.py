"""Zdraví Hubu (`GET /system/hub-health`): read-only skladba zálohy, obnovy, plánovače, chyb a velikosti DB.
Jen stavy, čísla a časy – žádné secrets, cesty ani texty chyb."""
import json
import os
import sys
import unittest
from datetime import datetime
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
import hub_health  # noqa: E402
import main  # noqa: E402
from database import Base  # noqa: E402
from models import BackupLog  # noqa: E402

NOW = datetime(2026, 10, 12, 8, 0)
PIN = "2468"
HEALTH = {
    "status": "healthy", "database": {"status": "reachable"}, "migrations": {"status": "current"},
    "backup": {"state": "ok", "last_success_at": "2026-10-12T02:00:00+00:00", "last_attempt_at": "2026-10-12T01:59:00+00:00",
               "last_attempt_status": "success", "age_seconds": 21600, "max_age_seconds": 93600},
    "offsite": {"configured": True, "status": "fresh", "degraded": False, "last_success_at": "2026-10-12T03:00:00Z",
                "last_attempt_at": "2026-10-12T03:00:00Z", "last_attempt_outcome": "success",
                "last_check_at": "2026-10-11T04:00:00Z", "last_check_status": "success", "age_seconds": 18000,
                "source_backup_id": 20, "retention": {"daily": 7}},
}
SCHEDULER = {"status": "running", "backup_job_enabled": True, "jobs": [
    {"id": "standa_hub_hourly", "enabled": True, "status": "ok", "running": False, "consecutive_failures": 0,
     "last_success_at": "2026-10-12T07:00:00+00:00", "last_failure_at": None, "last_finished_at": "2026-10-12T07:00:01+00:00"},
    {"id": "standa_hub_briefing", "enabled": False, "status": "unknown", "consecutive_failures": 0},
    {"id": "secret_job", "enabled": True, "status": "ok"},
]}
OVERVIEW = {"status": "critical", "total": 3, "groups": [
    {"source": "backup", "label": "Zálohy", "issues": [{"severity": "critical", "detail": "x"}]},
    {"source": "delivery", "label": "Doručování upozornění", "issues": [{"severity": "warning"}, {"severity": "warning"}]},
]}


class CollectTestCase(unittest.TestCase):
    def setUp(self):
        self.engine = create_engine("sqlite+pysqlite:///:memory:", connect_args={"check_same_thread": False},
                                    poolclass=StaticPool)
        Base.metadata.create_all(bind=self.engine)
        self.db = sessionmaker(bind=self.engine)()

    def tearDown(self):
        self.db.close()
        self.engine.dispose()

    def test_full_overview(self):
        self.db.add(BackupLog(started_at=datetime(2026, 10, 12, 2), finished_at=datetime(2026, 10, 12, 2, 1),
                              status="success", size_bytes=1234, duration_seconds=42.0, filename="tajne.sql.gz"))
        self.db.commit()
        out = hub_health.collect(self.db, HEALTH, SCHEDULER, OVERVIEW, now=NOW)
        self.assertEqual(out["status"], "critical")
        self.assertEqual(out["levels"], {"database": "ok", "backup": "ok", "scheduler": "ok", "errors": "critical"})
        self.assertGreater(out["database"]["size_bytes"], 0)
        self.assertEqual(out["database"]["migrations"], "current")
        self.assertEqual(out["backup"]["local"]["state"], "ok")
        self.assertEqual([b["size_bytes"] for b in out["backup"]["recent"]], [1234])
        self.assertEqual(out["backup"]["offsite"]["last_check_status"], "success")
        self.assertNotIn("source_backup_id", out["backup"]["offsite"])
        self.assertEqual(out["backup"]["restore"], {"tracked": False, "last_verified_at": None})
        self.assertEqual([(j["id"], j["label"], j["status"]) for j in out["scheduler"]["jobs"]],
                         [("standa_hub_hourly", "Hodinová údržba a záloha", "ok"),
                          ("standa_hub_briefing", "Denní přehled", "disabled")])
        self.assertEqual(out["errors"], {"status": "critical", "total": 3, "critical": 1, "groups": [
            {"source": "backup", "label": "Zálohy", "count": 1},
            {"source": "delivery", "label": "Doručování upozornění", "count": 2}]})
        dumped = json.dumps(out)
        self.assertNotIn("tajne", dumped)
        self.assertNotIn("secret_job", dumped)

    def test_levels_for_failures(self):
        health = {**HEALTH, "migrations": {"status": "mismatch"},
                  "backup": {**HEALTH["backup"], "last_attempt_status": "failed"}}
        out = hub_health.collect(self.db, health, {**SCHEDULER, "status": "degraded"}, None, now=NOW)
        self.assertEqual(out["levels"], {"database": "critical", "backup": "critical", "scheduler": "warning",
                                         "errors": "unknown"})
        self.assertEqual(out["errors"]["status"], "unknown")
        stale = {**HEALTH, "offsite": {**HEALTH["offsite"], "status": "stale", "degraded": True}}
        self.assertEqual(hub_health.collect(self.db, stale, SCHEDULER, {"status": "ok", "groups": []}, now=NOW)["status"],
                         "warning")

    def test_unreachable_db_and_missing_sources(self):
        out = hub_health.collect(self.db, {"status": "unhealthy", "database": {"status": "unreachable"}}, None, None,
                                 now=NOW)
        self.assertEqual(out["status"], "critical")
        self.assertIsNone(out["database"]["size_bytes"])
        self.assertEqual(out["scheduler"], {"status": "unknown", "jobs": []})
        self.assertEqual((out["levels"]["scheduler"], out["levels"]["errors"]), ("unknown", "unknown"))
        self.assertEqual(out["backup"]["offsite"]["configured"], False)

    def test_unknown_source_is_not_reported_ok(self):
        """Regrese (Codex P2 #337): výpadek sběru plánovače / chyb při jinak zdravém Hubu nesmí dát „V pořádku“."""
        out = hub_health.collect(self.db, HEALTH, None, None, now=NOW)
        self.assertEqual((out["levels"]["database"], out["levels"]["backup"]), ("ok", "ok"))
        self.assertEqual((out["levels"]["scheduler"], out["levels"]["errors"]), ("unknown", "unknown"))
        self.assertEqual(out["status"], "unknown")
        self.assertEqual(hub_health.collect(self.db, HEALTH, SCHEDULER, None, now=NOW)["status"], "unknown")
        self.assertEqual(hub_health.collect(self.db, HEALTH, SCHEDULER, {"status": "ok", "groups": []}, now=NOW)["status"],
                         "ok")
        # známý problém má přednost před nezjištěným zdrojem
        stale = {**HEALTH, "offsite": {**HEALTH["offsite"], "status": "stale", "degraded": True}}
        self.assertEqual(hub_health.collect(self.db, stale, None, None, now=NOW)["status"], "warning")

    def test_database_size_failure_is_none(self):
        with patch.object(self.db, "execute", side_effect=RuntimeError("password=x")):
            self.assertIsNone(hub_health.database_size(self.db))


class ApiTestCase(unittest.TestCase):
    def setUp(self):
        self.engine = create_engine("sqlite+pysqlite:///:memory:", connect_args={"check_same_thread": False},
                                    poolclass=StaticPool)
        Base.metadata.create_all(bind=self.engine)
        self.Session = sessionmaker(bind=self.engine, autocommit=False, autoflush=False)
        self._patches = [patch.object(m, "SessionLocal", self.Session) for m in (auth_service, main, database)]
        self._patches += [patch.object(auth_service, "_failed_attempts", {}),
                          patch.object(auth_service, "AUTH_PIN_HASH",
                                       bcrypt.hashpw(PIN.encode(), bcrypt.gensalt(rounds=4)).decode()),
                          patch("health_service.runtime_health", return_value=HEALTH)]
        for p in self._patches:
            p.start()
        self.client = TestClient(main.app)
        self.assertEqual(self.client.post("/auth/login", json={"pin": PIN}).status_code, 200)

    def tearDown(self):
        for p in reversed(self._patches):
            p.stop()
        self.engine.dispose()

    def test_requires_login(self):
        self.assertEqual(TestClient(main.app).get("/system/hub-health").status_code, 401)

    def test_get(self):
        r = self.client.get("/system/hub-health")
        self.assertEqual(r.status_code, 200)
        self.assertEqual(r.headers["cache-control"], "no-store")
        body = r.json()
        self.assertEqual(body["database"]["status"], "reachable")
        self.assertIn(body["status"], {"ok", "warning", "critical"})
        self.assertEqual(body["backup"]["restore"]["tracked"], False)


if __name__ == "__main__":
    unittest.main()
