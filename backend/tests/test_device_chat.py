"""MRK-204: chat s Jarvisem z draka – tatáž konverzace jako v Hubu, návrhy změn jen přes potvrzení. Bez LLM."""
import os
import sys
import unittest
from unittest.mock import patch

TESTS_DIR = os.path.dirname(__file__)
if TESTS_DIR not in sys.path:
    sys.path.insert(0, TESTS_DIR)

import ai  # noqa: E402
import mutation_service  # noqa: E402
import reminder_actions  # noqa: E402
import tools  # noqa: E402
import device_chat_bridge as bridge  # noqa: E402
import main  # noqa: E402
from models import ActivityLog, Conversation, Message, PendingAction, Reminder  # noqa: E402
import test_computer_devices as tcd  # noqa: E402


class DeviceChatTestCase(unittest.TestCase):
    PIN = tcd.DeviceApiTestCase.PIN
    _login = tcd.DeviceApiTestCase._login
    _pair = tcd.DeviceApiTestCase._pair

    def setUp(self):
        tcd.DeviceApiTestCase.setUp(self)
        self._patches = [patch.object(m, "SessionLocal", self.Session)
                         for m in (ai, tools, mutation_service, reminder_actions)]
        for p in self._patches:
            p.start()
        self.asked = []

    def tearDown(self):
        for p in self._patches:
            p.stop()
        tcd.DeviceApiTestCase.tearDown(self)

    def _fake_ai(self, answer="Ahoj, tady Jarvis.", propose=False):
        def ask(messages):
            self.asked.append(messages)
            pending = []
            if propose:
                db = self.Session()
                try:
                    pending = [ai.prepare_write_action(db, "add_reminder",
                                                       {"title": "Zavolat babičce", "due_local": "2030-01-02T10:00"})]
                    db.commit()
                finally:
                    db.close()
            return {"answer": answer, "pending_actions": pending}
        return patch.object(main, "ask_ai", side_effect=ask)

    def test_needs_device_token(self):
        self._pair()
        for method, path in (("get", "/device/agent/chat"), ("post", "/device/agent/chat/new")):
            self.assertEqual(getattr(self.client, method)(path).status_code, 401, f"{path}: session nestačí")
        r = self.client.post("/device/agent/chat", json={"message": "ahoj"})
        self.assertEqual(r.status_code, 401)

    def test_same_conversation_as_hub_both_ways(self):
        agent, _, auth = self._pair()
        hub_conv = self.client.post("/conversations", json={"title": "Plán týdne"}).json()["id"]
        self.client.post(f"/conversations/{hub_conv}/messages", json={"role": "user", "content": "z Hubu"})
        cur = agent.get("/device/agent/chat", headers=auth).json()
        self.assertEqual((cur["conversation_id"], cur["title"]), (hub_conv, "Plán týdne"), "naposledy použitá z Hubu")
        self.assertEqual([m["content"] for m in cur["messages"]], ["z Hubu"])
        with self._fake_ai():
            r = agent.post("/device/agent/chat", json={"conversation_id": hub_conv, "message": "a z draka"}, headers=auth)
        self.assertEqual(r.status_code, 200, r.text)
        body = r.json()
        self.assertEqual((body["ok"], body["answer"], body["actions"]), (True, "Ahoj, tady Jarvis.", []))
        self.assertEqual(self.asked[0][-1]["content"], "a z draka", "AI dostane historii konverzace jako v Hubu")
        hub = [m["content"] for m in self.client.get(f"/conversations/{hub_conv}/messages").json()]
        self.assertEqual(hub, ["z Hubu", "a z draka", "Ahoj, tady Jarvis."], "v Hubu je vidět i chat z draka")

    def test_new_conversation_when_none_given(self):
        agent, _, auth = self._pair()
        self.assertEqual(agent.get("/device/agent/chat", headers=auth).json()["conversation_id"], None)
        with self._fake_ai():
            body = agent.post("/device/agent/chat", json={"message": "Kolik mám dnes úkolů?"}, headers=auth).json()
        db = self.Session()
        conv = db.get(Conversation, body["conversation_id"])
        self.assertEqual(conv.title, main._derive_conversation_title("Kolik mám dnes úkolů?"), "titulek jako v Hubu")
        self.assertEqual(db.query(Message).filter_by(conversation_id=conv.id).count(), 2)
        db.close()
        fresh = agent.post("/device/agent/chat/new", headers=auth).json()
        self.assertNotEqual(fresh["conversation_id"], conv.id)
        self.assertEqual(agent.get("/device/agent/chat?conversation_id=999", headers=auth).status_code, 404)

    def test_proposal_needs_confirmation_then_audited(self):
        agent, _, auth = self._pair()
        with self._fake_ai("Připravil jsem připomínku.", propose=True):
            body = agent.post("/device/agent/chat", json={"message": "připomeň mi babičku"}, headers=auth).json()
        card = body["actions"][0]
        # náhled z resolveru (stejný jako karta v Hubu)
        self.assertEqual(card["title"], "Nová připomínka")
        self.assertEqual(card["lines"], ["Zavolat babičce: Kdy → st 2. 1. 2030 10:00"])
        db = self.Session()
        self.assertEqual(db.query(Reminder).count(), 0, "AI nic nezapsala sama")
        db.close()
        ok = agent.post("/device/agent/chat/confirm", json={"action_id": card["id"]}, headers=auth).json()
        self.assertTrue(ok["ok"], ok)
        db = self.Session()
        self.assertEqual([r.title for r in db.query(Reminder).all()], ["Zavolat babičce"])
        self.assertEqual(db.query(PendingAction).one().status, "executed")
        self.assertTrue(db.query(ActivityLog).filter_by(user_context="ai_confirm").count() >= 1, "audit")
        db.close()
        again = agent.post("/device/agent/chat/confirm", json={"action_id": card["id"]}, headers=auth).json()
        self.assertFalse(again["ok"], "podruhé nic")

    def test_reject_and_errors(self):
        agent, _, auth = self._pair()
        with self._fake_ai(propose=True):
            card = agent.post("/device/agent/chat", json={"message": "x"}, headers=auth).json()["actions"][0]
        r = agent.post("/device/agent/chat/reject", json={"action_id": card["id"]}, headers=auth)
        self.assertEqual(r.json(), {"ok": True, "text": "Návrh zrušen."})
        self.assertEqual(agent.post("/device/agent/chat/reject", json={"action_id": card["id"]}, headers=auth)
                         .status_code, 409)
        self.assertFalse(agent.post("/device/agent/chat/confirm", json={"action_id": card["id"]}, headers=auth)
                         .json()["ok"], "zrušený návrh nejde potvrdit")
        db = self.Session()
        self.assertEqual(db.query(Reminder).count(), 0)
        db.close()
        self.assertEqual(agent.post("/device/agent/chat", json={"message": "  "}, headers=auth).status_code, 400)
        self.assertEqual(agent.post("/device/agent/chat", json={"message": "x" * 2001}, headers=auth).status_code, 400)

    def test_ai_outage_is_reported_not_hidden(self):
        agent, _, auth = self._pair()
        with patch.object(main, "ask_ai", side_effect=RuntimeError("Groq nedostupný")):
            body = agent.post("/device/agent/chat", json={"message": "ahoj"}, headers=auth).json()
        self.assertFalse(body["ok"])
        self.assertIn("Groq nedostupný", body["answer"])


class ActionCardTestCase(unittest.TestCase):
    def test_preview_lines_are_short_and_bounded(self):
        preview = {"title": "Upravit 8 připomínek", "items": [
            {"label": f"Připomínka {i}", "changes": [{"label": "čas", "old": "10:00", "new": "11:00"}]}
            for i in range(8)], "warnings": ["Jedna už proběhla"]}
        card = bridge.action_card({"id": 5, "tool": "update_reminder", "preview": preview})
        self.assertEqual((card["id"], card["title"]), ("5", "Upravit 8 připomínek"))
        self.assertEqual(len(card["lines"]), bridge.MAX_LINES + 1)
        self.assertEqual(card["lines"][0], "Připomínka 0: čas 10:00 → 11:00")
        self.assertEqual(card["lines"][-1], "…a 3 další")
        plain = bridge.action_card({"id": 2, "tool": "add_reminder", "arguments": {"title": "Koupit mléko"}})
        self.assertEqual(plain["title"], "Návrh změny", "bez náhledu: obecný titulek a popis akce")
        self.assertEqual(plain["lines"][0], "Po potvrzení: Přidána připomínka")
        long = bridge.action_card({"id": 1, "tool": "x", "preview": {"title": "T" * 300, "items": []}})
        self.assertLessEqual(len(long["title"]), bridge.MAX_LINE)
