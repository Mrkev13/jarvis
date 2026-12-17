"""MRK-164: čas v aplikacích z PC – intervaly ze změn `running` v heartbeatu, výpadek ukončí interval, souhrn po
pražských dnech a týdnu, AI kontext. Žádný reálný Groq ani síť."""
import os
import sys
import unittest
from datetime import datetime, timedelta
from unittest.mock import patch

TESTS_DIR = os.path.dirname(os.path.abspath(__file__))
if TESTS_DIR not in sys.path:
    sys.path.insert(0, TESTS_DIR)

import test_computer_devices as tcd  # noqa: E402
from models import Device, DeviceAppSession  # noqa: E402
from module_contracts import ContextRequest  # noqa: E402
from modules.computer import app_time, service  # noqa: E402
from modules.computer.integrations import context_computer  # noqa: E402

APPS = tcd.APPS
NOW = datetime(2026, 12, 14, 17, 0)  # pondělí 18:00 Praha
BEAT = timedelta(seconds=30)


class AppTimeTestCase(unittest.TestCase):
    def setUp(self):
        self.engine, Session = tcd._session()
        self.db = Session()
        code = service.create_pairing_code(self.db, NOW)["code"]
        self.device, _ = service.pair(self.db, code, "Herní PC", "windows", "0.1.0", NOW)
        self.db.commit()

    def tearDown(self):
        self.db.close()
        self.engine.dispose()

    def beat(self, at, running):
        service.heartbeat(self.db, self.device, {"running": running}, APPS, now=at)
        self.db.commit()

    def play(self, start, minutes, running=("wot",)):
        t = start
        while t <= start + timedelta(minutes=minutes):
            self.beat(t, list(running))
            t += BEAT
        return t

    def test_only_changes_create_rows_and_stop_closes(self):
        end = self.play(NOW, 60)
        self.assertEqual(self.db.query(DeviceAppSession).count(), 1, "jeden interval, ne řádek za heartbeat")
        self.beat(end, [])  # WoT zavřený
        s = self.db.query(DeviceAppSession).one()
        self.assertEqual((s.app_id, s.app_name, s.started_at, s.ended_at), ("wot", "World of Tanks", NOW, end))
        out = app_time.summary(self.db, end + timedelta(minutes=5))
        self.assertEqual(out["today"]["apps"], [{"name": "World of Tanks", "minutes": 60}])  # 60,5 min
        self.assertEqual(out["week"]["minutes"], 60)
        self.assertEqual(len(out["days"]), 7)
        self.assertEqual(out["days"][-1]["date"], "2026-12-14")

    def test_heartbeat_gap_ends_interval_at_last_seen(self):
        self.play(NOW, 30)
        last = NOW + timedelta(minutes=30)
        later = last + timedelta(hours=2)  # PC bylo vypnuté / uspané
        self.beat(later, ["wot"])
        rows = self.db.query(DeviceAppSession).order_by(DeviceAppSession.id).all()
        self.assertEqual(len(rows), 2)
        self.assertEqual(rows[0].ended_at, last, "mezera se nepočítá")
        self.assertIsNone(rows[1].ended_at)
        self.assertEqual(app_time.summary(self.db, later)["today"]["minutes"], 30)

    def test_two_apps_and_midnight_split(self):
        start = datetime(2026, 12, 14, 22, 30)  # 23:30 Praha → přes půlnoc
        self.play(start, 60, running=("wot", "discord"))
        out = app_time.summary(self.db, start + timedelta(hours=2))
        by_day = {d["date"]: d for d in out["days"]}
        self.assertEqual(by_day["2026-12-14"]["apps"], [{"name": "Discord", "minutes": 30},
                                                        {"name": "World of Tanks", "minutes": 30}])
        self.assertEqual(out["today"]["minutes"], 60, "dnes = 15. 12.: 2 × 30 min")
        self.assertEqual(out["week"]["minutes"], 120)

    def test_revoked_device_is_not_counted(self):
        self.play(NOW, 20)
        service.revoke(self.db, self.device.id, NOW + timedelta(hours=1))
        self.db.commit()
        self.assertEqual(app_time.summary(self.db, NOW + timedelta(hours=1))["today"]["minutes"], 0)

    def test_ai_context_line(self):
        self.play(NOW, 125)
        with patch("modules.computer.integrations.utc_now", return_value=NOW + timedelta(minutes=126)):
            lines = context_computer(ContextRequest(db=self.db, today=NOW.date(), local_now=NOW))
        self.assertIn("Čas v aplikacích na PC dnes: World of Tanks 2 h 5 min", lines)

    def test_duration_label(self):
        self.assertEqual([app_time.duration_label(m) for m in (0, 45, 60, 130)], ["0 min", "45 min", "1 h", "2 h 10 min"])


class AppTimeApiTestCase(unittest.TestCase):
    setUp = tcd.DeviceApiTestCase.setUp
    tearDown = tcd.DeviceApiTestCase.tearDown
    _login = tcd.DeviceApiTestCase._login
    _pair = tcd.DeviceApiTestCase._pair
    PIN = tcd.DeviceApiTestCase.PIN

    def test_devices_list_has_app_time(self):
        agent, _, auth = self._pair()
        for i in range(5):
            r = agent.post("/device/agent/heartbeat", headers=auth,
                           json={"status": {"running": ["wot"]}, "apps": APPS})
            self.assertEqual(r.status_code, 200, r.text)
        body = self.client.get("/devices").json()
        self.assertEqual(set(body["app_time"]), {"days", "today", "week"})
        db = self.Session()
        self.assertEqual(db.query(DeviceAppSession).count(), 1)
        self.assertEqual(db.query(Device).count(), 1)
        db.close()


if __name__ == "__main__":
    unittest.main()
