"""Společné pytest fixtures backendu.

MRK-258: každé volání modelu jde přes `llm_guard.reserve` (počítadlo limitů v DB, fail closed). Testy s falešným
klientem by jinak sahaly na `database.SessionLocal` (ve testech bez tabulek → pojistka by volání zablokovala).
Každý test proto dostane vlastní malou in-memory DB jen s tabulkami pojistky – logika limitů běží skutečně,
s výchozími limity, které běžný test nevyčerpá. Povolené jsou modely z konfigurace + fiktivní modely testů
(`TEST_MODELS`). Testy pojistky (`test_llm_guard.py`) si nastaví vlastní DB i pravidla.
"""
import os
import sys

import pytest

TEST_MODELS = ["vendor/vision-x", "m", "custom/model"]

BACKEND_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
if BACKEND_DIR not in sys.path:
    sys.path.insert(0, BACKEND_DIR)


def _seed(factory):
    import json

    import llm_guard
    from models import JarvisSetting
    from time_utils import utc_now

    db = factory()
    try:
        cfg = {**llm_guard.default_settings(), "allowed_models": llm_guard.configured_models() + TEST_MODELS}
        db.add(JarvisSetting(key=llm_guard.KEY, value=json.dumps(cfg), updated_at=utc_now()))
        db.commit()
    finally:
        db.close()


@pytest.fixture(autouse=True)
def _llm_guard_db():
    from sqlalchemy import create_engine
    from sqlalchemy.orm import sessionmaker
    from sqlalchemy.pool import StaticPool

    import llm_guard
    from ai_usage_models import AiUsageCounter
    from database import Base
    from models import JarvisSetting

    engine = create_engine("sqlite+pysqlite:///:memory:", connect_args={"check_same_thread": False},
                           poolclass=StaticPool)
    Base.metadata.create_all(bind=engine, tables=[AiUsageCounter.__table__, JarvisSetting.__table__])
    factory = sessionmaker(bind=engine, autocommit=False, autoflush=False)
    llm_guard.use_session_factory(factory)
    _seed(factory)
    try:
        yield
    finally:
        llm_guard.use_session_factory(None)
        engine.dispose()
