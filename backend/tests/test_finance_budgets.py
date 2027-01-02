"""MRK-255: kategoriální měsíční rozpočty – čerpání z ledgeru (import, oprava, storno, převody, měny, hranice
měsíce), platnost limitu od měsíce, audit, REST a izolace všech rozpočtových dat od AI. Syntetická data, bez sítě."""
import json
import re
from datetime import date, datetime

import pytest

import evening_review
from briefing_service import build_messages
from briefing_snapshot import build_snapshot
from models import ActivityLog, FinanceBudget, FinanceTransaction
from module_registry import ModuleAccess
from modules.finance import budgets, ledger, overview
from modules.finance import service as fs
from tests import test_finance_ai_sieve as sieve
from tests import test_finance_rules as _rules
from tests.finance_fakes import row
from weekly_snapshot import build_weekly_snapshot

db, account, api = _rules.db, _rules.account, _rules.api
cat, import_rows, add_rule = _rules.cat, _rules.import_rows, _rules.add_rule
OCT, NOV = date(2026, 10, 1), date(2026, 11, 1)


def _budget(data, key_name):
    return next(b for b in data["budgets"] if b["name"] == key_name)


def _seed(db, account):
    add_rule(db, rule_type="merchant_contains", pattern="albert", category_id=cat(db, "food"))
    add_rule(db, rule_type="merchant_contains", pattern="sporici", category_id=cat(db, "transfers"))
    import_rows(db, account,
                row("2026-10-01", "-1000.00", "1", "Albert Praha"),
                row("2026-10-31", "-500.00", "2", "Albert Praha"),
                row("2026-11-01", "-777.00", "3", "Albert Praha"),     # listopad – mimo říjen
                row("2026-09-30", "-300.00", "4", "Albert Praha"),     # září – mimo říjen
                row("2026-10-03", "-5000.00", "5", "Sporici ucet"),    # převod – nečerpá
                row("2026-10-05", "-250.00", "6", "Kino"))             # nezařazeno
    eur = fs.create_account(db, name="Eurový", kind="current", currency="EUR")
    db.commit()
    import_rows(db, eur, row("2026-10-06", "-10.00", "7", "Albert Wien", currency="EUR"))
    db.commit()


def test_spent_follows_ledger_month_currency_and_transfers(db, account):
    _seed(db, account)
    budgets.set_limit(db, category_id=cat(db, "food"), month_start=OCT, limit_minor=200000)
    db.commit()
    data = budgets.month_budgets(db, OCT)
    food = _budget(data, "Potraviny")
    assert (food["spent_minor"], food["remaining_minor"], food["pct"], food["status"]) == (150000, 50000, 75, "ok")
    assert food["count"] == 2
    assert data["other_currency_count"] == 1, "EUR výdaj se nepřepočítává, jen počítá"
    assert [u["name"] for u in data["unbudgeted"]] == ["Nezařazeno"]
    # stejné pravidlo jako přehled měsíce – čísla sedí
    by_cat = {c["name"]: c["amount_minor"] for c in overview.month_overview(db, OCT, today=date(2026, 11, 2))["by_category"]}
    assert by_cat["Potraviny"] == food["spent_minor"]


def test_correction_void_and_reimport_recompute_without_double_count(db, account):
    _seed(db, account)
    budgets.set_limit(db, category_id=cat(db, "food"), month_start=OCT, limit_minor=160000)
    db.commit()
    kino = db.query(FinanceTransaction).filter(FinanceTransaction.counterparty_name == "Kino").one()
    ledger.set_category(db, kino.id, cat(db, "food"))  # ruční oprava kategorie
    db.commit()
    food = _budget(budgets.month_budgets(db, OCT), "Potraviny")
    assert (food["spent_minor"], food["status"]) == (175000, "over")
    kino.voided_at = datetime(2026, 10, 8, 9)  # storno
    db.commit()
    assert _budget(budgets.month_budgets(db, OCT), "Potraviny")["spent_minor"] == 150000
    # stejný výpis znovu: duplicity se nezaevidují, čerpání se nezmění
    import_rows(db, account, row("2026-10-01", "-1000.00", "1", "Albert Praha"))
    assert _budget(budgets.month_budgets(db, OCT), "Potraviny")["spent_minor"] == 150000
    assert db.query(FinanceBudget).count() == 1, "čerpání se neukládá"


def test_limit_validity_from_month_history_and_removal(db, account):
    food = cat(db, "food")
    budgets.set_limit(db, category_id=food, month_start=OCT, limit_minor=100000)
    budgets.set_limit(db, category_id=food, month_start=OCT, limit_minor=100000)  # beze změny
    budgets.set_limit(db, category_id=food, month_start=date(2026, 12, 15), limit_minor=150000)
    db.commit()
    assert [b["limit_minor"] for b in budgets.month_budgets(db, date(2026, 9, 1))["budgets"]] == []
    assert _budget(budgets.month_budgets(db, NOV), "Potraviny")["limit_minor"] == 100000
    assert _budget(budgets.month_budgets(db, date(2027, 1, 1)), "Potraviny")["limit_minor"] == 150000
    budgets.set_limit(db, category_id=food, month_start=date(2027, 2, 1), limit_minor=None)
    db.commit()
    assert budgets.month_budgets(db, date(2027, 3, 1))["budgets"] == []
    assert _budget(budgets.month_budgets(db, NOV), "Potraviny")["limit_minor"] == 100000, "historie zůstává"
    audits = db.query(ActivityLog).filter(ActivityLog.entity_type == "FinanceBudget").all()
    assert len(audits) == 3 and all(a.area == "finance" for a in audits)


def test_validation(db, account):
    with pytest.raises(fs.FinanceError):
        budgets.set_limit(db, category_id=cat(db, "salary"), month_start=OCT, limit_minor=100)  # příjem
    with pytest.raises(fs.FinanceError):
        budgets.set_limit(db, category_id=cat(db, "food"), month_start=OCT, limit_minor=0)
    with pytest.raises(fs.FinanceError):
        budgets.set_limit(db, category_id=999999, month_start=OCT, limit_minor=100)
    sub = fs.create_category(db, name="Pekárna", kind="expense", parent_id=cat(db, "food"))
    with pytest.raises(fs.FinanceError):
        budgets.set_limit(db, category_id=sub.id, month_start=OCT, limit_minor=100)
    assert budgets.status_of(79, 100) == "ok" and budgets.status_of(80, 100) == "warning"
    assert budgets.status_of(100, 100) == "warning" and budgets.status_of(101, 100) == "over"


def test_subcategory_spend_counts_to_parent(db, account):
    sub = fs.create_category(db, name="Pekárna", kind="expense", parent_id=cat(db, "food"))
    add_rule(db, rule_type="merchant_contains", pattern="pekarna", category_id=sub.id)
    import_rows(db, account, row("2026-10-02", "-100.00", "s1", "Pekarna U Rohu"))
    budgets.set_limit(db, category_id=cat(db, "food"), month_start=OCT, limit_minor=1000)
    db.commit()
    assert _budget(budgets.month_budgets(db, OCT), "Potraviny")["spent_minor"] == 10000


def test_rest(api, db, account):
    food = cat(db, "food")
    r = api.put("/finance/budgets", json={"category_id": food, "month": "2026-10", "limit_minor": 50000})
    assert r.status_code == 200, r.text
    assert r.json()["budgets"][0]["limit_minor"] == 50000
    assert api.get("/finance/budgets?month=2026-10").json()["month"] == "2026-10"
    assert api.get("/finance/budgets?month=2026-13").status_code == 422
    assert api.put("/finance/budgets", json={"category_id": food, "month": "2026-10", "limit_minor": -1}).status_code == 422
    assert api.put("/finance/budgets", json={"category_id": food, "month": "2026-10", "limit_minor": 1, "x": 1}).status_code == 422
    assert api.delete("/finance/budgets").status_code == 405


# ---------- izolace od AI (MRK-60): limit ani čerpání nesmí do chatu, přehledů ani uzávěrky ----------

BUDGET_CANARY = re.compile(r"97[\s\u00a0]?531[.,]86|9753186|Kanarkova kategorie Vb5|vb5", re.IGNORECASE)


def _no_budget_leak(payload, where):
    text = payload if isinstance(payload, str) else json.dumps(payload, ensure_ascii=False, default=str)
    assert not BUDGET_CANARY.search(text), f"{where}: rozpočet v payloadu pro AI"


def test_budget_data_never_reaches_ai(db, account):
    c = fs.create_category(db, name="Kanarkova kategorie Vb5", kind="expense")
    db.commit()
    budgets.set_limit(db, category_id=c.id, month_start=date(2026, 10, 1), limit_minor=9753186)
    db.commit()
    assert BUDGET_CANARY.search(json.dumps(budgets.month_budgets(db, OCT), ensure_ascii=False)), "kanárek v Financích je"
    for question in ("Jak jsem na tom s rozpočtem na jídlo?", "Co se za poslední týden stalo?", "Naplánuj mi dnešek."):
        calls, result = sieve.run_chat(db, question)
        _no_budget_leak(sieve._without_user_text(calls, question), f"chat ({question})")
        _no_budget_leak(result, f"odpověď chatu ({question})")
    snap = build_snapshot(db, sieve.NOW)
    _no_budget_leak(snap.render(), "denní přehled")
    _no_budget_leak(build_messages(snap), "denní přehled – LLM")
    _no_budget_leak(build_weekly_snapshot(db, date(2026, 10, 19), sieve.NOW).render(), "týdenní přehled")
    _no_budget_leak(evening_review.build(db, sieve.NOW, access=ModuleAccess({})), "denní uzávěrka")
