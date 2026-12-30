"""MRK-241: export osobních dat po modulech (CSV v ZIPu / JSON) – verze schématu, ověřitelné počty, časové zóny a
kódování, allowlist sloupců (žádná tajemství), CSV formula injection, limity velikosti a času, Finance jen
samostatně po znovuzadání PINu, audit. Žádný Groq ani síť."""
import csv
import hashlib
import io
import json
import os
import sys
import unittest
import zipfile
from datetime import date, datetime, timezone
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
import export_service as ex  # noqa: E402
import main  # noqa: E402
import module_registry as mr  # noqa: E402
from database import Base  # noqa: E402
from models import ActivityLog, Assignment, FinanceTransaction, Goal, Reminder, Subject, WorkSession  # noqa: E402
from module_contracts import ExportDataset, ExportRequest  # noqa: E402
from module_registry import ModuleAccess  # noqa: E402
from modules.calendar.models import CalendarEvent, CalendarSource  # noqa: E402
from modules.habits.models import Habit, HabitEntry  # noqa: E402

MODULE_ENV = [m.env_name for m in mr.MODULES]
SENSITIVE = {"token", "pin", "secret", "password", "hash", "endpoint", "p256dh", "auth", "key", "fingerprint",
             "search", "extra", "config", "url", "uid", "external"}


def _session():
    engine = create_engine("sqlite+pysqlite:///:memory:", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    Base.metadata.create_all(bind=engine)
    return engine, sessionmaker(bind=engine, autocommit=False, autoflush=False)


def _all_datasets():
    return [(owner, ds) for owner, ds in mr.all_contributions("exports")]


class FormatTestCase(unittest.TestCase):
    def test_values_utc_and_prague_days(self):
        self.assertEqual(ex.format_value(datetime(2027, 3, 1, 23, 30, 5, 123)), "2027-03-01T23:30:05Z")
        aware = datetime(2027, 7, 1, 12, 0, tzinfo=timezone.utc).astimezone(__import__("zoneinfo").ZoneInfo("Europe/Prague"))
        self.assertEqual(ex.format_value(aware), "2027-07-01T12:00:00Z", "aware čas se převede na UTC")
        self.assertEqual(ex.format_value(date(2027, 3, 1)), "2027-03-01")
        self.assertIsNone(ex.format_value(None))

    def test_csv_formula_injection_neutralized(self):
        for bad in ("=HYPERLINK(\"http://x\")", "+1+1", "-2+3", "@SUM(A1)", "\t=1", "\r=1"):
            with self.subTest(bad=bad):
                self.assertTrue(ex.csv_cell(bad).startswith("'"), bad)
        self.assertEqual(ex.csv_cell(-18990), "-18990", "záporné číslo je hodnota, ne vzorec")
        self.assertEqual(ex.csv_cell(1.5), "1.5")
        self.assertEqual(ex.csv_cell(True), "true")
        self.assertEqual(ex.csv_cell("Úkol – ř"), "Úkol – ř")
        self.assertEqual(ex.csv_cell(None), "")

    def test_period_validation(self):
        self.assertEqual(ex.parse_period(None, None), (None, None))
        with self.assertRaises(ex.ExportError):
            ex.parse_period("2027-02-01", "2027-01-01")
        with self.assertRaises(ex.ExportError):
            ex.parse_period("01.02.2027", None)
        with self.assertRaises(ex.ExportError) as ctx:
            ex.parse_period("2000-01-01", "2027-01-01")
        self.assertEqual(ctx.exception.code, "period_too_long")

    def test_period_bounds_are_prague_days(self):
        req = ex.make_request(None, date(2027, 7, 1), date(2027, 7, 1))
        self.assertEqual((req.start_utc, req.end_utc), (datetime(2027, 6, 30, 22, 0), datetime(2027, 7, 1, 22, 0)))

    def test_only_allowlisted_columns_leave(self):
        ds = ExportDataset("x", "X", ("id", "title"), lambda req: [{"id": 1, "title": "a", "token": "SECRET"}])
        data = ex.collect([ds], ExportRequest(db=None))
        self.assertEqual(data[0][1], [[1, "a"]])
        self.assertNotIn(b"SECRET", ex.render_json(ex.header("m", "M", ExportRequest(db=None), datetime(2027, 1, 1)), data))

    def test_row_limit_and_timeout_fail_instead_of_truncating(self):
        ds = ExportDataset("x", "X", ("id",), lambda req: ({"id": i} for i in range(20)))
        with self.assertRaises(ex.ExportError) as ctx:
            ex.collect([ds], ExportRequest(db=None), max_rows=10)
        self.assertEqual((ctx.exception.code, ctx.exception.status), ("too_large", 413))
        ticks = iter(range(0, 1000, 100))
        with self.assertRaises(ex.ExportError) as ctx:
            ex.collect([ds, ds], ExportRequest(db=None), max_seconds=50, clock=lambda: next(ticks))
        self.assertEqual((ctx.exception.code, ctx.exception.status), ("timeout", 503))


class DatasetContractTestCase(unittest.TestCase):
    def test_no_sensitive_columns_in_any_dataset(self):
        found = _all_datasets()
        self.assertGreaterEqual(len(found), 15)
        for owner, ds in found:
            for col in ds.columns:
                with self.subTest(owner=owner, ds=ds.key, col=col):
                    self.assertFalse(SENSITIVE & set(col.lower().split("_")), col)
            self.assertEqual(len(set(ds.columns)), len(ds.columns))

    def test_finance_only_in_finance(self):
        for owner, ds in _all_datasets():
            with self.subTest(owner=owner, ds=ds.key):
                self.assertEqual(ds.finance, owner == "finance")

    def test_unique_keys_per_module(self):
        seen = set()
        for owner, ds in _all_datasets():
            self.assertNotIn((owner, ds.key), seen)
            seen.add((owner, ds.key))

    def test_disabled_module_not_exportable(self):
        access = ModuleAccess(flags={"habits": False})
        self.assertNotIn("habits", ex.catalog(access))
        self.assertIn("school", ex.catalog(access))


class ExportApiTestCase(unittest.TestCase):
    PIN = "4821"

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
        self._seed()

    def tearDown(self):
        self._db_patch.stop()
        self._env.stop()
        mr.invalidate_cache()
        (auth_service.SessionLocal, main.SessionLocal, database.SessionLocal, auth_service.AUTH_PIN_HASH,
         auth_service._failed_attempts) = self._orig
        self.engine.dispose()

    def _seed(self):
        db = self.Session()
        subj = Subject(name="Matematika")
        db.add(subj)
        db.flush()
        db.add_all([
            Assignment(title="=HYPERLINK(\"http://evil\")", subject_id=subj.id, due_date=date(2027, 3, 1),
                       description="Příliš žluťoučký kůň"),
            Assignment(title="Esej", subject_id=subj.id, due_date=date(2027, 5, 1)),
            Assignment(title="Bez termínu", subject_id=subj.id),
            Reminder(title="Lék", due_at=datetime(2027, 6, 30, 22, 30), created_at=datetime(2027, 6, 1),
                     updated_at=datetime(2027, 6, 1)),  # 1. 7. 0:30 v Praze
            WorkSession(date=date(2027, 3, 2), hours=4, project="Sklad", hourly_rate=200),
            Goal(area="school", title="Zápočty", created_at=datetime(2027, 1, 5)),
            Goal(area="finance", title="Rezerva", source="finance_balance", created_at=datetime(2027, 1, 5)),
            FinanceTransaction(amount=189.9, category="Jídlo", transaction_type="expense", description="=1+1 oběd",
                               created_at=datetime(2027, 3, 1, 10, 0)),
        ])
        habit = Habit(name="Voda", kind="check")
        db.add(habit)
        src = CalendarSource(kind="ics", name="Moodle", config_key="moodle")
        db.add(src)
        db.flush()
        db.add(HabitEntry(habit_id=habit.id, date=date(2027, 3, 1), state="done"))
        db.add(CalendarEvent(source_id=src.id, external_uid="uid-1", title="Přednáška", timezone="Europe/Prague",
                             starts_at=datetime(2027, 3, 1, 8, 0, tzinfo=timezone.utc),
                             ends_at=datetime(2027, 3, 1, 9, 30, tzinfo=timezone.utc)))
        db.commit()
        db.close()

    def test_catalog_lists_modules_finance_separately(self):
        r = self.client.get("/exports")
        self.assertEqual(r.status_code, 200)
        body = r.json()
        ids = [m["id"] for m in body["modules"]]
        self.assertIn("school", ids)
        self.assertIn("core", ids)
        self.assertNotIn("finance", ids)
        self.assertEqual(body["finance"]["id"], "finance")
        self.assertEqual(body["schema_version"], ex.SCHEMA_VERSION)

    def test_json_export_counts_timezones_period(self):
        r = self.client.post("/exports/school", json={"format": "json", "date_from": "2027-03-01", "date_to": "2027-03-31"})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertIn("attachment;", r.headers["content-disposition"])
        self.assertTrue(r.headers["content-type"].startswith("application/json"))
        doc = json.loads(r.content.decode("utf-8"))
        self.assertEqual((doc["schema"], doc["schema_version"], doc["module"]), (ex.SCHEMA, 1, "school"))
        self.assertEqual(doc["period"], {"from": "2027-03-01", "to": "2027-03-31", "timezone": "Europe/Prague"})
        by_key = {d["key"]: d for d in doc["datasets"]}
        self.assertEqual(by_key["assignments"]["count"], 1, "jen úkol s termínem v období")
        self.assertEqual(len(by_key["assignments"]["rows"]), by_key["assignments"]["count"])
        self.assertEqual(by_key["assignments"]["rows"][0]["subject"], "Matematika")
        self.assertEqual(by_key["assignments"]["rows"][0]["description"], "Příliš žluťoučký kůň")
        self.assertEqual(by_key["subjects"]["count"], 1)
        self.assertEqual(r.headers["x-export-rows"], str(sum(d["count"] for d in doc["datasets"])))

    def test_reminder_prague_day_boundary(self):
        doc = self.client.post("/exports/core", json={"format": "json", "date_from": "2027-07-01",
                                                      "date_to": "2027-07-01"}).json()
        rem = next(d for d in doc["datasets"] if d["key"] == "reminders")
        self.assertEqual(rem["count"], 1, "30. 6. 22:30 UTC je 1. 7. v Praze")
        self.assertEqual(rem["rows"][0]["due_at"], "2027-06-30T22:30:00Z")
        doc = self.client.post("/exports/core", json={"format": "json", "date_to": "2027-06-30"}).json()
        self.assertEqual(next(d for d in doc["datasets"] if d["key"] == "reminders")["count"], 0)

    def test_csv_zip_manifest_encoding_and_injection(self):
        r = self.client.post("/exports/school", json={"format": "csv"})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(r.headers["content-type"], "application/zip")
        zf = zipfile.ZipFile(io.BytesIO(r.content))
        manifest = json.loads(zf.read("manifest.json").decode("utf-8"))
        self.assertEqual(manifest["schema_version"], 1)
        self.assertEqual(manifest["encoding"], "UTF-8")
        for f in manifest["files"]:
            blob = zf.read(f["file"])
            self.assertEqual(hashlib.sha256(blob).hexdigest(), f["sha256"])
            self.assertTrue(blob.startswith(b"\xef\xbb\xbf"), "UTF-8 BOM")
            rows = list(csv.reader(io.StringIO(blob.decode("utf-8-sig"))))
            self.assertEqual(rows[0], f["columns"])
            self.assertEqual(len(rows) - 1, f["count"], f["file"])
        assignments = list(csv.DictReader(io.StringIO(zf.read("assignments.csv").decode("utf-8-sig"))))
        self.assertEqual(len(assignments), 3)
        evil = next(a for a in assignments if "HYPERLINK" in a["title"])
        self.assertTrue(evil["title"].startswith("'="), "vzorec neutralizovaný")
        self.assertEqual(next(a for a in assignments if a["title"] == "Esej")["due_date"], "2027-05-01")

    def test_calendar_and_habits_export(self):
        doc = self.client.post("/exports/calendar", json={"format": "json", "date_from": "2027-03-01",
                                                          "date_to": "2027-03-01"}).json()
        ev = doc["datasets"][0]
        self.assertEqual((ev["count"], ev["rows"][0]["starts_at"], ev["rows"][0]["source"]),
                         (1, "2027-03-01T08:00:00Z", "Moodle"))
        doc = self.client.post("/exports/habits", json={"format": "json"}).json()
        self.assertEqual({d["key"]: d["count"] for d in doc["datasets"]}, {"habits": 1, "habit_entries": 1})

    def test_finance_never_in_general_export(self):
        r = self.client.post("/exports/finance", json={"format": "json"})
        self.assertEqual((r.status_code, r.json()["error"]), (403, "finance_separate"))
        for mid in ("core", "school", "work", "goals"):
            body = self.client.post(f"/exports/{mid}", json={"format": "json"}).content.decode("utf-8")
            with self.subTest(mid=mid):
                self.assertNotIn("oběd", body)
                self.assertNotIn("Rezerva", body, "cíl počítaný z Finance je jen ve Finance exportu")
        goals = json.loads(self.client.post("/exports/goals", json={"format": "json"}).content)
        self.assertEqual([r["title"] for r in goals["datasets"][0]["rows"]], ["Zápočty"])

    def _login(self):
        auth_service.AUTH_PIN_HASH = bcrypt.hashpw(self.PIN.encode(), bcrypt.gensalt(rounds=4)).decode()
        self.assertEqual(self.client.post("/exports/finance/authorized", json={"pin": self.PIN}).status_code, 401,
                         "bez přihlášení nic (globální auth)")
        self.assertTrue(self.client.post("/auth/login", json={"pin": self.PIN}).json()["session_set"])

    def test_finance_export_requires_pin(self):
        self._login()
        r = self.client.post("/exports/finance/authorized", json={"format": "json", "pin": "0000"})
        self.assertEqual((r.status_code, r.json()["error"]), (403, "invalid_pin"))
        r = self.client.post("/exports/finance/authorized", json={"format": "json"})
        self.assertEqual(r.status_code, 403, "bez PINu nic")
        r = self.client.post("/exports/finance/authorized", json={"format": "csv", "pin": self.PIN})
        self.assertEqual(r.status_code, 200, r.text)
        zf = zipfile.ZipFile(io.BytesIO(r.content))
        txns = list(csv.DictReader(io.StringIO(zf.read("transactions.csv").decode("utf-8-sig"))))
        self.assertEqual(len(txns), 1)
        self.assertEqual(txns[0]["amount_minor"], "-18990")
        self.assertEqual(txns[0]["description"], "'=1+1 oběd")
        self.assertEqual(txns[0]["account"], "Ruční / hotovost")
        self.assertNotIn("fingerprint", txns[0])
        goals = list(csv.DictReader(io.StringIO(zf.read("finance_goals.csv").decode("utf-8-sig"))))
        self.assertEqual([g["title"] for g in goals], ["Rezerva"])
        log = self.Session().query(ActivityLog).filter_by(action_type="export").one()
        self.assertEqual(log.area, "finance")
        self.assertNotIn("oběd", (log.summary or "") + (log.delta_json or ""))

    def test_finance_pin_attempts_share_login_lockout(self):
        self._login()
        for _ in range(auth_service.LOCKOUT_5_AFTER_N_ATTEMPTS):
            self.client.post("/exports/finance/authorized", json={"format": "json", "pin": "0000"})
        r = self.client.post("/exports/finance/authorized", json={"format": "json", "pin": self.PIN})
        self.assertEqual((r.status_code, r.json()["error"]), (429, "locked"), "ani správný PIN po zámku")

    def test_audit_row_per_export_without_content(self):
        self.client.post("/exports/school", json={"format": "json"})
        self.client.post("/exports/school", json={"format": "csv"})
        logs = self.Session().query(ActivityLog).filter_by(action_type="export").all()
        self.assertEqual(len(logs), 2)
        delta = json.loads(logs[0].delta_json)
        self.assertEqual(delta["counts"]["assignments"], 3)
        self.assertNotIn("Esej", logs[0].summary + logs[0].delta_json)

    def test_cors_exposes_filename_and_row_count(self):
        origin = main.allowed_origins[0]
        r = self.client.post("/exports/school", json={"format": "json"}, headers={"Origin": origin})
        exposed = r.headers.get("access-control-expose-headers", "").lower()
        self.assertIn("content-disposition", exposed)
        self.assertIn("x-export-rows", exposed)

    def test_errors(self):
        r = self.client.post("/exports/school", json={"format": "xml"})
        self.assertEqual((r.status_code, r.json()["error"]), (400, "invalid_format"))
        r = self.client.post("/exports/nope", json={"format": "json"})
        self.assertEqual((r.status_code, r.json()["error"]), (404, "not_exportable"))
        r = self.client.post("/exports/school", json={"format": "json", "date_from": "2027-05-01", "date_to": "2027-01-01"})
        self.assertEqual((r.status_code, r.json()["error"]), (400, "invalid_period"))
        with patch.object(ex, "MAX_ROWS", 2):
            r = self.client.post("/exports/school", json={"format": "json"})
        self.assertEqual((r.status_code, r.json()["error"]), (413, "too_large"))
        self.assertEqual(self.Session().query(ActivityLog).filter_by(action_type="export").count(), 0,
                         "neúspěšný export se neauditují jako hotový")


if __name__ == "__main__":
    unittest.main()
