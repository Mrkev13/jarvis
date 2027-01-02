"""MRK-145: školní termíny z Moodlu do Google kalendáře „Standa Hub“ – fake Google klient, žádná síť, žádný model.

Pokrývá: vytvoření (s časem i celodenní), změnu termínu, zrušení, zmizení ze zdroje, ztrátu předmětu, vypnutí
kategorie, allowlist (jen Moodle + předmět; ne Google, ne ruční zkoušky/úkoly, ne opakované), retry bez duplikátu,
přepsání ruční úpravy, výpadek s kategorií a prodlevou, vypnutý Kalendář, oddělení od rozvrhu a že token ani obsah
zadání nejsou v odpovědích API ani v logu."""
import json
import logging
import os
import sys
import tempfile
import unittest
from datetime import date, datetime, timedelta, timezone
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
import school_google_calendar as sg  # noqa: E402
from database import Base  # noqa: E402
from models import ActivityLog, Assignment, CalendarEvent, CalendarGoogleLink, CalendarSource, Exam, Subject  # noqa: E402
from modules.calendar import google_projection as gp  # noqa: E402
from modules.calendar import google_write as gw  # noqa: E402
from modules.calendar import service as cal_service  # noqa: E402
from modules.calendar import timetable  # noqa: E402
from modules.school.models import StudyCourse  # noqa: E402
from tests.fakes import FakeGoogleCalendar  # noqa: E402

SECRETS = (FakeGoogleCalendar.REFRESH, FakeGoogleCalendar.ACCESS, "client-SECRET")
CAL = "hub1@group.calendar.google.com"
NOW = datetime(2026, 10, 12, 8, tzinfo=timezone.utc)
SECRET_TEXT = "TAJNE-ZADANI-obsah"


def vevent(uid, summary, start, categories=("PRA101",), end=None, extra=""):
    cats = "".join(f"CATEGORIES:{c}\r\n" for c in categories)
    dtend = f"DTEND:{end or start}\r\n" if not start.startswith(";") else f"DTEND{end}\r\n"
    dtstart = f"DTSTART:{start}\r\n" if not start.startswith(";") else f"DTSTART{start}\r\n"
    return (f"BEGIN:VEVENT\r\nUID:{uid}\r\nSUMMARY:{summary}\r\n{dtstart}{dtend}DTSTAMP:20261001T000000Z\r\n"
            f"DESCRIPTION:{SECRET_TEXT}\r\nLOCATION:Učebna S5\r\n{cats}{extra}END:VEVENT\r\n")


def ics(*events):
    return ("BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Synthetic//Moodle//CS\r\n" + "".join(events)
            + "END:VCALENDAR\r\n").encode()


QUIZ = vevent("quiz@moodle", "Test 1 se zavírá", "20261014T200000Z")
ESSAY = vevent("essay@moodle", "Esej – odevzdání", ";VALUE=DATE:20261016", end=";VALUE=DATE:20261017")
UNMAPPED = vevent("eng@moodle", "Quiz closes", "20261015T100000Z", ("ENG2",))
PLAIN = vevent("plain@moodle", "Uživatelská událost", "20261013T090000Z", ())
WEEKLY = vevent("weekly@moodle", "Konzultace", "20261013T090000Z", extra="RRULE:FREQ=WEEKLY;COUNT=5\r\n")
FEED = ics(QUIZ, ESSAY, UNMAPPED, PLAIN, WEEKLY)


class SchoolBase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self._env = patch.dict(os.environ, {"GOOGLE_OAUTH_CLIENT_ID": "client-id",
                                            "GOOGLE_OAUTH_CLIENT_SECRET": "client-SECRET",
                                            "GOOGLE_CALENDAR_STATE_FILE": os.path.join(self.tmp.name, "g.json"),
                                            "GOOGLE_CALENDAR_HUB_URL": "https://hub.example/"})
        self._env.start()
        self.google = FakeGoogleCalendar()
        self.google.calendars[CAL] = "Standa Hub"
        self._client = patch.object(gw, "_client", self.google)
        self._client.start()
        gw.save_state({"refresh_token": FakeGoogleCalendar.REFRESH, "calendar_id": CAL})
        self.engine = create_engine("sqlite+pysqlite:///:memory:", connect_args={"check_same_thread": False},
                                    poolclass=StaticPool)
        Base.metadata.create_all(bind=self.engine)
        self.Session = sessionmaker(bind=self.engine, autocommit=False, autoflush=False)
        self.db = self.Session()
        self.law = Subject(name="Právo", code="PRA", active=True)
        self.db.add(self.law)
        self.db.flush()
        self.course = StudyCourse(source="moodle", external_id="1", name="Právo I", short_name="PRA101",
                                  subject_id=self.law.id)
        self.db.add_all([self.course, StudyCourse(source="moodle", external_id="2", name="English", short_name="ENG2")])
        self.source = CalendarSource(kind="ics", name="Moodle", config_key="moodle", enabled=True,
                                     timezone="Europe/Prague")
        self.db.add(self.source)
        self.db.commit()
        self.feed(FEED)

    def tearDown(self):
        self.db.close()
        self._client.stop()
        self._env.stop()
        self.engine.dispose()
        self.tmp.cleanup()

    def feed(self, data, now=NOW):
        cal_service.import_ics(self.db, self.source, data, now=now)
        self.db.commit()

    def uid(self, uid):
        return self.db.query(CalendarEvent).filter_by(external_uid=uid).one()

    def gid(self, uid):
        return gp.google_event_id(sg.KIND, self.uid(uid).id)

    def sync(self, **kw):
        kw.setdefault("manual", True)
        result = sg.sync(self.db, **kw)
        self.db.commit()
        return result

    def enable(self):
        sg.enable(self.db)
        self.db.commit()
        return self.sync()

    def activity(self, action):
        return [a.summary for a in self.db.query(ActivityLog).filter(ActivityLog.action_type == action)
                .order_by(ActivityLog.id).all()]

    def writes(self):
        return len([c for c in self.google.calls if c[0] in ("insert_event", "update_event", "delete_event")])


class SchoolProjectionTestCase(SchoolBase):
    def test_enable_creates_timed_and_all_day_deadlines_without_assignment_content(self):
        result = self.enable()
        self.assertEqual(result["created"], 2)
        active = self.google.active()
        self.assertEqual(set(active), {self.gid("quiz@moodle"), self.gid("essay@moodle")})
        quiz = active[self.gid("quiz@moodle")]
        self.assertEqual(quiz["summary"], "Test 1 se zavírá")
        self.assertEqual(quiz["start"], {"dateTime": "2026-10-14T22:00:00+02:00", "timeZone": "Europe/Prague"})
        self.assertEqual(quiz["reminders"], {"useDefault": False, "overrides": []})
        self.assertEqual(quiz["extendedProperties"]["private"],
                         {"hub_kind": "school_deadline", "hub_id": str(self.uid("quiz@moodle").id)})
        self.assertEqual(quiz["description"],
                         f"Právo · Standa Hub: https://hub.example/calendar?event={self.uid('quiz@moodle').id}")
        self.assertNotIn("location", quiz)
        self.assertNotIn(SECRET_TEXT, json.dumps(active, ensure_ascii=False), "obsah zadání do Googlu nejde")
        essay = active[self.gid("essay@moodle")]
        self.assertEqual((essay["start"], essay["end"]), ({"date": "2026-10-16"}, {"date": "2026-10-17"}))
        self.assertEqual(self.activity("google_projection_on"), ["Školní termíny do Google Kalendáře zapnuty"])
        self.assertEqual(self.activity("google_sync"), ["Google Kalendář – školní termíny: vytvořeno 2"])
        before = self.writes()
        again = self.sync(full=False)
        self.assertEqual((again["created"], again["updated"], again["deleted"]), (0, 0, 0))
        self.assertEqual(self.writes(), before, "beze změny v Hubu se do Googlu nic nezapisuje")
        self.assertEqual(self.activity("google_sync"), ["Google Kalendář – školní termíny: vytvořeno 2"])

    def test_allowlist_only_moodle_deadlines_of_subjects(self):
        self.assertEqual(sg.CATEGORIES, ("school_deadline",))
        google = CalendarSource(kind="ics", name="Google", config_key="google", enabled=True, timezone="Europe/Prague")
        self.db.add(google)
        self.db.add_all([Exam(title="Zkouška z práva", subject_id=self.law.id, exam_date=date(2026, 10, 20),
                              status="upcoming"),
                         Assignment(title="Ruční úkol", subject_id=self.law.id, due_date=date(2026, 10, 21))])
        self.db.commit()
        cal_service.import_ics(self.db, google, ics(vevent("g@google.com", "Soukromé", "20261014T100000Z")), now=NOW)
        self.db.commit()
        self.enable()
        titles = sorted(e["summary"] for e in self.google.active().values())
        self.assertEqual(titles, ["Esej – odevzdání", "Test 1 se zavírá"],
                         "ne kurz bez předmětu, ne bez CATEGORIES, ne opakované, ne Google, ne ruční zkoušky/úkoly")

    def test_changed_cancelled_and_vanished_deadlines(self):
        self.enable()
        moved = vevent("quiz@moodle", "Test 1 se zavírá", "20261015T200000Z", extra="SEQUENCE:1\r\n")
        self.feed(ics(moved, ESSAY, UNMAPPED, PLAIN, WEEKLY), now=NOW + timedelta(hours=1))
        result = self.sync(full=False)
        self.assertEqual(result["updated"], 1)
        self.assertEqual(self.google.active()[self.gid("quiz@moodle")]["start"]["dateTime"], "2026-10-15T22:00:00+02:00")
        cancelled = vevent("quiz@moodle", "Test 1 se zavírá", "20261015T200000Z", extra="SEQUENCE:2\r\nSTATUS:CANCELLED\r\n")
        self.feed(ics(cancelled, ESSAY, UNMAPPED, PLAIN, WEEKLY), now=NOW + timedelta(hours=2))
        self.assertEqual(self.sync(full=False)["deleted"], 1)
        self.assertNotIn(self.gid("quiz@moodle"), self.google.active())
        self.feed(ics(cancelled, UNMAPPED, PLAIN, WEEKLY), now=NOW + timedelta(hours=3))  # esej z feedu zmizela
        self.assertEqual(self.sync(full=False)["deleted"], 1)
        self.assertEqual(self.google.active(), {})
        self.assertEqual(self.db.query(CalendarGoogleLink).filter_by(kind=sg.KIND, status="active").count(), 0)
        self.feed(FEED, now=NOW + timedelta(hours=4))  # vrátila se → znovu zapsat (stejné ID, žádný duplikát)
        self.sync(full=False)
        self.assertIn(self.gid("essay@moodle"), self.google.active())

    def test_subject_unmapped_removes_deadlines(self):
        self.enable()
        self.course.subject_id = None
        self.db.commit()
        self.assertEqual(self.sync(full=False)["deleted"], 2)
        self.assertEqual(self.google.active(), {})

    def test_disable_category_deletes_its_events_and_leftovers_after_outage(self):
        self.enable()
        sg.disable(self.db)
        self.db.commit()
        self.google.fail["delete_event"] = "unavailable"
        with self.assertRaises(sg.ProjectionError):
            self.sync()
        self.db.commit()
        self.assertEqual(len(self.google.active()), 2, "výpadek: nic se nesmazalo, odkazy zůstaly aktivní")
        self.assertEqual(self.db.query(CalendarGoogleLink).filter_by(kind=sg.KIND, status="active").count(), 2)
        self.sync()
        self.assertEqual(self.google.active(), {})
        self.assertEqual(self.activity("google_projection_off"),
                         ["Školní termíny do Google Kalendáře vypnuty – mažu 2 událostí"])
        self.assertEqual(self.sync()["reason"], "disabled")

    def test_retry_after_lost_response_does_not_duplicate(self):
        body = sg.desired(self.db)[self.uid("quiz@moodle").id]
        self.google.events[body["id"]] = {**body, "iCalUID": f"{body['id']}@google.com", "etag": '"old"'}
        self.enable()
        self.assertEqual(len(self.google.active()), 2)
        self.assertIn(("update_event",), self.google.calls, "insert → 409 → update")

    def test_full_compare_overwrites_manual_edit_and_removes_foreign_hub_events(self):
        self.enable()
        self.google.edit_manually(self.gid("quiz@moodle"), summary="přejmenováno v Googlu")
        stray = gp.google_event_id(sg.KIND, 99999)
        self.google.events[stray] = {"id": stray, "status": "confirmed", "etag": '"x"', "iCalUID": "x@google.com",
                                     "extendedProperties": {"private": {"hub_kind": sg.KIND, "hub_id": "99999"}}}
        result = self.sync(full=True)
        self.assertEqual((result["overwritten"], result["deleted"]), (1, 1))
        self.assertEqual(self.google.active()[self.gid("quiz@moodle")]["summary"], "Test 1 se zavírá")
        self.assertNotIn(stray, self.google.active())

    def test_outage_records_category_and_backoff_without_false_success(self):
        sg.enable(self.db)
        self.db.commit()
        self.google.fail["insert_event"] = "unavailable"
        with self.assertRaises(sg.ProjectionError) as err:
            self.sync(now=NOW)
        self.db.commit()
        self.assertEqual(err.exception.category, "unavailable")
        st = sg.status(self.db)
        self.assertEqual((st["error"], st["last_sync_at"]), ("unavailable", None))
        self.assertGreater(st["pending"], 0)
        self.assertEqual(self.sync(manual=False, now=NOW + timedelta(minutes=1))["reason"], "backoff")
        self.assertEqual(len(self.activity("google_sync_failed")), 1)
        self.sync(now=NOW + timedelta(minutes=2))
        st = sg.status(self.db)
        self.assertEqual((st["error"], st["pending"], st["linked"]), (None, 0, 2))

    def test_enable_requires_connection(self):
        gw.save_state({"calendar_id": CAL})
        with self.assertRaises(gw.GoogleWriteError) as err:
            sg.enable(self.db)
        self.assertEqual(err.exception.category, "not_connected")

    def test_timetable_projection_is_separate(self):
        entry = timetable.create_entry(self.db, {"subject_id": self.law.id, "kind": "lecture", "weekday": 0,
                                                 "start": "09:00", "end": "10:30", "valid_from": "2026-10-12",
                                                 "valid_until": "2026-12-31", "room": "S5"})
        self.db.commit()
        gp.enable(self.db)
        self.db.commit()
        gp.sync(self.db, manual=True)
        self.db.commit()
        self.enable()
        self.assertEqual(len(self.google.active()), 3)
        sg.disable(self.db)
        self.db.commit()
        self.sync()
        gp.sync(self.db, manual=True, full=True)
        self.db.commit()
        self.assertEqual(set(self.google.active()), {gp.google_event_id("timetable", entry["id"])},
                         "vypnutí termínů nesmaže rozvrh a úplné porovnání rozvrhu nesmaže termíny")

    def test_ics_import_does_not_take_back_projected_deadlines(self):
        self.enable()
        uids = {link.ical_uid for link in self.db.query(CalendarGoogleLink).filter_by(kind=sg.KIND)}
        self.assertTrue(uids <= gp.projected_uids(self.db))

    def test_scheduled_job_skips_when_calendar_module_disabled(self):
        import scheduler_service
        owner, job = next((o, j) for o, j in mr.all_contributions("interval_jobs")
                          if j.name == "standa_hub_google_calendar_school")
        self.assertEqual(owner, "school")
        sg.enable(self.db)
        self.db.commit()
        self.google.calls.clear()
        mr.invalidate_cache()
        self.addCleanup(mr.invalidate_cache)
        with patch.object(mr, "SessionLocal", self.Session), patch("database.SessionLocal", self.Session), \
                patch.dict(os.environ, {"MODULE_CALENDAR_ENABLED": "false"}):
            mr.invalidate_cache()
            scheduler_service.run_interval_job(owner, job)
        self.assertEqual(self.google.calls, [], "vypnutý Kalendář = Google se nevolá")
        with patch.object(mr, "SessionLocal", self.Session), patch("database.SessionLocal", self.Session):
            mr.invalidate_cache()
            scheduler_service.run_interval_job(owner, job)
        self.assertEqual(len(self.google.active()), 2)

    def test_hub_link_without_configured_url_is_a_path(self):
        with patch.dict(os.environ, {"GOOGLE_CALENDAR_HUB_URL": ""}):
            self.assertEqual(sg.hub_link(7), "/calendar?event=7")


class SchoolProjectionApiTestCase(SchoolBase):
    def setUp(self):
        super().setUp()
        self._orig = (auth_service.SessionLocal, main.SessionLocal, database.SessionLocal, auth_service.AUTH_PIN_HASH)
        auth_service.SessionLocal = main.SessionLocal = database.SessionLocal = self.Session
        auth_service.AUTH_PIN_HASH = ""
        mr.invalidate_cache()
        self._db_patch = patch.object(mr, "SessionLocal", self.Session)
        self._db_patch.start()
        self.client = TestClient(main.app)

    def tearDown(self):
        self._db_patch.stop()
        mr.invalidate_cache()
        (auth_service.SessionLocal, main.SessionLocal, database.SessionLocal, auth_service.AUTH_PIN_HASH) = self._orig
        super().tearDown()

    def test_flow_and_outage_without_token_in_responses_or_logs(self):
        bodies = []
        with self.assertLogs("standa_hub", level=logging.DEBUG) as logs:
            logging.getLogger("standa_hub").debug("start")
            r = self.client.get("/school/google-calendar")
            bodies.append(r.text)
            self.assertEqual((r.status_code, r.json()["enabled"], r.json()["connected"]), (200, False, True))
            r = self.client.post("/school/google-calendar/enable")
            bodies.append(r.text)
            self.assertEqual((r.status_code, r.json()["enabled"], r.json()["linked"]), (200, True, 2))
            self.google.fail["access_token"] = "unavailable"
            r = self.client.post("/school/google-calendar/sync")
            bodies.append(r.text)
            self.assertEqual((r.status_code, r.json()["detail"]["category"]), (503, "unavailable"))
            r = self.client.get("/school/google-calendar")
            bodies.append(r.text)
            self.assertEqual((r.json()["error"], r.json()["error_text"]), ("unavailable", gw.ERROR_TEXT["unavailable"]))
            r = self.client.post("/school/google-calendar/sync")
            bodies.append(r.text)
            self.assertEqual((r.status_code, r.json()["error"]), (200, None))
            r = self.client.post("/school/google-calendar/disable")
            bodies.append(r.text)
            self.assertEqual((r.json()["enabled"], r.json()["linked"]), (False, 0))
        self.assertEqual(self.google.active(), {})
        text = "\n".join(bodies + logs.output)
        for secret in (*SECRETS, SECRET_TEXT):
            self.assertNotIn(secret, text)
        self.assertNotIn(CAL, "\n".join(bodies), "ID kalendáře ven nejde")

    def test_calendar_module_off_refuses(self):
        mr.invalidate_cache()
        with patch.dict(os.environ, {"MODULE_CALENDAR_ENABLED": "false"}):
            mr.invalidate_cache()
            r = self.client.post("/school/google-calendar/enable")
        mr.invalidate_cache()
        self.assertEqual((r.status_code, r.json()["detail"]["category"]), (409, "calendar_disabled"))
        self.assertEqual(self.google.active(), {})


if __name__ == "__main__":
    unittest.main()
