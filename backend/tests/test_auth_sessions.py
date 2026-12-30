"""MRK-250: přehled přihlášených relací a jejich odhlášení (+ regrese PINu a tokenu PC agenta)."""
import os
import sys
import unittest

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
import auth_sessions  # noqa: E402
import database  # noqa: E402
import main  # noqa: E402
from database import Base  # noqa: E402
from models import ActivityLog, AuthSession  # noqa: E402

PIN = "4821"
CHROME_WIN = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36"
SAFARI_IPHONE = ("Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) "
                 "Version/17.0 Mobile/15E148 Safari/604.1")


class AuthSessionsTestCase(unittest.TestCase):
    def setUp(self):
        self.engine = create_engine("sqlite+pysqlite:///:memory:", connect_args={"check_same_thread": False},
                                    poolclass=StaticPool)
        Base.metadata.create_all(bind=self.engine)
        self.Session = sessionmaker(bind=self.engine, autocommit=False, autoflush=False)
        self._orig = (auth_service.SessionLocal, main.SessionLocal, database.SessionLocal, auth_service.AUTH_PIN_HASH,
                      auth_service._failed_attempts)
        auth_service.SessionLocal = main.SessionLocal = database.SessionLocal = self.Session
        auth_service._failed_attempts = {}
        auth_service.AUTH_PIN_HASH = bcrypt.hashpw(PIN.encode(), bcrypt.gensalt(rounds=4)).decode()

    def tearDown(self):
        (auth_service.SessionLocal, main.SessionLocal, database.SessionLocal, auth_service.AUTH_PIN_HASH,
         auth_service._failed_attempts) = self._orig
        self.engine.dispose()

    def login(self, ua=CHROME_WIN):
        client = TestClient(main.app, headers={"user-agent": ua})
        res = client.post("/auth/login", json={"pin": PIN})
        self.assertEqual(res.status_code, 200, res.text)
        return client

    def test_list_marks_current_and_never_exposes_token(self):
        phone = self.login(SAFARI_IPHONE)
        pc = self.login(CHROME_WIN)
        res = pc.get("/auth/sessions")
        self.assertEqual(res.status_code, 200)
        sessions = res.json()["sessions"]
        self.assertEqual(len(sessions), 2)
        by_device = {s["device"]: s for s in sessions}
        self.assertTrue(by_device["Chrome · Windows"]["current"])
        self.assertFalse(by_device["Safari · iPhone"]["current"])
        self.assertNotIn("token", res.text)
        self.assertNotIn("token_hash", res.text)
        self.assertEqual(phone.get("/auth/sessions").status_code, 200)

    def test_revoked_session_stops_working_and_is_audited_without_secrets(self):
        phone = self.login(SAFARI_IPHONE)
        pc = self.login(CHROME_WIN)
        phone_id = next(s["id"] for s in pc.get("/auth/sessions").json()["sessions"] if not s["current"])
        res = pc.post(f"/auth/sessions/{phone_id}/revoke", json={})
        self.assertEqual(res.json(), {"ok": True, "revoked": phone_id, "current": False})
        self.assertEqual(phone.get("/auth/sessions").status_code, 401, "odvolaná relace přestane fungovat")
        self.assertEqual(pc.get("/auth/sessions").status_code, 200)
        self.assertEqual(pc.post(f"/auth/sessions/{phone_id}/revoke", json={}).status_code, 404, "podruhé nic")
        db = self.Session()
        logs = db.query(ActivityLog).filter_by(entity_type="AuthSession").all()
        db.close()
        self.assertEqual(len(logs), 1)
        self.assertEqual(logs[0].summary, "Odhlášena relace: Safari · iPhone")
        dump = f"{logs[0].summary} {logs[0].delta_json}"
        for secret in (pc.cookies.get(auth_service.AUTH_COOKIE_NAME), "testclient"):
            self.assertNotIn(secret, dump)

    def test_current_session_needs_confirmation(self):
        pc = self.login()
        me = pc.get("/auth/sessions").json()["sessions"][0]
        res = pc.post(f"/auth/sessions/{me['id']}/revoke", json={})
        self.assertEqual(res.status_code, 409)
        self.assertEqual(res.json()["detail"]["error"], "confirm_current")
        self.assertEqual(pc.get("/auth/sessions").status_code, 200, "bez potvrzení zůstane přihlášený")
        res = pc.post(f"/auth/sessions/{me['id']}/revoke", json={"confirm_current": True})
        self.assertEqual(res.json()["current"], True)
        self.assertIn(auth_service.AUTH_COOKIE_NAME, res.headers.get("set-cookie", ""))
        self.assertEqual(pc.get("/auth/sessions").status_code, 401)

    def test_revoke_others_keeps_current(self):
        a, b = self.login(SAFARI_IPHONE), self.login(SAFARI_IPHONE)
        pc = self.login()
        self.assertEqual(pc.post("/auth/sessions/revoke-others").json(), {"ok": True, "revoked": 2})
        self.assertEqual((a.get("/auth/sessions").status_code, b.get("/auth/sessions").status_code), (401, 401))
        self.assertEqual([s["current"] for s in pc.get("/auth/sessions").json()["sessions"]], [True])
        self.assertEqual(pc.post("/auth/sessions/revoke-others").json()["revoked"], 0)

    def test_expired_and_revoked_are_not_listed_and_unauthenticated_is_401(self):
        pc = self.login()
        db = self.Session()
        from time_utils import utc_now
        from datetime import timedelta
        db.add(AuthSession(token_hash="x" * 64, created_at=utc_now(), expires_at=utc_now() - timedelta(hours=1)))
        db.add(AuthSession(token_hash="y" * 64, created_at=utc_now(), expires_at=utc_now() + timedelta(hours=1),
                           revoked=True))
        db.commit()
        db.close()
        self.assertEqual(len(pc.get("/auth/sessions").json()["sessions"]), 1)
        self.assertEqual(TestClient(main.app).get("/auth/sessions").status_code, 401)

    def test_pin_regressions(self):
        client = TestClient(main.app)
        self.assertEqual(client.post("/auth/login", json={"pin": "0000"}).status_code, 401)
        self.assertEqual(client.get("/auth/sessions").status_code, 401)
        self.login()  # správný PIN funguje dál


class DeviceLabelTestCase(unittest.TestCase):
    def test_labels(self):
        self.assertEqual(auth_sessions.device_label(CHROME_WIN), "Chrome · Windows")
        self.assertEqual(auth_sessions.device_label(SAFARI_IPHONE), "Safari · iPhone")
        self.assertEqual(auth_sessions.device_label(
            "Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 Chrome/120 Safari/537.36 Edg/120"), "Edge · Windows")
        self.assertEqual(auth_sessions.device_label(None), "Neznámé zařízení")
        self.assertEqual(auth_sessions.device_label("python-requests/2.31"), "Skript / testovací klient")


if __name__ == "__main__":
    unittest.main()
