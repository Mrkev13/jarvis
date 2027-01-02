"""MRK-257: zdrojové odkazy a stáří dat v odpovědích Jarvise – ověřuje server, ne LLM (bez sítě a reálného Groq)."""
import json
import os
import sys
import unittest
from datetime import date, datetime
from unittest.mock import patch

os.environ.setdefault("DATABASE_URL", "sqlite+pysqlite:///:memory:")
os.environ.setdefault("GROQ_API_KEY", "x")
TESTS_DIR = os.path.dirname(__file__)
BACKEND_DIR = os.path.abspath(os.path.join(TESTS_DIR, ".."))
for p in (BACKEND_DIR, TESTS_DIR):
    if p not in sys.path:
        sys.path.insert(0, p)

from sqlalchemy import create_engine  # noqa: E402
from sqlalchemy.orm import sessionmaker  # noqa: E402
from sqlalchemy.pool import StaticPool  # noqa: E402

import ai  # noqa: E402
import answer_sources as src  # noqa: E402
import main  # noqa: E402
import tools  # noqa: E402
from database import Base  # noqa: E402
from fakes import FakeGroq, completion  # noqa: E402
from models import ActivityLog, Assignment, Exam, Goal, Subject  # noqa: E402

NOW = datetime(2026, 12, 30, 12, 0)


def tool_completion(*calls):
    body = completion(None, finish="tool_calls")
    body["choices"][0]["message"]["tool_calls"] = [
        {"id": f"call_{i}", "type": "function", "function": {"name": c[0], "arguments": json.dumps(c[1])}}
        for i, c in enumerate(calls)]
    return 200, body


class SourcesBase(unittest.TestCase):
    def setUp(self):
        self.engine = create_engine("sqlite+pysqlite:///:memory:", connect_args={"check_same_thread": False},
                                    poolclass=StaticPool)
        Base.metadata.create_all(bind=self.engine)
        self.Session = sessionmaker(bind=self.engine, autocommit=False, autoflush=False)
        db = self.Session()
        sub = Subject(name="Fyzika", code="FYZ", active=True)
        db.add(sub)
        db.flush()
        self.exam = Exam(title="Zápočtový test z mechaniky", exam_type="test", exam_date=date(2027, 1, 14),
                         status="upcoming", subject_id=sub.id)
        self.old = Assignment(title="Laboratorní protokol", due_date=date(2027, 1, 8), status="todo", subject_id=sub.id)
        self.fin = Goal(title="Rezerva na notebook", area="finance", status="active", source="finance_balance",
                        tracking_type="automatic", target_value=1)
        self.goal = Goal(title="Přečíst dvanáct knih", area="personal", status="active", tracking_type="manual",
                         progress=40)
        db.add_all([self.exam, self.old, self.fin, self.goal])
        db.flush()
        db.add_all([
            ActivityLog(timestamp=datetime(2026, 12, 28, 9, 0), area="school", action_type="update",
                        entity_type="Exam", entity_id=self.exam.id, summary="x"),
            ActivityLog(timestamp=datetime(2026, 9, 1, 9, 0), area="school", action_type="create",
                        entity_type="Assignment", entity_id=self.old.id, summary="x"),
        ])
        db.commit()
        self.ids = {"exam": self.exam.id, "old": self.old.id, "fin": self.fin.id, "goal": self.goal.id}
        db.close()

    def tearDown(self):
        self.engine.dispose()

    def collect(self, answer, messages):
        db = self.Session()
        try:
            return src.collect(db, answer, messages, now=NOW)
        finally:
            db.close()


def convo(context: str, *tool_outputs):
    msgs = [{"role": "system", "content": "SYSTEM PROMPT – Zápočtový test z mechaniky"},  # system prompt se nepočítá
            {"role": "system", "content": context}, {"role": "user", "content": "Kdy mám test?"}]
    for i, (name, out) in enumerate(tool_outputs):
        msgs.append({"role": "assistant", "content": "", "tool_calls": [
            {"id": f"c{i}", "type": "function", "function": {"name": name, "arguments": "{}"}}]})
        msgs.append({"role": "tool", "tool_call_id": f"c{i}", "content": json.dumps(out, ensure_ascii=False)})
    return msgs


class CollectTestCase(SourcesBase):
    def test_deadline_answer_links_the_exam_with_its_age(self):
        out = self.collect("Zápočtový test z mechaniky máš 14. 1. 2027.",
                           convo("Zkoušky: Zápočtový test z mechaniky 2027-01-14"))
        self.assertEqual(len(out["sources"]), 1)
        s = out["sources"][0]
        self.assertEqual((s["kind"], s["id"], s["href"]), ("exam", self.ids["exam"], f"/school?exam={self.ids['exam']}"))
        self.assertEqual((s["basis"], s["stale"]), ("record", False))
        self.assertTrue(s["updated_at"].startswith("2026-12-28T10:00"), s["updated_at"])  # pražský čas

    def test_title_not_in_model_data_is_not_a_source(self):
        """Model napsal existující název, ale v tomto požadavku ho nedostal → zdroj se nezobrazí."""
        out = self.collect("Zápočtový test z mechaniky je 14. 1.", convo("Dnes žádné termíny."))
        self.assertEqual(out["sources"], [])

    def test_non_existing_record_is_never_linked(self):
        out = self.collect("Esej z filozofie odevzdej v pátek.", convo("Úkoly: Esej z filozofie (pátek)"))
        self.assertEqual(out["sources"], [])

    def test_finance_never_appears_even_if_model_mentions_it(self):
        ctx = "Cíle: Rezerva na notebook 40 %, Přečíst dvanáct knih 40 %"
        out = self.collect("Rezerva na notebook a Přečíst dvanáct knih jsou na 40 %.", convo(ctx))
        self.assertEqual([s["kind"] + str(s["id"]) for s in out["sources"]], [f"goal{self.ids['goal']}"])
        self.assertEqual(out["sources"][0]["basis"], "computed", "progres cíle je výpočet, ne uložený fakt")
        self.assertNotIn("finance", json.dumps(out))

    def test_old_record_is_marked_stale(self):
        out = self.collect("Laboratorní protokol odevzdej do 8. 1.", convo("Úkoly: Laboratorní protokol 2027-01-08"))
        self.assertTrue(out["sources"][0]["stale"], "poslední změna před víc než 60 dny")

    def test_disabled_module_gives_no_sources(self):
        from module_registry import ModuleAccess
        access = ModuleAccess({"school": False})
        db = self.Session()
        try:
            out = src.collect(db, "Zápočtový test z mechaniky je 14. 1.",
                              convo("Zápočtový test z mechaniky 2027-01-14"), now=NOW, access=access)
        finally:
            db.close()
        self.assertEqual(out["sources"], [])

    def test_same_title_links_only_the_record_the_model_got(self):
        """Regrese (Codex review): dvě zkoušky se stejným názvem – odkaz jen na tu, kterou model dostal s ID;
        bez ID v datech se nejednoznačný název neodkazuje vůbec."""
        db = self.Session()
        twin = Exam(title="Zápočtový test z mechaniky", exam_type="test", exam_date=date(2027, 6, 20),
                    status="upcoming", subject_id=db.query(Exam).first().subject_id)
        db.add(twin)
        db.commit()
        twin_id = twin.id
        db.close()
        answer = "Zápočtový test z mechaniky máš 14. 1. 2027."
        out = self.collect(answer, convo("", ("get_school_exams", {"items": [
            {"id": self.ids["exam"], "title": "Zápočtový test z mechaniky", "exam_date": "2027-01-14"}]})))
        self.assertEqual([(s["kind"], s["id"]) for s in out["sources"]], [("exam", self.ids["exam"])])
        self.assertNotIn(f"exam={twin_id}", json.dumps(out))
        # model dostal druhou zkoušku → odkaz jen na ni
        out = self.collect("Zápočtový test z mechaniky máš 20. 6. 2027.", convo("", ("get_school_exams", {"items": [
            {"id": twin_id, "title": "Zápočtový test z mechaniky", "exam_date": "2027-06-20"}]})))
        self.assertEqual([s["id"] for s in out["sources"]], [twin_id])
        # jen text bez ID, nebo ID z jiného druhu záznamu → identita nejistá → žádný odkaz
        self.assertEqual(self.collect(answer, convo("Zkoušky: Zápočtový test z mechaniky 2027-01-14"))["sources"], [])
        out = self.collect(answer, convo("", ("get_reminders", {"items": [
            {"id": self.ids["exam"], "title": "Zápočtový test z mechaniky"}]})))
        self.assertEqual(out["sources"], [])

    def test_empty_tool_result_is_reported_as_missing_data(self):
        out = self.collect("Žádné zkoušky nemáš.", convo("", ("get_school_exams", {"items": [], "total": 0}),
                                                          ("get_goals", {"error": "tool_execution_failed"})))
        self.assertEqual(out["missing"], ["zkoušky", "cíle"])

    def test_failure_never_breaks_the_answer(self):
        with patch.object(src, "_collect", side_effect=RuntimeError("boom")):
            self.assertEqual(self.collect("x", []), {"sources": [], "missing": [], "context": None})  # MRK-265: bez souhrnu není náhled


class ChatEndToEndTestCase(SourcesBase):
    def chat(self, text, *responses):
        fake = FakeGroq(*responses)
        with patch.object(ai, "SessionLocal", self.Session), patch.object(tools, "SessionLocal", self.Session), \
                patch.object(main, "SessionLocal", self.Session), \
                patch.object(ai, "_build_context_safely", lambda db, message: None), \
                patch.object(ai, "client", fake.client()):
            return main.chat(main.ChatRequest(messages=[main.ChatMessage(role="user", content=text)]))

    def test_read_tool_result_becomes_verified_source(self):
        res = self.chat("Kdy mám zápočtový test?",
                        tool_completion(("get_school_exams", {})),
                        (200, completion("Zápočtový test z mechaniky máš 14. 1. 2027.")))
        self.assertEqual([s["href"] for s in res["sources"]], [f"/school?exam={self.ids['exam']}"])
        self.assertEqual(res["missing"], [])

    def test_model_cannot_inject_a_link(self):
        """Model v textu „odkáže“ na cizí adresu i Finance – server vrátí jen ověřené záznamy, ne text modelu."""
        res = self.chat("Kdy mám zápočtový test?",
                        tool_completion(("get_school_exams", {})),
                        (200, completion("Viz [zdroj](https://evil.example/x) a /finance – Rezerva na notebook.")))
        self.assertEqual(res["sources"], [])
