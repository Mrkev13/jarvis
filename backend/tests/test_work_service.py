"""MRK-225: REST (`POST /work/session`) a potvrzená akce AI (`tools.add_work_session`) zapisují stejně."""
import json
import os
import sys
import unittest
from datetime import date
from unittest.mock import patch

os.environ.setdefault("DATABASE_URL", "sqlite+pysqlite:///:memory:")
BACKEND_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
if BACKEND_DIR not in sys.path:
    sys.path.insert(0, BACKEND_DIR)

from sqlalchemy import create_engine  # noqa: E402
from sqlalchemy.orm import sessionmaker  # noqa: E402
from sqlalchemy.pool import StaticPool  # noqa: E402

import main  # noqa: E402
import tools  # noqa: E402
import work_service  # noqa: E402
from database import Base  # noqa: E402
from models import ActivityLog, Goal, WorkSession  # noqa: E402

FIELDS = ("date", "hours", "project", "hourly_rate", "description", "sync_to_finance", "finance_transaction_id")


class WorkWritePathsTestCase(unittest.TestCase):
    def setUp(self):
        self.engine = create_engine("sqlite+pysqlite:///:memory:", connect_args={"check_same_thread": False},
                                    poolclass=StaticPool)
        Base.metadata.create_all(self.engine)
        self.Session = sessionmaker(bind=self.engine)
        self._patches = [patch.object(main, "SessionLocal", self.Session), patch.object(tools, "SessionLocal", self.Session)]
        for p in self._patches:
            p.start()

    def tearDown(self):
        for p in self._patches:
            p.stop()
        self.engine.dispose()

    def _rows(self):
        db = self.Session()
        try:
            sessions = [{f: getattr(w, f) for f in FIELDS} for w in db.query(WorkSession).order_by(WorkSession.id)]
            logs = [(a.area, a.action_type, a.summary, a.user_context,
                     {k: v for k, v in json.loads(a.delta_json or "{}").items()})
                    for a in db.query(ActivityLog).order_by(ActivityLog.id)]
            return sessions, logs
        finally:
            db.close()

    def test_rest_and_ai_write_the_same_session_and_audit(self):
        rest = main.add_work_session(main.WorkSessionRequest(
            date=date(2026, 10, 3), hours=6.5, project="XYZ", description="Workshop", hourly_rate=375,
            sync_to_finance=True))
        ai = tools.add_work_session("2026-10-03", 6.5, "XYZ", 375, description="Workshop", sync_to_finance=True,
                                    user_context="ai_confirm")
        self.assertEqual((rest["earnings"], ai["earnings"]), (2437.5, 2437.5))
        sessions, logs = self._rows()
        self.assertEqual(sessions[0], sessions[1])
        self.assertFalse(sessions[0]["sync_to_finance"], "MRK-60: práce do Finance nezapisuje")
        self.assertEqual([log[:3] for log in logs], [("work", "create", "Práce 6,5\u00a0h – XYZ (Workshop)")] * 2)
        self.assertEqual([log[3] for log in logs], ["manual", "ai_confirm"])
        self.assertEqual(logs[0][4], logs[1][4])

    def test_both_paths_refresh_automatic_work_goal(self):
        db = self.Session()
        db.add(Goal(area="work", title="Hodiny", tracking_type="automatic", source="work_month_hours",
                    target_value=10, status="active"))
        db.commit()
        db.close()
        with patch.object(work_service, "refresh_automatic_goals", wraps=work_service.refresh_automatic_goals) as spy:
            main.add_work_session(main.WorkSessionRequest(date=date(2026, 10, 3), hours=2, project="A", hourly_rate=0))
            tools.add_work_session("2026-10-04", 3, "B", 0, user_context="ai_confirm")
        self.assertEqual([c.args[1] for c in spy.call_args_list], ["manual", "ai_confirm"])


if __name__ == "__main__":
    unittest.main()
