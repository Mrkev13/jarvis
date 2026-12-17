"""MRK-181: události Hubu pro draka – deterministicky z Dneška, návyků, M-ek, času ve hrách a provozu; bez Financí."""
import os
import sys
import unittest
from datetime import datetime
from unittest.mock import patch

TESTS_DIR = os.path.dirname(__file__)
if TESTS_DIR not in sys.path:
    sys.path.insert(0, TESTS_DIR)

import device_mascot_bridge as bridge  # noqa: E402
from models import Notification, Reminder, WotMilestone  # noqa: E402
from modules.habits.models import Habit  # noqa: E402
import test_computer_devices as tcd  # noqa: E402


def day(now="10:00", timeline=()):
    return {"date": "2026-12-17", "now_local": now, "timeline": list(timeline)}


def timed(ref, title, time, type_="reminder", status="upcoming"):
    return {"id": ref, "type": type_, "title": title, "time": time, "status": status}


def habit(ref, title, status="open"):
    return {"id": ref, "type": "habit", "title": title, "time": None, "status": status}


class ComposeTestCase(unittest.TestCase):
    def test_deadline_gets_more_restless_closer_to_time(self):
        items = [timed("reminder:1", "Zavolat babičce", "10:12")]
        self.assertEqual(bridge.compose(day("09:50", items), 9), [], "víc než 15 min předem nic")
        soon = bridge.compose(day("10:00", items), 10)
        self.assertEqual(soon, [{"id": "soon:reminder:1:2026-12-17:10:12:15", "kind": "soon", "mood": "idle",
                                 "text": "V 10:12: Zavolat babičce", "priority": bridge.PRIORITY["soon"]}])
        urgent = bridge.compose(day("10:08", items), 10)[0]
        self.assertEqual((urgent["kind"], urgent["mood"], urgent["text"]), ("urgent", "warning", "Už v 10:12: Zavolat babičce"))
        self.assertNotEqual(urgent["id"], soon[0]["id"], "druhé, neklidnější upozornění má vlastní id")
        self.assertEqual(bridge.compose(day("10:12", items), 10)[0]["text"], "Teď: Zavolat babičce")
        self.assertEqual(bridge.compose(day("10:13", items), 10), [], "po čase už nic")

    def test_only_open_timed_deadlines(self):
        items = [timed("reminder:2", "Hotovo", "10:05", status="done"),
                 timed("calendar_free_block:1", "Volno", "10:05", type_="calendar_free_block"),
                 timed("habit:1", "Bez času", None, type_="habit"),
                 timed("calendar_event:abc", "Matematika", "10:10", type_="calendar_event")]
        self.assertEqual([e["text"] for e in bridge.compose(day("10:00", items), 10)], ["V 10:10: Matematika"])

    def test_habits_in_evening_and_joy_when_done(self):
        items = [habit("habit:1", "Pít vodu"), habit("habit:2", "Čtení", "done")]
        self.assertEqual(bridge.compose(day("18:30", items), 18), [], "před 19:00 nepřipomíná")
        ev = bridge.compose(day("19:00", items), 19)
        self.assertEqual([(e["id"], e["text"]) for e in ev], [("habits:2026-12-17", "Ještě dnes: Pít vodu")])
        two = bridge.compose(day("20:00", items + [habit("habit:3", "Strečink")]), 20)[0]
        self.assertEqual(two["text"], "Ještě 2 návyky: Pít vodu, Strečink")
        done = bridge.compose(day("15:00", [habit("habit:1", "Pít vodu", "done")]), 15)
        self.assertEqual([(e["kind"], e["mood"]) for e in done], [("habits_done", "success")])
        self.assertEqual(bridge.compose(day("20:00", []), 20), [], "bez návyků nic")

    def test_mastery_games_ops_and_priority(self):
        ev = bridge.compose(day("10:00", [timed("reminder:1", "Schůzka", "10:03")]), 10,
                            masteries=[(7, "Tiger I")], game_minutes=135, ops=[(3, "Nasazení se zastavilo")])
        self.assertEqual([e["kind"] for e in ev], ["ops", "urgent", "mastery", "games"])
        self.assertEqual(ev[0]["mood"], "warning")
        self.assertEqual(ev[2]["text"], "Nové M-ko: Tiger I!")
        self.assertEqual(ev[3], {"id": "games:2026-12-17:2", "kind": "games", "mood": "idle",
                                 "text": "Dnes už 2 h 15 min ve hrách.", "priority": bridge.PRIORITY["games"]})
        self.assertEqual(bridge.compose(day(), 10, game_minutes=119), [], "pod 2 h nic")
        self.assertEqual(bridge.compose(day(), 10, game_minutes=181)[0]["id"], "games:2026-12-17:3", "každá celá hodina")

    def test_no_limit_so_nothing_starves(self):
        # Codex P2: limit před deduplikací na agentovi by trvale schoval termín za již ukázanými událostmi
        ops = [(i, f"Problém {i}") for i in range(1, 8)]
        items = [timed(f"reminder:{i}", "X" * 200, "10:05") for i in range(8)]
        ev = bridge.compose(day("10:00", items), 10, ops=ops, masteries=[(1, "A"), (4, "B"), (2, "C")])
        kinds = [e["kind"] for e in ev]
        self.assertEqual(kinds.count("ops"), 1, "provoz = jedna událost")
        self.assertEqual(kinds.count("mastery"), 1, "M-ka = jedna událost")
        self.assertEqual(kinds.count("urgent"), 8, "žádný termín nevypadne")
        self.assertEqual((ev[0]["id"], ev[0]["text"]), ("ops:7", "Problém 7 (+6 dalších)"))
        m = next(e for e in ev if e["kind"] == "mastery")
        self.assertEqual((m["id"], m["text"]), ("mastery:4", "Nová M-ka (3): B, C, A"))
        self.assertTrue(all(len(e["text"]) <= bridge.MAX_TEXT for e in ev))
        self.assertTrue(next(e for e in ev if e["kind"] == "urgent")["text"].endswith("…"))

    def test_group_ids_change_only_with_newer_records(self):
        one = bridge.compose(day(), 10, ops=[(3, "A"), (5, "B")])[0]["id"]
        self.assertEqual(bridge.compose(day(), 10, ops=[(5, "B")])[0]["id"], one, "vyřešení staršího znovu nehlásí")
        self.assertNotEqual(bridge.compose(day(), 10, ops=[(5, "B"), (6, "C")])[0]["id"], one, "nové ano")
        self.assertEqual(bridge.compose(day(), 10, masteries=[(9, "Tiger I")])[0]["text"], "Nové M-ko: Tiger I!")


class EventsApiTestCase(unittest.TestCase):
    PIN = tcd.DeviceApiTestCase.PIN
    setUp = tcd.DeviceApiTestCase.setUp
    tearDown = tcd.DeviceApiTestCase.tearDown
    _login = tcd.DeviceApiTestCase._login
    _pair = tcd.DeviceApiTestCase._pair

    def _get(self, agent, auth, now):
        with patch("time_utils.utc_now", return_value=now), patch("today_service.utc_now", return_value=now):
            return agent.get("/device/agent/events", headers=auth)

    def test_needs_device_token(self):
        agent, _, _ = self._pair()
        self.assertEqual(agent.get("/device/agent/events").status_code, 401)
        self.assertEqual(agent.get("/device/agent/events", headers={"Authorization": "Bearer nope"}).status_code, 401)
        self.assertEqual(self.client.get("/device/agent/events").status_code, 401, "session uživatele nestačí")

    def test_events_from_hub_data(self):
        agent, _, auth = self._pair()
        now = datetime(2026, 12, 17, 18, 50)  # 19:50 Praha
        db = self.Session()
        db.add(Reminder(title="Zavolat babičce", due_at=datetime(2026, 12, 17, 19, 0), created_at=now))
        db.add(Habit(name="Pít vodu", kind="check", created_at=datetime(2026, 12, 1)))
        db.add(WotMilestone(milestone_type="mastery", tank="Tiger I", created_at=datetime(2026, 12, 17, 17, 0)))
        db.add(WotMilestone(milestone_type="mastery", tank="Staré", created_at=datetime(2026, 12, 16, 10, 0)))
        db.add(Notification(area="system", title="Nasazení se zastavilo", message="x", severity="warning",
                            read=False, created_at=now, notification_type="ops_alert", source_type="deploy_blocked",
                            dedupe_key="deploy-blocked:x", resolved=False))
        db.add(Notification(area="system", title="Hub aktualizován", message="x", severity="info", read=False,
                            created_at=now, notification_type="ops_alert", source_type="deploy", dedupe_key="deploy:y",
                            resolved=False))
        db.commit()
        db.close()
        r = self._get(agent, auth, now)
        self.assertEqual(r.status_code, 200, r.text)
        body = r.json()
        self.assertEqual(body["date"], "2026-12-17")
        texts = [(e["kind"], e["text"]) for e in body["events"]]
        self.assertEqual(texts, [("ops", "Nasazení se zastavilo"), ("soon", "V 20:00: Zavolat babičce"),
                                 ("mastery", "Nové M-ko: Tiger I!"), ("habits", "Ještě dnes: Pít vodu")])

    def test_disabled_wot_hides_mastery(self):
        agent, _, auth = self._pair()
        now = datetime(2026, 12, 17, 9, 0)
        db = self.Session()
        db.add(WotMilestone(milestone_type="mastery", tank="Tiger I", created_at=now))
        db.commit()
        db.close()
        with patch.dict(os.environ, {"MODULE_WOT_ENABLED": "false"}):
            body = self._get(agent, auth, now).json()
        self.assertEqual(body["events"], [])

    def test_revoked_device_gets_nothing(self):
        agent, device_id, auth = self._pair()
        self.assertEqual(self.client.post(f"/devices/{device_id}/revoke").status_code, 200)
        self.assertEqual(agent.get("/device/agent/events", headers=auth).status_code, 401)
