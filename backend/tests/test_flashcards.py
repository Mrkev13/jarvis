"""MRK-238: studijní kartičky – deterministický plán opakování (bez modelu), neměnná historie, stale check,
přehled zvládnutých témat, odkaz jen na existující materiál, Dnes, vyhledávání, REST a vypnutí modulu."""
import os
import sys
import unittest
from datetime import date, datetime, timedelta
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
import today_service as ts  # noqa: E402
from database import Base  # noqa: E402
from models import ActivityLog, DomainEvent, Flashcard, FlashcardReview, StudyCourse, StudyMaterial, Subject  # noqa: E402
from module_registry import ModuleAccess  # noqa: E402
from modules.flashcards import service  # noqa: E402

TODAY = date(2027, 1, 10)
NOW_UTC = datetime(2027, 1, 10, 8, 0)  # 9:00 Praha
MODULE_ENV = [m.env_name for m in mr.MODULES]


def _session():
    engine = create_engine("sqlite+pysqlite:///:memory:", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    Base.metadata.create_all(bind=engine)
    return engine, sessionmaker(bind=engine, autocommit=False, autoflush=False)


class ScheduleTestCase(unittest.TestCase):
    def run_grades(self, grades):
        interval, ease, reps = 0, service.START_EASE, 0
        out = []
        for g in grades:
            interval, ease, reps = service.schedule(interval, ease, reps, g)
            out.append(interval)
        return out, ease, reps

    def test_good_sequence_grows_deterministically(self):
        self.assertEqual(self.run_grades(["good"] * 6)[0], [1, 3, 8, 20, 50, 125])

    def test_easy_and_hard_adjust_ease(self):
        intervals, ease, _ = self.run_grades(["easy", "easy", "easy"])
        self.assertEqual(intervals, [4, 14, 51])
        self.assertEqual(ease, 2950)
        intervals, ease, _ = self.run_grades(["good", "good", "hard", "hard"])
        self.assertEqual(intervals, [1, 3, 4, 5])
        self.assertEqual(ease, 2200)

    def test_again_resets_streak_and_floors_ease(self):
        intervals, ease, reps = self.run_grades(["good", "good", "good", "again"])
        self.assertEqual((intervals[-1], reps), (0, 0), "nevím → znovu dnes, řada od začátku")
        _, ease, _ = self.run_grades(["again"] * 20)
        self.assertEqual(ease, service.MIN_EASE)

    def test_interval_is_capped_and_grade_validated(self):
        self.assertEqual(service.schedule(300, 3500, 9, "easy")[0], service.MAX_INTERVAL)
        with self.assertRaises(service.FlashcardError):
            service.schedule(1, 2500, 1, "perfect")


class FlashcardServiceTestCase(unittest.TestCase):
    def setUp(self):
        self.engine, Session = _session()
        self.db = Session()
        self.subject = Subject(name="Lineární algebra")
        self.db.add(self.subject)
        self.db.flush()
        self.material = self._material()
        self.deck = service.save_deck(self.db, None, name="  Matice ", subject_id=self.subject.id, topic="Zkouška")
        self.db.commit()

    def _material(self):
        course = StudyCourse(source="moodle", external_id="c1", name="LA")
        self.db.add(course)
        self.db.flush()
        m = StudyMaterial(course_id=course.id, external_id="m1", module_external_id="1", title="Přednáška 3 – determinanty",
                          file_name="p3.pdf", material_type="pdf", download_status="stored")
        self.db.add(m)
        self.db.flush()
        return m

    def tearDown(self):
        self.db.close()
        self.engine.dispose()

    def card(self, front="Co je determinant?", topic="Determinanty", **kw):
        c = service.save_card(self.db, None, deck_id=self.deck.id, front=front, back="Číslo přiřazené čtvercové matici",
                              topic=topic, today=TODAY, **kw)
        self.db.commit()
        return c

    def test_create_validation_and_audit(self):
        self.assertEqual(self.deck.name, "Matice")
        c = self.card(material_id=self.material.id, source_note="slajd 12")
        self.assertEqual((c.due_on, c.interval_days, c.reviews_total), (TODAY, 0, 0), "nová kartička je hned na řadě")
        for kw, msg in (({"front": " "}, "otázk"), ({"back": ""}, "odpověď")):
            with self.subTest(kw=kw):
                args = {"deck_id": self.deck.id, "front": "a", "back": "b", **kw}
                with self.assertRaises(service.FlashcardError) as err:
                    service.save_card(self.db, None, **args)
                self.assertIn(msg, err.exception.message.lower())
        with self.assertRaises(service.FlashcardError) as err:
            service.save_card(self.db, None, deck_id=self.deck.id, front="a", back="b", material_id=999)
        self.assertEqual(err.exception.status, 422, "žádný vymyšlený zdroj")
        with self.assertRaises(service.FlashcardError):
            service.save_deck(self.db, None, name="X", subject_id=999)
        kinds = [(a.entity_type, a.action_type) for a in self.db.query(ActivityLog).order_by(ActivityLog.id)]
        self.assertEqual(kinds, [("flashcard_deck", "create"), ("flashcard", "create")])

    def test_review_moves_due_date_keeps_history_and_emits_event(self):
        c = self.card()
        for i, (grade, day) in enumerate((("good", TODAY), ("good", TODAY + timedelta(days=1)),
                                          ("again", TODAY + timedelta(days=4)))):
            service.review_card(self.db, c.id, grade=grade, expected_reviews=i, today=day)
            self.db.commit()
        self.db.refresh(c)
        self.assertEqual((c.reviews_total, c.interval_days, c.due_on), (3, 0, TODAY + timedelta(days=4)))
        rows = self.db.query(FlashcardReview).order_by(FlashcardReview.id).all()
        self.assertEqual([(r.grade, r.interval_before, r.interval_after, r.due_after) for r in rows], [
            ("good", 0, 1, TODAY + timedelta(days=1)), ("good", 1, 3, TODAY + timedelta(days=4)),
            ("again", 3, 0, TODAY + timedelta(days=4))])
        events = self.db.query(DomainEvent).filter_by(event_type="flashcards.card.reviewed").count()
        self.assertEqual(events, 3)
        self.assertEqual(self.db.query(ActivityLog).filter_by(action_type="reviewed").count(), 3)
        self.assertEqual([h["grade_label"] for h in service.review_history(self.db, c.id)], ["Vím", "Vím", "Nevím"])

    def test_stale_or_repeated_review_is_rejected(self):
        c = self.card()
        service.review_card(self.db, c.id, grade="good", expected_reviews=0, today=TODAY)
        self.db.commit()
        for expected in (0, None):
            with self.assertRaises(service.FlashcardError) as err:
                service.review_card(self.db, c.id, grade="good", expected_reviews=expected, today=TODAY)
            self.assertIn(err.exception.status, (409, 422))
        self.db.rollback()
        self.assertEqual(self.db.query(FlashcardReview).count(), 1, "dvojklik nezapíše opakování dvakrát")
        service.set_card_active(self.db, c.id, False)
        with self.assertRaises(service.FlashcardError) as err:
            service.review_card(self.db, c.id, grade="good", expected_reviews=1, today=TODAY)
        self.assertEqual(err.exception.status, 409)

    def test_concurrent_review_of_same_version_writes_once(self):
        """Review P2: dvě session načtou stejnou verzi (reviews_total=0) – zapíše se jen první, druhá dostane 409."""
        import tempfile
        from sqlalchemy import create_engine
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        engine = create_engine(f"sqlite+pysqlite:///{tmp.name}/fc.db")
        self.addCleanup(engine.dispose)
        Base.metadata.create_all(bind=engine)
        S = sessionmaker(bind=engine, autocommit=False, autoflush=False)
        with S() as setup:
            deck = service.save_deck(setup, None, name="Souběh")
            cid = service.save_card(setup, None, deck_id=deck.id, front="a", back="b", today=TODAY).id
            setup.commit()
        a, b = S(), S()
        self.addCleanup(a.close)
        self.addCleanup(b.close)
        real_schedule = service.schedule

        def interleave(*args):
            # b už prošel kontrolou verze (reviews_total=0); než zapíše, a ohodnotí a commitne stejnou verzi
            with patch.object(service, "schedule", real_schedule):
                service.review_card(a, cid, grade="good", expected_reviews=0, today=TODAY)
                a.commit()
            return real_schedule(*args)

        with patch.object(service, "schedule", side_effect=interleave), \
                self.assertRaises(service.FlashcardError) as err:
            service.review_card(b, cid, grade="easy", expected_reviews=0, today=TODAY)
        self.assertEqual(err.exception.status, 409)
        b.rollback()
        with S() as check:
            card = service.get_card(check, cid)
            self.assertEqual((card.reviews_total, card.interval_days), (1, 1), "plán odpovídá jen prvnímu hodnocení")
            self.assertEqual(check.query(FlashcardReview).count(), 1, "historie má jen jeden řádek")

    def test_editing_text_keeps_schedule_and_two_edits_are_both_audited(self):
        c = self.card()
        service.review_card(self.db, c.id, grade="easy", expected_reviews=0, today=TODAY)
        self.db.commit()
        with patch.object(service, "utc_now", side_effect=[datetime(2027, 1, 10, 9, 0, 1), datetime(2027, 1, 10, 9, 0, 2)]):
            service.save_card(self.db, c.id, front="Co je determinant matice?", back="b")
            service.save_card(self.db, c.id, front="Co je determinant matice?", back="c")
        self.db.commit()
        self.db.refresh(c)
        self.assertEqual((c.interval_days, c.due_on), (4, TODAY + timedelta(days=4)))
        self.assertEqual(self.db.query(ActivityLog).filter_by(entity_type="flashcard", action_type="update").count(), 2)

    def test_overview_topics_and_mastery(self):
        a = self.card("A", topic="Determinanty")
        self.card("B", topic="Determinanty")
        self.card("C", topic=None)
        a.interval_days, a.reviews_total, a.due_on = 30, 5, TODAY + timedelta(days=30)
        self.db.commit()
        detail = service.deck_detail(self.db, self.deck.id, TODAY)
        self.assertEqual(detail["deck"]["subject_name"], "Lineární algebra")
        self.assertEqual((detail["deck"]["total"], detail["deck"]["due"], detail["deck"]["mastered"]), (3, 2, 1))
        self.assertEqual([(t["label"], t["total"], t["mastered"], t["mastered_pct"]) for t in detail["topics"]],
                         [("Determinanty", 2, 1, 50), ("Bez tématu", 1, 0, 0)])
        self.assertEqual({c["front"]: c["state"] for c in detail["cards"]}, {"A": "mastered", "B": "new", "C": "new"})
        ov = service.overview(self.db, TODAY)
        self.assertEqual(ov["totals"], {"total": 3, "due": 2, "new": 2, "mastered": 1})
        self.assertEqual(ov["materials"], [{"id": self.material.id, "title": "Přednáška 3 – determinanty"}])
        sess = service.session(self.db, self.deck.id, TODAY)
        self.assertEqual([c["front"] for c in sess["cards"]], ["B", "C"])

    def test_archive_hides_from_session_and_today_but_keeps_rows(self):
        c = self.card()
        service.set_deck_active(self.db, self.deck.id, False)
        self.db.commit()
        self.assertEqual(service.due_by_deck(self.db, TODAY), [])
        self.assertEqual(self.db.query(Flashcard).count(), 1)
        service.set_deck_active(self.db, self.deck.id, True)
        service.set_card_active(self.db, c.id, False)
        self.db.commit()
        self.assertEqual(service.session(self.db, self.deck.id, TODAY)["cards"], [])

    def test_today_and_search(self):
        self.card()
        with patch.object(ts, "generate_plan", return_value={"actions": []}):
            on = ts.build_today(self.db, now_utc=NOW_UTC, access=ModuleAccess({}))
        item = {it["id"]: it for it in on["timeline"]}[f"flashcard_deck:{self.deck.id}"]
        self.assertEqual((item["title"], item["href"]), ("Opakovat: Matice", f"/flashcards?deck={self.deck.id}&study=1"))
        self.assertIn("1 kartička k opakování", item["subtitle"])
        with patch.object(ts, "generate_plan", return_value={"actions": []}):
            off = ts.build_today(self.db, now_utc=NOW_UTC, access=ModuleAccess({"flashcards": False}))
        self.assertFalse(any(it["id"].startswith("flashcard") for sec in ("timeline", "attention", "upcoming")
                             for it in off[sec]))
        hits = ss.search(self.db, "determinant", access=ModuleAccess({}))["results"]
        self.assertIn("flashcard", [h["type"] for h in hits])
        self.assertNotIn("flashcard", [h["type"] for h in ss.search(self.db, "determinant", access=ModuleAccess({"flashcards": False}))["results"]])

    def test_registered_without_ai_context(self):
        m = mr.ModuleAccess({}).get("flashcards")
        self.assertTrue(m.implemented)
        self.assertNotIn("ai_context", m.capabilities)
        self.assertIn("flashcards.card.reviewed", m.event_types)


class FlashcardApiTestCase(unittest.TestCase):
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
        did = self.client.post("/flashcards/decks", json={"name": "Matice"}).json()["id"]
        self.assertEqual(self.client.post("/flashcards/decks", json={"name": " "}).status_code, 422)
        cid = self.client.post("/flashcards/cards", json={"deck_id": did, "front": "2×2 det?", "back": "ad − bc"}).json()["id"]
        self.assertEqual(self.client.post("/flashcards/cards", json={"deck_id": 999, "front": "a", "back": "b"}).status_code, 404)
        sess = self.client.get(f"/flashcards/decks/{did}/session").json()
        self.assertEqual([c["id"] for c in sess["cards"]], [cid])
        r = self.client.post(f"/flashcards/cards/{cid}/review", json={"grade": "good", "expected_reviews": 0})
        self.assertEqual((r.status_code, r.json()["interval_days"], r.json()["reviews_total"]), (200, 1, 1))
        self.assertEqual(self.client.post(f"/flashcards/cards/{cid}/review",
                                          json={"grade": "good", "expected_reviews": 0}).status_code, 409)
        self.assertEqual(self.client.post(f"/flashcards/cards/{cid}/review",
                                          json={"grade": "meh", "expected_reviews": 1}).status_code, 422)
        self.assertEqual(self.client.get(f"/flashcards/decks/{did}/session").json()["cards"], [])
        hist = self.client.get(f"/flashcards/cards/{cid}/reviews").json()
        self.assertEqual((hist["deck_id"], [h["grade"] for h in hist["reviews"]]), (did, ["good"]))
        self.assertEqual(self.client.put(f"/flashcards/cards/{cid}", json={"front": "det 2×2?", "back": "ad − bc"}).status_code, 200)
        self.assertEqual(self.client.get(f"/flashcards/decks/{did}").json()["cards"][0]["front"], "det 2×2?")
        self.assertEqual(self.client.post(f"/flashcards/decks/{did}/archive").status_code, 200)
        self.assertEqual(self.client.get("/flashcards").json()["archived_decks"][0]["id"], did)

    def test_disable_keeps_data_and_auth_applies(self):
        self.client.post("/flashcards/decks", json={"name": "Matice"})
        self.assertEqual(self.client.put("/modules/flashcards", json={"enabled": False}).status_code, 200)
        self.assertEqual(self.client.get("/flashcards").status_code, 404)
        self.assertEqual(self.client.put("/modules/flashcards", json={"enabled": True}).status_code, 200)
        self.assertEqual(len(self.client.get("/flashcards").json()["decks"]), 1)
        auth_service.AUTH_PIN_HASH = bcrypt.hashpw(self.PIN.encode(), bcrypt.gensalt(rounds=4)).decode()
        self.assertEqual(self.client.get("/flashcards").status_code, 401)


if __name__ == "__main__":
    unittest.main()
