"""MRK-269: odhad měsíčního výdělku – skutečnost vs. orientační odhad, nula hodin, neúplný měsíc, změna sazby,
přechod půlnoci a práce přes hranici měsíce. Odhad nic nezapisuje a do AI nejde. Bez sítě, pevné datum."""
import os
import sys
import unittest
from datetime import date, datetime, timedelta, timezone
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
import work_forecast as wf  # noqa: E402
import work_timer as wt  # noqa: E402
from database import Base  # noqa: E402
from models import ActivityLog, WorkSession  # noqa: E402
from work_forecast import Shift, forecast  # noqa: E402

TODAY = date(2026, 11, 10)  # listopad: 30 dní, uplynulo 10


class ForecastTests(unittest.TestCase):
    def test_zero_hours_has_no_projection(self):
        r = forecast([], TODAY)
        self.assertEqual((r["actual"]["hours"], r["actual"]["earnings"]), (0, 0))
        self.assertIsNone(r["projection"])
        self.assertIsNone(r["estimate_total"])
        self.assertFalse(r["is_estimate"])
        r = forecast([Shift(date(2026, 11, 3), 0, 200)], TODAY)  # nulová směna se nepočítá jako odpracovaný den
        self.assertIsNone(r["projection"])

    def test_incomplete_month_average_projection(self):
        shifts = [Shift(date(2026, 11, d), 4, 200) for d in (2, 4, 6, 8, 10)]  # 5 z 10 dní, 4 h
        r = forecast(shifts, TODAY)
        self.assertEqual((r["actual"]["hours"], r["actual"]["earnings"]), (20, 4000))
        p = r["projection"]
        self.assertEqual((p["worked_days"], p["elapsed_days"], p["remaining_days"]), (5, 10, 20))
        self.assertEqual((p["hours"], p["rate"], p["earnings"]), (40, 200, 8000))  # 0.5 × 20 dní × 4 h
        self.assertEqual(r["estimate_total"], {"hours": 60, "earnings": 12000, "basis": "average"})
        self.assertEqual(r["status"], "current")

    def test_rate_change_actual_per_shift_projection_with_latest_rate(self):
        shifts = [Shift(date(2026, 11, 2), 5, 180), Shift(date(2026, 11, 9), 5, 220)]
        r = forecast(shifts, TODAY)
        self.assertEqual(r["actual"]["earnings"], 5 * 180 + 5 * 220, "skutečnost po směnách, ne průměrná sazba")
        self.assertEqual(r["actual"]["rates"], [180, 220])
        self.assertEqual(r["last_rate"], 220)
        self.assertEqual(r["projection"]["rate"], 220, "nová sazba platí dopředu")

    def test_explicit_scenario_overrides_average(self):
        shifts = [Shift(date(2026, 11, 2), 8, 200)]
        r = forecast(shifts, TODAY, scenario_hours=30)
        self.assertEqual(r["scenario"], {"basis": "scenario", "hours": 30, "rate": 200, "earnings": 6000})
        self.assertEqual(r["estimate_total"]["basis"], "scenario")
        self.assertEqual(r["estimate_total"]["earnings"], 1600 + 6000)
        r = forecast(shifts, TODAY, scenario_hours=10, scenario_rate=250)
        self.assertEqual(r["scenario"]["earnings"], 2500)
        self.assertIsNotNone(r["projection"], "průměrný odhad zůstává k porovnání")

    def test_shifts_already_entered_ahead_are_separate_and_not_double_counted(self):
        shifts = [Shift(date(2026, 11, 5), 4, 200), Shift(date(2026, 11, 20), 6, 200)]
        r = forecast(shifts, TODAY)
        self.assertEqual(r["actual"]["hours"], 4)
        self.assertEqual(r["scheduled_ahead"], {"hours": 6, "earnings": 1200, "shifts": 1})
        self.assertEqual(r["projection"]["free_days"], 19)
        self.assertEqual(r["estimate_total"]["hours"], round(4 + 6 + r["projection"]["hours"], 2))

    def test_scenario_includes_shifts_entered_ahead(self):
        """Codex P2: scénář „ještě N h do konce měsíce“ už zahrnuje zapsané budoucí směny – nepřičítat je znovu."""
        shifts = [Shift(date(2026, 11, 5), 8, 100), Shift(date(2026, 11, 20), 10, 100)]
        r = forecast(shifts, TODAY, scenario_hours=20)
        self.assertEqual(r["scheduled_ahead"]["hours"], 10)
        self.assertEqual(r["estimate_total"], {"hours": 28, "earnings": 2800, "basis": "scenario"})
        r = forecast(shifts, TODAY)
        self.assertEqual(r["estimate_total"]["hours"], round(8 + 10 + r["projection"]["hours"], 2),
                         "bez scénáře se zapsané směny dál počítají jednou")

    def test_month_boundary_and_closed_or_future_month(self):
        shifts = [Shift(date(2026, 10, 31), 6, 200), Shift(date(2026, 11, 1), 3, 200)]
        r = forecast(shifts, TODAY)
        self.assertEqual(r["actual"]["hours"], 3, "říjnová směna do listopadu nepatří")
        oct_ = forecast(shifts, TODAY, year=2026, month=10, scenario_hours=10)
        self.assertEqual((oct_["status"], oct_["actual"]["hours"]), ("closed", 6))
        self.assertIsNone(oct_["projection"])
        self.assertIsNone(oct_["scenario"], "uzavřený měsíc už nic neodhaduje")
        dec = forecast(shifts, TODAY, year=2026, month=12)
        self.assertEqual((dec["status"], dec["actual"]["hours"]), ("future", 0))
        self.assertIsNone(dec["projection"])

    def test_last_day_of_month_has_no_projection(self):
        r = forecast([Shift(date(2026, 11, 30), 4, 200)], date(2026, 11, 30))
        self.assertEqual(r["projection"], None)
        self.assertEqual(r["actual"]["earnings"], 800)

    def test_midnight_shift_counts_on_start_day_even_across_month_boundary(self):
        """Časovač přes půlnoc 31. 10. 22:00 → 1. 11. 02:00 (Praha) = říjnová směna (datum startu)."""
        start = datetime(2026, 10, 31, 21, 0, tzinfo=timezone.utc)  # 22:00 Praha (CET)
        state = wt.TimerState(timer_id="t", started_at=start)
        day = wt.session_date(state)
        self.assertEqual(day, date(2026, 10, 31))
        shifts = [Shift(day, 4, 200)]
        self.assertEqual(forecast(shifts, TODAY)["actual"]["hours"], 0)
        self.assertEqual(forecast(shifts, TODAY, year=2026, month=10)["actual"]["hours"], 4)


class ApiTests(unittest.TestCase):
    def setUp(self):
        self.engine = create_engine("sqlite+pysqlite:///:memory:", connect_args={"check_same_thread": False},
                                    poolclass=StaticPool)
        Base.metadata.create_all(bind=self.engine)
        self.Session = sessionmaker(bind=self.engine, autocommit=False, autoflush=False)
        self._orig = (database.SessionLocal, auth_service.AUTH_PIN_HASH)
        database.SessionLocal = self.Session
        auth_service.AUTH_PIN_HASH = ""
        db = self.Session()
        db.add_all([WorkSession(date=date(2026, 11, 2), hours=4, hourly_rate=200, project="A"),
                    WorkSession(date=date(2026, 11, 6), hours=4, hourly_rate=250, project="A")])
        db.commit()
        db.close()
        self.client = TestClient(main.app)

    def tearDown(self):
        database.SessionLocal, auth_service.AUTH_PIN_HASH = self._orig
        self.engine.dispose()

    def get(self, url):
        with patch.object(wf, "today_local", return_value=TODAY):
            return self.client.get(url)

    def test_endpoint_is_read_only(self):
        r = self.get("/work/forecast")
        self.assertEqual(r.status_code, 200)
        body = r.json()
        self.assertEqual((body["actual"]["earnings"], body["last_rate"], body["month"]), (1800, 250, "2026-11"))
        self.assertTrue(body["is_estimate"])
        r = self.get("/work/forecast?scenario_hours=12&month=2026-11")
        self.assertEqual(r.json()["scenario"]["earnings"], 3000)
        db = self.Session()
        try:
            self.assertEqual(db.query(WorkSession).count(), 2, "odhad nevytváří směny")
            self.assertEqual(db.query(ActivityLog).count(), 0, "read-only, žádný audit")
        finally:
            db.close()

    def test_validation(self):
        self.assertEqual(self.get("/work/forecast?month=2026-13").status_code, 422)
        self.assertEqual(self.get("/work/forecast?month=abc").status_code, 422)
        self.assertEqual(self.get("/work/forecast?scenario_hours=-1").status_code, 422)
        self.assertEqual(self.get("/work/forecast?scenario_hours=10000").status_code, 422)

    def test_not_exposed_to_ai(self):
        """Odhad nejde do AI: žádný tool ani import v AI vrstvě (vymyšlené budoucí směny nikdy v kontextu)."""
        for name in ("tool_registry.py", "ai.py", "ai_context.py", "context_format.py", "tools.py"):
            path = os.path.join(BACKEND_DIR, name)
            if os.path.exists(path):
                with open(path, encoding="utf-8") as fh:
                    self.assertNotIn("work_forecast", fh.read(), name)


if __name__ == "__main__":
    unittest.main()
