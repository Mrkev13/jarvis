"""MRK-165: týdenní WoT report – neděle od 20:00 (Praha), jednou za týden, spočítaný obsah po účtech, nová M,
zdroje, prázdný týden nic nepošle, push přes delivery_service. Nikdy síť ani LLM."""
import os
import sys
from datetime import date, datetime, timedelta
from unittest.mock import patch

TESTS_DIR = os.path.dirname(__file__)
if TESTS_DIR not in sys.path:
    sys.path.insert(0, TESTS_DIR)

import delivery_service  # noqa: E402
import wot_accounts_service as accs  # noqa: E402
import wot_integrations  # noqa: E402
import wot_mastery_service as svc  # noqa: E402
import wot_stats_service as stats  # noqa: E402
import wot_wargaming as wg  # noqa: E402
import wot_weekly_report as report  # noqa: E402
from models import Notification, WotMilestone  # noqa: E402
from test_wot_mastery_api import MasteryBase  # noqa: E402

MON = datetime(2026, 9, 7, 8, 0)            # pondělí 10:00 Praha (výchozí stav)
SUN_EVENING = datetime(2026, 9, 13, 18, 30)  # neděle 20:30 Praha
SUN_AFTERNOON = datetime(2026, 9, 13, 16, 0)  # neděle 18:00 Praha


class WeeklyReportTestCase(MasteryBase):
    def setUp(self):
        super().setUp()
        self.clock[0] = MON
        self.sync()

    def play(self, when, battles1=10, battles2=0):
        """Odehrané bitvy: hlavní účet Progetto (tank 1), další účet IS-3 (tank 3)."""
        self.api.battles[1] += battles1
        self.api.battles2[3] += battles2
        self.clock[0] = when
        self.q(lambda db: (svc.sync_all(db, wg.client(), now=when, force=True), db.commit()))

    def run_step(self, when):
        def go(db):
            out = report.weekly_report(db, when)
            db.commit()
            return out
        return self.q(go)

    def notes(self):
        return self.q(lambda db: [(n.title, n.message, n.dedupe_key, n.action_url)
                                  for n in db.query(Notification).filter_by(notification_type=report.NOTIFICATION_TYPE)])

    def test_sunday_evening_once_per_week(self):
        self.play(MON + timedelta(days=2))
        self.assertEqual(self.run_step(SUN_AFTERNOON), 0)  # před 20:00 nic
        self.assertEqual(self.run_step(SUN_EVENING), 1)
        self.assertEqual(self.run_step(SUN_EVENING + timedelta(hours=1)), 0)  # podruhé ten týden ne
        (title, msg, key, url), = self.notes()
        self.assertEqual(title, "Týden ve WoT: 10 bitev")
        self.assertTrue(msg.startswith("Týden: 10 bitev"), msg)
        self.assertIn("nejlepší Progetto 46", msg)
        self.assertEqual(key, "wot_weekly:2026-09-07")
        self.assertEqual(url, "/wot/stats?period=week")
        self.assertIn(report.NOTIFICATION_TYPE, delivery_service.deliverable_types())

    def test_empty_week_sends_nothing(self):
        self.assertEqual(self.run_step(SUN_EVENING), 0)
        self.assertEqual(self.notes(), [])

    def test_accounts_new_aces_and_resources(self):
        self.q(lambda db: (accs.add(db, "druhy_ucet", wg.client(), now=MON), db.commit()))
        self.play(MON + timedelta(days=1), battles1=4, battles2=7)

        def extra(db):
            db.add(WotMilestone(milestone_type="mastery", mastery="ace", tank="IS-3", played_on=date(2026, 9, 10),
                                favorite=False, created_at=MON, updated_at=MON))
            db.add(WotMilestone(milestone_type="mastery", mastery="ace", tank="Starý", played_on=date(2026, 8, 1),
                                favorite=False, created_at=MON, updated_at=MON))
            stats.record_resources(db, {"credits": 1_000_000, "gold": 500}, MON + timedelta(hours=1))
            stats.record_resources(db, {"credits": 1_750_000, "gold": 500}, MON + timedelta(days=3))
            db.commit()
        self.q(extra)
        self.assertEqual(self.run_step(SUN_EVENING), 1)
        (title, msg, _, _), = self.notes()
        self.assertEqual(title, "Týden ve WoT: 11 bitev")
        lines = msg.split("\n")
        self.assertTrue(lines[0].startswith("Hlavní účet: 4 bitvy"), lines)
        self.assertTrue(lines[1].startswith("druhy_ucet: 7 bitev"), lines)
        self.assertIn("Nová M: 1 (IS-3)", lines)
        self.assertIn("Zdroje: kredity +750\u00a0000", lines)
        self.assertLessEqual(len(msg), 300)  # celé se vejde do push zprávy

    def test_hourly_step_is_registered(self):
        names = [s.name for s in wot_integrations.INTEGRATIONS.hourly]
        self.assertIn("wot weekly report", names)

    def test_no_secrets_in_report(self):
        self.play(MON + timedelta(days=2))
        with patch.dict(os.environ, {}):
            self.run_step(SUN_EVENING)
        (_, msg, _, _), = self.notes()
        self.assertNotIn("tester_1", msg.lower())
