"""MRK-143: připojení Google účtu a vyhrazený kalendář „Standa Hub“ – fake Google klient, žádná síť.

Token je jen v souboru 0600 mimo DB a nikdy se neobjeví v API odpovědi, logu, Aktivitě ani kontextu LLM."""
import json
import logging
import os
import stat
import sys
import tempfile
import unittest
from unittest.mock import patch
from urllib.parse import parse_qs, urlparse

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
from context_service import build_current_context  # noqa: E402
from database import Base  # noqa: E402
from models import ActivityLog  # noqa: E402
from module_registry import ModuleAccess  # noqa: E402
from modules.calendar import google_write as gw  # noqa: E402
from tests.fakes import FakeGoogleCalendar  # noqa: E402

SECRETS = (FakeGoogleCalendar.REFRESH, FakeGoogleCalendar.ACCESS, "client-SECRET")


class GoogleWriteTestBase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.state_path = os.path.join(self.tmp.name, "data", "google-calendar.json")
        self._env = patch.dict(os.environ, {"GOOGLE_OAUTH_CLIENT_ID": "client-id.apps.googleusercontent.com",
                                            "GOOGLE_OAUTH_CLIENT_SECRET": "client-SECRET",
                                            "GOOGLE_CALENDAR_STATE_FILE": self.state_path})
        self._env.start()
        self.google = FakeGoogleCalendar()
        self._client = patch.object(gw, "_client", self.google)
        self._client.start()
        gw._pending.clear()
        self.engine = create_engine("sqlite+pysqlite:///:memory:", connect_args={"check_same_thread": False},
                                    poolclass=StaticPool)
        Base.metadata.create_all(bind=self.engine)
        self.Session = sessionmaker(bind=self.engine, autocommit=False, autoflush=False)

    def tearDown(self):
        self._client.stop()
        self._env.stop()
        gw._pending.clear()
        self.engine.dispose()
        self.tmp.cleanup()

    def redirect(self, url=None):
        """Adresa, na kterou Google přesměruje po souhlasu (loopback)."""
        qs = parse_qs(urlparse(url or gw.authorize_url()["url"]).query)
        return f"http://127.0.0.1:8765/?state={qs['state'][0]}&code=4/auth-code&scope={gw.SCOPE}"

    def assert_no_secret(self, text: str, where: str):
        for s in SECRETS:
            self.assertNotIn(s, text, f"{where} obsahuje tajemství")


class GoogleWriteServiceTestCase(GoogleWriteTestBase):
    def test_authorize_url_is_narrow_scope_offline_pkce(self):
        out = gw.authorize_url()
        qs = parse_qs(urlparse(out["url"]).query)
        self.assertEqual(qs["scope"], [gw.SCOPE])
        self.assertEqual((qs["access_type"], qs["prompt"], qs["code_challenge_method"]), (["offline"], ["consent"], ["S256"]))
        self.assertEqual(qs["redirect_uri"], ["http://127.0.0.1:8765/"])
        self.assertNotIn("client-SECRET", out["url"])

    def test_connect_creates_calendar_stores_token_0600_outside_db(self):
        db = self.Session()
        out = gw.connect(db, self.redirect())
        db.commit()
        self.assertEqual((out["connected"], out["calendar_ready"], out["error"]), (True, True, None))
        self.assertEqual(list(self.google.calendars.values()), ["Standa Hub"])
        mode = stat.S_IMODE(os.stat(self.state_path).st_mode)
        self.assertEqual(mode, 0o600)
        with open(self.state_path) as fh:
            self.assertEqual(json.load(fh)["refresh_token"], FakeGoogleCalendar.REFRESH)
        act = db.query(ActivityLog).filter_by(action_type="google_connected").one()
        self.assertIn("vytvořen", act.summary)
        self.assert_no_secret(json.dumps(out) + act.summary + (act.delta_json or ""), "stav / Aktivita")

    def test_reconnect_reuses_existing_calendar(self):
        db = self.Session()
        gw.connect(db, self.redirect())
        gw.disconnect(db)
        self.assertFalse(gw.status(db)["connected"])
        with open(self.state_path) as fh:
            kept = json.load(fh)
        self.assertNotIn("refresh_token", kept, "odpojení token zapomene")
        self.assertIn("calendar_id", kept, "ID kalendáře zůstává")
        gw.connect(db, self.redirect())
        self.assertEqual(len(self.google.calendars), 1, "žádný druhý kalendář „Standa Hub“")
        db.flush()
        summaries = [a.summary for a in db.query(ActivityLog).order_by(ActivityLog.id)]
        self.assertEqual(len(summaries), 3)
        self.assertIn("nalezen", summaries[-1])

    def test_bare_code_and_stale_or_unknown_request(self):
        db = self.Session()
        gw.authorize_url()
        self.assertTrue(gw.connect(db, "4/bare-code")["connected"], "samotný kód k jediné čekající žádosti")
        with self.assertRaises(gw.GoogleWriteError) as err:
            gw.connect(db, "http://127.0.0.1:8765/?state=unknown&code=x")
        self.assertEqual(err.exception.category, "expired_request")
        url = gw.authorize_url(now=0.0)["url"]
        with self.assertRaises(gw.GoogleWriteError) as err:
            gw.connect(db, self.redirect(url), now=gw.PENDING_TTL_SECONDS + 1.0)
        self.assertEqual(err.exception.category, "expired_request")
        for bad in ("", "http://127.0.0.1:8765/?error=access_denied&state=x"):
            with self.assertRaises(gw.GoogleWriteError):
                gw.connect(db, bad)

    def test_invalid_grant_marks_disconnected_and_is_audited(self):
        db = self.Session()
        gw.connect(db, self.redirect())
        self.google.revoked = True
        with self.assertRaises(gw.GoogleWriteError) as err:
            gw.check(db)
        self.assertEqual(err.exception.category, "invalid_grant")
        st = gw.status(db)
        self.assertEqual((st["connected"], st["error"]), (False, "invalid_grant"))
        self.assertIn("znovu", st["error_text"])
        db.flush()
        act = db.query(ActivityLog).filter_by(action_type="google_disconnected").one()
        self.assertIn("odvolán", act.summary)

    def test_google_outage_keeps_connection_and_reports_category(self):
        db = self.Session()
        gw.connect(db, self.redirect())
        self.google.fail["access_token"] = "unavailable"
        with self.assertRaises(gw.GoogleWriteError):
            gw.check(db)
        st = gw.status(db)
        self.assertEqual((st["connected"], st["error"]), (True, "unavailable"), "výpadek token nezahodí")
        self.assertEqual(gw.check(db)["error"], None)

    def test_deleted_calendar_is_recreated(self):
        db = self.Session()
        gw.connect(db, self.redirect())
        self.google.calendars.clear()
        token, cal_id = gw.access(db)
        self.assertEqual(self.google.calendars[cal_id], "Standa Hub")

    def test_not_configured(self):
        db = self.Session()
        with patch.dict(os.environ, {"GOOGLE_CALENDAR_STATE_FILE": ""}):
            self.assertFalse(gw.status(db)["configured"])
            with self.assertRaises(gw.GoogleWriteError) as err:
                gw.authorize_url()
            self.assertEqual(err.exception.category, "not_configured")

    def test_token_never_in_logs_or_llm_context(self):
        db = self.Session()
        with self.assertLogs(level=logging.DEBUG) as logs:
            logging.getLogger("standa_hub.google_calendar").debug("start")
            gw.connect(db, self.redirect())
            self.google.revoked = True
            with self.assertRaises(gw.GoogleWriteError):
                gw.check(db)
        db.commit()
        self.assert_no_secret("\n".join(logs.output), "log")
        ctx = build_current_context(db, "je připojený google kalendář? jaký je token?", access=ModuleAccess({}))
        self.assert_no_secret(ctx.text, "kontext LLM")
        self.assert_no_secret(" ".join(a.summary + (a.delta_json or "") for a in db.query(ActivityLog)), "Aktivita")


class GoogleWriteApiTestCase(GoogleWriteTestBase):
    def setUp(self):
        super().setUp()
        self._orig = (auth_service.SessionLocal, main.SessionLocal, database.SessionLocal, auth_service.AUTH_PIN_HASH)
        auth_service.SessionLocal = main.SessionLocal = database.SessionLocal = self.Session
        auth_service.AUTH_PIN_HASH = ""
        mr.invalidate_cache()
        self._db_patch = patch.object(mr, "SessionLocal", self.Session)
        self._db_patch.start()
        self.client = TestClient(main.app)

    def tearDown(self):
        self._db_patch.stop()
        mr.invalidate_cache()
        (auth_service.SessionLocal, main.SessionLocal, database.SessionLocal, auth_service.AUTH_PIN_HASH) = self._orig
        super().tearDown()

    def test_connect_check_disconnect_flow_without_leaking_token(self):
        bodies = []
        st = self.client.get("/calendar").json()["google_write"]
        self.assertEqual((st["configured"], st["connected"]), (True, False))
        url = self.client.post("/calendar/google/authorize").json()["url"]
        r = self.client.post("/calendar/google/connect", json={"response": self.redirect(url)})
        self.assertEqual(r.status_code, 200)
        bodies.append(r.text)
        self.assertTrue(r.json()["calendar_ready"])
        for path in ("/calendar", "/calendar/google/check"):
            resp = self.client.get(path) if path == "/calendar" else self.client.post(path)
            self.assertEqual(resp.status_code, 200)
            bodies.append(resp.text)
        self.google.revoked = True
        r = self.client.post("/calendar/google/check")
        self.assertEqual((r.status_code, r.json()["detail"]["category"]), (503, "invalid_grant"))
        bodies.append(r.text)
        st = self.client.get("/calendar").json()["google_write"]
        self.assertEqual((st["connected"], st["error"]), (False, "invalid_grant"))
        s = self.Session()
        self.assertEqual(s.query(ActivityLog).filter_by(action_type="google_disconnected").count(), 1,
                         "odpojení po invalid_grant se uloží i přes chybovou odpověď")
        self.assertEqual(self.client.post("/calendar/google/disconnect").status_code, 200)
        bad = self.client.post("/calendar/google/connect", json={"response": "http://x/?state=nope&code=1"})
        self.assertEqual(bad.status_code, 409)
        self.assertIn("vypršela", bad.json()["detail"]["message"])
        for b in bodies:
            self.assert_no_secret(b, "API odpověď")
            self.assertNotIn("group.calendar.google.com", b, "ID kalendáře se ven neposílá")


if __name__ == "__main__":
    unittest.main()
