"""MRK-144: projekce rozvrhu do Google kalendáře „Standa Hub“ – fake Google klient, žádná síť, žádný model.

Pokrývá: deterministické ID a idempotenci, retry po výpadku bez duplikátu, hodinu ob týden, výjimky jako instance
(zrušení, přesun, obnovení), přepsání ruční úpravy při úplném porovnání, mazání (hodina, vypnutí), `invalid_grant`,
„Google nedostupný“ s kategorií bez falešného úspěchu, ochranu proti zpětnému ICS importu podle skutečného iCalUID
a že token není v odpovědích API ani v logu."""
import json
import logging
import os
import sys
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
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
from models import ActivityLog, CalendarEvent, CalendarGoogleLink, CalendarSource, Subject  # noqa: E402
from modules.calendar import google_projection as gp  # noqa: E402
from modules.calendar import google_write as gw  # noqa: E402
from modules.calendar import service as cal_service  # noqa: E402
from modules.calendar import timetable  # noqa: E402
from tests.fakes import FakeGoogleCalendar  # noqa: E402

SECRETS = (FakeGoogleCalendar.REFRESH, FakeGoogleCalendar.ACCESS, "client-SECRET")
CAL = "hub1@group.calendar.google.com"
T0 = datetime(2027, 2, 15, 7, 0, tzinfo=timezone.utc)


class ProjectionBase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.state_path = os.path.join(self.tmp.name, "google-calendar.json")
        self._env = patch.dict(os.environ, {"GOOGLE_OAUTH_CLIENT_ID": "client-id", "GOOGLE_OAUTH_CLIENT_SECRET": "client-SECRET",
                                            "GOOGLE_CALENDAR_STATE_FILE": self.state_path})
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
        self.subject = Subject(name="Lineární algebra")
        self.db.add(self.subject)
        self.db.commit()

    def tearDown(self):
        self.db.close()
        self._client.stop()
        self._env.stop()
        self.engine.dispose()
        self.tmp.cleanup()

    def entry(self, **kw):
        data = {"subject_id": self.subject.id, "kind": "lecture", "weekday": 0, "start": "09:00", "end": "10:30",
                "valid_from": "2027-02-15", "valid_until": "2027-05-31", "room": "S5", **kw}
        e = timetable.create_entry(self.db, data)
        self.db.commit()
        return e

    def sync(self, **kw):
        kw.setdefault("manual", True)
        result = gp.sync(self.db, **kw)
        self.db.commit()
        return result

    def enable(self):
        gp.enable(self.db)
        self.db.commit()
        return self.sync()

    def activity(self, action):
        return [a.summary for a in self.db.query(ActivityLog).filter(ActivityLog.action_type == action)
                .order_by(ActivityLog.id).all()]


class ProjectionTestCase(ProjectionBase):
    def test_enable_writes_recurring_event_with_stable_id_and_is_idempotent(self):
        e = self.entry()
        result = self.enable()
        self.assertEqual(result["created"], 1)
        event_id = gp.google_event_id("timetable", e["id"])
        self.assertEqual(event_id, gp.google_event_id("timetable", e["id"]))
        self.assertRegex(event_id, r"^[a-v0-9]{5,1024}$")
        ev = self.google.active()[event_id]
        self.assertEqual(ev["summary"], "Lineární algebra")
        self.assertEqual(ev["location"], "S5")
        self.assertTrue(ev["recurrence"][0].startswith("RRULE:FREQ=WEEKLY;UNTIL="))
        self.assertEqual(ev["reminders"], {"useDefault": False, "overrides": []})
        self.assertEqual(ev["extendedProperties"]["private"], {"hub_kind": "timetable", "hub_id": str(e["id"])})
        self.assertEqual(ev["start"]["timeZone"], "Europe/Prague")
        link = self.db.query(CalendarGoogleLink).one()
        self.assertEqual((link.ical_uid, link.status), (f"{event_id}@google.com", "active"))
        writes = len([c for c in self.google.calls if c[0] in ("insert_event", "update_event")])
        again = self.sync(full=False)
        self.assertEqual((again["created"], again["updated"]), (0, 0))
        self.assertEqual(writes, len([c for c in self.google.calls if c[0] in ("insert_event", "update_event")]),
                         "beze změny v Hubu se nic nezapisuje")
        self.assertEqual(self.activity("google_projection_on"), ["Projekce rozvrhu do Google Kalendáře zapnuta"])
        self.assertEqual(self.activity("google_sync"), ["Google Kalendář – rozvrh: vytvořeno 1"])

    def test_every_other_week_and_change_from_domain_events(self):
        self.enable()
        e = self.entry(every=2, week_anchor="2027-02-22", weekday=2)
        result = self.sync(full=False)
        self.assertEqual(result["created"], 1, "nová hodina přijde z doménové události calendar.event.created")
        ev = self.google.active()[gp.google_event_id("timetable", e["id"])]
        self.assertIn("INTERVAL=2", ev["recurrence"][0])
        timetable.update_entry(self.db, e["id"], {"subject_id": self.subject.id, "kind": "seminar", "weekday": 2,
                                                  "start": "11:00", "end": "12:30", "valid_from": "2027-02-15",
                                                  "valid_until": "2027-05-31", "every": 2, "week_anchor": "2027-02-22"})
        self.db.commit()
        self.assertEqual(self.sync(full=False)["updated"], 1)
        self.assertTrue(self.google.active()[gp.google_event_id("timetable", e["id"])]["start"]["dateTime"].endswith("T11:00:00+01:00"))

    def test_exceptions_are_written_as_instances_and_restore(self):
        e = self.entry()
        self.enable()
        eid = gp.google_event_id("timetable", e["id"])
        timetable.set_exception(self.db, e["id"], {"date": "2027-03-01", "action": "cancel"})
        timetable.set_exception(self.db, e["id"], {"date": "2027-03-08", "action": "move", "new_date": "2027-03-09",
                                                   "start": "13:00", "end": "14:30"})
        self.db.commit()
        self.assertEqual(self.sync(full=False)["updated"], 1)
        cancelled = self.google.instances[(eid, "20270301T080000Z")]
        moved = self.google.instances[(eid, "20270308T080000Z")]
        self.assertEqual(cancelled["status"], "cancelled")
        self.assertEqual((moved["status"], moved["start"]["dateTime"]), ("confirmed", "2027-03-09T13:00:00+01:00"))
        timetable.clear_exception(self.db, e["id"], "2027-03-01")
        self.db.commit()
        self.sync(full=False)
        restored = self.google.instances[(eid, "20270301T080000Z")]
        self.assertEqual((restored["status"], restored["start"]["dateTime"]), ("confirmed", "2027-03-01T09:00:00+01:00"))
        link = self.db.query(CalendarGoogleLink).one()
        self.assertEqual(json.loads(link.exception_keys), ["2027-03-08T08:00:00+00:00"])
        self.assertEqual(link.etag, self.google.events[eid]["etag"], "etag série až po zápisu výjimek")

    def test_outage_keeps_queue_position_backs_off_and_retry_creates_no_duplicate(self):
        self.enable()
        cursor = gp._state(self.db).cursor_event_id
        e = self.entry()
        eid = gp.google_event_id("timetable", e["id"])
        self.google.fail["insert_event"] = "unavailable"
        with self.assertRaises(gw.GoogleWriteError) as err:
            gp.sync(self.db, manual=True, full=False)
        self.db.commit()
        self.assertEqual(err.exception.category, "unavailable")
        self.assertEqual(gp._state(self.db).cursor_event_id, cursor, "při chybě se pozice ve frontě neposouvá")
        st = gp.status(self.db)
        self.assertEqual((st["error"], st["pending"]), ("unavailable", 1))
        self.assertIn("Google nedostupný (unavailable)", self.activity("google_sync_failed")[0])
        # scheduler během prodlevy nic nezkouší, ruční běh ano
        now = datetime.now(timezone.utc)
        self.assertEqual(gp.sync(self.db, now=now)["reason"], "backoff")
        # zápis v Googlu prošel, ale odpověď se ztratila → další běh dostane 409 a přejde na update (bez duplikátu)
        self.google.insert_event(FakeGoogleCalendar.ACCESS, CAL, {"id": eid, "summary": "rozpracováno"})
        result = self.sync(full=False)
        self.assertEqual(result["created"], 1)
        self.assertEqual(list(self.google.active()), [eid])
        self.assertEqual(self.google.active()[eid]["summary"], "Lineární algebra")
        self.assertGreater(gp._state(self.db).cursor_event_id, cursor)
        self.assertIsNone(gp.status(self.db)["error"])
        self.assertEqual(len(self.activity("google_sync_failed")), 1)

    def test_repeated_failures_log_once_and_backoff_grows(self):
        self.enable()
        self.entry()
        for _ in range(3):
            self.google.fail["insert_event"] = "rate_limited"
            with self.assertRaises(gw.GoogleWriteError):
                gp.sync(self.db, manual=True, full=False)
            self.db.commit()
        self.assertEqual(len(self.activity("google_sync_failed")), 1, "Aktivita jen při prvním selhání v řadě")
        row = self.db.get(gp.IntegrationSyncState, gp.STATUS_KEY)
        delay = gp.next_attempt_at(self.db) - row.last_failure_at.replace(tzinfo=timezone.utc)
        self.assertEqual(delay, timedelta(minutes=20))

    def test_full_compare_overwrites_manual_edit_and_removes_foreign_events(self):
        e = self.entry()
        self.enable()
        eid = gp.google_event_id("timetable", e["id"])
        self.google.edit_manually(eid, summary="Přejmenováno v Googlu")
        stray = gp.google_event_id("timetable", 999)
        self.google.events[stray] = {"id": stray, "status": "confirmed", "etag": "e",
                                     "extendedProperties": {"private": {"hub_kind": "timetable", "hub_id": "999"}}}
        result = self.sync(full=True)
        self.assertEqual((result["overwritten"], result["deleted"]), (1, 1))
        self.assertEqual(self.google.active()[eid]["summary"], "Lineární algebra")
        self.assertNotIn(stray, self.google.active())
        self.assertIn("přepsáno 1", self.activity("google_sync")[-1])
        # bez další ruční úpravy už nic nepřepisuje (ani upravené výskyty v seznamu nejsou „cizí“)
        timetable.set_exception(self.db, e["id"], {"date": "2027-03-01", "action": "cancel"})
        self.db.commit()
        self.sync(full=False)
        again = self.sync(full=True)
        self.assertEqual((again["overwritten"], again["deleted"]), (0, 0))

    def test_full_compare_recreates_event_deleted_in_google(self):
        e = self.entry()
        self.enable()
        eid = gp.google_event_id("timetable", e["id"])
        self.google.delete_event(FakeGoogleCalendar.ACCESS, CAL, eid)
        self.assertEqual(self.sync(full=True)["overwritten"], 1)
        self.assertIn(eid, self.google.active())

    def test_removed_lesson_and_disable_delete_events(self):
        e1, e2 = self.entry(), self.entry(weekday=3)
        self.enable()
        timetable.delete_entry(self.db, e1["id"])
        self.db.commit()
        self.assertEqual(self.sync(full=False)["deleted"], 1)
        self.assertEqual(list(self.google.active()), [gp.google_event_id("timetable", e2["id"])])
        st = gp.disable(self.db)
        self.db.commit()
        self.assertFalse(st["enabled"])
        self.assertIn("mažu 1 událostí", self.activity("google_projection_off")[0])
        self.google.fail["delete_event"] = "unavailable"  # výpadek při mazání → dosmaže další běh
        with self.assertRaises(gw.GoogleWriteError):
            gp.sync(self.db, manual=True)
        self.db.commit()
        self.assertEqual(len(self.google.active()), 1)
        self.sync()
        self.assertEqual(self.google.active(), {})
        self.assertEqual({lk.status for lk in self.db.query(CalendarGoogleLink)}, {"deleted"})
        self.assertEqual(self.sync()["reason"], "disabled")

    def test_invalid_grant_disconnects_and_stops(self):
        self.entry()
        self.enable()
        self.google.revoked = True
        self.entry(weekday=4)
        with self.assertRaises(gw.GoogleWriteError) as err:
            gp.sync(self.db, manual=True, full=False)
        self.db.commit()
        self.assertEqual(err.exception.category, "invalid_grant")
        self.assertFalse(gw.status(self.db)["connected"])
        self.assertEqual(gp.status(self.db)["error"], "invalid_grant")
        self.assertEqual(self.sync()["reason"], "not_connected", "bez tokenu se nic nezkouší")
        self.assertIn("odvolán", " ".join(self.activity("google_disconnected")))

    def test_scheduled_job_respects_disabled_calendar_module(self):
        """Review #283: vypnutý modul Kalendář = naplánovaná synchronizace nic neodešle; po zapnutí dožene frontu."""
        import scheduler_service
        owner, job = next((o, j) for o, j in mr.all_contributions("interval_jobs") if j.name == "standa_hub_google_calendar")
        self.assertEqual(owner, "calendar")

        def run_job():
            with patch("database.SessionLocal", self.Session):
                return scheduler_service.run_interval_job(owner, job)
        self.enable()
        self.entry(weekday=3)
        self.google.calls.clear()
        mr.invalidate_cache()
        self.addCleanup(mr.invalidate_cache)
        with patch.object(mr, "SessionLocal", self.Session), \
                patch.dict(os.environ, {"MODULE_CALENDAR_ENABLED": "false"}):
            mr.invalidate_cache()
            self.assertFalse(mr.current_access().allows_path("/calendar"))
            self.assertFalse(run_job())
        self.assertEqual(self.google.calls, [], "žádné volání Googlu při vypnutém modulu")
        self.assertEqual(len(self.google.active()), 0)
        with patch.object(mr, "SessionLocal", self.Session):
            mr.invalidate_cache()
            self.assertTrue(run_job())
        self.assertEqual(len(self.google.active()), 1, "po zapnutí modulu se čekající hodina dopíše")

    def test_enable_requires_connection(self):
        gw.save_state({"calendar_id": CAL})
        with self.assertRaises(gw.GoogleWriteError) as err:
            gp.enable(self.db)
        self.assertEqual(err.exception.category, "not_connected")

    def test_ics_import_skips_events_hub_wrote_by_real_ical_uid(self):
        e = self.entry()
        self.enable()
        uid = self.db.query(CalendarGoogleLink).one().ical_uid
        self.assertNotEqual(uid, gp.google_event_id("timetable", e["id"]), "evidujeme UID z Googlu, ne event.id")
        source = CalendarSource(kind="ics", name="Google", config_key="google", enabled=True)
        self.db.add(source)
        self.db.commit()
        # tvar skutečného exportu „Tajná adresa ve formátu iCal“ (PRODID Google, VTIMEZONE, UID …@google.com)
        ics = f"""BEGIN:VCALENDAR
PRODID:-//Google Inc//Google Calendar 70.9054//EN
VERSION:2.0
CALSCALE:GREGORIAN
METHOD:PUBLISH
X-WR-CALNAME:Standa Hub
X-WR-TIMEZONE:Europe/Prague
BEGIN:VTIMEZONE
TZID:Europe/Prague
X-LIC-LOCATION:Europe/Prague
BEGIN:DAYLIGHT
TZOFFSETFROM:+0100
TZOFFSETTO:+0200
TZNAME:CEST
DTSTART:19700329T020000
RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU
END:DAYLIGHT
BEGIN:STANDARD
TZOFFSETFROM:+0200
TZOFFSETTO:+0100
TZNAME:CET
DTSTART:19701025T030000
RRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU
END:STANDARD
END:VTIMEZONE
BEGIN:VEVENT
DTSTART;TZID=Europe/Prague:20270215T090000
DTEND;TZID=Europe/Prague:20270215T103000
RRULE:FREQ=WEEKLY;UNTIL=20270531T083000Z
DTSTAMP:20270216T120000Z
UID:{uid}
CREATED:20270216T110000Z
DESCRIPTION:Přednáška · z rozvrhu Standa Hub
LAST-MODIFIED:20270216T110000Z
LOCATION:S5
SEQUENCE:0
STATUS:CONFIRMED
SUMMARY:Lineární algebra
TRANSP:OPAQUE
END:VEVENT
BEGIN:VEVENT
DTSTART;TZID=Europe/Prague:20270301T090000
DTEND;TZID=Europe/Prague:20270301T103000
DTSTAMP:20270216T120000Z
UID:{uid}
RECURRENCE-ID;TZID=Europe/Prague:20270301T090000
SEQUENCE:1
STATUS:CANCELLED
SUMMARY:Lineární algebra
END:VEVENT
BEGIN:VEVENT
DTSTART:20270220T140000Z
DTEND:20270220T150000Z
DTSTAMP:20270216T120000Z
UID:0a1b2c3d4e5f6g7h8i9j@google.com
SEQUENCE:0
STATUS:CONFIRMED
SUMMARY:Zubař
END:VEVENT
END:VCALENDAR
""".replace("\n", "\r\n").encode()
        cal_service.import_ics(self.db, source, ics, now=T0)
        self.db.commit()
        titles = [r.title for r in self.db.query(CalendarEvent).filter_by(source_id=source.id)]
        self.assertEqual(titles, ["Zubař"], "vlastní událost Hubu se zpět neimportuje, cizí ano")


class ProjectionApiTestCase(ProjectionBase):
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
        self.entry()
        bodies = []
        with self.assertLogs("standa_hub", level=logging.DEBUG) as logs:
            logging.getLogger("standa_hub").debug("start")
            r = self.client.post("/calendar/google/timetable/enable")
            bodies.append(r.text)
            proj = r.json()["projection"]
            self.assertEqual((r.status_code, proj["enabled"], proj["linked"]), (200, True, 1))
            self.google.fail["access_token"] = "unavailable"
            r = self.client.post("/calendar/google/sync")
            bodies.append(r.text)
            self.assertEqual((r.status_code, r.json()["detail"]["category"]), (503, "unavailable"))
            st = self.client.get("/calendar").json()["google_write"]
            bodies.append(json.dumps(st))
            self.assertEqual((st["projection"]["error"], st["projection"]["error_text"]), ("unavailable", gw.ERROR_TEXT["unavailable"]))
            r = self.client.post("/calendar/google/sync")
            bodies.append(r.text)
            self.assertEqual((r.status_code, r.json()["projection"]["error"]), (200, None))
            self.assertIsNotNone(r.json()["last_sync_at"])
            r = self.client.post("/calendar/google/timetable/disable")
            bodies.append(r.text)
            self.assertEqual((r.json()["projection"]["enabled"], r.json()["projection"]["linked"]), (False, 0))
        self.assertEqual(self.google.active(), {})
        text = "\n".join(bodies + logs.output)
        for secret in SECRETS:
            self.assertNotIn(secret, text)
        self.assertNotIn(CAL, "\n".join(bodies), "ID kalendáře ven nejde")


if __name__ == "__main__":
    unittest.main()
