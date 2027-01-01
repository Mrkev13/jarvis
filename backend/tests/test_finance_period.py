"""MRK-270: roční přehled a vlastní období Financí – součet měsíců = součet období, hranice Europe/Prague,
prázdné období, více měn, voided a převody podle pravidel MRK-66. Jen Finance UI (žádné AI). Syntetická data."""
from datetime import date, datetime

import pytest

from models import FinanceTransaction
from modules.finance import overview
from modules.finance import service as fs
from tests.finance_fakes import row
from tests import test_finance_rules as _rules
from tests.test_finance_overview import _seed

db, account, api = _rules.db, _rules.account, _rules.api
TODAY = date(2026, 10, 20)
KEYS = ("income_minor", "expenses_minor", "net_minor", "transfers_in_minor", "transfers_out_minor", "count")


def _sum_months(o, currency=None):
    if currency is None:
        return {k: sum(m["totals"][k] for m in o["months"]) for k in KEYS}
    out = {k: 0 for k in KEYS}
    for m in o["months"]:
        for c in m["other_currencies"]:
            if c["currency"] == currency:
                for k in KEYS:
                    out[k] += c[k]
    return out


def test_year_months_sum_to_year_total_with_transfers_void_and_currencies(db, account):
    _seed(db, account)
    start, last, kind = overview.parse_period("2026", None, None, today=TODAY)
    assert (start, last, kind) == (date(2026, 1, 1), date(2026, 12, 31), "year")
    o = overview.period_overview(db, start, last, kind, today=TODAY)
    assert o["year"] == 2026 and len(o["months"]) == 12
    assert [m["month"] for m in o["months"]][:2] == ["2026-01", "2026-02"]
    assert _sum_months(o) == o["totals"], "součet měsíců = roční součet"
    # září + říjen + listopad ze seedu (voided „Zrusit“ se nepočítá, převody zvlášť)
    assert o["totals"]["income_minor"] == 4000000 + 4500000
    assert o["totals"]["expenses_minor"] == 30000 + 133447 + 77700
    assert (o["totals"]["transfers_in_minor"], o["totals"]["transfers_out_minor"]) == (200000, 500000)
    oct_ = next(m for m in o["months"] if m["month"] == "2026-10")
    assert oct_["totals"] == overview.month_overview(db, date(2026, 10, 1), today=TODAY)["totals"]
    assert [m["future"] for m in o["months"]][9:11] == [False, True]
    # EUR odděleně, bez převodu kurzu; součet měsíců sedí i v cizí měně
    assert [c["currency"] for c in o["other_currencies"]] == ["EUR"]
    assert o["other_currencies"][0]["expenses_minor"] == 1000
    assert _sum_months(o, "EUR") == {k: o["other_currencies"][0][k] for k in KEYS}
    assert sum(c["amount_minor"] for c in o["by_category"]) == o["totals"]["expenses_minor"]


def test_custom_period_is_clipped_to_bounds_and_partial_months_marked(db, account):
    _seed(db, account)
    start, last, kind = overview.parse_period(None, "2026-09-30", "2026-10-02")
    o = overview.period_overview(db, start, last, kind, today=TODAY)
    assert [(m["month"], m["date_from"], m["date_to"], m["partial"]) for m in o["months"]] == [
        ("2026-09", "2026-09-30", "2026-09-30", True), ("2026-10", "2026-10-01", "2026-10-02", True)]
    assert o["totals"]["income_minor"] == 4500000 and o["totals"]["expenses_minor"] == 30000 + 123456
    assert _sum_months(o) == o["totals"]
    assert o["kind"] == "custom" and o["year"] is None


def test_prague_day_boundary_new_year(db):
    # 31. 12. 23:30 UTC je v Praze už 1. 1. → patří do nového roku (booked_on = pražský den)
    db.add(FinanceTransaction(amount=100.0, category="jidlo", description="silvestr", transaction_type="expense",
                              created_at=datetime(2026, 12, 31, 23, 30)))
    db.add(FinanceTransaction(amount=50.0, category="jidlo", description="dřív", transaction_type="expense",
                              created_at=datetime(2026, 12, 31, 22, 30)))
    db.commit()
    y26 = overview.period_overview(db, date(2026, 1, 1), date(2026, 12, 31), "year", today=TODAY)
    y27 = overview.period_overview(db, date(2027, 1, 1), date(2027, 12, 31), "year", today=TODAY)
    assert (y26["totals"]["expenses_minor"], y27["totals"]["expenses_minor"]) == (5000, 10000)
    assert y27["months"][0]["totals"]["expenses_minor"] == 10000


def test_empty_period(db):
    o = overview.period_overview(db, date(2025, 1, 1), date(2025, 12, 31), "year", today=TODAY)
    assert o["is_empty"] is True
    assert o["totals"] == {k: 0 for k in KEYS}
    assert len(o["months"]) == 12 and all(m["totals"]["count"] == 0 for m in o["months"])
    assert o["by_category"] == [] and o["largest_expenses"] == [] and o["other_currencies"] == []


def test_only_foreign_currency_period_is_not_empty(db):
    eur = fs.create_account(db, name="Eurový", kind="current", currency="EUR")
    db.commit()
    _rules.import_rows(db, eur, row("2026-03-06", "-10.00", "6", "Cizina", currency="EUR"))
    o = overview.period_overview(db, date(2026, 1, 1), date(2026, 12, 31), "year", today=TODAY)
    assert o["is_empty"] is False and o["totals"]["count"] == 0
    assert o["months"][2]["other_currencies"][0]["expenses_minor"] == 1000


@pytest.mark.parametrize("args, message", [
    (("2026", "2026-01-01", "2026-02-01"), "buď rok"),
    ((None, "2026-01-01", None), "od i do"),
    ((None, "2026-02-01", "2026-01-01"), "před datem od"),
    ((None, "2026-01-01", "2029-01-31"), "nejvýš 36"),
    ((None, "2026-1-1", "2026-02-01"), "RRRR-MM-DD"),
    ((None, "2026-02-30", "2026-03-01"), "RRRR-MM-DD"),
    (("26", None, None), "rok"),
    (("1999", None, None), "rok"),
])
def test_period_validation(args, message):
    with pytest.raises(fs.FinanceError) as err:
        overview.parse_period(*args, today=TODAY)
    assert err.value.status == 422 and message in err.value.message


def test_default_is_current_prague_year():
    assert overview.parse_period(None, None, None, today=TODAY)[:2] == (date(2026, 1, 1), date(2026, 12, 31))


def test_rest_period(api, db, account):
    _seed(db, account)
    r = api.get("/finance/overview/period", params={"year": "2026"})
    assert r.status_code == 200, r.text
    assert r.json()["totals"]["income_minor"] == 8500000
    r = api.get("/finance/overview/period", params={"from": "2026-10-01", "to": "2026-10-31"})
    assert r.json()["totals"]["income_minor"] == 4500000 and len(r.json()["months"]) == 1
    assert api.get("/finance/overview/period", params={"from": "2026-10-01"}).status_code == 422
    assert api.get("/finance/overview/period", params={"year": "abcd"}).status_code == 422


def test_period_not_exposed_to_ai():
    """MRK-60: přehled období nesmí být v AI vrstvě (žádný tool, kontext ani import)."""
    import os
    backend = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
    for name in ("tool_registry.py", "ai.py", "ai_context.py", "context_format.py", "tools.py"):
        path = os.path.join(backend, name)
        if os.path.exists(path):
            with open(path, encoding="utf-8") as fh:
                text = fh.read()
            assert "period_overview" not in text and "overview/period" not in text, name
