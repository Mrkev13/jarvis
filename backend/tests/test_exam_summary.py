"""MRK-266: souhrn přípravy na zkoušku – plán (MRK-172) + kartičky (MRK-238) + testy (MRK-239) podle předmětu
a tématu. Čísla sedí s existujícími záznamy, neznámá témata jsou označená, starší pokusy zůstávají, vypnutý modul
chybí, nic se nezapisuje."""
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

from fastapi.testclient import TestClient  # noqa: E402
from sqlalchemy import create_engine  # noqa: E402
from sqlalchemy.orm import sessionmaker  # noqa: E402
from sqlalchemy.pool import StaticPool  # noqa: E402

import auth_service  # noqa: E402
import database  # noqa: E402
import main  # noqa: E402
import module_registry as mr  # noqa: E402
from database import Base  # noqa: E402
from models import ActivityLog, Exam, QuizAttemptItem, Subject  # noqa: E402
from module_registry import ModuleAccess  # noqa: E402
from modules.flashcards import service as fc  # noqa: E402
from modules.quizzes import service as qz  # noqa: E402
from modules.school import exam_prep  # noqa: E402
from modules.school.exam_summary import build_summary, topic_key  # noqa: E402

NOW = datetime(2026, 11, 9, 8, 0)  # 9:00 v Praze
TODAY = date(2026, 11, 9)
MODULE_ENV = [m.env_name for m in mr.MODULES]


def _session():
    engine = create_engine("sqlite+pysqlite:///:memory:", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    Base.metadata.create_all(bind=engine)
    return engine, sessionmaker(bind=engine, autocommit=False, autoflush=False)


class ExamSummaryTestCase(unittest.TestCase):
    def setUp(self):
        self.engine, Session = _session()
        self.db = Session()
        self.subject = Subject(name="Právo")
        self.other_subject = Subject(name="Ekonomie")
        self.db.add_all([self.subject, self.other_subject])
        self.db.flush()
        self.exam = Exam(title="Zkouška z práva", exam_date=date(2026, 11, 14), status="upcoming",
                         subject_id=self.subject.id)
        self.bare = Exam(title="Ekonomie", exam_date=date(2026, 11, 20), status="upcoming",
                         subject_id=self.other_subject.id)
        self.db.add_all([self.exam, self.bare])
        self.db.commit()

    def tearDown(self):
        self.db.close()
        self.engine.dispose()

    def plan(self):
        exam_prep.save_settings(self.db, self.exam.id, {"hours_needed": 4, "max_hours_per_day": 2, "block_hours": 1,
                                                        "topics": ["Ústava", "Smlouvy", "Trestní právo"]}, now=NOW)
        self.db.commit()
        key = exam_prep.view(self.db, self.exam.id, NOW)["proposal"]["key"]
        blocks = exam_prep.apply(self.db, self.exam.id, key, now=NOW)
        self.db.commit()
        exam_prep.complete_block(self.db, blocks[0].id, now=NOW)
        self.db.commit()
        return blocks

    def cards(self):
        deck = fc.save_deck(self.db, None, name="Právo", subject_id=self.subject.id, topic="Ústava")
        other = fc.save_deck(self.db, None, name="Ekonomie", subject_id=self.other_subject.id)
        self.db.flush()
        a = fc.save_card(self.db, None, deck_id=deck.id, front="Kdo jmenuje vládu?", back="Prezident", today=TODAY)
        fc.save_card(self.db, None, deck_id=deck.id, front="Co je smlouva?", back="Dohoda", topic="  smlouvy ",
                     today=TODAY)
        fc.save_card(self.db, None, deck_id=deck.id, front="Co je zvyk?", back="…", topic="Prameny práva", today=TODAY)
        fc.save_card(self.db, None, deck_id=other.id, front="HDP?", back="…", today=TODAY)
        self.db.commit()
        fc.review_card(self.db, a.id, grade="good", expected_reviews=0, today=TODAY)
        self.db.commit()

    def quiz(self, correct: bool, topic="Smlouvy"):
        q = qz.save_question(self.db, None, kind="choice", prompt=f"Otázka {topic}", choices=["a", "b"],
                             correct_choice=0, subject_id=self.subject.id, topic=topic)
        self.db.commit()
        a = qz.start_attempt(self.db, subject_id=self.subject.id, topic=topic)
        self.db.flush()
        items = self.db.query(QuizAttemptItem).filter(QuizAttemptItem.attempt_id == a.id).all()
        qz.finish_attempt(self.db, a.id, [{"item_id": i.id, "choice": 0 if correct else 1} for i in items])
        self.db.commit()
        return q, a

    def test_topic_key_normalizes_case_and_spaces(self):
        self.assertEqual(topic_key("  Trestní   PRÁVO "), "trestní právo")
        self.assertEqual(topic_key(None), "")

    def test_summary_matches_existing_records(self):
        self.plan()
        self.cards()
        self.quiz(correct=False)
        _, last = self.quiz(correct=True, topic="Ústava")
        before = self.db.query(ActivityLog).count()

        s = build_summary(self.db, ModuleAccess({}), self.exam.id, NOW)
        self.assertEqual((s["days_left"], s["days_left_label"]), (5, "zbývá 5 dní"))
        self.assertEqual((s["plan"]["blocks_done"], s["plan"]["blocks_total"]), (1, 4))
        self.assertEqual((s["plan"]["done_hours"], s["plan"]["remaining_hours"]), (1.0, 3.0))
        self.assertEqual(s["plan"]["text"], "1 h z 4 h odučeno, zbývá 3 h")

        by_key = {p["key"]: p for p in s["sources"]}
        self.assertEqual([p["key"] for p in s["sources"]], ["flashcards", "quizzes"])
        cards = {m["label"]: m["value"] for m in by_key["flashcards"]["metrics"]}
        self.assertEqual(cards, {"Kartičky": "3", "K opakování": "2", "Nové (ještě neopakované)": "2",
                                 "Opakování za 7 dní": "1"}, "kartička jiného předmětu se nepočítá")
        quizzes = {m["label"]: m["value"] for m in by_key["quizzes"]["metrics"]}
        self.assertEqual(quizzes["Dokončené testy"], "2")
        self.assertEqual(quizzes["Poslední test"], f"{last.correct_count}/{last.question_count} ({last.score_pct} %)")
        self.assertEqual(len(by_key["quizzes"]["history"]), 2, "starší pokus zůstává v historii")

        topics = {t["topic"]: t for t in s["topics"]}
        self.assertEqual([t["topic"] for t in s["topics"]][:3], ["Ústava", "Smlouvy", "Trestní právo"],
                         "nejdřív témata plánu v jeho pořadí")
        self.assertTrue(topics["Smlouvy"]["matched"], "„  smlouvy “ z kartičky se spáruje se „Smlouvy“")
        self.assertEqual({e["source"] for e in topics["Smlouvy"]["entries"]}, {"flashcards", "quizzes"})
        smlouvy_quiz = next(e for e in topics["Smlouvy"]["entries"] if e["source"] == "quizzes")
        self.assertTrue(smlouvy_quiz["weak"], "špatně zodpovězené téma je slabé (pravidlo z /quizzes)")
        self.assertFalse(topics["Trestní právo"]["matched"], "téma plánu bez kartiček i otázek je označené")
        self.assertIsNotNone(topics["Ústava"]["plan_text"])
        self.assertIs(topics["Prameny práva"]["in_plan"], False, "téma jen z kartiček = mimo plán")
        self.assertEqual(s["unavailable"], [])
        self.assertEqual(self.db.query(ActivityLog).count(), before, "souhrn nic nezapisuje")

    def test_unpracticed_questions_count_as_material(self):
        """Codex review #302: otázka bez dokončeného pokusu je materiál (dosud neprocvičeno), ne „bez otázek“."""
        self.plan()
        qz.save_question(self.db, None, kind="choice", prompt="Kdo jmenuje vládu?", choices=["a", "b"],
                         correct_choice=0, subject_id=self.subject.id, topic="  ústava ")
        qz.save_question(self.db, None, kind="choice", prompt="Bez tématu?", choices=["a", "b"],
                         correct_choice=0, subject_id=self.subject.id)
        self.db.commit()
        s = build_summary(self.db, ModuleAccess({}), self.exam.id, NOW)
        quizzes = next(p for p in s["sources"] if p["key"] == "quizzes")
        self.assertEqual({m["label"]: m["value"] for m in quizzes["metrics"]},
                         {"Otázky v bance": "2", "Dokončené testy": "0"})
        self.assertEqual(quizzes["history"], [])
        self.assertEqual(quizzes["untopiced"], "1 otázka, dosud neprocvičeno")
        topics = {t["topic"]: t for t in s["topics"]}
        self.assertTrue(topics["Ústava"]["matched"], "neprocvičená otázka tématu = téma má materiál")
        self.assertEqual([e["text"] for e in topics["Ústava"]["entries"]], ["1 otázka, dosud neprocvičeno"])
        self.assertFalse(topics["Smlouvy"]["matched"])

        # vedle procvičeného tématu nezmizí neprocvičené
        self.quiz(correct=True, topic="Smlouvy")
        s = build_summary(self.db, ModuleAccess({}), self.exam.id, NOW)
        topics = {t["topic"]: t for t in s["topics"]}
        self.assertTrue(topics["Ústava"]["matched"])
        self.assertIn("naposledy správně", topics["Smlouvy"]["entries"][0]["text"])

    def test_disabled_module_and_failing_source(self):
        self.cards()
        self.quiz(correct=True)
        s = build_summary(self.db, ModuleAccess({"quizzes": False}), self.exam.id, NOW)
        self.assertEqual([p["key"] for p in s["sources"]], ["flashcards"], "vypnuté Testy v souhrnu nejsou")
        self.assertIsNone(s["plan"], "bez plánu přípravy")
        self.assertIsNone(next(t for t in s["topics"] if t["topic"] == "Ústava")["in_plan"],
                          "bez témat plánu se nic neoznačuje jako mimo plán")

        def boom(_req):
            raise RuntimeError("x")
        access = ModuleAccess({})
        orig = access.contributions

        def contributions(kind):
            out = orig(kind)
            return [(o, src if src.name != "quizzes" else type(src)("quizzes", 30, boom)) for o, src in out]
        access.contributions = contributions
        s = build_summary(self.db, access, self.exam.id, NOW)
        self.assertEqual(([p["key"] for p in s["sources"]], s["unavailable"]), (["flashcards"], ["quizzes"]))

    def test_subject_without_material_and_missing_exam(self):
        s = build_summary(self.db, ModuleAccess({}), self.bare.id, NOW)
        self.assertEqual((s["sources"], s["topics"], s["plan"]), ([], [], None), "k předmětu nic není")
        with self.assertRaises(exam_prep.PrepError) as err:
            build_summary(self.db, ModuleAccess({}), 999, NOW)
        self.assertEqual(err.exception.status, 404)


class ExamSummaryApiTestCase(unittest.TestCase):
    def setUp(self):
        self.engine, self.Session = _session()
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
        db = self.Session()
        subject = Subject(name="Právo")
        db.add(subject)
        db.flush()
        exam = Exam(title="Zkouška", exam_date=date(2030, 1, 10), status="upcoming", subject_id=subject.id)
        db.add(exam)
        db.commit()
        self.exam_id = exam.id
        db.close()

    def tearDown(self):
        self._db_patch.stop()
        self._env.stop()
        mr.invalidate_cache()
        (auth_service.SessionLocal, main.SessionLocal, database.SessionLocal, auth_service.AUTH_PIN_HASH,
         auth_service._failed_attempts) = self._orig
        self.engine.dispose()

    def test_get_summary(self):
        r = self.client.get(f"/school/exam-prep/{self.exam_id}/summary")
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual((r.json()["exam"]["title"], r.json()["sources"], r.json()["plan"]), ("Zkouška", [], None))
        self.assertEqual(self.client.get("/school/exam-prep/999/summary").status_code, 404)
        self.assertEqual(self.client.get(f"/school/exam-prep/{self.exam_id}").status_code, 200,
                         "původní GET přípravy funguje dál")
        with patch.dict(os.environ, {"MODULE_SCHOOL_ENABLED": "false"}):
            mr.invalidate_cache()
            self.assertEqual(self.client.get(f"/school/exam-prep/{self.exam_id}/summary").status_code, 404,
                             "vypnutá Škola schová i souhrn")
        mr.invalidate_cache()


if __name__ == "__main__":
    unittest.main()
