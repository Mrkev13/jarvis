"""MRK-229: hromadná změna platnosti rozvrhu – cvičení končí v prosinci, po konci žádné výskyty ani „Byl jsi?“."""
from datetime import date, datetime
from unittest.mock import patch
from zoneinfo import ZoneInfo

import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from database import Base
from models import ActivityLog, DomainEvent, Notification, Subject
from module_registry import ModuleAccess
from modules.calendar import timetable
from modules.calendar.occurrences import get_calendar_occurrences
from modules.school import attendance_prompt

PRAGUE = ZoneInfo("Europe/Prague")
# výchozí zimní semestr z UI (1. 10. – 31. 1.); úterní cvičení 10:00–11:30, pondělní přednáška
EXERCISE = {"kind": "exercise", "weekday": 1, "start": "10:00", "end": "11:30",
            "valid_from": "2026-10-01", "valid_until": "2027-01-31"}
LECTURE = {**EXERCISE, "kind": "lecture", "weekday": 0, "start": "09:00", "end": "10:30"}


@pytest.fixture
def db():
    engine = create_engine("sqlite+pysqlite:///:memory:", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    Base.metadata.create_all(engine)
    session = sessionmaker(bind=engine)()
    session.add(Subject(name="Fyzika", code="FY", active=True))
    session.commit()
    with patch("module_registry.current_access", lambda: ModuleAccess({"calendar": True, "school": True})):
        yield session
    session.close()
    engine.dispose()


def add(db, base, **over):
    out = timetable.create_entry(db, {**base, "subject_id": db.query(Subject).one().id, **over})
    db.commit()
    return out


def days(db, weekday: int, lo: date, hi: date) -> list[str]:
    """Dny výskytů v daném dni týdne (cvičení = úterý/pátek, přednáška = pondělí)."""
    lo_dt = datetime.combine(lo, datetime.min.time(), tzinfo=PRAGUE)
    hi_dt = datetime.combine(hi, datetime.min.time(), tzinfo=PRAGUE)
    return [o.starts_at.astimezone(PRAGUE).date().isoformat() for o in get_calendar_occurrences(db, lo_dt, hi_dt)
            if o.starts_at.astimezone(PRAGUE).weekday() == weekday]


def test_exercises_end_in_december_lectures_keep_january(db):
    ex = add(db, EXERCISE)
    lec = add(db, LECTURE)
    out = timetable.set_validity(db, {"entry_ids": [ex["id"]], "valid_until": "2026-12-18"})
    db.commit()
    assert out["updated"] == 1
    by_id = {e["id"]: e for e in out["entries"]}
    assert by_id[ex["id"]]["valid_until"] == "2026-12-18" and by_id[ex["id"]]["valid_from"] == "2026-10-06"
    assert by_id[lec["id"]]["valid_until"] == "2027-01-31", "přednášky se nezměnily"
    assert days(db, 1, date(2026, 12, 1), date(2027, 2, 1)) == ["2026-12-01", "2026-12-08", "2026-12-15"]
    assert len(days(db, 0, date(2027, 1, 1), date(2027, 2, 1))) == 4


def test_no_attendance_prompt_after_the_new_end(db):
    ex = add(db, EXERCISE)
    timetable.set_validity(db, {"entry_ids": [ex["id"]], "valid_until": "2026-12-18"})
    db.commit()
    # úterý 12. 1. 2027 po konci hodiny – dřív by přišlo „Byl jsi?“
    assert attendance_prompt.prompt_attendance(db, datetime(2027, 1, 12, 11, 0)) == 0
    assert attendance_prompt.prompt_attendance(db, datetime(2026, 12, 15, 11, 0)) == 1
    db.commit()
    assert db.query(Notification).filter_by(notification_type="attendance_prompt").count() == 1


def test_each_changed_entry_is_audited_unchanged_skipped(db):
    a = add(db, EXERCISE)
    b = add(db, EXERCISE, weekday=3)
    before = db.query(DomainEvent).count(), db.query(ActivityLog).count()
    out = timetable.set_validity(db, {"entry_ids": [a["id"], b["id"], a["id"]], "valid_until": "2026-12-18"})
    db.commit()
    assert out["updated"] == 2
    assert (db.query(DomainEvent).count(), db.query(ActivityLog).count()) == (before[0] + 2, before[1] + 2)
    again = timetable.set_validity(db, {"entry_ids": [a["id"], b["id"]], "valid_until": "2026-12-18"})
    assert again["updated"] == 0 and db.query(DomainEvent).count() == before[0] + 2


def test_all_or_nothing_when_one_entry_would_have_no_lesson(db):
    ex = add(db, EXERCISE)
    late = add(db, EXERCISE, weekday=4, valid_from="2026-12-20")
    with pytest.raises(timetable.TimetableError) as err:
        timetable.set_validity(db, {"entry_ids": [ex["id"], late["id"]], "valid_until": "2026-12-18"})
    db.rollback()
    assert "pátek" in err.value.message
    assert {e["valid_until"] for e in timetable.list_entries(db)["entries"]} == {"2027-01-31"}


def test_optional_new_start_and_exceptions_after_the_end_dropped(db):
    ex = add(db, EXERCISE)
    timetable.set_exception(db, ex["id"], {"date": "2027-01-12", "action": "cancel"})
    timetable.set_exception(db, ex["id"], {"date": "2026-11-10", "action": "cancel"})
    db.commit()
    out = timetable.set_validity(db, {"entry_ids": [ex["id"]], "valid_from": "2026-10-13", "valid_until": "2026-12-18"})
    db.commit()
    entry = out["entries"][0]
    assert (entry["valid_from"], entry["valid_until"]) == ("2026-10-13", "2026-12-18")
    assert [x["date"] for x in entry["exceptions"]] == ["2026-11-10"]


def test_biweekly_keeps_its_teaching_weeks(db):
    ex = add(db, EXERCISE, every=2, week_anchor="2026-10-12")
    before = days(db, 1, date(2026, 10, 1), date(2026, 12, 1))
    timetable.set_validity(db, {"entry_ids": [ex["id"]], "valid_until": "2026-12-18"})
    db.commit()
    assert days(db, 1, date(2026, 10, 1), date(2026, 12, 1)) == before
    assert days(db, 1, date(2026, 12, 1), date(2027, 2, 1)) == ["2026-12-08"]


@pytest.mark.parametrize("body", [
    {"valid_until": "2026-12-18"}, {"entry_ids": [], "valid_until": "2026-12-18"},
    {"entry_ids": ["1"], "valid_until": "2026-12-18"}, {"entry_ids": [True], "valid_until": "2026-12-18"},
    {"entry_ids": list(range(1, timetable.MAX_ENTRIES + 2)), "valid_until": "2026-12-18"},
])
def test_validation_of_ids(db, body):
    with pytest.raises(timetable.TimetableError) as err:
        timetable.set_validity(db, body)
    assert err.value.status == 400


def test_bad_date_and_unknown_entry(db):
    ex = add(db, EXERCISE)
    with pytest.raises(timetable.TimetableError) as err:
        timetable.set_validity(db, {"entry_ids": [ex["id"]], "valid_until": "18. 12."})
    assert err.value.status == 400
    with pytest.raises(timetable.TimetableError) as err:
        timetable.set_validity(db, {"entry_ids": [ex["id"] + 99], "valid_until": "2026-12-18"})
    assert err.value.status == 404


def test_rest_endpoint():
    import auth_service
    import bcrypt
    import database
    import main
    from fastapi.testclient import TestClient

    engine = create_engine("sqlite+pysqlite:///:memory:", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    Base.metadata.create_all(engine)
    Session = sessionmaker(bind=engine)
    s = Session()
    s.add(Subject(name="Fyzika", code="FY", active=True))
    s.commit()
    sid = s.query(Subject).one().id
    s.close()
    with patch.object(database, "SessionLocal", Session), patch.object(main, "SessionLocal", Session), \
            patch.object(auth_service, "SessionLocal", Session), patch.object(auth_service, "_failed_attempts", {}), \
            patch.object(auth_service, "AUTH_PIN_HASH", bcrypt.hashpw(b"4821", bcrypt.gensalt(rounds=4)).decode()):
        client = TestClient(main.app)
        assert client.post("/calendar/timetable/validity", json={}).status_code == 401
        assert client.post("/auth/login", json={"pin": "4821"}).status_code == 200
        eid = client.post("/calendar/timetable", json={**EXERCISE, "subject_id": sid}).json()["id"]
        r = client.post("/calendar/timetable/validity", json={"entry_ids": [eid], "valid_until": "2026-12-18"})
        assert r.status_code == 200, r.text
        assert r.json()["updated"] == 1 and r.json()["entries"][0]["valid_until"] == "2026-12-18"
        bad = client.post("/calendar/timetable/validity", json={"entry_ids": [eid], "valid_until": "2026-09-01"})
        assert bad.status_code == 400
        assert client.get("/calendar/timetable").json()["entries"][0]["valid_until"] == "2026-12-18", "rollback"
    engine.dispose()
