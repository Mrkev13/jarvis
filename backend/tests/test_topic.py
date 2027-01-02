"""Téma napříč Hubem (GET /topic): vše k předmětu / projektu X ze zdrojů vyhledávání – přesné shody zvlášť,
související záznamy, vyšší limity, vypnutý modul nic nevrací a Finance (transakce, finanční cíle, paměť z Financí)
se nikdy neobjeví. Deterministicky, bez LLM, bez sítě."""
import os
import sys
import unittest
from datetime import date, datetime
from unittest.mock import patch

os.environ.setdefault("DATABASE_URL", "sqlite+pysqlite:///:memory:")
os.environ.setdefault("GROQ_API_KEY", "x")
BACKEND_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
if BACKEND_DIR not in sys.path:
    sys.path.insert(0, BACKEND_DIR)

import bcrypt  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402
from sqlalchemy import create_engine  # noqa: E402
from sqlalchemy.orm import sessionmaker  # noqa: E402
from sqlalchemy.pool import StaticPool  # noqa: E402

import auth_service  # noqa: E402
import database  # noqa: E402
import main  # noqa: E402
import module_registry as mr  # noqa: E402
import search_service as ss  # noqa: E402
import topic_service as ts  # noqa: E402
from database import Base  # noqa: E402
from models import (  # noqa: E402
    Assignment, Exam, FinanceTransaction, Flashcard, FlashcardDeck, Goal, Memory, PersonalTask, QuizQuestion,
    Reminder, Subject,
)
from module_registry import ModuleAccess  # noqa: E402

MODULE_ENV = [m.env_name for m in mr.MODULES]


def _seed(db):
    mat = Subject(name="Matematika", code="MAT1", semester="ZS 2026", credits=6)
    fyz = Subject(name="Fyzika", code="FYZ1", semester="ZS 2026", credits=5)
    db.add_all([mat, fyz])
    db.flush()
    deck = FlashcardDeck(name="Matematika – derivace", subject_id=mat.id, topic="Derivace")
    db.add(deck)
    db.flush()
    db.add_all([
        Exam(title="Zápočtový test", subject_id=mat.id, exam_type="test", exam_date=date(2027, 1, 20)),
        Exam(title="Zkouška fyzika", subject_id=fyz.id, exam_type="exam", exam_date=date(2027, 1, 25)),
        Assignment(title="Domácí úkol 3", subject_id=mat.id, due_date=date(2027, 1, 14)),
        Flashcard(deck_id=deck.id, front="Derivace x²", back="2x", due_on=date(2027, 1, 10)),
        QuizQuestion(subject_id=mat.id, topic="Matematika", kind="open", prompt="Co je limita?", answer="…"),
        PersonalTask(title="Koupit sešit na matematiku", status="open", priority="normal"),
        Reminder(title="Matematika – konzultace", due_at=datetime(2027, 1, 12, 9, 0), status="scheduled"),
        Memory(area="school", category="plan", content="Matematiku dělat ve čtvrtek po škole.", active=True),
        Goal(area="school", title="Matematika za A", progress=10),
        # Finance: nikdy v Tématu (ani přes cíle a paměť)
        FinanceTransaction(amount=499, category="education", description="Sbírka matematika",
                           transaction_type="expense", created_at=datetime(2027, 1, 2, 10)),
        Goal(area="finance", title="Matematika – kurz zaplatit", progress=0),
        Goal(area="school", title="Matematika doučko rozpočet", source="finance_balance", tracking_type="automatic",
             target_value=1000),
        Memory(area="finance", category="plan", content="Matematika doučování stojí 400 Kč/h.", active=True),
    ])
    db.commit()


class TopicServiceTestCase(unittest.TestCase):
    def setUp(self):
        self.engine = create_engine("sqlite+pysqlite:///:memory:", connect_args={"check_same_thread": False},
                                    poolclass=StaticPool)
        Base.metadata.create_all(bind=self.engine)
        self.db = sessionmaker(bind=self.engine)()
        _seed(self.db)

    def tearDown(self):
        self.db.close()
        self.engine.dispose()

    def _topic(self, q, flags=None):
        return ts.topic(self.db, q, access=ModuleAccess(flags or {}))

    def test_everything_about_a_subject_across_modules(self):
        data = self._topic("matematika")
        self.assertEqual([r["id"] for r in data["exact"]], ["subject:1"], "předmět sám = přesná shoda nahoře")
        types = {r["type"] for r in data["related"]}
        self.assertTrue({"exam", "assignment", "flashcard_deck", "quiz_question", "personal_task", "reminder",
                         "memory", "goal"} <= types, types)
        titles = {r["title"] for r in data["related"]}
        self.assertNotIn("Zkouška fyzika", titles, "jiný předmět ne")
        self.assertEqual(data["shown"], len(data["exact"]) + len(data["related"]))
        self.assertEqual(data["hidden_by_type"], {})

    def test_finance_never_appears(self):
        for q in ("matematika", "sbirka", "kurz zaplatit", "doucko", "doucovani"):
            data = self._topic(q)
            rows = data["exact"] + data["related"]
            self.assertFalse([r for r in rows if r["area"] == "finance" or r["type"] == "transaction"], q)
            self.assertFalse([r for r in rows if "zaplatit" in r["title"] or "rozpočet" in r["title"]
                              or "400 Kč" in r["title"]], (q, rows))
        # kontrola, že data ve Ctrl+K jsou (Téma je filtruje samo, globální hledání se nemění)
        self.assertTrue(any(r["type"] == "transaction" for r in ss.search(self.db, "sbirka", access=ModuleAccess({}))["results"]))

    def test_finance_source_is_not_even_called(self):
        with patch("finance_integrations.search_finance", side_effect=AssertionError("Finance se nevolá")):
            self._topic("matematika")

    def test_disabled_module_contributes_nothing(self):
        data = self._topic("matematika", {"flashcards": False, "tasks": False})
        types = {r["type"] for r in data["related"]}
        self.assertFalse({"flashcard_deck", "flashcard", "personal_task"} & types, types)

    def test_limits_per_type_and_hidden_counts(self):
        self.db.add_all([Reminder(title=f"Matematika opakování {i}", due_at=datetime(2027, 2, 1, 8, 0),
                                  status="scheduled") for i in range(30)])
        self.db.commit()
        data = self._topic("matematika")
        reminders = [r for r in data["related"] if r["type"] == "reminder"]
        self.assertEqual(len(reminders), ts.PER_TYPE)
        self.assertEqual(data["hidden_by_type"], {"reminder": 31 - ts.PER_TYPE})
        self.assertGreater(len(reminders), ss.PER_TYPE, "víc než v Ctrl+K")

    def test_czech_word_forms_via_stem(self):
        self.assertEqual([ts.stem_query(q) for q in ("matematika", "fyzika", "test", "lab", "zkouska fyziky")],
                         ["matematik", "fyzik", "test", "lab", "zkousk fyzik"])
        data = self._topic("fyzika")
        self.assertEqual([r["id"] for r in data["exact"]], ["subject:2"])
        stem_only = [r for r in data["related"] if r["title"] == "Zkouška fyzika"]
        self.assertTrue(stem_only and stem_only[0]["score"] < ts.EXACT_SCORE)

    def test_short_query_and_normalization(self):
        self.assertEqual(self._topic("m")["related"], [])
        self.assertEqual(self._topic("  MATEMATIKA ")["query"], "matematika")
        self.assertEqual(self._topic("Matematika")["exact"][0]["href"], "/school?subject=1")


class TopicApiTestCase(unittest.TestCase):
    PIN = "4821"

    def setUp(self):
        self.engine = create_engine("sqlite+pysqlite:///:memory:", connect_args={"check_same_thread": False},
                                    poolclass=StaticPool)
        Base.metadata.create_all(bind=self.engine)
        self.Session = sessionmaker(bind=self.engine)
        db = self.Session()
        _seed(db)
        db.close()
        self._orig = (auth_service.SessionLocal, main.SessionLocal, database.SessionLocal, auth_service.AUTH_PIN_HASH,
                      auth_service._failed_attempts)
        auth_service.SessionLocal = main.SessionLocal = database.SessionLocal = self.Session
        auth_service.AUTH_PIN_HASH = ""
        auth_service._failed_attempts = {}
        self._env = patch.dict(os.environ, {k: v for k, v in os.environ.items() if k not in MODULE_ENV}, clear=True)
        self._env.start()
        mr.invalidate_cache()
        self._db_patch = patch.object(mr, "SessionLocal", self.Session)
        self._db_patch.start()
        self.client = TestClient(main.app)

    def tearDown(self):
        self._db_patch.stop()
        self._env.stop()
        mr.invalidate_cache()
        (auth_service.SessionLocal, main.SessionLocal, database.SessionLocal, auth_service.AUTH_PIN_HASH,
         auth_service._failed_attempts) = self._orig
        self.engine.dispose()

    def test_endpoint_shape(self):
        body = self.client.get("/topic", params={"q": "matematika"}).json()
        self.assertEqual(set(body), {"query", "exact", "related", "total", "shown", "hidden_by_type"})
        self.assertEqual(body["exact"][0]["title"], "Matematika")
        self.assertEqual(set(body["related"][0]), {"id", "type", "title", "subtitle", "area", "href", "score"})
        self.assertEqual(self.client.get("/topic").json()["related"], [])

    def test_auth_applies(self):
        auth_service.AUTH_PIN_HASH = bcrypt.hashpw(self.PIN.encode(), bcrypt.gensalt(rounds=4)).decode()
        self.assertEqual(self.client.get("/topic", params={"q": "matematika"}).status_code, 401)


if __name__ == "__main__":
    unittest.main()
