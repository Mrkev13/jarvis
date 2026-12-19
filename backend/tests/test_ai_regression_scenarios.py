"""MRK-168: regresní scénáře z nahlášených špatných odpovědí Jarvise (`tests/ai_scenarios/*.json`).

Scénář vzniká v přehledu nahlášení (/ai/feedback → „Stáhnout scénář“, `ai_feedback.build_scenario`): dotaz
uživatele, co Jarvis tehdy zvolil (`observed`) a jaké nástroje zvolit měl (`expected.tools`). Test ho přehraje bez
LLM a bez sítě ve dvou krocích:

1. **Rozhodnutí routeru** – router musí pro dotaz nabídnout všechny očekávané nástroje (jinak je model nemá
   k dispozici a chyba se vrátí).
2. **Přehrání od místa chyby** – fake LLM v prvním kole zavolá očekávané nástroje (prázdné argumenty), `ask_ai` je
   nesmí zablokovat (`tool_not_routed`, `write_not_available`, `module_unavailable`). Zápisový nástroj bez
   argumentů nemusí akci připravit – ověřuje se jen, že ho cesta pustí.

Nový scénář: soubor ze stránky ulož do `tests/ai_scenarios/<id>.json`; bez opravy routeru/nástrojů má padat.
"""
import json
import os
import sys
import types
from pathlib import Path
from unittest.mock import patch

import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

BACKEND_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
if BACKEND_DIR not in sys.path:
    sys.path.insert(0, BACKEND_DIR)

import ai  # noqa: E402
import ai_feedback  # noqa: E402
import tools  # noqa: E402
from database import Base  # noqa: E402
from tool_registry import TOOLS_BY_NAME  # noqa: E402
from tool_router import route_tools  # noqa: E402

SCENARIO_DIR = Path(__file__).parent / "ai_scenarios"
SCENARIOS = sorted(SCENARIO_DIR.glob("*.json"))
BLOCKED = {"tool_not_routed", "write_not_available", "module_unavailable"}


def _load(path: Path) -> dict:
    data = json.loads(path.read_text(encoding="utf-8"))
    assert data.get("v") == ai_feedback.SCENARIO_VERSION, f"{path.name}: neznámá verze scénáře"
    assert data["id"] == path.stem, f"{path.name}: název souboru = id scénáře"
    assert data["expected"]["tools"], f"{path.name}: chybí očekávané nástroje"
    assert all(t in TOOLS_BY_NAME for t in data["expected"]["tools"]), f"{path.name}: neznámý nástroj"
    return data


def _user_texts(data: dict) -> list[str]:
    return [m["content"] for m in data["messages"] if m.get("role") == "user"]


def test_there_is_at_least_one_scenario():
    assert SCENARIOS, "tests/ai_scenarios/ je prázdné"


@pytest.mark.parametrize("path", SCENARIOS, ids=lambda p: p.stem)
def test_router_offers_expected_tools(path):
    data = _load(path)
    route = route_tools(_user_texts(data))
    missing = [t for t in data["expected"]["tools"] if not route.allows(t)]
    assert not missing, f"{data['id']}: router ({route.reason}, oblasti {sorted(route.areas)}) nenabídl {missing}"


def _llm(content=None, tool_calls=None):
    msg = types.SimpleNamespace(content=content, tool_calls=tool_calls)
    return types.SimpleNamespace(choices=[types.SimpleNamespace(message=msg, finish_reason="stop")], usage=None)


@pytest.mark.parametrize("path", SCENARIOS, ids=lambda p: p.stem)
def test_replay_from_the_wrong_decision(path):
    data = _load(path)
    expected = data["expected"]["tools"]
    calls = [types.SimpleNamespace(id=f"s{i}", function=types.SimpleNamespace(name=name, arguments="{}"))
             for i, name in enumerate(expected)]
    script = [_llm(tool_calls=calls), _llm(content="ok")]
    seen: list[list[dict]] = []

    def fake_llm(api_messages, **kwargs):
        seen.append([dict(m) for m in api_messages])
        return script.pop(0)

    engine = create_engine("sqlite+pysqlite:///:memory:", connect_args={"check_same_thread": False},
                           poolclass=StaticPool)
    Base.metadata.create_all(engine)
    session = sessionmaker(bind=engine)
    try:
        with patch.object(ai, "SessionLocal", session), patch.object(tools, "SessionLocal", session), \
                patch.object(ai, "_llm_create_with_retry", fake_llm), \
                patch.object(ai, "_build_context_safely", lambda db, message: None):
            result = ai.ask_ai(list(data["messages"]))
    finally:
        engine.dispose()
    assert result["trace"]["rounds"][0] == expected
    results = {m["tool_call_id"]: json.loads(m["content"]) for m in seen[-1] if m.get("role") == "tool"}
    for call in calls:
        out = results[call.id]
        error = out.get("error") if isinstance(out, dict) else None
        assert error not in BLOCKED, f"{data['id']}: {call.function.name} zablokován ({error})"
