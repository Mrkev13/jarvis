"""MRK-215: odměny draka za úspěšný minulý týden – deterministicky z Návyků a M-ek, kanálem událostí, bez Financí."""
import os
import sys
import unittest
from datetime import date, datetime, timedelta
from unittest.mock import patch

TESTS_DIR = os.path.dirname(__file__)
if TESTS_DIR not in sys.path:
    sys.path.insert(0, TESTS_DIR)

import device_mascot_bridge as bridge  # noqa: E402
import device_mascot_rewards as rewards  # noqa: E402
from models import WotMilestone  # noqa: E402
from modules.habits.models import Habit, HabitEntry  # noqa: E402
import test_computer_devices as tcd  # noqa: E402

THU = date(2026, 12, 17)  # čtvrtek; minulý týden = 7.–13. 12. (2026-W50)


class RulesTestCase(unittest.TestCase):
    def test_last_week_is_previous_iso_week(self):
        self.assertEqual(rewards.last_week(THU), (date(2026, 12, 7), date(2026, 12, 13)))
        self.assertEqual(rewards.last_week(date(2026, 12, 14)), (date(2026, 12, 7), date(2026, 12, 13)), "pondělí")
        self.assertEqual(rewards.last_week(date(2026, 12, 20)), (date(2026, 12, 7), date(2026, 12, 13)), "neděle")
        self.assertEqual(rewards.week_label(date(2026, 12, 7)), "2026-W50")
        self.assertEqual(rewards.week_label(date(2026, 12, 28)), "2026-W53")

    def test_habits_week_needs_no_missed_day_and_enough_done(self):
        self.assertTrue(rewards.habits_week_ok(["done"] * 5 + [None] * 2))
        self.assertTrue(rewards.habits_week_ok(["done"] * 5 + ["skipped"] * 2), "přeskočení není neúspěch")
        self.assertFalse(rewards.habits_week_ok(["done"] * 6 + ["missed"]), "jeden vynechaný den = bez odměny")
        self.assertFalse(rewards.habits_week_ok(["done"] * 4 + [None] * 3), "málo splněných dní (nový návyk)")
        self.assertFalse(rewards.habits_week_ok([]))

    def test_compose_rewards_last_until_this_sunday(self):
        got = rewards.compose(THU, habit_states=["done"] * 7, masteries=1)
        self.assertEqual(got, [{"kind": "habits", "week": "2026-W50", "until": "2026-12-20"},
                               {"kind": "games", "week": "2026-W50", "until": "2026-12-20"}])
        self.assertEqual(rewards.compose(THU, habit_states=["missed"], masteries=0), [])

    def test_reward_event_shows_once_per_week_and_carries_badge(self):
        today = {"date": "2026-12-17", "now_local": "10:00", "timeline": []}
        ev = bridge.compose(today, 10, rewards=[{"kind": "games", "week": "2026-W50", "until": "2026-12-20"}])
        self.assertEqual(ev, [{"id": "reward:games:2026-W50", "kind": "reward", "mood": "success",
                               "text": rewards.TEXT["games"], "priority": bridge.PRIORITY["reward"],
                               "reward": {"kind": "games", "until": "2026-12-20"}}])
        self.assertTrue(all(len(t) <= bridge.MAX_TEXT for t in rewards.TEXT.values()))


class RewardsApiTestCase(unittest.TestCase):
    PIN = tcd.DeviceApiTestCase.PIN
    setUp = tcd.DeviceApiTestCase.setUp
    tearDown = tcd.DeviceApiTestCase.tearDown
    _login = tcd.DeviceApiTestCase._login
    _pair = tcd.DeviceApiTestCase._pair
    NOW = datetime(2026, 12, 17, 9, 0)  # čtvrtek 10:00 Praha

    def _events(self, agent, auth, env=None):
        with patch("time_utils.utc_now", return_value=self.NOW), patch("today_service.utc_now", return_value=self.NOW), \
                patch.dict(os.environ, env or {}):
            r = agent.get("/device/agent/events", headers=auth)
        self.assertEqual(r.status_code, 200, r.text)
        return [e for e in r.json()["events"] if e["kind"] == "reward"]

    def _seed(self, *, missed_day=None, mastery_on=date(2026, 12, 10)):
        db = self.Session()
        h = Habit(name="Pít vodu", kind="check", created_at=datetime(2026, 12, 1))
        db.add(h)
        db.flush()
        for i in range(7):
            d = date(2026, 12, 7) + timedelta(days=i)
            if d != missed_day:
                db.add(HabitEntry(habit_id=h.id, date=d, state="done"))
        if mastery_on:
            db.add(WotMilestone(milestone_type="mastery", tank="Tiger I", played_on=mastery_on,
                                created_at=datetime.combine(mastery_on, datetime.min.time())))
        db.add(WotMilestone(milestone_type="mastery", tank="Tento týden", created_at=datetime(2026, 12, 16, 10, 0)))
        db.commit()
        db.close()

    def test_good_week_gives_both_rewards(self):
        agent, _, auth = self._pair()
        self._seed()
        got = self._events(agent, auth)
        self.assertEqual([(e["id"], e["reward"]) for e in got], [
            ("reward:games:2026-W50", {"kind": "games", "until": "2026-12-20"}),
            ("reward:habits:2026-W50", {"kind": "habits", "until": "2026-12-20"}),
        ])

    def test_missed_day_or_no_mastery_last_week_gives_nothing(self):
        agent, _, auth = self._pair()
        self._seed(missed_day=date(2026, 12, 11), mastery_on=None)
        self.assertEqual(self._events(agent, auth), [], "M-ko z tohoto týdne se počítá až příští týden")

    def test_disabled_modules_give_no_reward(self):
        agent, _, auth = self._pair()
        self._seed()
        got = self._events(agent, auth, {"MODULE_WOT_ENABLED": "false", "MODULE_HABITS_ENABLED": "false"})
        self.assertEqual(got, [])


if __name__ == "__main__":
    unittest.main()
