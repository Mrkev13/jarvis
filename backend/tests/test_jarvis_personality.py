"""MRK-184: osobnost Jarvise – jeden profil v Hubu (stránka /jarvis/settings), validace, výchozí hodnoty, audit
a endpoint pro agenta na PC (jen s tokenem zařízení)."""
import json
import os
import sys
import unittest
from unittest.mock import patch

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

TESTS_DIR = os.path.dirname(__file__)
if TESTS_DIR not in sys.path:
    sys.path.insert(0, TESTS_DIR)

import jarvis_personality as jp  # noqa: E402
import test_computer_devices as tcd  # noqa: E402
from database import Base  # noqa: E402
from models import ActivityLog, JarvisSetting  # noqa: E402
from module_registry import ModuleAccess  # noqa: E402

CUSTOM = {"curiosity": 10, "playfulness": 20, "sarcasm": 30, "talkativeness": 40, "autonomy": 50, "expressiveness": 60}


@pytest.fixture
def client(monkeypatch):
    import database
    import main
    engine = create_engine("sqlite+pysqlite:///:memory:", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    Base.metadata.create_all(engine)
    session = sessionmaker(bind=engine)
    monkeypatch.setattr(database, "SessionLocal", session)
    with patch.object(main, "auth_enabled", return_value=False), \
            patch.object(main, "current_access", return_value=ModuleAccess({})):
        c = TestClient(main.app)
        c.db = session
        yield c
        c.close()
    engine.dispose()


def _activity(client):
    db = client.db()
    try:
        return db.query(ActivityLog).filter_by(entity_type="JarvisSetting").count()
    finally:
        db.close()


def test_defaults_without_a_row_and_metadata_for_the_page(client):
    body = client.get("/jarvis/personality").json()
    assert body["traits"] == {"curiosity": 70, "playfulness": 65, "sarcasm": 45, "talkativeness": 30,
                              "autonomy": 85, "expressiveness": 45}
    assert body["preset"] == "default" and body["is_default"] is True and body["updated_at"] is None
    assert [t["key"] for t in body["traits_meta"]] == list(jp.TRAIT_KEYS)
    # jedna osobnost pro celého Jarvise: data říkají, kde která vlastnost platí
    meta = {t["key"]: t["applies"] for t in body["traits_meta"]}
    assert meta["sarcasm"] == ["dragon", "chat", "voice"] and meta["autonomy"] == ["dragon"]
    assert {p["id"] for p in body["presets"]} == {"default", "professional", "playful", "quiet"}


def test_save_round_trip_audit_and_unchanged_save(client):
    r = client.put("/jarvis/personality", json={"traits": CUSTOM})
    assert r.status_code == 200, r.text
    assert r.json()["traits"] == CUSTOM and r.json()["preset"] == "custom" and r.json()["updated_at"]
    assert client.get("/jarvis/personality").json()["traits"] == CUSTOM
    assert _activity(client) == 1
    client.put("/jarvis/personality", json={"traits": CUSTOM})  # beze změny = žádný zápis
    assert _activity(client) == 1


def test_preset_is_recognised(client):
    quiet = next(p["values"] for p in jp.PRESETS if p["id"] == "quiet")
    assert client.put("/jarvis/personality", json={"traits": quiet}).json()["preset"] == "quiet"


@pytest.mark.parametrize("traits", [
    {**CUSTOM, "curiosity": 101},
    {**CUSTOM, "curiosity": -1},
    {**CUSTOM, "curiosity": 50.5},
    {**CUSTOM, "curiosity": "50"},
    {**CUSTOM, "curiosity": True},
    {k: v for k, v in CUSTOM.items() if k != "sarcasm"},
    {**CUSTOM, "obedience": 0},  # neznámá vlastnost – osobnost nemá klíče na oprávnění ani nic jiného
])
def test_invalid_profiles_are_rejected_and_nothing_is_stored(client, traits):
    r = client.put("/jarvis/personality", json={"traits": traits})
    assert r.status_code == 422
    assert r.json()["detail"]["category"] == "invalid_personality"
    assert client.get("/jarvis/personality").json()["is_default"] is True
    assert _activity(client) == 0


def test_reset_removes_the_row(client):
    client.put("/jarvis/personality", json={"traits": CUSTOM})
    body = client.delete("/jarvis/personality").json()
    assert body["traits"] == jp.DEFAULTS and body["is_default"] is True
    db = client.db()
    try:
        assert db.query(JarvisSetting).count() == 0
    finally:
        db.close()
    assert _activity(client) == 2  # uložení + obnovení


def test_corrupted_row_falls_back_to_defaults(client):
    db = client.db()
    try:
        db.add(JarvisSetting(key="personality", value=json.dumps({"traits": {"curiosity": 999}})))
        db.commit()
    finally:
        db.close()
    body = client.get("/jarvis/personality").json()
    assert body["traits"] == jp.DEFAULTS


class AgentPersonalityTestCase(unittest.TestCase):
    PIN = tcd.DeviceApiTestCase.PIN
    setUp = tcd.DeviceApiTestCase.setUp
    tearDown = tcd.DeviceApiTestCase.tearDown
    _login = tcd.DeviceApiTestCase._login
    _pair = tcd.DeviceApiTestCase._pair

    def test_agent_gets_profile_only_with_device_token(self):
        agent, device_id, auth = self._pair()
        self.assertEqual(agent.get("/device/agent/personality").status_code, 401)
        self.assertEqual(self.client.get("/device/agent/personality").status_code, 401)  # session nestačí
        body = agent.get("/device/agent/personality", headers=auth).json()
        self.assertEqual(body["traits"], jp.DEFAULTS)
        self.assertEqual(body["version"], 1)
        self.assertIsNone(body["updated_at"])

        self.assertEqual(self.client.put("/jarvis/personality", json={"traits": CUSTOM}).status_code, 200)
        body = agent.get("/device/agent/personality", headers=auth).json()
        self.assertEqual(body["traits"], CUSTOM)
        self.assertTrue(body["updated_at"])

        self.assertEqual(self.client.post(f"/devices/{device_id}/revoke").status_code, 200)
        self.assertEqual(agent.get("/device/agent/personality", headers=auth).status_code, 401)

    def test_page_api_needs_session(self):
        self.assertEqual(self.client.get("/jarvis/personality").status_code, 401)
