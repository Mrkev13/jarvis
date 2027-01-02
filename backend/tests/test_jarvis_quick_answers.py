"""MRK-262: rychlé dotazy Jarvise bez LLM – rozpoznání jen jednoznačných dotazů, správná odpověď i bez dat,
pražské datum, 0 volání LLM v /chat, nejasný dotaz jde normální cestou, Finance se do odpovědi nedostanou."""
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

import jarvis_quick_answers as qa  # noqa: E402
from database import Base  # noqa: E402
from models import Conversation, Message  # noqa: E402
from module_registry import ModuleAccess  # noqa: E402
from modules.tasks.models import PersonalTask  # noqa: E402

ALL_ON = ModuleAccess({})


@pytest.mark.parametrize("prompt,intent", [
    ("Kolik mám otevřených úkolů?", "open_tasks"),
    ("kolik úkolů mám", "open_tasks"),
    ("Kolik mám úkolů?", "open_tasks"),
    ("kolik je nesplněných osobních úkolů", "open_tasks"),
    ("Kolik úkolů mám ještě otevřených?", "open_tasks"),
    ("Jaký je nejbližší deadline", "next_deadline"),
    ("Jaký je můj nejbližší termín?", "next_deadline"),
    ("další termín?", "next_deadline"),
    ("Co mě čeká nejdřív?", "next_deadline"),
])
def test_detect_known(prompt, intent):
    assert qa.detect(prompt) == intent


@pytest.mark.parametrize("prompt", [
    "", None,
    "označ všechny úkoly jako hotové",            # zápis
    "kolik úkolů a jaký je nejbližší termín",      # dva záměry → nejasné
    "kolik jsem utratil za úkoly",                 # Finance
    "kolik peněz mi zbývá na účtu",                # Finance
    "proč mám tolik úkolů",                        # vysvětlení → LLM
    "kolik úkolů jsem dokončil minulý týden",      # jiné období
    "kolik mám připomínek",                        # mimo sadu
    "kolik mám otevřených úkolů ve škole a v práci a co s nimi mám dělat dál",  # dlouhé
    "co mám dnes",                                 # řeší denní plán (planner), ne tady
    # review #288: filtr, který rychlá odpověď neumí, nesmí spadnout do „všech otevřených úkolů“
    "Kolik mám hotových úkolů?",                   # stav
    "Kolik mám školních úkolů?",                   # jiné záznamy
    "Kolik mám úkolů zítra?",                      # období
    "kolik úkolů mám na zítra",
    "kolik mám úkolů v práci",
    "kolik úkolů po termínu",
    "kolik mám dnešních úkolů",
    "kolik splněných úkolů",
    "kolik úkolů s vysokou prioritou",
    "jaký je nejbližší termín zkoušky",            # termín jen jedné oblasti
    "další termín ve škole",
])
def test_detect_ambiguous_or_other_goes_to_chat(prompt):
    assert qa.detect(prompt) is None


@pytest.fixture
def db():
    engine = create_engine("sqlite+pysqlite:///:memory:", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    Base.metadata.create_all(engine)
    session = sessionmaker(bind=engine)()
    yield session
    session.close()
    engine.dispose()


def test_open_tasks_counts_overdue_and_today_in_prague(db):
    today = date(2027, 1, 4)
    for title, due, status in [("A", date(2027, 1, 1), "open"), ("B", today, "open"), ("C", None, "open"),
                               ("D", today, "done")]:
        db.add(PersonalTask(title=title, due_on=due, status=status, priority="normal"))
    db.add(PersonalTask(title="E", status="open", priority="normal", archived_at=datetime(2027, 1, 2)))
    db.commit()
    text = qa.open_tasks_answer(db, access=ALL_ON, today=today)
    assert text == "Otevřených osobních úkolů: 3. Z toho 1 po termínu a 1 na dnes. Seznam: /tasks"


def test_open_tasks_empty_and_module_off(db):
    assert qa.open_tasks_answer(db, access=ALL_ON, today=date(2027, 1, 4)) == "Nemáš žádný otevřený osobní úkol."
    assert "vypnutý" in qa.open_tasks_answer(db, access=ModuleAccess({"tasks": False}), today=date(2027, 1, 4))


def _payload(*items, day="2027-01-04"):
    return {"date": day, "timeline": [], "attention": [], "upcoming": list(items)}


def _item(id_, title, d, time=None, area=None, status="upcoming", type_="reminder"):
    return {"id": id_, "type": type_, "title": title, "date": d, "time": time, "area": area, "status": status,
            "href": f"/x?{id_}"}


def test_next_deadline_picks_earliest_and_skips_finance_done_and_notifications(db):
    payload = _payload(
        _item("reminder:9", "Zaplatit nájem", "2027-01-04", "08:00", area="finance"),   # Finance – nikdy
        _item("reminder:8", "Hotová věc", "2027-01-04", "07:00", status="done"),
        _item("notification:1", "Upozornění", "2027-01-04", "06:00", type_="notification"),
        _item("exam:2", "Zkouška z matiky", "2027-01-06"),
        _item("reminder:3", "Zubař", "2027-01-05", "14:30"),
    )
    with patch("today_service.build_today", return_value=payload):
        text = qa.next_deadline_answer(db, access=ALL_ON, now_utc=datetime(2027, 1, 4, 10, 0))
    assert text == "Nejbližší termín: Zubař – zítra v 14:30. Otevřít: /x?reminder:3"
    assert "nájem" not in text.lower()


def test_next_deadline_empty(db):
    with patch("today_service.build_today", return_value=_payload()):
        text = qa.next_deadline_answer(db, access=ALL_ON, now_utc=datetime(2027, 1, 4, 10, 0))
    assert text == "V nejbližších dnech nevidím žádný otevřený termín."


def test_next_deadline_real_today_uses_prague_date(db):
    """Skutečný build_today: 23:30 UTC 4. 1. = 0:30 v Praze 5. 1. → připomínka 5. 1. je „dnes", ne „zítra"."""
    from models import Reminder
    db.add(Reminder(title="Ranní běh", due_at=datetime(2027, 1, 5, 6, 0), status="scheduled", recurrence="none",
                    fire_count=0, created_at=datetime(2027, 1, 1), updated_at=datetime(2027, 1, 1)))
    db.commit()
    text = qa.next_deadline_answer(db, access=ALL_ON, now_utc=datetime(2027, 1, 4, 23, 30))
    assert text.startswith("Nejbližší termín: Ranní běh – dnes v 07:00"), text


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
            patch("module_registry.current_access", return_value=ALL_ON):
        c = TestClient(main.app)
        c.db = session
        yield c
        c.close()
    engine.dispose()


def test_chat_quick_answer_makes_zero_llm_calls_and_is_saved(client):
    import main
    db = client.db()
    conv = Conversation(title="Test")
    db.add(conv)
    db.add(PersonalTask(title="Koupit filtr", status="open", priority="normal"))
    db.commit()
    conv_id = conv.id
    db.close()
    with patch.object(main, "ask_ai", side_effect=AssertionError("LLM se nesmí volat")) as llm, \
            patch.object(main, "generate_plan", side_effect=AssertionError("planner se nesmí volat")):
        body = client.post("/chat", json={"conversation_id": conv_id, "message": "Kolik mám otevřených úkolů?"}).json()
    assert llm.call_count == 0
    assert body["answer"].startswith("Otevřených osobních úkolů: 1.")
    assert body["quick_answer"] == {"intent": "open_tasks"} and body["pending_actions"] == []
    db = client.db()
    try:
        saved = db.get(Message, body["message_id"])
        assert saved.role == "assistant" and '"path": "quick"' in saved.ai_trace
    finally:
        db.close()


def test_chat_ambiguous_goes_to_normal_path(client):
    import main
    fake = {"answer": "LLM odpověď", "pending_actions": []}
    with patch.object(main, "ask_ai", return_value=dict(fake)) as llm:
        body = client.post("/chat", json={"messages": [{"role": "user", "content": "proč mám tolik úkolů?"}]}).json()
    assert llm.call_count == 1 and body["answer"] == "LLM odpověď"


def test_quick_failure_falls_back_to_normal_path(client):
    import main
    with patch.object(qa, "answer", side_effect=RuntimeError("boom")), \
            patch.object(main, "ask_ai", return_value={"answer": "záloha", "pending_actions": []}) as llm:
        body = client.post("/chat", json={"messages": [{"role": "user", "content": "kolik úkolů mám"}]}).json()
    assert llm.call_count == 1 and body["answer"] == "záloha"
