"""MRK-187: tón chatu podle osobnosti – deterministický blok STYLE, jen chatové vlastnosti, v promptu ask_ai,
zbytek promptu i nástroje beze změny. Žádné reálné LLM."""
import json
import os
import sys
import types
from datetime import datetime
from unittest.mock import patch

import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

BACKEND_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
if BACKEND_DIR not in sys.path:
    sys.path.insert(0, BACKEND_DIR)

import ai  # noqa: E402
import jarvis_chat_style as style  # noqa: E402
import jarvis_personality as jp  # noqa: E402
import tools  # noqa: E402
from database import Base  # noqa: E402
from llm_budget import estimate_prompt_tokens  # noqa: E402
from models import JarvisSetting  # noqa: E402
from time_utils import now_local  # noqa: E402

PROFESSIONAL = next(p["values"] for p in jp.PRESETS if p["id"] == "professional")
PLAYFUL = next(p["values"] for p in jp.PRESETS if p["id"] == "playful")


def test_only_chat_traits():
    assert style.CHAT_TRAITS == ("playfulness", "sarcasm", "talkativeness")


def test_default_profile_block():
    block = style.style_block(jp.DEFAULTS)  # hravost 65, sarkasmus 45, upovídanost 30
    assert block.splitlines() == [style.HEADER, "- An occasional light remark is fine.",
                                  "- Rare dry irony, never at the user's expense.",
                                  "- Keep answers short, no unsolicited comments."]
    assert "wording only" in block and "confirmations" in block


@pytest.mark.parametrize("trait,value,expected", [
    ("playfulness", 0, "Neutral tone"), ("playfulness", 34, "Neutral tone"), ("playfulness", 35, "occasional"),
    ("playfulness", 69, "occasional"), ("playfulness", 70, "Playful tone"), ("playfulness", 100, "Playful tone"),
    ("sarcasm", 24, "No irony"), ("sarcasm", 25, "Rare dry irony"), ("sarcasm", 60, "Dry ironic wit"),
    ("talkativeness", 34, "Keep answers short"), ("talkativeness", 35, "Brief;"), ("talkativeness", 70, "friendly"),
])
def test_bands(trait, value, expected):
    assert expected in style.style_block({**jp.DEFAULTS, trait: value})


def test_other_traits_do_not_change_chat():
    other = {**jp.DEFAULTS, "curiosity": 0, "autonomy": 0, "expressiveness": 100}
    assert style.style_block(other) == style.style_block(jp.DEFAULTS)


def test_presets_differ_and_block_is_small():
    blocks = {style.style_block(v) for v in (jp.DEFAULTS, PROFESSIONAL, PLAYFUL)}
    assert len(blocks) == 3
    for values in (jp.DEFAULTS, PROFESSIONAL, PLAYFUL, {k: 100 for k in jp.TRAIT_KEYS}):
        assert estimate_prompt_tokens(style.style_block(values)) <= 80


@pytest.fixture
def Session():
    engine = create_engine("sqlite+pysqlite:///:memory:", connect_args={"check_same_thread": False},
                           poolclass=StaticPool)
    Base.metadata.create_all(engine)
    yield sessionmaker(bind=engine)
    engine.dispose()


def save(Session, traits=None, raw=None):
    db = Session()
    db.add(JarvisSetting(key=jp.KEY, value=raw or json.dumps({"version": 1, "traits": traits})))
    db.commit()
    db.close()


def test_chat_style_block_reads_saved_profile(Session):
    db = Session()
    assert style.chat_style_block(db) == style.style_block(jp.DEFAULTS), "bez řádku = výchozí"
    db.close()
    save(Session, PLAYFUL)
    db = Session()
    assert style.chat_style_block(db) == style.style_block(PLAYFUL)
    db.close()


def test_broken_profile_or_db_error_falls_back_to_default(Session):
    save(Session, raw="{nope")
    db = Session()
    assert style.chat_style_block(db) == style.style_block(jp.DEFAULTS)
    with patch.object(jp, "profile", side_effect=RuntimeError("db down")):
        assert style.chat_style_block(db) == style.style_block(jp.DEFAULTS)
    db.close()


def _reply(content):
    msg = types.SimpleNamespace(content=content, tool_calls=None)
    return types.SimpleNamespace(choices=[types.SimpleNamespace(message=msg, finish_reason="stop")], usage=None)


# Pevné hodiny: systémový prompt nese „Current local time: HH:MM" – dva běhy přes přelom minuty by se lišily.
FIXED_NOW_UTC = datetime(2027, 1, 15, 9, 30)


def run_chat(Session, now_utc=FIXED_NOW_UTC):
    seen = []

    def fake_llm(api_messages, **kw):
        seen.append({"system": api_messages[0]["content"], "tools": kw.get("tools")})
        return _reply("Ahoj.")
    with patch.object(ai, "SessionLocal", Session), patch.object(tools, "SessionLocal", Session), \
            patch.object(ai, "_llm_create_with_retry", fake_llm), \
            patch.object(ai, "_build_context_safely", lambda db, message: None), \
            patch.object(ai, "now_local", lambda: now_local(now_utc)):
        ai.ask_ai([{"role": "user", "content": "vysvětli mi, jak funguje fotosyntéza"}])
    assert seen, "dotaz musí jít do (falešného) LLM"
    return seen[0]


@pytest.mark.parametrize("profile", [None, PROFESSIONAL, PLAYFUL])
def test_ask_ai_system_prompt_gets_style_and_nothing_else_changes(Session, profile):
    baseline = run_chat(Session)
    if profile:
        save(Session, profile)
    call = run_chat(Session)
    expected = style.style_block(profile or jp.DEFAULTS)
    assert call["system"].startswith(ai.SYSTEM_PROMPT), "pravidla beze změny a před stylem"
    assert call["system"].endswith(expected) and call["system"].count("STYLE (") == 1
    assert call["system"].replace(expected, "") == baseline["system"].replace(style.style_block(jp.DEFAULTS), "")
    assert call["tools"] == baseline["tools"], "osobnost nemění nástroje"


def test_fixed_clock_is_what_makes_prompts_comparable(Session):
    """Regrese: porovnání promptů nesmí záviset na reálných hodinách (dřív padalo na přelomu minuty)."""
    a = run_chat(Session, datetime(2027, 1, 15, 9, 30, 59))
    b = run_chat(Session, datetime(2027, 1, 15, 9, 31, 0))
    assert a["system"] != b["system"] and "Current local time: 10:30" in a["system"]
    assert run_chat(Session)["system"] == run_chat(Session)["system"]
