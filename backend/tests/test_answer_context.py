"""MRK-265: náhled použitého kontextu odpovědi – odpovídá skutečně zavolaným read toolům a sekcím CURRENT STATE,
jen názvy z registrů (žádný obsah, argumenty, prompt ani secrets), Finance nikdy. Žádné reálné LLM."""
import json
import os
import sys
import unittest
from unittest.mock import patch

BACKEND_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
if BACKEND_DIR not in sys.path:
    sys.path.insert(0, BACKEND_DIR)
TESTS_DIR = os.path.dirname(__file__)
if TESTS_DIR not in sys.path:
    sys.path.insert(0, TESTS_DIR)

import ai  # noqa: E402
import answer_context as ac  # noqa: E402
import main  # noqa: E402
import tools  # noqa: E402
from fakes import FakeGroq, completion  # noqa: E402
from test_answer_sources import SourcesBase, tool_completion  # noqa: E402


class SummarizeTestCase(unittest.TestCase):
    def test_matches_used_read_tools_and_context_sections(self):
        trace = {"rounds": [["get_school_exams", "get_goals", "get_school_exams"], ["add_reminder"]],
                 "context": ["date", "school", "memory"]}
        out = ac.summarize(trace, [("get_school_exams", '[{"id": 1}]'), ("get_goals", "[]")])
        self.assertEqual(out["tools"], [{"name": "get_school_exams", "label": "zkoušky", "empty": False},
                                        {"name": "get_goals", "label": "cíle", "empty": True}])
        self.assertEqual(out["modules"][:3], ["Datum a čas", "Škola", "Paměť Jarvise"])
        self.assertIn("Cíle", out["modules"])
        self.assertNotIn("add_reminder", json.dumps(out), "zápisový tool není zdroj kontextu")

    def test_unknown_names_and_finance_are_dropped(self):
        trace = {"rounds": [["evil_tool", "add_finance_transaction", 42]], "context": ["finance", "<script>"]}
        self.assertEqual(ac.summarize(trace, []), {"modules": [], "tools": []})

    def test_no_content_leaks(self):
        secret = "sk-SECRET-123 Rezerva na notebook 15000 Kč"
        trace = {"rounds": [["get_school_exams"]], "context": ["school"], "route": {"reason": secret}}
        out = json.dumps(ac.summarize(trace, [("get_school_exams", json.dumps([{"title": secret}]))]), ensure_ascii=False)
        for bad in ("SECRET", "Rezerva", "15000", "reason", "title"):
            self.assertNotIn(bad, out)

    def test_missing_trace(self):
        self.assertIsNone(ac.summarize(None))
        self.assertIsNone(ac.summarize("nope"))


class ChatContextTestCase(SourcesBase):
    def chat(self, text, *responses, context=None):
        fake = FakeGroq(*responses)
        with patch.object(ai, "SessionLocal", self.Session), patch.object(tools, "SessionLocal", self.Session), \
                patch.object(main, "SessionLocal", self.Session), \
                patch.object(ai, "_build_context_safely", lambda db, message: context), \
                patch.object(ai, "client", fake.client()):
            return main.chat(main.ChatRequest(messages=[main.ChatMessage(role="user", content=text)]))

    def test_chat_reports_tools_actually_called(self):
        res = self.chat("Kdy mám zápočtový test?", tool_completion(("get_school_exams", {})),
                        (200, completion("Zápočtový test z mechaniky máš 14. 1. 2027.")))
        self.assertEqual(res["context"]["tools"], [{"name": "get_school_exams", "label": "zkoušky", "empty": False}])
        self.assertIn("Škola", res["context"]["modules"])
        dumped = json.dumps(res["context"], ensure_ascii=False)
        self.assertNotIn("Rezerva na notebook", dumped)
        self.assertNotIn("mechaniky", dumped, "náhled nese jen názvy nástrojů, ne data")
        self.assertNotIn("trace", res)

    def test_chat_without_tools_has_empty_tool_list(self):
        res = self.chat("Ahoj", (200, completion("Ahoj!")))
        self.assertEqual(res["context"], {"modules": [], "tools": []})


if __name__ == "__main__":
    unittest.main()
