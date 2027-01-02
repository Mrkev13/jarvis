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
from models import ActivityLog, Assignment, DomainEvent, Notification, Reminder, Subject, WotMilestone  # noqa: E402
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
        snooze = [{"id": "15m", "label": "+15 min"}, {"id": "1h", "label": "+1 h"}, {"id": "3h", "label": "+3 h"},
                  {"id": "tomorrow", "label": "Zítra 8:00"}]
        self.assertEqual(soon, [{"id": "soon:reminder:1:2026-12-17:10:12:15", "kind": "soon", "mood": "idle",
                                 "text": "V 10:12: Zavolat babičce", "priority": bridge.PRIORITY["soon"],
                                 "ref": "reminder:1", "actions": ["done", "snooze"], "snooze": snooze}])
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

    def test_actions_only_for_reminders_and_assignments(self):
        # MRK-203: z bubliny jde vyřídit připomínka (hotovo/odložit) a školní úkol (hotovo); zbytek jen ukazuje
        items = [timed("reminder:3", "A", "10:05"), timed("assignment:4", "B", "10:06", type_="assignment"),
                 timed("exam:5", "C", "10:07", type_="exam"), timed("calendar_event:abc", "D", "10:08", type_="calendar_event"),
                 timed("reminder:x", "E", "10:09")]
        ev = {e["text"].split(": ")[1]: e for e in bridge.compose(day("10:00", items), 10)}
        self.assertEqual((ev["A"]["ref"], ev["A"]["actions"]), ("reminder:3", ["done", "snooze"]))
        self.assertEqual((ev["B"]["ref"], ev["B"]["actions"]), ("assignment:4", ["done"]))
        self.assertNotIn("snooze", ev["B"])
        for key in ("C", "D", "E"):
            self.assertNotIn("actions", ev[key], key)
        ops = bridge.compose(day(), 10, ops=[(1, "X")])[0]
        self.assertNotIn("ref", ops)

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


class EventActionApiTestCase(unittest.TestCase):
    """MRK-203: Hotovo / Odložit z bubliny – přes služby s auditem, bez tichých zápisů."""
    PIN = tcd.DeviceApiTestCase.PIN
    setUp = tcd.DeviceApiTestCase.setUp
    tearDown = tcd.DeviceApiTestCase.tearDown
    _login = tcd.DeviceApiTestCase._login
    _pair = tcd.DeviceApiTestCase._pair
    NOW = datetime(2026, 12, 17, 9, 0)  # 10:00 Praha

    def _add(self, obj):
        db = self.Session()
        db.add(obj)
        db.commit()
        ident = obj.id
        db.close()
        return ident

    def _reminder(self):
        return self._add(Reminder(title="Zavolat babičce", due_at=datetime(2026, 12, 17, 9, 10), created_at=self.NOW))

    def _act(self, agent, auth, body):
        with patch("time_utils.utc_now", return_value=self.NOW), patch("today_service.utc_now", return_value=self.NOW), \
                patch("reminder_service.utc_now", return_value=self.NOW):
            return agent.post("/device/agent/events/act", json=body, headers=auth)

    def _events(self, agent, auth):
        with patch("time_utils.utc_now", return_value=self.NOW), patch("today_service.utc_now", return_value=self.NOW):
            return agent.get("/device/agent/events", headers=auth).json()["events"]

    def test_needs_device_token(self):
        self._pair()
        body = {"ref": "reminder:1", "action": "done"}
        self.assertEqual(self.client.post("/device/agent/events/act", json=body).status_code, 401, "session nestačí")

    def test_done_reminder_is_audited_and_leaves_the_feed(self):
        agent, _, auth = self._pair()
        rid = self._reminder()
        before = self._events(agent, auth)
        # (ranní rituál přidá dopoledne i pobídku k výběru priorit – ta nic nevyřizuje)
        self.assertEqual([(e["ref"], e["actions"]) for e in before if "ref" in e], [(f"reminder:{rid}", ["done", "snooze"])])
        r = self._act(agent, auth, {"ref": f"reminder:{rid}", "action": "done"})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(r.json(), {"ok": True, "text": "Hotovo, odškrtnuto."})
        db = self.Session()
        self.assertEqual(db.get(Reminder, rid).status, "done")
        log = db.query(ActivityLog).filter(ActivityLog.entity_type == "Reminder", ActivityLog.entity_id == rid).all()
        self.assertEqual([(a.action_type, a.user_context) for a in log if a.action_type == "complete"], [("complete", "desktop")])
        db.close()
        self.assertEqual(self._events(agent, auth), [], "vyřízené z kanálu zmizí → bublina se zavře")
        again = self._act(agent, auth, {"ref": f"reminder:{rid}", "action": "done"})
        self.assertEqual(again.status_code, 409, "vyřízené jinde se podruhé nezapíše")

    def test_snooze_uses_server_options(self):
        agent, _, auth = self._pair()
        rid = self._reminder()
        r = self._act(agent, auth, {"ref": f"reminder:{rid}", "action": "snooze", "option": "1h"})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(r.json()["text"], "Odloženo na 11:00.")
        db = self.Session()
        self.assertEqual(db.get(Reminder, rid).due_at, datetime(2026, 12, 17, 10, 0))
        self.assertEqual(db.query(ActivityLog).filter(ActivityLog.action_type == "snooze").one().user_context, "desktop")
        db.close()
        tomorrow = self._act(agent, auth, {"ref": f"reminder:{rid}", "action": "snooze", "option": "tomorrow"})
        self.assertEqual(tomorrow.json()["text"], "Odloženo na zítra 08:00.")
        bad = self._act(agent, auth, {"ref": f"reminder:{rid}", "action": "snooze", "option": "99d"})
        self.assertEqual(bad.status_code, 400, "libovolný čas od agenta neprojde")

    def test_assignment_done_goes_through_domain_event(self):
        agent, _, auth = self._pair()
        sid = self._add(Subject(name="Matematika"))
        aid = self._add(Assignment(title="Úloha 3", subject_id=sid, status="todo"))
        r = self._act(agent, auth, {"ref": f"assignment:{aid}", "action": "done"})
        self.assertEqual(r.status_code, 200, r.text)
        db = self.Session()
        self.assertEqual(db.get(Assignment, aid).status, "done")
        self.assertEqual(db.query(DomainEvent).filter(DomainEvent.event_type == "school.assignment.completed").count(), 1)
        db.close()
        self.assertEqual(self._act(agent, auth, {"ref": f"assignment:{aid}", "action": "done"}).status_code, 409)
        self.assertEqual(self._act(agent, auth, {"ref": f"assignment:{aid}", "action": "snooze", "option": "1h"})
                         .status_code, 400, "úkol se neodkládá")

    def test_unknown_refs_are_refused_without_writes(self):
        agent, _, auth = self._pair()
        for body, status in (({"ref": "transaction:1", "action": "done"}, 400),
                             ({"ref": "reminder:abc", "action": "done"}, 400),
                             ({"ref": "reminder:1", "action": "delete"}, 400),
                             ({"ref": "reminder:999", "action": "done"}, 404)):
            self.assertEqual(self._act(agent, auth, body).status_code, status, body)
        db = self.Session()
        self.assertEqual(db.query(ActivityLog).filter(ActivityLog.area == "reminders").count(), 0)
        db.close()

    def test_disabled_school_refuses_assignment(self):
        agent, _, auth = self._pair()
        aid = self._add(Assignment(title="Úloha", subject_id=self._add(Subject(name="Fyzika")), status="todo"))
        with patch.dict(os.environ, {"MODULE_SCHOOL_ENABLED": "false"}):
            r = self._act(agent, auth, {"ref": f"assignment:{aid}", "action": "done"})
        self.assertEqual((r.status_code, r.json()["detail"]), (404, "Modul Škola je vypnutý."))
        db = self.Session()
        self.assertEqual(db.get(Assignment, aid).status, "todo")
        db.close()
