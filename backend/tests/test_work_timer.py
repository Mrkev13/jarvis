"""MRK-240: časovač směny – stav z doménových událostí, pauzy a půlnoc, idempotence, audit korekce, drak."""
import json
import os
import sys
import unittest
from datetime import date, datetime, timedelta
from unittest.mock import patch

TESTS_DIR = os.path.dirname(__file__)
if TESTS_DIR not in sys.path:
    sys.path.insert(0, TESTS_DIR)

import work_timer as wt  # noqa: E402
from models import ActivityLog, DomainEvent, WorkSession  # noqa: E402
import test_computer_devices as tcd  # noqa: E402

T0 = datetime(2026, 12, 17, 21, 30)  # 22:30 Praha (UTC+1)


def at(minutes: float) -> datetime:
    return T0 + timedelta(minutes=minutes)


class TimerServiceTestCase(unittest.TestCase):
    def setUp(self):
        self.engine, self.Session = tcd._session()
        self.db = self.Session()

    def tearDown(self):
        self.db.close()
        self.engine.dispose()

    def _sessions(self):
        return [(w.date, w.hours, w.project, w.hourly_rate) for w in self.db.query(WorkSession).order_by(WorkSession.id)]

    def test_idle_view_creates_nothing(self):
        view = wt.view(self.db, at(0))
        self.assertEqual((view["status"], view["timer"]), ("idle", None))
        self.assertEqual(self.db.query(DomainEvent).count(), 0, "časovač se sám nespustí")
        self.assertEqual(self.db.query(ActivityLog).count(), 0)

    def test_over_midnight_with_pause_counts_only_worked_time(self):
        started = wt.start(self.db, now=at(0))  # 22:30
        tid = started["timer"]["id"]
        self.assertEqual(started["status"], "running")
        wt.pause(self.db, tid, now=at(60))  # 23:30
        paused = wt.view(self.db, at(100))
        self.assertEqual((paused["status"], paused["timer"]["elapsed_seconds"]), ("paused", 3600))
        wt.resume(self.db, tid, now=at(120))  # 00:30 (další den)
        running = wt.view(self.db, at(210))  # 02:00
        self.assertEqual(running["timer"]["elapsed_seconds"], 150 * 60)
        self.assertEqual(running["preview"]["date"], "2026-12-17", "směna patří ke dni startu")
        self.assertEqual(running["preview"]["hours"], 2.5)
        done = wt.finish(self.db, tid, project="Sklad", hourly_rate=200, now=at(210))
        self.assertEqual((done["status"], done["changed"]), ("idle", True))
        self.assertEqual(self._sessions(), [(date(2026, 12, 17), 2.5, "Sklad", 200.0)])

    def test_state_survives_restart(self):
        tid = wt.start(self.db, now=at(0))["timer"]["id"]
        wt.pause(self.db, tid, now=at(30))
        self.db.close()
        self.db = self.Session()  # nový proces = jen to, co je v DB
        view = wt.view(self.db, at(90))
        self.assertEqual((view["status"], view["timer"]["id"], view["timer"]["elapsed_seconds"]), ("paused", tid, 1800))

    def test_single_active_timer_and_repeated_commands(self):
        first = wt.start(self.db, now=at(0))
        again = wt.start(self.db, now=at(5))
        self.assertEqual(again["timer"]["id"], first["timer"]["id"])
        self.assertFalse(again["changed"])
        tid = first["timer"]["id"]
        self.assertTrue(wt.pause(self.db, tid, now=at(10))["changed"])
        self.assertFalse(wt.pause(self.db, tid, now=at(11))["changed"], "druhá pauza nic nepřidá")
        self.assertTrue(wt.resume(self.db, tid, now=at(20))["changed"])
        self.assertFalse(wt.resume(self.db, tid, now=at(21))["changed"])
        saved = wt.finish(self.db, tid, now=at(70))
        repeat = wt.finish(self.db, tid, now=at(75))
        self.assertEqual(repeat["work_session_id"], saved["work_session_id"])
        self.assertFalse(repeat["changed"])
        self.assertEqual(self.db.query(WorkSession).count(), 1, "opakované uložení = jedna směna")
        self.assertEqual(self.db.query(DomainEvent).filter(DomainEvent.event_type == wt.SAVED).count(), 1)

    def test_stale_timer_id_is_refused(self):
        old = wt.start(self.db, now=at(0))["timer"]["id"]
        wt.discard(self.db, old, now=at(5))
        new = wt.start(self.db, now=at(10))["timer"]["id"]
        self.assertNotEqual(old, new)
        for fn in (wt.pause, wt.resume, wt.discard):
            with self.assertRaises(wt.TimerError) as ctx:
                fn(self.db, old, now=at(15))
            self.assertEqual(ctx.exception.status, 409)
        with self.assertRaises(wt.TimerError):
            wt.finish(self.db, old, now=at(15))
        self.assertEqual(wt.view(self.db, at(15))["status"], "running")
        self.assertEqual(self.db.query(WorkSession).count(), 0, "zahozený časovač nic nezapíše")

    def test_manual_correction_is_audited_in_one_transaction(self):
        tid = wt.start(self.db, now=at(0), user_context="manual")["timer"]["id"]
        res = wt.finish(self.db, tid, project="Sklad", hourly_rate=150, hours=1.5, now=at(80))
        sid = res["work_session_id"]
        self.assertEqual(self._sessions(), [(date(2026, 12, 17), 1.5, "Sklad", 150.0)])
        saved = self.db.query(DomainEvent).filter(DomainEvent.event_type == wt.SAVED).one()
        self.assertEqual({k: saved.payload[k] for k in ("work_session_id", "hours", "measured_hours", "corrected")},
                         {"work_session_id": sid, "hours": 1.5, "measured_hours": 1.33, "corrected": True})
        self.assertNotIn("project", saved.payload, "v události žádné názvy")
        log = self.db.query(ActivityLog).filter(ActivityLog.action_type == "timer_save").one()
        self.assertIn("ručně upraveno, naměřeno 1,33\u00a0h", log.summary)
        self.assertEqual(json.loads(log.delta_json)["measured_hours"], 1.33)
        create = self.db.query(ActivityLog).filter(ActivityLog.entity_type == "WorkSession").one()
        self.assertEqual((create.action_type, create.entity_id), ("create", sid))

    def test_invalid_values_write_nothing(self):
        tid = wt.start(self.db, now=at(0))["timer"]["id"]
        for kwargs in ({"hours": 0}, {"hours": 25}, {"hourly_rate": -1}):
            with self.assertRaises(wt.TimerError) as ctx:
                wt.finish(self.db, tid, now=at(60), **kwargs)
            self.assertEqual(ctx.exception.status, 400, kwargs)
        too_long = wt.view(self.db, at(60 * 25))
        self.assertTrue(too_long["preview"]["too_long"])
        with self.assertRaises(wt.TimerError):
            wt.finish(self.db, tid, now=at(60 * 25))  # naměřeno 25 h → nutná ruční korekce
        self.assertEqual(self.db.query(WorkSession).count(), 0)
        self.assertEqual(wt.view(self.db, at(61))["status"], "running", "chyba časovač nezavře")
        wt.finish(self.db, tid, hours=8, now=at(60 * 25))
        self.assertEqual(self._sessions()[0][1], 8.0)

    def test_preview_defaults_from_last_session(self):
        self.db.add(WorkSession(date=date(2026, 12, 10), hours=4, project="Sklad", hourly_rate=180))
        self.db.commit()
        tid = wt.start(self.db, now=at(0))["timer"]["id"]
        preview = wt.view(self.db, at(45))["preview"]
        self.assertEqual((preview["project"], preview["hourly_rate"], preview["hours"]), ("Sklad", 180.0, 0.75))
        self.assertTrue(tid)

    def test_every_command_is_audited(self):
        tid = wt.start(self.db, now=at(0))["timer"]["id"]
        wt.pause(self.db, tid, now=at(10))
        wt.resume(self.db, tid, now=at(20))
        wt.discard(self.db, tid, now=at(30))
        actions = [a.action_type for a in self.db.query(ActivityLog).order_by(ActivityLog.id)]
        self.assertEqual(actions, ["timer_start", "timer_pause", "timer_resume", "timer_discard"])
        types = [e.event_type for e in self.db.query(DomainEvent).order_by(DomainEvent.id)]
        self.assertEqual(types, [wt.STARTED, wt.PAUSED, wt.RESUMED, wt.DISCARDED])


class TimerApiTestCase(unittest.TestCase):
    PIN = tcd.DeviceApiTestCase.PIN
    setUp = tcd.DeviceApiTestCase.setUp
    tearDown = tcd.DeviceApiTestCase.tearDown
    _login = tcd.DeviceApiTestCase._login
    _pair = tcd.DeviceApiTestCase._pair

    def _at(self, minutes):
        return patch("work_timer.utc_now", return_value=at(minutes))

    def test_user_endpoints_need_session(self):
        self.assertEqual(self.client.get("/work/timer").status_code, 401)
        self.assertEqual(self.client.post("/work/timer/start").status_code, 401)

    def test_hub_flow(self):
        self._login()
        with self._at(0):
            tid = self.client.post("/work/timer/start").json()["timer"]["id"]
        with self._at(30):
            self.assertEqual(self.client.post("/work/timer/pause", json={"timer_id": tid}).json()["status"], "paused")
        with self._at(31):
            r = self.client.post("/work/timer/pause", json={"timer_id": "jiny"})
            self.assertEqual(r.status_code, 409)
        with self._at(40):
            r = self.client.post("/work/timer/finish", json={"timer_id": tid, "project": "Sklad", "hourly_rate": 200})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(r.json()["status"], "idle")
        db = self.Session()
        self.assertEqual([(w.hours, w.project) for w in db.query(WorkSession)], [(0.5, "Sklad")])
        db.close()

    def test_disabled_work_module_hides_timer(self):
        self._login()
        with patch.dict(os.environ, {"MODULE_WORK_ENABLED": "false"}):
            self.assertEqual(self.client.get("/work/timer").status_code, 404)

    def test_dragon_controls_the_same_timer(self):
        agent, _, auth = self._pair()
        self.assertEqual(agent.get("/device/agent/work-timer").status_code, 401)
        self.assertEqual(self.client.post("/device/agent/work-timer", json={"action": "start"}).status_code, 401,
                         "session uživatele na agentní cestě nestačí")
        with self._at(0):
            r = agent.post("/device/agent/work-timer", json={"action": "start"}, headers=auth)
        self.assertEqual(r.status_code, 200, r.text)
        tid = r.json()["timer"]["id"]
        with self._at(10):
            hub = self.client.get("/work/timer").json()
        self.assertEqual((hub["status"], hub["timer"]["id"]), ("running", tid), "Hub vidí časovač spuštěný drakem")
        with self._at(15):
            self.assertFalse(self.client.post("/work/timer/start").json()["changed"], "druhý časovač nevznikne")
        with self._at(60):
            r = agent.post("/device/agent/work-timer", json={"action": "finish", "timer_id": tid, "hours": 1},
                           headers=auth)
            again = agent.post("/device/agent/work-timer", json={"action": "finish", "timer_id": tid}, headers=auth)
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(again.json()["work_session_id"], r.json()["work_session_id"])
        bad = agent.post("/device/agent/work-timer", json={"action": "explode"}, headers=auth)
        self.assertEqual(bad.status_code, 400)
        db = self.Session()
        self.assertEqual(db.query(WorkSession).count(), 1)
        contexts = {a.user_context for a in db.query(ActivityLog).filter(ActivityLog.area == "work")}
        self.assertEqual(contexts, {"desktop"})
        db.close()
        with patch.dict(os.environ, {"MODULE_WORK_ENABLED": "false"}):
            off = agent.get("/device/agent/work-timer", headers=auth)
        self.assertEqual((off.status_code, off.json()["detail"]), (404, "Modul Práce je vypnutý."))


if __name__ == "__main__":
    unittest.main()
