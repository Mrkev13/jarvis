"""MRK-85: read-only diagnostika (jen čísla, žádný obsah) a access log bez query stringu."""
import json
import logging
import os
import sys
from datetime import date, datetime
from unittest.mock import patch

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

BACKEND_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
if BACKEND_DIR not in sys.path:
    sys.path.insert(0, BACKEND_DIR)

import access_log  # noqa: E402
import diagnostics  # noqa: E402
from database import Base  # noqa: E402
from models import ActivityLog, BackupLog, Notification  # noqa: E402
from module_registry import ModuleAccess  # noqa: E402

NOW = datetime(2026, 12, 19, 12, 0)  # sobota, týden 2026-W51 (po 14. 12.)
HEALTH = {"status": "healthy", "database": {"status": "reachable"}}
SECRET = "TAJNY-OBSAH-shrnuti"


@pytest.fixture
def Session():
    engine = create_engine("sqlite+pysqlite:///:memory:", connect_args={"check_same_thread": False},
                           poolclass=StaticPool)
    Base.metadata.create_all(engine)
    yield sessionmaker(bind=engine)
    engine.dispose()


def seed(Session):
    db = Session()
    rows = [
        ("school", datetime(2026, 12, 19, 10, 0)), ("school", datetime(2026, 12, 14, 0, 30)),  # po 1:30 Praha → W51
        ("finance", datetime(2026, 12, 13, 22, 59)),  # ne 23:59 Praha → W50
        ("work", datetime(2026, 12, 13, 23, 0)),      # po 0:00 Praha → W51
        ("goals", datetime(2026, 10, 1, 8, 0)),       # starší než 8 týdnů → nepočítá se
        ("goals", datetime(2026, 12, 25, 8, 0)),      # budoucnost → nepočítá se
    ]
    for area, ts in rows:
        db.add(ActivityLog(timestamp=ts, area=area, action_type="update", summary=SECRET,
                           delta_json=json.dumps({"amount": 123456})))
    for i, status in enumerate(["success", "failed", "weird"]):
        db.add(BackupLog(started_at=datetime(2026, 12, 19, 9 - i), status=status, filename="/srv/x/" + SECRET,
                         size_bytes=1000 + i, duration_seconds=12.345, error_message=SECRET))
    db.add(Notification(area="system", title=SECRET, message=SECRET, severity="warning", read=False, created_at=NOW,
                        notification_type="ops_alert", source_type="x", dedupe_key="a", resolved=False))
    db.add(Notification(area="system", title="t", message="m", severity="warning", read=False, created_at=NOW,
                        notification_type="ops_alert", source_type="x", dedupe_key="b", resolved=True))
    db.commit()
    db.close()


def test_collect_numbers_only(Session):
    seed(Session)
    db = Session()
    try:
        data = diagnostics.collect(db, HEALTH, NOW)
    finally:
        db.close()
    text = json.dumps(data)
    assert SECRET not in text and "123456" not in text and "/srv" not in text
    weeks = data["activity"]["weeks"]
    assert len(weeks) == 8 and weeks[0]["week"] == "2026-W51" and weeks[0]["start"] == "2026-12-14"
    assert weeks[-1]["start"] == "2026-10-26"
    assert weeks[0]["areas"] == {"school": 2, "work": 1} and weeks[0]["total"] == 3
    assert weeks[1]["areas"] == {"finance": 1}
    assert sum(w["total"] for w in weeks) == 4
    assert [b["status"] for b in data["backups"]] == ["success", "failed", "unknown"]
    assert data["backups"][0] == {"started_at": "2026-12-19T09:00:00Z", "status": "success", "size_bytes": 1000,
                                  "duration_seconds": 12.3}
    assert data["notifications"] == {"open_ops_alerts": 1}
    assert data["health"] == HEALTH


def test_week_buckets_cross_year():
    assert diagnostics._week_start(date(2027, 1, 1)) == date(2026, 12, 28)


@pytest.fixture
def client(monkeypatch, Session):
    import database
    import main
    monkeypatch.setattr(database, "SessionLocal", Session)
    with patch.object(main, "current_access", return_value=ModuleAccess({})), \
            patch("health_service.runtime_health", return_value=HEALTH):
        c = TestClient(main.app)
        yield c, main
        c.close()


def test_endpoint(client, Session):
    c, main = client
    seed(Session)
    with patch.object(main, "auth_enabled", return_value=False):
        r = c.get("/system/diagnostics")
    assert r.status_code == 200 and r.headers["cache-control"] == "no-store"
    body = r.json()
    assert set(body) == {"checked_at", "health", "backups", "activity", "notifications", "ai"}
    assert SECRET not in r.text


def test_endpoint_requires_login(client):
    c, main = client
    with patch.object(main, "auth_enabled", return_value=True), \
            patch.object(main, "validate_session_token", return_value=None):
        r = c.get("/system/diagnostics")
    assert r.status_code == 401


@pytest.mark.parametrize("path,expected", [("/search?q=tajne", "/search?…"), ("/health", "/health"),
                                           ("/x?", "/x?…"), ("/a?b=1&access_token=z", "/a?…")])
def test_access_log_strips_query(path, expected):
    record = logging.LogRecord("uvicorn.access", logging.INFO, __file__, 1, '%s - "%s %s HTTP/%s" %d',
                               ("127.0.0.1:5000", "GET", path, "1.1", 200), None)
    assert access_log.StripQueryFilter().filter(record) is True
    assert record.getMessage() == f'127.0.0.1:5000 - "GET {expected} HTTP/1.1" 200'


def test_access_log_filter_installed_once_and_tolerates_other_records():
    access_log.install()
    access_log.install()
    logger = logging.getLogger("uvicorn.access")
    assert sum(isinstance(f, access_log.StripQueryFilter) for f in logger.filters) == 1
    record = logging.LogRecord("uvicorn.access", logging.INFO, __file__, 1, "plain %s", ("x",), None)
    assert access_log.StripQueryFilter().filter(record) and record.getMessage() == "plain x"
