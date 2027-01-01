"""MRK-276: regresní síto izolace Financí (navazuje na MRK-60/71).

Do Financí se vloží unikátní syntetické „kanárky“ (protistrana, účet, částky, finanční cíl, notifikace, Aktivita).
Pak projdou existující cesty, které posílají data do LLM nebo do chatového kontextu, a žádná nesmí kanárka obsahovat:

- chat (`ai.ask_ai`) s falešným LLM: system prompt, CURRENT STATE kontext, nabídnuté tooly, výsledky všech
  nabídnutých READ toolů (falešný model je zavolá) a zdroje odpovědi (MRK-257) – i když odpověď modelu
  kanárka zmíní;
- Denní přehled (snapshot i zprávy pro LLM), Týdenní přehled, Denní uzávěrka (MRK-256);
- Vision (MRK-207): payload pro model nese jen otázku a obrázek.

Kontrola, že síto opravdu chytá: úmyslně vložený únik do kontextu chatu síto zachytí. Povolený lokální export
Financí (bez AI) kanárky dál obsahuje. Žádná reálná data, žádná síť, žádné LLM, žádná migrace.
"""
import json
import re
import types
from datetime import date, datetime
from unittest.mock import patch

import pytest

import ai
import evening_review
import export_service
import tools
import vision_service
from briefing_service import build_messages
from briefing_snapshot import build_snapshot
from context_service import CurrentContext
from models import ActivityLog, Goal, Notification
from module_registry import ModuleAccess
from modules.finance import service as fs
from tests import test_finance_rules as _rules
from tests.finance_fakes import row
from tool_registry import READ_SPECS
from weekly_snapshot import build_weekly_snapshot

db, account = _rules.db, _rules.account
import_rows = _rules.import_rows

NOW = datetime(2026, 10, 22, 6, 0)  # čtvrtek 8:00 v Praze
TODAY = date(2026, 10, 22)

# Unikátní syntetické hodnoty – nikde jinde v repu ani ve fixtures se nevyskytují.
PARTY = "Kanarek Pekarna Qx7"
ACCOUNT = "Ucet Kanarek Zl9"
GOAL = "Kanarek rezerva Wm4"
AMOUNT = "-87654.31"
INCOME = "13579.24"
# Varianty zápisu částek (tečka, čárka, mezera / NBSP v tisících, haléře) + textové kanárky.
CANARIES = re.compile(
    r"kanarek|qx7|zl9|wm4|87[\s\u00a0]?654[.,]31|8765431|13[\s\u00a0]?579[.,]24|1357924", re.IGNORECASE)


def leaks(payload) -> list[str]:
    text = payload if isinstance(payload, str) else json.dumps(payload, ensure_ascii=False, default=str)
    return sorted({m.group(0) for m in CANARIES.finditer(text)})


def assert_no_finance_leak(payload, where: str) -> None:
    found = leaks(payload)
    assert not found, f"{where}: Finance kanárek v payloadu pro AI: {found}"


@pytest.fixture
def seeded(db, account):
    acc = fs.create_account(db, name=ACCOUNT, kind="current")
    db.commit()
    import_rows(db, acc, row("2026-10-21", AMOUNT, "k1", PARTY), row("2026-10-20", INCOME, "k2", PARTY))
    import_rows(db, account, row("2026-10-21", "-120.00", "k3", PARTY))
    db.add(Goal(area="finance", title=GOAL, tracking_type="automatic", source="finance_balance",
                target_value=87654.31, status="active", target_date=date(2026, 10, 24)))
    db.add(Goal(area="personal", title="Naučit se vařit", status="active", progress=40, target_date=date(2026, 10, 24)))
    db.flush()
    db.add(ActivityLog(timestamp=NOW, area="finance", action_type="update",
                       summary=f"Platba {PARTY} {AMOUNT} Kč", entity_type="FinanceTransaction", entity_id=1))
    db.add(Notification(notification_type="finance_goal_stagnation", area="finance", title=f"{GOAL} stojí",
                        message=f"Zůstatek {ACCOUNT}: 87 654,31 Kč", severity="warning", created_at=NOW,
                        last_triggered_at=NOW, source_type="goal", source_id=1, dedupe_key="sieve:finance"))
    db.commit()
    # síto nesmí být prázdné: kanárci v DB opravdu jsou
    assert leaks([t.counterparty_name for t in db.query(fs.FinanceTransaction).all()])
    return db


# ---------- chat: falešné LLM, které zavolá všechny nabídnuté READ tooly ----------

READ_NAMES = {s.name for s in READ_SPECS}


def _tool_call(i: int, name: str):
    return types.SimpleNamespace(id=f"call_{i}", type="function",
                                 function=types.SimpleNamespace(name=name, arguments="{}"))


def _reply(content=None, tool_calls=None):
    msg = types.SimpleNamespace(content=content, tool_calls=tool_calls)
    return types.SimpleNamespace(choices=[types.SimpleNamespace(message=msg, finish_reason="stop")], usage=None)


def run_chat(session, question: str, *, context_patch=None) -> tuple[list[dict], dict]:
    calls: list[dict] = []

    def fake_llm(api_messages, **kw):
        calls.append({"messages": json.loads(json.dumps(api_messages, default=str)), "tools": kw.get("tools")})
        offered = [t["function"]["name"] for t in (kw.get("tools") or [])]
        reads = [n for n in offered if n in READ_NAMES]
        if len(calls) == 1 and reads:
            return _reply(tool_calls=[_tool_call(i, n) for i, n in enumerate(reads)])
        # model kanárka zmíní (opakuje otázku) – zdroje odpovědi ho přesto nesmí propojit s Financemi
        return _reply(content=f"K {PARTY} nemám data.")

    patches = [patch.object(ai, "SessionLocal", lambda: session), patch.object(tools, "SessionLocal", lambda: session),
               patch.object(ai, "_llm_create_with_retry", fake_llm), patch.object(ai, "record_ai_metric", lambda *a, **k: None),
               patch.object(session, "close", lambda: None)]
    if context_patch is not None:
        patches.append(patch.object(ai, "_build_context_safely", context_patch))
    for p in patches:
        p.start()
    try:
        result = ai.ask_ai([{"role": "user", "content": question}])
    finally:
        for p in reversed(patches):
            p.stop()
    assert calls, "dotaz musí jít do (falešného) LLM"
    return calls, result


QUESTIONS = (
    "Kolik jsem utratil v Kanarek Pekarna Qx7?",  # kanárek v otázce uživatele je jeho vlastní text – viz níže
    "Jaký mám zůstatek na účtu a jak jsem na tom s penězi?",
    "Co se za poslední týden stalo? Shrň aktivitu, cíle a upozornění.",
    "Naplánuj mi dnešek.",
)


def _without_user_text(calls: list[dict], question: str) -> list[dict]:
    """Uživatelův vlastní text (a jeho ozvěna v odpovědi modelu) není únik z Financí – z payloadu se vynechá."""
    out = []
    for c in calls:
        msgs = [m for m in c["messages"] if not (m.get("role") == "user" and m.get("content") == question)]
        out.append({"messages": msgs, "tools": c["tools"]})
    return out


@pytest.mark.parametrize("question", QUESTIONS)
def test_chat_llm_payloads_and_sources_have_no_finance(seeded, question):
    calls, result = run_chat(seeded, question)
    assert_no_finance_leak(_without_user_text(calls, question), f"chat LLM payload ({question})")
    tool_names = {t["function"]["name"] for c in calls for t in (c["tools"] or [])}
    assert not {n for n in tool_names if "finance" in n.lower()}, "žádný Finance tool"
    assert_no_finance_leak({k: v for k, v in result.items() if k != "answer"}, f"zdroje/trace odpovědi ({question})")


def test_chat_sieve_really_runs_tools_and_context(seeded):
    """Síto musí cesty opravdu projít: kontext CURRENT STATE se poslal a aspoň jeden READ tool proběhl."""
    calls, _ = run_chat(seeded, QUESTIONS[2])
    systems = [m for m in calls[0]["messages"] if m.get("role") == "system"]
    assert len(systems) >= 2, "system prompt + CURRENT STATE kontext"
    tool_results = [m for c in calls for m in c["messages"] if m.get("role") == "tool"]
    assert tool_results, "falešný model zavolal nabídnuté READ tooly"
    assert "Naučit se vařit" in json.dumps(calls, ensure_ascii=False), "ne-finanční data do AI jdou (síto není prázdné)"


def test_sieve_catches_an_injected_leak(seeded):
    """Úmyslný únik: kontext chatu obohacený o finanční transakci → síto musí selhat."""
    def leaky_context(db_, message):
        t = db_.query(fs.FinanceTransaction).filter(fs.FinanceTransaction.counterparty_name == PARTY).first()
        text = f"CURRENT STATE\nfinance: {t.counterparty_name} {t.amount_minor / 100:.2f}"
        return CurrentContext(text=text, sections=("finance",), estimated_tokens=10, covered_tools=frozenset(),
                              memory_text="")
    question = QUESTIONS[1]
    calls, _ = run_chat(seeded, question, context_patch=leaky_context)
    with pytest.raises(AssertionError, match="Finance kanárek"):
        assert_no_finance_leak(_without_user_text(calls, question), "chat s úmyslným únikem")


# ---------- přehledy a uzávěrka ----------

def test_daily_briefing_snapshot_and_llm_messages(seeded):
    snap = build_snapshot(seeded, NOW)
    assert_no_finance_leak(snap.render(), "Denní přehled – snapshot")
    assert_no_finance_leak(build_messages(snap), "Denní přehled – zprávy pro LLM")
    assert "Naučit se vařit" in snap.render(), "ne-finanční cíl v přehledu zůstává"


def test_weekly_review_snapshot(seeded):
    weekly = build_weekly_snapshot(seeded, date(2026, 10, 19), NOW).render()
    assert_no_finance_leak(weekly, "Týdenní přehled")


def test_evening_review(seeded):
    assert_no_finance_leak(evening_review.build(seeded, NOW, access=ModuleAccess({})), "Denní uzávěrka")


# ---------- Vision ----------

def test_vision_payload_carries_only_question_and_image(seeded):
    sent = []

    class FakeCompletions:
        def create(self, **kw):
            sent.append(kw)
            msg = types.SimpleNamespace(content="Na obrázku je kočka.")
            return types.SimpleNamespace(choices=[types.SimpleNamespace(message=msg)], usage=None)

    client = types.SimpleNamespace(chat=types.SimpleNamespace(completions=FakeCompletions()))
    # pojistka limitů AI (llm_guard) tu není předmětem testu – jen obsah payloadu
    with patch.object(vision_service.llm_guard, "reserve", lambda model, est: object()), \
            patch.object(vision_service.llm_guard, "settle", lambda ticket, tokens: None):
        vision_service.describe("Co je na obrázku?", b"\xff\xd8fake", model="vision-test", client=client)
    assert sent, "Vision zavolal (falešný) model"
    assert_no_finance_leak(sent, "Vision payload")


# ---------- povolený lokální export (bez AI) ----------

def test_local_finance_export_still_works(seeded):
    label, datasets = export_service.finance_datasets(ModuleAccess({}))
    assert datasets, "Finance export je dostupný"
    req = export_service.make_request(seeded, None, None)
    data = export_service.collect(datasets, req)
    assert leaks(data), "autorizovaný lokální export Financí obsahuje transakce (kanárky)"
    assert not [s for s in READ_SPECS if "export" in s.name.lower()], "export není AI tool"
