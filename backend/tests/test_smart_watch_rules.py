"""Chytrá upozornění (Proactive Engine): zkouška bez procvičení, obnova předplatného, vynechaný návyk, úkol bez
naplánovaného času. Deterministicky; každé pravidlo vypínatelné přes stávající nastavení Hlídání."""
import os
import sys
import unittest
from datetime import date, datetime, timedelta

os.environ.setdefault("DATABASE_URL", "sqlite+pysqlite:///:memory:")
os.environ.setdefault("GROQ_API_KEY", "x")
BACKEND_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
if BACKEND_DIR not in sys.path:
    sys.path.insert(0, BACKEND_DIR)

from sqlalchemy import create_engine  # noqa: E402
from sqlalchemy.orm import sessionmaker  # noqa: E402
from sqlalchemy.pool import StaticPool  # noqa: E402

import proactive_engine as pe  # noqa: E402
from database import Base  # noqa: E402
from module_contracts import WatchContext  # noqa: E402
from module_registry import ModuleAccess  # noqa: E402
from models import Exam, Notification, Reminder, Subject  # noqa: E402
from modules.flashcards.models import Flashcard, FlashcardDeck, FlashcardReview  # noqa: E402
from modules.habits.models import Habit, HabitEntry  # noqa: E402
from modules.habits.watch import MISSED_RULE, missed_alerts  # noqa: E402
from modules.life_admin.models import LifeSubscription  # noqa: E402
from modules.life_admin.watch import RENEWAL_RULE, renewal_alerts  # noqa: E402
from modules.quizzes.models import QuizAttempt  # noqa: E402
from modules.school.models import ExamPrep, ExamPrepBlock  # noqa: E402
from modules.school.watch_practice import UNPRACTICED_RULE, unpracticed_alerts  # noqa: E402
from modules.tasks.integrations import UNSCHEDULED_RULE, unscheduled_alerts  # noqa: E402
from modules.tasks.models import PersonalTask  # noqa: E402
from time_utils import local_to_utc  # noqa: E402

TODAY = date(2026, 10, 12)  # pondělí
NOW = local_to_utc(datetime(2026, 10, 12, 10, 0))


def utc(day, h=12):
    return local_to_utc(datetime(2026, 10, day, h))


class Base_(unittest.TestCase):
    def setUp(self):
        self.engine = create_engine("sqlite+pysqlite:///:memory:", connect_args={"check_same_thread": False},
                                    poolclass=StaticPool)
        Base.metadata.create_all(bind=self.engine)
        self.db = sessionmaker(bind=self.engine)()
        self.access = ModuleAccess({})

    def tearDown(self):
        self.db.close()
        self.engine.dispose()

    def ctx(self, rule, **params):
        return WatchContext(db=self.db, today=TODAY, now=NOW, params={**rule.params, **params})

    def add(self, *rows):
        self.db.add_all(rows)
        self.db.commit()


class UnpracticedTestCase(Base_):
    def setUp(self):
        super().setUp()
        self.add(Subject(id=1, name="Fyzika"), Subject(id=2, name="Chemie"), Subject(id=3, name="Dějepis"),
                 Exam(id=1, title="Zápočet", subject_id=1, exam_date=TODAY + timedelta(days=2)),
                 Exam(id=2, title="Test", subject_id=2, exam_date=TODAY + timedelta(days=1)),
                 Exam(id=3, title="Daleko", subject_id=3, exam_date=TODAY + timedelta(days=10)),
                 Exam(id=4, title="Hotovo", subject_id=3, exam_date=TODAY + timedelta(days=1), status="passed"),
                 Exam(id=5, title="Dnes", subject_id=3, exam_date=TODAY))  # v den zkoušky už nehlásí

    def keys(self, **params):
        return [a.dedupe_key for a in unpracticed_alerts(self.ctx(UNPRACTICED_RULE, **params))]

    def test_soon_and_nothing_practiced(self):
        alerts = unpracticed_alerts(self.ctx(UNPRACTICED_RULE))
        self.assertEqual([a.dedupe_key for a in alerts], ["exam_unpracticed:2", "exam_unpracticed:1"])
        self.assertEqual((alerts[0].severity, alerts[1].severity), ("important", "warning"))
        self.assertEqual(alerts[0].title, "Zkouška zítra, nic neprocvičeno: Chemie: Test")
        self.assertIn("za 2 dny", alerts[1].title)
        self.assertEqual(self.keys(days_before=14), ["exam_unpracticed:2", "exam_unpracticed:1", "exam_unpracticed:3"])

    def test_prep_block_flashcards_or_quiz_count_as_practice(self):
        self.add(ExamPrep(id=1, exam_id=1, hours_needed=4),
                 ExamPrepBlock(prep_id=1, day=TODAY - timedelta(days=2), hours=1, done_at=utc(10)),
                 FlashcardDeck(id=1, name="Chemie", subject_id=2),
                 Flashcard(id=1, deck_id=1, front="a", back="b", due_on=TODAY),
                 FlashcardReview(card_id=1, reviewed_at=utc(11), reviewed_on=date(2026, 10, 11), grade="good",
                                 interval_before=0, interval_after=1, ease_before=2500, ease_after=2500,
                                 due_after=TODAY))
        self.assertEqual(self.keys(), [])

    def test_old_practice_or_disabled_module_does_not_count(self):
        self.add(QuizAttempt(question_count=3, subject_id=2, status="finished", started_at=utc(1), finished_at=utc(1)))
        self.assertIn("exam_unpracticed:2", self.keys(), "test před 11 dny je mimo okno 7 dní")
        self.add(QuizAttempt(question_count=3, subject_id=2, status="finished", started_at=utc(11), finished_at=utc(11)))
        self.assertNotIn("exam_unpracticed:2", self.keys())
        from unittest.mock import patch
        with patch("module_registry.current_access", return_value=ModuleAccess({"quizzes": False})):
            self.assertIn("exam_unpracticed:2", self.keys(), "vypnuté Testy se za procvičení nepočítají")

    def test_reminder_done_block_counts(self):
        self.add(Reminder(id=5, title="Blok", due_at=utc(10), status="done"),
                 ExamPrep(id=1, exam_id=2, hours_needed=2),
                 ExamPrepBlock(prep_id=1, day=TODAY - timedelta(days=1), hours=1, reminder_id=5))
        self.assertNotIn("exam_unpracticed:2", self.keys())


class RenewalTestCase(Base_):
    def test_tomorrow_without_amount(self):
        self.add(LifeSubscription(id=1, name="Streaming", amount_minor=19900, next_charge=TODAY + timedelta(days=1),
                                  cancel_by=TODAY + timedelta(days=1)),
                 LifeSubscription(id=2, name="Dnes", amount_minor=100, next_charge=TODAY),
                 LifeSubscription(id=3, name="Za týden", amount_minor=100, next_charge=TODAY + timedelta(days=7)),
                 LifeSubscription(id=4, name="Archiv", amount_minor=100, next_charge=TODAY + timedelta(days=1),
                                  active=False))
        alerts = renewal_alerts(self.ctx(RENEWAL_RULE))
        self.assertEqual([a.dedupe_key for a in alerts], ["subscription_renewal:1:2026-10-13"])
        a = alerts[0]
        self.assertEqual(a.title, "Předplatné se obnoví zítra: Streaming")
        self.assertIn("Zrušit jde do", a.message)
        self.assertNotIn("199", a.title + a.message, "částka do upozornění (a AI kontextu) nejde")
        self.assertEqual(a.expires_at, local_to_utc(datetime(2026, 10, 13)))
        self.assertEqual(len(renewal_alerts(self.ctx(RENEWAL_RULE, days_ahead=7))), 2)


class HabitMissedTestCase(Base_):
    def setUp(self):
        super().setUp()
        created = local_to_utc(datetime(2026, 9, 1, 8))
        self.add(Habit(id=1, name="Běh", created_at=created), Habit(id=2, name="Voda", created_at=created),
                 Habit(id=3, name="Nový", created_at=utc(10, 8)),
                 # Běh: naposledy 8. 10. → 9., 10., 11. vynechané (3 dny)
                 HabitEntry(habit_id=1, date=date(2026, 10, 8), state="done"),
                 # Voda: 10. 10. přeskočeno → výpadek jen 1 den
                 HabitEntry(habit_id=2, date=date(2026, 10, 10), state="skipped"))

    def test_missed_n_days_in_a_row(self):
        alerts = missed_alerts(self.ctx(MISSED_RULE))
        self.assertEqual([a.dedupe_key for a in alerts], ["habit_missed:1:2026-10-09"])
        self.assertEqual(alerts[0].title, "Návyk vynechaný 3 dny po sobě: Běh")
        self.assertEqual([a.dedupe_key for a in missed_alerts(self.ctx(MISSED_RULE, missed_days=2))],
                         ["habit_missed:1:2026-10-09", "habit_missed:3:2026-10-10"])

    def test_done_today_resolves(self):
        self.add(HabitEntry(habit_id=1, date=TODAY, state="done"))
        self.assertEqual(missed_alerts(self.ctx(MISSED_RULE)), [])

    def test_long_outage_keeps_identity_and_snooze_survives_next_day(self):
        """Regrese (Codex P2): výpadek delší než 60 dní nesmí den ode dne měnit klíč – odložení by se ztratilo."""
        self.add(Habit(id=4, name="Dlouhý", created_at=local_to_utc(datetime(2026, 1, 1, 8))),
                 HabitEntry(habit_id=4, date=date(2026, 3, 1), state="missed"))
        keys = [a.dedupe_key for a in missed_alerts(self.ctx(MISSED_RULE)) if a.source_id == 4]
        self.assertEqual(keys, ["habit_missed:4:2026-01-01"])
        only = ModuleAccess({m: False for m in ("school", "life_admin", "tasks")})
        pe.run(self.db, today=TODAY, now=NOW, force=True, access=only)
        self.db.commit()
        n = self.db.query(Notification).filter(Notification.source_id == 4).one()
        pe.snooze(self.db, n.id, 24 * 7, now=NOW)
        self.db.commit()
        pe.run(self.db, today=TODAY + timedelta(days=1), now=NOW + timedelta(days=1), force=True, access=only)
        self.db.commit()
        rows = self.db.query(Notification).filter(Notification.source_id == 4).all()
        self.assertEqual(len(rows), 1, "stejný výpadek = stále jedno upozornění")
        self.assertIsNone(rows[0].resolved_at)
        self.assertEqual(rows[0].snoozed_until, NOW + timedelta(days=7))


class UnscheduledTestCase(Base_):
    def test_due_soon_without_reminder(self):
        self.add(Reminder(id=1, title="Čas na úkol", due_at=utc(12, 15), status="scheduled"),
                 PersonalTask(id=1, title="Dnes bez času", due_on=TODAY),
                 PersonalTask(id=2, title="Zítra bez času", due_on=TODAY + timedelta(days=1)),
                 PersonalTask(id=3, title="S připomínkou", due_on=TODAY, reminder_id=1),
                 PersonalTask(id=4, title="Po termínu", due_on=TODAY - timedelta(days=1)),
                 PersonalTask(id=5, title="Za týden", due_on=TODAY + timedelta(days=7)),
                 PersonalTask(id=6, title="Hotový", due_on=TODAY, status="done", completed_at=NOW))
        alerts = unscheduled_alerts(self.ctx(UNSCHEDULED_RULE))
        self.assertEqual([(a.dedupe_key, a.severity) for a in alerts],
                         [("task_unscheduled:1:2026-10-12", "warning"), ("task_unscheduled:2:2026-10-13", "info")])
        self.assertEqual(alerts[1].title, "Úkol na zítra bez naplánovaného času: Zítra bez času")
        self.assertEqual(len(unscheduled_alerts(self.ctx(UNSCHEDULED_RULE, days_ahead=0))), 1)


class EngineTestCase(Base_):
    NEW = ("school.exam_unpracticed", "life_admin.renewal_soon", "habits.missed_days", "tasks.due_unscheduled")

    def test_rules_registered_switchable_and_run_through_engine(self):
        overview = {r["id"]: r for r in pe.rules_overview(self.db, NOW, access=self.access)}
        for rid in self.NEW:
            self.assertIn(rid, overview)
            self.assertTrue(overview[rid]["enabled"])
        self.add(PersonalTask(id=1, title="Dnes bez času", due_on=TODAY))
        pe.run(self.db, today=TODAY, now=NOW, force=True, access=self.access)
        self.db.commit()
        open_ = self.db.query(Notification).filter(Notification.rule_id == "tasks.due_unscheduled",
                                                   Notification.resolved_at.is_(None)).all()
        self.assertEqual(len(open_), 1)
        pe.update_rule(self.db, "tasks.due_unscheduled", enabled=False)
        pe.run(self.db, today=TODAY, now=NOW, force=True, access=self.access)
        self.db.commit()
        self.db.refresh(open_[0])
        self.assertEqual(open_[0].resolution, "rule_disabled", "vypnuté pravidlo své upozornění vyřeší")

    def test_disabled_module_rules_not_evaluated(self):
        off = ModuleAccess({"habits": False, "life_admin": False})
        ids = {r.id for _o, r in pe.available_rules(off)}
        self.assertNotIn("habits.missed_days", ids)
        self.assertNotIn("life_admin.renewal_soon", ids)
        self.assertIn("school.exam_unpracticed", ids)


if __name__ == "__main__":
    unittest.main()
