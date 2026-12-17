"""MRK-171: pravidlo „hraní před zkouškou“ (Proactive Engine) – čas ve hrách z PC + blížící se zkouška, parametry,
vypnutá Škola / Počítač, push. Bez sítě a bez AI."""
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

from sqlalchemy import create_engine  # noqa: E402
from sqlalchemy.orm import sessionmaker  # noqa: E402
from sqlalchemy.pool import StaticPool  # noqa: E402

import delivery_service  # noqa: E402
import exam_watch_bridge  # noqa: E402
import module_registry  # noqa: E402
import proactive_engine as engine  # noqa: E402
from database import Base  # noqa: E402
from models import Exam, Notification, Subject  # noqa: E402
from module_registry import ModuleAccess  # noqa: E402
from modules.computer.models import Device, DeviceAppSession  # noqa: E402
from modules.computer.watch import GAMING_BEFORE_EXAM_RULE, gaming_alerts  # noqa: E402

NOW = datetime(2026, 12, 14, 19, 0)  # pondělí 20:00 Praha
TODAY = date(2026, 12, 14)
RULE = GAMING_BEFORE_EXAM_RULE.id


class GamingBeforeExamTestCase(unittest.TestCase):
    def setUp(self):
        self.engine = create_engine("sqlite+pysqlite:///:memory:", connect_args={"check_same_thread": False},
                                    poolclass=StaticPool)
        Base.metadata.create_all(bind=self.engine)
        self.db = sessionmaker(bind=self.engine, autocommit=False, autoflush=False)()
        self.access = ModuleAccess({})
        self._patch = patch.object(module_registry, "current_access", lambda: self.access)
        self._patch.start()
        self.subject = Subject(name="Fyzika", code="FY", active=True)
        self.device = Device(name="PC", token_hash="h" * 64)
        self.db.add_all([self.subject, self.device])
        self.db.commit()

    def tearDown(self):
        self._patch.stop()
        self.db.close()
        self.engine.dispose()

    def exam(self, days, status="upcoming", title="Zkouška"):
        e = Exam(title=title, exam_date=TODAY + timedelta(days=days), status=status, subject_id=self.subject.id)
        self.db.add(e)
        self.db.commit()
        return e

    def play(self, minutes, app="World of Tanks", start=datetime(2026, 12, 14, 15, 0)):
        end = start + timedelta(minutes=minutes)
        self.db.add(DeviceAppSession(device_id=self.device.id, app_id=app.lower()[:40], app_name=app,
                                     started_at=start, last_seen_at=end, ended_at=end))
        self.db.commit()

    def run_rules(self, now=NOW, today=TODAY, access=None):
        stats = engine.run(self.db, today=today, now=now, force=True, access=access or self.access)
        self.db.commit()
        return stats

    def alerts(self):
        return self.db.query(Notification).filter_by(rule_id=RULE, resolved=False).all()

    def test_alert_when_playing_over_limit_before_exam(self):
        e = self.exam(3, title="Mechanika")
        self.play(100)
        self.play(35, app="WoW", start=datetime(2026, 12, 14, 17, 0))
        self.run_rules()
        [n] = self.alerts()
        self.assertEqual(n.title, "Dnes už 2 h 15 min her a zkouška za 3 dny")
        self.assertIn("World of Tanks 1 h 40 min, WoW 35 min", n.message)
        self.assertIn("limit je 2 h", n.message)
        self.assertIn("Fyzika: Mechanika – 17. 12. 2026", n.message)
        self.assertEqual((n.severity, n.notification_type, n.source_type, n.source_id, n.action_url),
                         ("important", "gaming_before_exam", "exam", e.id, f"/school?exam={e.id}"))
        self.assertEqual(n.expires_at, datetime(2026, 12, 14, 23, 0), "o pražské půlnoci propadne")
        self.assertEqual(n.dedupe_key, "gaming_before_exam:2026-12-14")
        self.run_rules(now=NOW + timedelta(hours=1))
        self.assertEqual(len(self.alerts()), 1, "jedno upozornění na den")

    def test_no_alert_under_limit_or_without_close_exam(self):
        self.exam(3)
        self.play(110)
        self.run_rules()
        self.assertEqual(self.alerts(), [], "pod limitem 2 h")
        self.db.query(Exam).delete()
        self.exam(6)
        self.play(60, start=datetime(2026, 12, 14, 17, 0))
        self.run_rules()
        self.assertEqual(self.alerts(), [], "zkouška dál než 5 dní")
        self.exam(0, status="passed")
        self.run_rules()
        self.assertEqual(self.alerts(), [], "uzavřená zkouška se nepočítá")

    def test_launchers_and_chat_are_not_games(self):
        """Review #160: samotný Discord / Steam / Game Center herní upozornění nevyvolá, jejich čas se nepočítá."""
        self.exam(1)
        self.play(130, app="Discord")
        self.play(300, app="Steam", start=datetime(2026, 12, 14, 8, 0))
        self.play(200, app="WGC", start=datetime(2026, 12, 14, 9, 0))
        self.run_rules()
        self.assertEqual(self.alerts(), [])
        self.play(100, start=datetime(2026, 12, 14, 17, 0))  # World of Tanks 1 h 40 min < 2 h
        self.run_rules()
        self.assertEqual(self.alerts(), [])
        self.play(30, start=datetime(2026, 12, 14, 18, 0))
        self.run_rules()
        [n] = self.alerts()
        self.assertTrue(n.title.startswith("Dnes už 2 h 10 min her"), n.title)
        self.assertNotIn("Discord", n.message)

    def test_yesterdays_play_does_not_count(self):
        self.exam(1)
        self.play(300, start=datetime(2026, 12, 13, 12, 0))
        self.run_rules()
        self.assertEqual(self.alerts(), [])

    def test_params_change_window_and_threshold(self):
        self.exam(8)
        self.play(70)
        self.run_rules()
        self.assertEqual(self.alerts(), [])
        engine.update_rule(self.db, RULE, params={"days_before": 10, "hours_threshold": 1.0}, now=NOW)
        self.db.commit()
        self.run_rules()
        [n] = self.alerts()
        self.assertIn("za 8 dní", n.title)
        self.assertIn("limit je 1 h", n.message)
        engine.update_rule(self.db, RULE, params={"hours_threshold": 1.5}, now=NOW)
        self.db.commit()
        self.run_rules()
        self.assertEqual(self.alerts(), [], "nad novým limitem 1,5 h už ne → vyřeší se")

    def test_out_of_range_params_are_clamped(self):
        self.exam(0)
        self.play(20)

        class Low:
            db, today, now = self.db, TODAY, NOW
            params = {"days_before": 999, "hours_threshold": 0}
        self.assertEqual(gaming_alerts(Low), [], "limit se zvedne na minimum 0,5 h")
        self.play(20, start=datetime(2026, 12, 14, 17, 0))

        class Ctx:
            db, today, now = self.db, TODAY, NOW
            params = {"days_before": 999, "hours_threshold": 0}
        [a] = gaming_alerts(Ctx)
        self.assertIn("limit je 0,5 h", a.message)
        self.assertIn("zkouška je dnes", a.title)

    def test_school_or_computer_disabled(self):
        self.exam(1)
        self.play(180)
        self.access = ModuleAccess({"school": False})
        self.run_rules()
        self.assertEqual(self.alerts(), [], "bez Školy nejsou zkoušky")
        self.access = ModuleAccess({})
        self.run_rules()
        self.assertEqual(len(self.alerts()), 1)
        self.run_rules(access=ModuleAccess({"computer": False}))
        [n] = self.db.query(Notification).filter_by(rule_id=RULE).all()
        self.assertEqual((n.resolved, n.resolution), (True, "module_disabled"))

    def test_rule_can_be_disabled_and_pushes_by_default(self):
        self.exam(2)
        self.play(150)
        self.run_rules()
        self.assertIn(RULE, engine.pushable_rule_ids(self.db, self.access))
        self.assertIn(RULE, delivery_service.watch_push_rules(self.db))
        engine.update_rule(self.db, RULE, push=False, now=NOW)
        self.db.commit()
        self.assertNotIn(RULE, engine.pushable_rule_ids(self.db, self.access))
        engine.update_rule(self.db, RULE, enabled=False, now=NOW)
        self.db.commit()
        self.run_rules()
        self.assertEqual(self.alerts(), [])

    def test_bridge_returns_open_exams_nearest_first(self):
        far = self.exam(4, title="B")
        near = self.exam(1, title="A")
        self.exam(2, status="passed")
        self.exam(-1)
        got = exam_watch_bridge.upcoming_exams(self.db, TODAY, 5, access=self.access)
        self.assertEqual([x.id for x in got], [near.id, far.id])
        self.assertEqual(got[0].subject, "Fyzika")
        self.assertEqual(exam_watch_bridge.upcoming_exams(self.db, TODAY, 5, access=ModuleAccess({"school": False})), [])


if __name__ == "__main__":
    unittest.main()
