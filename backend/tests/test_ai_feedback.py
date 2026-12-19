"""MRK-168: nahlášení špatné odpovědi Jarvise – souhrn rozhodnutí v ask_ai, uložení k odpovědi v /chat, REST
nahlášení (audit, Finance, secrets), přehled se stavy a vygenerovaný regresní scénář. Žádné reálné LLM."""
import json
import os
import sys
import types
from datetime import timedelta
from unittest.mock import patch

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

BACKEND_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
if BACKEND_DIR not in sys.path:
    sys.path.insert(0, BACKEND_DIR)

import ai  # noqa: E402
import ai_feedback as fb  # noqa: E402
import tools  # noqa: E402
from database import Base  # noqa: E402
from models import ActivityLog, AiFeedbackReport, Conversation, Message  # noqa: E402
from module_registry import ModuleAccess  # noqa: E402
from time_utils import now_local  # noqa: E402

TRACE = {"v": 1, "route": {"reason": "areas", "areas": ["goals", "school"], "tools": ["get_goals", "get_school_exams"],
                           "write_intent": False, "routed": True},
         "widened": False, "rounds": [["get_goals"]], "pending": [], "planner": {"nudged": False, "actions_removed": 0}}


@pytest.fixture
def client(monkeypatch):
    import database
    import main
    engine = create_engine("sqlite+pysqlite:///:memory:", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    Base.metadata.create_all(engine)
    session = sessionmaker(bind=engine)
    monkeypatch.setattr(database, "SessionLocal", session)
    monkeypatch.setattr(main, "SessionLocal", session)
    with patch.object(main, "auth_enabled", return_value=False), \
            patch.object(main, "current_access", return_value=ModuleAccess({})):
        c = TestClient(main.app)
        c.db = session
        yield c
        c.close()
    engine.dispose()


def _conversation(client, question="co jsem dneska udělal?", answer="Nevím, nemám data.", trace=TRACE):
    db = client.db()
    try:
        conv = Conversation(title="Test")
        db.add(conv)
        db.flush()
        db.add(Message(conversation_id=conv.id, role="user", content=question))
        db.flush()
        msg = Message(conversation_id=conv.id, role="assistant", content=answer,
                      ai_trace=json.dumps(trace) if trace else None)
        db.add(msg)
        db.commit()
        return conv.id, msg.id
    finally:
        db.close()


def _activity(client):
    db = client.db()
    try:
        return [a.summary for a in db.query(ActivityLog).filter_by(entity_type="AiFeedbackReport").all()]
    finally:
        db.close()


def test_report_stores_question_answer_trace_and_note_with_audit(client):
    _, mid = _conversation(client)
    r = client.post("/ai/feedback", json={"message_id": mid, "note": "Měl se podívat do Aktivity."})
    assert r.status_code == 201, r.text
    body = r.json()
    assert body["question"] == "co jsem dneska udělal?" and body["answer"] == "Nevím, nemám data."
    assert body["trace"]["route"]["tools"] == ["get_goals", "get_school_exams"]
    assert body["status"] == "new" and body["status_label"] == "nové" and body["redacted"] is False
    assert body["scenario_available"] is False, "bez očekávaných nástrojů scénář nejde"
    # audit: jen číslo nahlášení, žádný obsah dotazu
    assert _activity(client) == [f"Nahlášena špatná odpověď Jarvise (#{body['id']})"]
    # podruhé tutéž odpověď ne
    again = client.post("/ai/feedback", json={"message_id": mid, "note": "znovu"})
    assert again.status_code == 409 and again.json()["detail"]["category"] == "already_reported"
    # zprávy konverzace vědí, co je nahlášené
    conv_id = client.db().get(Message, mid).conversation_id
    listed = client.get(f"/conversations/{conv_id}/messages").json()
    assert [m["reported"] for m in listed] == [False, True]


def test_report_validation(client):
    _, mid = _conversation(client)
    user_id = mid - 1
    assert client.post("/ai/feedback", json={"message_id": user_id}).status_code == 404, "jen odpověď Jarvise"
    assert client.post("/ai/feedback", json={"message_id": 9999}).status_code == 404
    assert client.post("/ai/feedback", json={"message_id": "1"}).status_code == 422
    assert client.post("/ai/feedback", json={"message_id": mid, "note": "x" * 1001}).status_code == 422
    assert client.get("/ai/feedback").json()["reports"] == []


def test_secrets_are_masked_before_storing(client):
    _, mid = _conversation(client, question="můj token: abc123 a klíč gsk_ABCDEFGHIJKLMNOPQRST1234 použij",
                           answer="Heslo=tajne123 nastaveno")
    body = client.post("/ai/feedback", json={"message_id": mid,
                                              "note": "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.x.y"}).json()
    stored = json.dumps(body, ensure_ascii=False)
    for secret in ("abc123", "gsk_ABCDEFGHIJKLMNOPQRST1234", "tajne123", "eyJhbGciOiJIUzI1NiJ9"):
        assert secret not in stored
    assert fb.REDACTED in body["question"] and fb.REDACTED in body["answer"] and fb.REDACTED in body["note"]


def test_json_credentials_are_masked_in_report_and_scenario(client):
    """Regrese z review MRK-168: uvozované klíče v JSON/YAML (`{"password": "…"}`) i krátké hodnoty."""
    _, mid = _conversation(client, question='nastav připomínku, config {"password": "syntheticOnly123"}',
                           answer="Použiju {'client_secret': 'synthetic only 789'} a api_key=syntheticK1")
    body = client.post("/ai/feedback", json={"message_id": mid,
                                              "note": '{"token":"syntheticOnly456", "access_token": "x1"}'}).json()
    rid = body["id"]
    client.patch(f"/ai/feedback/{rid}", json={"expected_tools": ["add_reminder"]})
    scenario = client.get(f"/ai/feedback/{rid}/scenario").json()
    for stored in (json.dumps(body, ensure_ascii=False), json.dumps(scenario, ensure_ascii=False)):
        for secret in ("syntheticOnly123", "synthetic only 789", "syntheticK1", "syntheticOnly456", '"x1"'):
            assert secret not in stored
    assert fb.REDACTED in body["question"] and fb.REDACTED in body["answer"] and fb.REDACTED in body["note"]
    assert fb.redact("kolik mám tokenů a úkolů: 5?", 200) == "kolik mám tokenů a úkolů: 5?", "běžný text beze změny"


def test_status_filter_runs_before_the_list_limit(client):
    """Regrese z review MRK-168: starší nové hlášení za 200 novějšími vyřešenými musí jít načíst podle stavu."""
    _, mid = _conversation(client)
    old_id = client.post("/ai/feedback", json={"message_id": mid}).json()["id"]
    db = client.db()
    try:
        db.add_all([AiFeedbackReport(question="q", answer="a", status="resolved") for _ in range(205)])
        db.commit()
    finally:
        db.close()
    everything = client.get("/ai/feedback").json()
    assert everything["counts"] == {"new": 1, "test": 0, "resolved": 205}
    assert old_id not in [r["id"] for r in everything["reports"]], "globální výpis je omezený"
    only_new = client.get("/ai/feedback?status=new").json()
    assert [r["id"] for r in only_new["reports"]] == [old_id]
    assert only_new["counts"] == everything["counts"], "počty jsou vždy globální"


def test_finance_question_is_stored_without_text_and_cannot_become_a_scenario(client):
    finance_trace = {**TRACE, "route": {**TRACE["route"], "areas": ["finance"], "tools": []}}
    _, mid = _conversation(client, question="kolik jsem utratil za jídlo?", answer="Finance nevidím.",
                           trace=finance_trace)
    body = client.post("/ai/feedback", json={"message_id": mid, "note": "chtěl jsem útratu"}).json()
    assert body["redacted"] is True and body["question"] is None and body["answer"] is None
    assert body["note"] == "chtěl jsem útratu"
    rid = body["id"]
    client.patch(f"/ai/feedback/{rid}", json={"expected_tools": ["get_goals"]})
    r = client.patch(f"/ai/feedback/{rid}", json={"status": "test"})
    assert r.status_code == 409 and r.json()["detail"]["category"] == "question_unavailable"
    assert client.get(f"/ai/feedback/{rid}/scenario").status_code == 409
    # i bez souhrnu: klasifikace samotného textu dotazu
    _, mid2 = _conversation(client, question="kolik mám na účtu peněz?", trace=None)
    assert client.post("/ai/feedback", json={"message_id": mid2}).json()["redacted"] is True


def test_overview_statuses_expected_tools_and_scenario(client):
    _, mid = _conversation(client)
    rid = client.post("/ai/feedback", json={"message_id": mid, "note": "Měl použít Aktivitu."}).json()["id"]
    r = client.patch(f"/ai/feedback/{rid}", json={"status": "test"})
    assert r.status_code == 409 and r.json()["detail"]["category"] == "expected_tools_required"
    bad = client.patch(f"/ai/feedback/{rid}", json={"expected_tools": ["drop_database"]})
    assert bad.status_code == 422 and bad.json()["detail"]["category"] == "invalid_expected_tools"
    ok = client.patch(f"/ai/feedback/{rid}", json={"expected_tools": ["get_recent_activity"], "status": "test"})
    assert ok.status_code == 200, ok.text
    assert ok.json()["status_label"] == "převedeno na test" and ok.json()["scenario_available"] is True
    scenario = client.get(f"/ai/feedback/{rid}/scenario").json()
    assert scenario == {
        "v": 1, "id": f"feedback-{rid}", "note": "Měl použít Aktivitu.",
        "messages": [{"role": "user", "content": "co jsem dneska udělal?"}],
        "observed": {"route_reason": "areas", "route_tools": ["get_goals", "get_school_exams"],
                     "called_tools": ["get_goals"], "pending_tools": []},
        "expected": {"tools": ["get_recent_activity"]},
    }
    listing = client.get("/ai/feedback").json()
    assert listing["counts"] == {"new": 0, "test": 1, "resolved": 0}
    assert "get_recent_activity" in listing["tools"]
    assert [x["id"] for x in client.get("/ai/feedback?status=test").json()["reports"]] == [rid]
    assert client.get("/ai/feedback?status=new").json()["reports"] == []
    assert client.patch(f"/ai/feedback/{rid}", json={"status": "resolved"}).json()["status"] == "resolved"
    assert client.patch(f"/ai/feedback/{rid}", json={}).status_code == 422
    assert client.patch("/ai/feedback/999", json={"status": "new"}).status_code == 404
    assert len(_activity(client)) == 3, "vytvoření + 2 změny"


def test_chat_stores_trace_with_the_answer_and_returns_message_id(client):
    import main
    conv_id, _ = _conversation(client)
    fake = {"answer": "Tady je přehled.", "pending_actions": [], "trace": TRACE}
    with patch.object(main, "ask_ai", return_value=dict(fake)):
        body = client.post("/chat", json={"conversation_id": conv_id, "message": "kolik mám připomínek?"}).json()
    assert "trace" not in body, "souhrn se klientovi neposílá"
    db = client.db()
    try:
        saved = db.get(Message, body["message_id"])
        assert saved.role == "assistant" and json.loads(saved.ai_trace) == TRACE
    finally:
        db.close()
    report = client.post("/ai/feedback", json={"message_id": body["message_id"]}).json()
    assert report["trace"] == TRACE


# ---------- souhrn rozhodnutí přímo z ask_ai (fake LLM) ----------


def _llm_message(content=None, tool_calls=None):
    msg = types.SimpleNamespace(content=content, tool_calls=tool_calls)
    return types.SimpleNamespace(choices=[types.SimpleNamespace(message=msg, finish_reason="stop")], usage=None)


def _call(name, args=None, call_id="c1"):
    return types.SimpleNamespace(id=call_id, function=types.SimpleNamespace(name=name, arguments=json.dumps(args or {})))


def test_ask_ai_returns_a_trace_with_names_only():
    engine = create_engine("sqlite+pysqlite:///:memory:", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    Base.metadata.create_all(engine)
    session = sessionmaker(bind=engine)
    tomorrow_8 = (now_local() + timedelta(days=1)).strftime("%Y-%m-%dT08:00")
    script = [
        _llm_message(tool_calls=[_call("get_reminders", {"secret_arg": "nesmí do souhrnu"})]),
        # zítra v 8:00 podle pražského času – pevné datum by po jeho uplynutí resolver odmítl (čas v minulosti)
        _llm_message(tool_calls=[_call("add_reminder", {"title": "Koupit mléko", "due_local": tomorrow_8},
                                       "c2")]),
        _llm_message(content="Hotovo."),
    ]
    with patch.object(ai, "SessionLocal", session), patch.object(tools, "SessionLocal", session), \
            patch.object(ai, "_llm_create_with_retry", lambda api_messages, **kw: script.pop(0)), \
            patch.object(ai, "_build_context_safely", lambda db, message: None):
        result = ai.ask_ai([{"role": "user", "content": "přidej mi připomínku zítra v 8 koupit mléko"}])
    trace = result["trace"]
    assert trace["v"] == 1 and trace["route"]["write_intent"] is True
    assert "add_reminder" in trace["route"]["tools"] and "reminders" in trace["route"]["areas"]
    assert trace["rounds"] == [["get_reminders"], ["add_reminder"]]
    assert trace["pending"] == ["add_reminder"]
    dumped = json.dumps(trace, ensure_ascii=False)
    assert "nesmí do souhrnu" not in dumped and "Koupit mléko" not in dumped, "žádné argumenty"
    engine.dispose()
