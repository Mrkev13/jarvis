"""MRK-163: ranní pozdrav pro postavičku na PC – text z Dneška (bez AI), jen s tokenem zařízení, před 5:00 nic."""
import os
import sys
import unittest
from datetime import datetime
from unittest.mock import patch

TESTS_DIR = os.path.dirname(__file__)
if TESTS_DIR not in sys.path:
    sys.path.insert(0, TESTS_DIR)

import device_greeting_bridge as bridge  # noqa: E402
from models import Reminder  # noqa: E402
import test_computer_devices as tcd  # noqa: E402


def item(title, time=None, status="upcoming"):
    return {"title": title, "time": time, "status": status}


class ComposeTestCase(unittest.TestCase):
    def test_items_sorted_by_time_and_limited(self):
        today = {"timeline": [item("Úkol bez času", None, "open"), item("Fyzika – cvičení", "13:00"),
                              item("Matematika – cvičení", "10:00"), item("Hotovo", "08:00", "done"),
                              item("Trénink", "18:00"),
                              {"title": "Volno 14:00–16:00", "time": "14:00", "status": "upcoming", "type": "calendar_free_block"}],
                 "attention": [{"title": "x"}, {"title": "y"}]}
        self.assertEqual(bridge.compose(today, 7),
                         "Dobré ráno! Dnes: 10:00 Matematika – cvičení, 13:00 Fyzika – cvičení, 18:00 Trénink "
                         "a 1 další. 2 věci čekají na pozornost.")

    def test_empty_day_and_greeting_by_hour(self):
        self.assertEqual(bridge.compose({"timeline": [], "attention": []}, 12), "Dobrý den! Dnes nemáš nic naplánovaného.")
        self.assertTrue(bridge.compose({}, 20).startswith("Dobrý večer!"))
        self.assertEqual(bridge.compose({"attention": [{}] * 5}, 8), "Dobré ráno! 5 věcí čeká na pozornost.")

    def test_long_text_is_cut(self):
        today = {"timeline": [item("X" * 150, "10:00"), item("Y" * 150, "11:00")]}
        text = bridge.compose(today, 8)
        self.assertLessEqual(len(text), bridge.MAX_TEXT)
        self.assertTrue(text.endswith("…"))


class GreetingApiTestCase(unittest.TestCase):
    # stejné prostředí jako testy API zařízení, bez jejich testů (dědičnost by je spustila podruhé)
    PIN = tcd.DeviceApiTestCase.PIN
    setUp = tcd.DeviceApiTestCase.setUp
    tearDown = tcd.DeviceApiTestCase.tearDown
    _login = tcd.DeviceApiTestCase._login
    _pair = tcd.DeviceApiTestCase._pair

    def test_greeting_needs_device_token_and_uses_today(self):
        agent, _, auth = self._pair()
        self.assertEqual(agent.get("/device/agent/greeting").status_code, 401)
        self.assertEqual(agent.get("/device/agent/greeting", headers={"Authorization": "Bearer nope"}).status_code, 401)
        # session uživatele na agentní cestě nestačí
        self.assertEqual(self.client.get("/device/agent/greeting").status_code, 401)

        db = self.Session()
        now = datetime(2026, 12, 17, 6, 30)  # 7:30 Praha
        db.add(Reminder(title="Zavolat babičce", due_at=datetime(2026, 12, 17, 9, 0), created_at=now))
        db.commit()
        db.close()
        with patch("time_utils.utc_now", return_value=now), patch("today_service.utc_now", return_value=now):
            r = agent.get("/device/agent/greeting", headers=auth)
        self.assertEqual(r.status_code, 200, r.text)
        body = r.json()
        self.assertEqual(body["date"], "2026-12-17")
        # MRK-186: úvod z katalogu hlášek podle osobnosti, fakta beze změny
        import jarvis_phrases
        openers = [p.text for p in jarvis_phrases.CATALOG["greeting.morning"]]
        self.assertTrue(any(body["text"].startswith(o + " Dnes: 10:00 Zavolat babičce") for o in openers), body["text"])

    def test_greeting_follows_saved_personality(self):
        # MRK-186: profesionální profil (nízký sarkasmus) = jen věcné hlášky
        agent, _, auth = self._pair()
        quiet = {"curiosity": 45, "playfulness": 20, "sarcasm": 0, "talkativeness": 100, "autonomy": 40,
                 "expressiveness": 30}
        self.assertEqual(self.client.put("/jarvis/personality", json={"traits": quiet}).status_code, 200)
        import jarvis_phrases
        neutral = {p.text for p in jarvis_phrases.CATALOG["greeting.morning"] if p.sarcasm == 0}
        calm = {p.text for p in jarvis_phrases.CATALOG["comment.calm"] if p.sarcasm == 0}
        for day in range(17, 24):
            now = datetime(2026, 12, day, 6, 30)
            with patch("time_utils.utc_now", return_value=now), patch("today_service.utc_now", return_value=now):
                text = agent.get("/device/agent/greeting", headers=auth).json()["text"]
            opener, _, rest = text.partition(" Dnes nemáš nic naplánovaného.")
            self.assertIn(opener, neutral, text)
            self.assertIn(rest.strip(), calm, "upovídanost 100 = komentář vždy, a jen věcný")

    def test_too_early_returns_no_text(self):
        agent, _, auth = self._pair()
        night = datetime(2026, 12, 17, 2, 0)  # 3:00 Praha
        with patch("time_utils.utc_now", return_value=night), patch("today_service.utc_now", return_value=night):
            body = agent.get("/device/agent/greeting", headers=auth).json()
        self.assertEqual(body, {"date": "2026-12-17", "text": None})

    def test_revoked_device_gets_no_greeting(self):
        agent, device_id, auth = self._pair()
        self.assertEqual(self.client.post(f"/devices/{device_id}/revoke").status_code, 200)
        self.assertEqual(agent.get("/device/agent/greeting", headers=auth).status_code, 401)
