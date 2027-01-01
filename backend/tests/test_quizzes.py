"""MRK-239: procvičovací testy z materiálů – bez modelu lze test vytvořit, absolvovat a vyhodnotit; oprava otázky
nerozbije historický výsledek; odkaz jen na existující materiál; přehled slabých témat; REST a vypnutí modulu."""
import os
import sys
import unittest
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
from database import Base  # noqa: E402
from models import ActivityLog, DomainEvent, QuizAttemptItem, StudyCourse, StudyMaterial, Subject  # noqa: E402
from module_registry import ModuleAccess  # noqa: E402
from modules.quizzes import service  # noqa: E402
from modules.quizzes.service import QuizError  # noqa: E402

MODULE_ENV = [m.env_name for m in mr.MODULES]


def _session():
    engine = create_engine("sqlite+pysqlite:///:memory:", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    Base.metadata.create_all(bind=engine)
    return engine, sessionmaker(bind=engine, autocommit=False, autoflush=False)


class QuizServiceTestCase(unittest.TestCase):
    def setUp(self):
        self.engine, Session = _session()
        self.db = Session()
        self.subject = Subject(name="Lineární algebra")
        self.db.add(self.subject)
        self.db.flush()
        course = StudyCourse(source="moodle", external_id="c1", name="LA")
        self.db.add(course)
        self.db.flush()
        self.material = StudyMaterial(course_id=course.id, external_id="m1", module_external_id="1",
                                      title="Přednáška 3", file_name="p3.pdf", material_type="pdf",
                                      download_status="stored")
        self.db.add(self.material)
        self.db.commit()

    def tearDown(self):
        self.db.close()
        self.engine.dispose()

    def choice(self, prompt="det [[1,2],[3,4]]?", topic="Determinanty", **kw):
        q = service.save_question(self.db, None, kind="choice", prompt=prompt, choices=["-2", "2", "10"],
                                  correct_choice=0, subject_id=self.subject.id, topic=topic, **kw)
        self.db.commit()
        return q

    def open_q(self, prompt="Definuj hodnost matice.", topic="Hodnost"):
        q = service.save_question(self.db, None, kind="open", prompt=prompt, answer="Max. počet lin. nez. řádků",
                                  subject_id=self.subject.id, topic=topic)
        self.db.commit()
        return q

    def run_test(self, answers_by_question, **start):
        a = service.start_attempt(self.db, **start)
        self.db.flush()
        items = self.db.query(QuizAttemptItem).filter(QuizAttemptItem.attempt_id == a.id).all()
        answers = [{"item_id": i.id, **answers_by_question[i.question_id]} for i in items
                   if i.question_id in answers_by_question]
        service.finish_attempt(self.db, a.id, answers)
        self.db.commit()
        return a

    def test_validation_and_source_only_from_existing_material(self):
        with self.assertRaises(QuizError):
            service.save_question(self.db, None, kind="choice", prompt="x", choices=["a"], correct_choice=0)
        with self.assertRaises(QuizError):
            service.save_question(self.db, None, kind="choice", prompt="x", choices=["a", "A"], correct_choice=0)
        with self.assertRaises(QuizError):
            service.save_question(self.db, None, kind="choice", prompt="x", choices=["a", "b"], correct_choice=5)
        with self.assertRaises(QuizError):
            service.save_question(self.db, None, kind="open", prompt="x", answer=" ")
        with self.assertRaises(QuizError) as err:
            service.save_question(self.db, None, kind="open", prompt="x", answer="y", material_id=999)
        self.assertEqual(err.exception.status, 422, "vymyšlený zdroj se neuloží")
        q = self.choice(material_id=self.material.id, source_note="slajd 4")
        self.assertEqual((q.answer, q.material_id, q.revision), ("-2", self.material.id, 1))
        self.db.flush()
        self.assertEqual(self.db.query(ActivityLog).filter(ActivityLog.entity_type == "quiz_question").count(), 1)

    def test_attempt_is_scored_by_code_without_model(self):
        c, o = self.choice(), self.open_q()
        a = self.run_test({c.id: {"choice": 1}, o.id: {"text": "počet řádků", "self_correct": True}})
        self.assertEqual((a.status, a.correct_count, a.score_pct), ("finished", 1, 50))
        detail = service.attempt_detail(self.db, a.id)
        by_q = {i["question_id"]: i for i in detail["items"]}
        self.assertEqual((by_q[c.id]["given_choice"], by_q[c.id]["is_correct"]), (1, False))
        self.assertEqual((by_q[o.id]["given_text"], by_q[o.id]["is_correct"]), ("počet řádků", True))
        ev = self.db.query(DomainEvent).filter(DomainEvent.event_type == "quizzes.attempt.finished").one()
        self.assertEqual(ev.payload["score_pct"], 50)
        with self.assertRaises(QuizError) as err:
            service.finish_attempt(self.db, a.id, [])
        self.assertEqual(err.exception.status, 409, "dokončený test nejde přepsat")

    def test_concurrent_finish_keeps_first_result(self):
        """Review #282: dvě session načtou in_progress – dokončí jen první, druhá dostane 409 a nic nepřepíše."""
        import tempfile
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        engine = create_engine(f"sqlite+pysqlite:///{tmp.name}/qz.db")
        self.addCleanup(engine.dispose)
        Base.metadata.create_all(bind=engine)
        S = sessionmaker(bind=engine, autocommit=False, autoflush=False)
        with S() as setup:
            service.save_question(setup, None, kind="choice", prompt="2+2?", choices=["3", "4"], correct_choice=1)
            attempt_id = service.start_attempt(setup).id
            setup.flush()
            item_id = setup.query(QuizAttemptItem).filter(QuizAttemptItem.attempt_id == attempt_id).one().id
            setup.commit()
        a, b = S(), S()
        self.addCleanup(a.close)
        self.addCleanup(b.close)
        real_items = service._items

        def interleave(db, aid):
            # b už prošel kontrolou in_progress; než zapíše, a dokončí stejný pokus špatně a commitne
            with patch.object(service, "_items", real_items):
                service.finish_attempt(a, attempt_id, [{"item_id": item_id, "choice": 0}])
                a.commit()
            return real_items(db, aid)

        with patch.object(service, "_items", side_effect=interleave), self.assertRaises(QuizError) as err:
            service.finish_attempt(b, attempt_id, [{"item_id": item_id, "choice": 1}])
        self.assertEqual(err.exception.status, 409)
        b.rollback()
        with S() as check:
            detail = service.attempt_detail(check, attempt_id)
            self.assertEqual((detail["score_pct"], detail["items"][0]["given_choice"]), (0, 0), "první výsledek zůstal")
            self.assertEqual(check.query(DomainEvent).filter(DomainEvent.event_type == "quizzes.attempt.finished").count(), 1)

    def test_unanswered_counts_as_wrong_and_self_correct_ignored_for_choice(self):
        c, o = self.choice(), self.open_q()
        a = self.run_test({c.id: {"choice": 1, "self_correct": True}})
        self.assertEqual((a.correct_count, a.score_pct), (0, 0))
        with self.assertRaises(QuizError):
            self.run_test({c.id: {"choice": 7}})
        self.db.rollback()
        self.assertTrue(o.id)

    def test_editing_question_keeps_historical_result(self):
        c = self.choice()
        a = self.run_test({c.id: {"choice": 0}})
        q = service.save_question(self.db, c.id, kind="choice", prompt="Opravená otázka", choices=["2", "-2"],
                                  correct_choice=1, subject_id=self.subject.id, topic="Determinanty")
        self.db.commit()
        self.assertEqual(q.revision, 2)
        item = service.attempt_detail(self.db, a.id)["items"][0]
        self.assertEqual((item["prompt"], item["choices"], item["correct_choice"], item["given_choice"],
                          item["is_correct"], item["question_revision"]),
                         ("det [[1,2],[3,4]]?", ["-2", "2", "10"], 0, 0, True, 1))
        self.assertEqual(service.get_attempt(self.db, a.id).score_pct, 100)
        # archivace otázky historii nemaže
        service.set_question_active(self.db, c.id, False)
        self.db.commit()
        self.assertEqual(len(service.attempt_detail(self.db, a.id)["items"]), 1)
        with self.assertRaises(QuizError):
            service.start_attempt(self.db)

    def test_two_edits_are_both_audited_and_no_op_edit_is_not(self):
        q = self.open_q()
        for text in ("A", "B"):
            service.save_question(self.db, q.id, kind="open", prompt=text, answer="x", subject_id=self.subject.id)
            self.db.flush()
        service.save_question(self.db, q.id, kind="open", prompt="B", answer="x", subject_id=self.subject.id)
        self.db.flush()
        self.assertEqual(self.db.query(ActivityLog).filter(ActivityLog.action_type == "update").count(), 2)
        self.assertEqual(q.revision, 3)

    def test_selection_prefers_wrong_then_unseen_and_filters(self):
        q1, q2, q3 = self.choice("A"), self.choice("B"), self.choice("C", topic="Jiné")
        self.run_test({q1.id: {"choice": 0}, q2.id: {"choice": 2}, q3.id: {"choice": 0}}, size=3)
        q4 = self.choice("D")
        a = service.start_attempt(self.db, size=3)
        self.db.flush()
        order = [i["question_id"] for i in service.attempt_detail(self.db, a.id)["items"]]
        self.assertEqual(order, [q2.id, q4.id, q1.id], "chybná → nové → správná, pak id")
        b = service.start_attempt(self.db, topic="jiné")
        self.db.flush()
        self.assertEqual([i["question_id"] for i in service.attempt_detail(self.db, b.id)["items"]], [q3.id])
        with self.assertRaises(QuizError):
            service.start_attempt(self.db, size=0)

    def test_weak_topics_use_latest_answer_per_question(self):
        d1, d2, h = self.choice("A"), self.choice("B"), self.open_q()
        self.run_test({d1.id: {"choice": 1}, d2.id: {"choice": 1}, h.id: {"self_correct": True}})
        ov = service.overview(self.db)
        topics = {t["label"]: t for t in ov["topics"]}
        self.assertEqual((topics["Determinanty"]["recent_pct"], topics["Determinanty"]["weak"]), (0, True))
        self.assertFalse(topics["Hodnost"]["weak"])
        self.assertEqual(ov["topics"][0]["label"], "Determinanty", "slabá témata první")
        self.assertEqual(sorted(ov["to_review"]), sorted([d1.id, d2.id]))
        # zlepšení: poslední odpověď se počítá, celkové součty zůstávají
        self.run_test({d1.id: {"choice": 0}, d2.id: {"choice": 0}}, topic="Determinanty")
        t = {x["label"]: x for x in service.overview(self.db)["topics"]}["Determinanty"]
        self.assertEqual((t["recent_pct"], t["weak"], t["answered"], t["correct"]), (100, False, 4, 2))

    def test_search_and_registry(self):
        self.choice("Spočítej determinant")
        hits = ss.search(self.db, "determinant", access=ModuleAccess({}))["results"]
        self.assertIn("quiz_question", [h["type"] for h in hits])
        off = ss.search(self.db, "determinant", access=ModuleAccess({"quizzes": False}))["results"]
        self.assertNotIn("quiz_question", [h["type"] for h in off])
        m = mr.ModuleAccess({}).get("quizzes")
        self.assertTrue(m.implemented)
        self.assertNotIn("ai_context", m.capabilities)
        self.assertIn("quizzes.attempt.finished", m.event_types)


class QuizApiTestCase(unittest.TestCase):
    PIN = "4821"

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

    def tearDown(self):
        self._db_patch.stop()
        self._env.stop()
        mr.invalidate_cache()
        (auth_service.SessionLocal, main.SessionLocal, database.SessionLocal, auth_service.AUTH_PIN_HASH,
         auth_service._failed_attempts) = self._orig
        self.engine.dispose()

    def test_flow_without_model(self):
        qid = self.client.post("/quizzes/questions", json={"kind": "choice", "prompt": "2+2?", "choices": ["3", "4"],
                                                           "correct_choice": 1, "topic": "Sčítání"}).json()["id"]
        oid = self.client.post("/quizzes/questions", json={"prompt": "Co je matice?", "answer": "Tabulka čísel"}).json()["id"]
        self.assertEqual(self.client.post("/quizzes/questions", json={"prompt": "x"}).status_code, 422)
        att = self.client.post("/quizzes/attempts", json={"size": 5}).json()
        self.assertEqual((att["status"], att["question_count"]), ("in_progress", 2))
        items = {i["question_id"]: i["id"] for i in att["items"]}
        done = self.client.post(f"/quizzes/attempts/{att['id']}/finish", json={"answers": [
            {"item_id": items[qid], "choice": 1}, {"item_id": items[oid], "self_correct": False}]}).json()
        self.assertEqual((done["status"], done["correct_count"], done["score_pct"]), ("finished", 1, 50))
        self.assertEqual(self.client.post(f"/quizzes/attempts/{att['id']}/finish", json={"answers": []}).status_code, 409)
        r = self.client.put(f"/quizzes/questions/{qid}", json={"kind": "choice", "prompt": "2+2=?", "choices": ["4", "5"],
                                                               "correct_choice": 0})
        self.assertEqual(r.json()["revision"], 2)
        self.assertEqual(self.client.get(f"/quizzes/attempts/{att['id']}").json()["items"][0]["prompt"], "2+2?")
        ov = self.client.get("/quizzes").json()
        self.assertEqual((len(ov["questions"]), ov["attempts"][0]["score_pct"], ov["to_review"]), (2, 50, [oid]))
        self.assertEqual(self.client.post(f"/quizzes/questions/{oid}/archive").status_code, 200)
        self.assertEqual(self.client.get("/quizzes").json()["archived_questions"][0]["id"], oid)
        self.assertEqual(self.client.get("/quizzes/attempts/999").status_code, 404)

    def test_disable_keeps_data_and_auth_applies(self):
        self.client.post("/quizzes/questions", json={"prompt": "a", "answer": "b"})
        self.assertEqual(self.client.put("/modules/quizzes", json={"enabled": False}).status_code, 200)
        self.assertEqual(self.client.get("/quizzes").status_code, 404)
        self.assertEqual(self.client.put("/modules/quizzes", json={"enabled": True}).status_code, 200)
        self.assertEqual(len(self.client.get("/quizzes").json()["questions"]), 1)
        auth_service.AUTH_PIN_HASH = bcrypt.hashpw(self.PIN.encode(), bcrypt.gensalt(rounds=4)).decode()
        self.assertEqual(self.client.get("/quizzes").status_code, 401)


if __name__ == "__main__":
    unittest.main()
