"""MRK-162: oznámení z hlídače serveru – události jednou, disk a záloha s vyřešením, allowlist, starý soubor, push."""
import json
import os
import sys
from datetime import datetime, timedelta
from unittest.mock import patch

TESTS_DIR = os.path.dirname(__file__)
BACKEND_DIR = os.path.abspath(os.path.join(TESTS_DIR, ".."))
if BACKEND_DIR not in sys.path:
    sys.path.insert(0, BACKEND_DIR)

import pytest  # noqa: E402
from sqlalchemy import create_engine  # noqa: E402
from sqlalchemy.orm import sessionmaker  # noqa: E402
from sqlalchemy.pool import StaticPool  # noqa: E402

import delivery_service  # noqa: E402
import scheduler_service  # noqa: E402
import server_watchdog  # noqa: E402
from database import Base  # noqa: E402
from models import Notification  # noqa: E402

NOW = datetime(2026, 12, 19, 12, 0, 0)  # naive UTC


def iso(dt):
    return dt.strftime("%Y-%m-%dT%H:%M:%SZ")


NET = {"id": "net-1766140000", "kind": "network_restored", "at": iso(NOW), "down_minutes": 12,
       "fixed_by": "wifi_reconfigure", "actions": 1}
HUB = {"id": "hub-1766140500", "kind": "hub_restored", "at": iso(NOW), "down_minutes": 7}


@pytest.fixture
def Session():
    engine = create_engine("sqlite+pysqlite:///:memory:", connect_args={"check_same_thread": False},
                           poolclass=StaticPool)
    Base.metadata.create_all(engine)
    yield sessionmaker(bind=engine)
    engine.dispose()


@pytest.fixture
def status_file(tmp_path):
    path = tmp_path / "watchdog-status.json"

    def write(*, at=NOW, disk=40, backup="ok", events=(), raw=None, **extra):
        data = {"at": iso(at), "network": "ok", "hub": "ok", "disk_percent": disk, "backup": backup,
                "events": list(events), **extra}
        path.write_text(raw if raw is not None else json.dumps(data))
        return str(path)
    return write


def check(Session, path, now=NOW):
    db = Session()
    try:
        result = server_watchdog.check_watchdog_status(db, path, now)
        db.commit()
        return result
    finally:
        db.close()


def notes(Session):
    db = Session()
    try:
        return [(n.source_type, n.dedupe_key, n.resolved, n.title, n.message, n.notification_type, n.severity)
                for n in db.query(Notification).order_by(Notification.id)]
    finally:
        db.close()


def test_events_become_one_notification_each(Session, status_file):
    path = status_file(events=[NET, HUB])
    assert check(Session, path)["events"] == 2
    assert check(Session, path)["events"] == 0, "stejné události znovu nic nepošlou"
    got = notes(Session)
    assert [(n[1], n[3], n[4]) for n in got] == [
        ("watchdog:net-1766140000", "Server byl offline", "Síť serveru nefungovala 12 min – pomohlo obnovení Wi-Fi."),
        ("watchdog:hub-1766140500", "Hub byl nedostupný", "Hub neodpovídal 7 min, teď už zase běží."),
    ]
    assert all(n[5] == "ops_alert" and not n[2] for n in got)


@pytest.mark.parametrize("fixed_by,text", [("netplan_apply", "pomohlo znovunačtení síťového nastavení"),
                                           ("self", "síť se vrátila sama"),
                                           ("rm -rf /", "síť se vrátila sama")])
def test_fixed_by_is_allowlisted(Session, status_file, fixed_by, text):
    check(Session, status_file(events=[{**NET, "fixed_by": fixed_by}]))
    assert notes(Session)[0][4].endswith(f"{text}.")


@pytest.mark.parametrize("event", [
    {**NET, "id": "net-1; DROP"}, {**NET, "id": "hub-1"}, {**NET, "kind": "evil"}, {**NET, "down_minutes": "12"},
    {**NET, "down_minutes": 0}, {**NET, "down_minutes": True}, "net-1", {**HUB, "id": "x" * 200},
])
def test_invalid_events_are_ignored(Session, status_file, event):
    assert check(Session, status_file(events=[event]))["events"] == 0
    assert notes(Session) == []


@pytest.mark.parametrize("kwargs", [{"at": NOW - timedelta(minutes=16)}, {"raw": "{nope"}, {"raw": "[]"},
                                    {"raw": json.dumps({"at": "včera"})}, {"raw": " " * 20000}])
def test_stale_or_broken_file_does_nothing(Session, status_file, kwargs):
    path = status_file(disk=99, backup="failed", events=[NET], **kwargs)
    assert check(Session, path) == {"events": 0, "disk": None, "backup": None}
    assert notes(Session) == []


def test_missing_file_does_nothing(Session, tmp_path):
    assert check(Session, str(tmp_path / "missing.json"))["events"] == 0


def test_disk_warns_once_and_resolves_below_85(Session, status_file):
    assert check(Session, status_file(disk=93))["disk"] == "warned"
    assert check(Session, status_file(disk=95))["disk"] is None
    assert check(Session, status_file(disk=87))["disk"] is None, "mezi 85 a 90 % beze změny"
    got = notes(Session)
    assert len(got) == 1 and got[0][3] == "Na serveru dochází místo" and "93 %" in got[0][4] and not got[0][2]
    assert check(Session, status_file(disk=80))["disk"] == "resolved"
    assert notes(Session)[0][2] is True
    assert check(Session, status_file(disk=91))["disk"] == "warned", "nová epizoda = nové oznámení"
    assert len(notes(Session)) == 2


@pytest.mark.parametrize("disk", [None, 101, -1, "95", True])
def test_disk_invalid_values_ignored(Session, status_file, disk):
    assert check(Session, status_file(disk=disk))["disk"] is None
    assert notes(Session) == []


def test_backup_warns_replaces_and_resolves(Session, status_file):
    assert check(Session, status_file(backup="stale"))["backup"] == "warned"
    assert check(Session, status_file(backup="stale"))["backup"] is None
    assert check(Session, status_file(backup="failed"))["backup"] == "warned"
    got = notes(Session)
    assert [(n[2], n[4]) for n in got] == [(True, "Místní záloha je starší než 26 hodin."),
                                          (False, "Poslední místní záloha se nepovedla.")]
    assert check(Session, status_file(backup="weird"))["backup"] is None, "neznámý stav nic nemění"
    assert check(Session, status_file(backup="ok"))["backup"] == "resolved"
    assert all(n[2] for n in notes(Session))


def test_watchdog_notifications_go_to_push():
    with patch.dict(os.environ, {"OPS_ALERT_PUSH": "true"}):
        assert "ops_alert" in delivery_service.deliverable_types()


def test_reminders_job_runs_the_check_and_survives_errors(Session, status_file):
    path = status_file(events=[NET])
    with patch.object(scheduler_service, "SessionLocal", Session), \
            patch.dict(os.environ, {"WATCHDOG_STATUS_FILE": path}), \
            patch("server_watchdog.utc_now", return_value=NOW), \
            patch("reminder_service.process_due_reminders", return_value={"fired": 0, "failed": 0}), \
            patch("delivery_service.run_delivery_cycle", return_value={}):
        scheduler_service._run_reminders_job()
        assert [n[1] for n in notes(Session)] == ["watchdog:net-1766140000"]
        with patch("server_watchdog.check_watchdog_status", side_effect=RuntimeError("boom")), \
                patch("delivery_service.run_delivery_cycle", return_value={}) as delivery:
            scheduler_service._run_reminders_job()
            assert delivery.called, "chyba hlídače nesmí zastavit doručení"
