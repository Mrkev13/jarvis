"""MRK-85 část 2: metriky AI chatu – jen čísla, zápis z ask_ai (i při chybě), retence 30 dní, souhrn 24 h / 7 dní."""
import json
import os
import sys
from datetime import datetime, timedelta
from unittest.mock import patch

import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

TESTS_DIR = os.path.dirname(os.path.abspath(__file__))
BACKEND_DIR = os.path.dirname(TESTS_DIR)
for _p in (BACKEND_DIR, TESTS_DIR):
    if _p not in sys.path:
        sys.path.insert(0, _p)

import ai  # noqa: E402
import ai_metrics  # noqa: E402
import diagnostics  # noqa: E402
import tools  # noqa: E402
from database import Base  # noqa: E402
from llm_usage import LLMCallRecord  # noqa: E402
from models import AiCallMetric  # noqa: E402

NOW = datetime(2026, 12, 19, 12, 0)
SECRET = "TAJNA-OTAZKA-fotosynteza"


@pytest.fixture
def Session():
    engine = create_engine("sqlite+pysqlite:///:memory:", connect_args={"check_same_thread": False},
                           poolclass=StaticPool)
    Base.metadata.create_all(engine)
    yield sessionmaker(bind=engine)
    engine.dispose()


def rows(Session):
    db = Session()
    try:
        return db.query(AiCallMetric).order_by(AiCallMetric.id).all()
    finally:
        db.close()


OK = LLMCallRecord(attempt=1, latency_ms=800, prompt_tokens=1000, completion_tokens=200, total_tokens=1200)
RL = LLMCallRecord(attempt=1, latency_ms=50, rate_limited=True, limit_kind="TPM", prompt_tokens=999)
ERR = LLMCallRecord(attempt=2, latency_ms=70, error_status=500)


def test_record_counts_only_numbers(Session):
    assert ai_metrics.record(Session, [OK, RL, ERR], 2, 1500, "areas", False, NOW) is True
    [m] = rows(Session)
    assert (m.llm_calls, m.tool_rounds, m.prompt_tokens, m.completion_tokens, m.rate_limited, m.api_errors,
            m.failed, m.route, m.latency_ms) == (3, 2, 1000, 200, 1, 1, False, "areas", 1500)


def test_record_skips_requests_without_llm_and_sanitizes_route(Session):
    assert ai_metrics.record(Session, [], 0, 3, "greeting", False, NOW) is False
    assert ai_metrics.record(Session, [], 0, 3, "Areas; DROP", True, NOW) is True
    [m] = rows(Session)
    assert m.failed is True and m.route is None and m.llm_calls == 0


def test_record_never_raises(Session):
    def broken():
        raise RuntimeError("db down")
    assert ai_metrics.record(broken, [OK], 0, 10, "areas", False) is False
    with patch.object(AiCallMetric, "__init__", side_effect=RuntimeError("x")):
        assert ai_metrics.record(Session, [OK], 0, 10, "areas", False) is False


def test_prune_keeps_30_days(Session):
    db = Session()
    for days in (31, 29, 1):
        db.add(AiCallMetric(created_at=NOW - timedelta(days=days), latency_ms=1, llm_calls=1, tool_rounds=0,
                            prompt_tokens=0, completion_tokens=0, rate_limited=0, api_errors=0, failed=False))
    db.commit()
    assert ai_metrics.prune(db, NOW) == 1
    db.commit()
    assert sorted((NOW - r.created_at).days for r in db.query(AiCallMetric)) == [1, 29]
    db.close()


def test_summary_windows(Session):
    for hours, lat, failed, api_errors, rl in ((1, 100, False, 0, 0), (2, 300, True, 0, 0), (5, 2000, False, 1, 1),
                                                (30, 900, False, 0, 0), (24 * 8, 5, True, 0, 0)):
        ai_metrics.record(Session, [OK] + ([ERR] * api_errors) + ([RL] * rl), 1, lat, "areas", failed,
                          NOW - timedelta(hours=hours))
    s = ai_metrics.summary(Session(), NOW)
    assert s["day"] == {"requests": 3, "llm_calls": 5, "errors": 2, "rate_limited": 1, "tokens": 3600,
                        "latency_avg_ms": 800, "latency_p95_ms": 2000}
    assert s["week"]["requests"] == 4 and s["week"]["errors"] == 2
    empty = ai_metrics.summary(Session(), NOW - timedelta(days=60))
    assert empty["day"] == {"requests": 0, "llm_calls": 0, "errors": 0, "rate_limited": 0, "tokens": 0,
                            "latency_avg_ms": None, "latency_p95_ms": None}


def test_diagnostics_includes_ai_without_content(Session):
    ai_metrics.record(Session, [OK], 1, 900, "areas", False, NOW - timedelta(hours=1))
    db = Session()
    data = diagnostics.collect(db, {"status": "healthy"}, NOW)
    db.close()
    assert data["ai"]["day"]["requests"] == 1 and data["ai"]["day"]["tokens"] == 1200


def test_ask_ai_records_success_and_failure(Session):
    from fakes import FakeGroq, completion, groq_error

    fake = FakeGroq((200, completion("Fotosyntéza je…")), groq_error(400, "bad request " + SECRET))
    with patch.object(ai, "SessionLocal", Session), patch.object(tools, "SessionLocal", Session), \
            patch.object(ai, "_build_context_safely", lambda db, message: None), \
            patch.object(ai, "client", fake.client()), patch("time.sleep", lambda s: None):
        ai.ask_ai([{"role": "user", "content": f"vysvětli mi {SECRET}"}])
        with pytest.raises(Exception):
            ai.ask_ai([{"role": "user", "content": f"vysvětli mi {SECRET}"}])
    got = rows(Session)
    assert [(r.failed, r.llm_calls) for r in got] == [(False, 1), (True, 1)]
    assert got[0].prompt_tokens == 900 and got[0].completion_tokens == 400 and got[1].api_errors == 1
    dumped = json.dumps([{c.name: str(getattr(r, c.name)) for c in AiCallMetric.__table__.columns} for r in got])
    assert SECRET not in dumped and "bad request" not in dumped


def test_ask_ai_records_metric_on_file_sqlite_with_separate_connections(tmp_path):
    """Regrese (review #196): souborová SQLite, každá session vlastní spojení. Otevřená transakce chatu (UPDATE
    v _check_pending_expired bez commitu) nesmí zablokovat oddělený zápis metriky – dřív busy timeout → 0 řádků."""
    from fakes import FakeGroq, completion

    engine = create_engine(f"sqlite+pysqlite:///{tmp_path / 'hub.db'}",
                           connect_args={"check_same_thread": False, "timeout": 0.2})
    Base.metadata.create_all(engine)
    Session = sessionmaker(bind=engine)
    fake = FakeGroq((200, completion("Fotosyntéza je…")))
    try:
        with patch.object(ai, "SessionLocal", Session), patch.object(tools, "SessionLocal", Session), \
                patch.object(ai, "_build_context_safely", lambda db, message: None), \
                patch.object(ai, "client", fake.client()), patch("time.sleep", lambda s: None):
            ai.ask_ai([{"role": "user", "content": "vysvětli mi, jak funguje fotosyntéza"}])
        assert [(r.failed, r.llm_calls) for r in rows(Session)] == [(False, 1)]
    finally:
        engine.dispose()
