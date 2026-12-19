"""MRK-66: month overview, Search and What Changed over the ledger. Synthetic data only, no network, no LLM."""
from datetime import date, datetime, timedelta, timezone

import pytest

import change_feed as cf
import finance_integrations as fi
from models import DomainEvent, FinanceTransaction, Goal
from module_registry import ModuleAccess
from modules.finance import ledger, overview
from modules.finance import service as fs
from tests.finance_fakes import row
from tests import test_finance_rules as _rules

# sdílené fixtures a pomocníci z MRK-65 (syntetický výpis, in-memory DB, REST klient)
db, account, api = _rules.db, _rules.account, _rules.api
add_rule, cat, import_rows = _rules.add_rule, _rules.cat, _rules.import_rows

CANARY_VS = "8642097531"
CANARY_ACCOUNT = "19-2000145399/0800"
TODAY = date(2026, 10, 20)


def _seed(db, account):
    """Říjen + září na jednom účtu; čísla zvolená tak, aby součty šly ověřit na haléř."""
    add_rule(db, rule_type="merchant_contains", pattern="albert", category_id=cat(db, "food"))
    add_rule(db, rule_type="merchant_contains", pattern="zamestnavatel", category_id=cat(db, "salary"))
    add_rule(db, rule_type="merchant_contains", pattern="sporici", category_id=cat(db, "transfers"))
    import_rows(db, account,
                row("2026-10-01", "45000.00", "1", "Zamestnavatel s.r.o."),
                row("2026-10-02", "-1234.56", "2", "Albert Praha"),
                row("2026-10-03", "-5000.00", "3", "Sporici ucet"),        # převod ven – mimo výdaje
                row("2026-10-04", "2000.00", "4", "Sporici ucet"),         # převod dovnitř – mimo příjmy
                row("2026-10-05", "-99.90", "5", "Kino"),                  # nezařazeno
                row("2026-10-31", "-0.01", "7", "Albert Praha"),
                row("2026-11-01", "-777.00", "8", "Albert Praha"),         # listopad – mimo
                row("2026-09-30", "-300.00", "9", "Albert Praha"),         # září
                row("2026-09-15", "40000.00", "10", "Zamestnavatel s.r.o."),
                row("2026-10-07", "-50.00", "11", "Zrusit", vs=CANARY_VS, party_account=CANARY_ACCOUNT))
    eur = fs.create_account(db, name="Eurový", kind="current", currency="EUR")
    db.commit()
    import_rows(db, eur, row("2026-10-06", "-10.00", "6", "Cizina", currency="EUR"))
    gone = db.query(FinanceTransaction).filter(FinanceTransaction.counterparty_name == "Zrusit").one()
    gone.voided_at = datetime(2026, 10, 8, 9)  # zrušený řádek (import ho jinak než opravou neruší)
    db.commit()


def test_month_totals_transfers_currencies_void_and_previous_month(db, account):
    _seed(db, account)
    o = overview.month_overview(db, date(2026, 10, 1), today=TODAY)
    assert o["month"] == "2026-10" and o["date_from"] == "2026-10-01" and o["date_to"] == "2026-10-31"
    assert o["totals"] == {"income_minor": 4500000, "expenses_minor": 123456 + 9990 + 1,
                           "net_minor": 4500000 - 133447, "transfers_in_minor": 200000,
                           "transfers_out_minor": 500000, "count": 6}
    assert o["other_currencies"] == [{"currency": "EUR", "income_minor": 0, "expenses_minor": 1000, "net_minor": -1000,
                                      "transfers_in_minor": 0, "transfers_out_minor": 0, "count": 1}]
    assert o["previous"] == {"month": "2026-09", "income_minor": 4000000, "expenses_minor": 30000,
                             "net_minor": 3970000}
    assert o["difference"] == {"income_minor": 500000, "expenses_minor": 133447 - 30000,
                               "net_minor": (4500000 - 133447) - 3970000}
    # kategorie: jen výdaje v CZK bez převodů, seřazené podle částky
    assert [(c["name"], c["amount_minor"]) for c in o["by_category"]] == [("Potraviny", 123457), ("Nezařazeno", 9990)]
    assert [x["amount_minor"] for x in o["largest_expenses"]] == [-123456, -9990, -1]
    assert o["largest_expenses"][0]["title"] == "Albert Praha"
    assert o["review"] == {"uncategorized": 2, "possible_duplicate": 0}  # všechny měny a měsíce (jako filtr)
    # leden ↔ prosinec předchozího roku
    assert overview.month_overview(db, date(2027, 1, 1), today=TODAY)["previous"]["month"] == "2026-12"


def test_month_boundary_follows_prague_day(db):
    # 31. 10. 23:30 UTC je v Praze už 1. 11. → listopad (den zaúčtování ručního řádku = pražský den vzniku)
    db.add(FinanceTransaction(amount=100.0, category="jidlo", description="pozdní", transaction_type="expense",
                              created_at=datetime(2026, 10, 31, 23, 30)))
    db.add(FinanceTransaction(amount=50.0, category="jidlo", description="dřívější", transaction_type="expense",
                              created_at=datetime(2026, 10, 31, 22, 30)))
    db.commit()
    assert overview.month_overview(db, date(2026, 10, 1), today=TODAY)["totals"]["expenses_minor"] == 5000
    assert overview.month_overview(db, date(2026, 11, 1), today=TODAY)["totals"]["expenses_minor"] == 10000
    assert overview.month_overview(db, date(2026, 11, 1), today=TODAY)["previous"]["expenses_minor"] == 5000


def test_rows_without_category_count_as_income_and_expenses(db):
    # regrese (review #189): effective_category_id NULL je nepřevod – součty, rozpad i největší výdaje se shodují
    db.add(FinanceTransaction(amount=123.45, category="", transaction_type="expense", booked_on=date(2026, 10, 5)))
    db.add(FinanceTransaction(amount=10.0, category="", transaction_type="income", booked_on=date(2026, 10, 6)))
    db.commit()
    assert {t.effective_category_id for t in db.query(FinanceTransaction)} == {None}
    o = overview.month_overview(db, date(2026, 10, 1), today=TODAY)
    assert (o["totals"]["income_minor"], o["totals"]["expenses_minor"], o["totals"]["count"]) == (1000, 12345, 2)
    assert sum(c["amount_minor"] for c in o["by_category"]) == o["totals"]["expenses_minor"]
    assert [x["amount_minor"] for x in o["largest_expenses"]] == [-12345]
    assert overview.month_totals(db, date(2026, 10, 1))["expenses_minor"] == 12345


def test_top_five_categories_plus_other_rolls_children_up(db, account):
    keys = ["housing", "food", "restaurants", "transport", "shopping", "health", "entertainment"]
    rows = [row("2026-10-%02d" % (i + 1), "-%d.00" % (100 * (i + 1)), str(i + 1), f"Obchod{i}") for i in range(7)]
    import_rows(db, account, *rows)
    sub = fs.create_category(db, name="Supermarket", kind="expense", parent_id=cat(db, "food"))
    db.commit()
    txs = db.query(FinanceTransaction).order_by(FinanceTransaction.booked_on).all()
    for tx, key in zip(txs, keys):
        ledger.set_category(db, tx.id, sub.id if key == "food" else cat(db, key))
    db.commit()
    by_cat = overview.month_overview(db, date(2026, 10, 1), today=TODAY)["by_category"]
    assert [c["name"] for c in by_cat] == ["Zábava", "Zdraví", "Nákupy", "Doprava", "Restaurace a jídlo",
                                          "Ostatní kategorie"]
    assert by_cat[-1] == {"category_id": None, "name": "Ostatní kategorie", "amount_minor": 30000, "count": 2}
    assert sum(c["amount_minor"] for c in by_cat) == 280000


def test_parse_month():
    assert overview.parse_month("2026-02") == date(2026, 2, 1)
    assert overview.parse_month(None, today=TODAY) == date(2026, 10, 1)
    for bad in ("2026-13", "26-01", "2026-1", "abc"):
        with pytest.raises(fs.FinanceError):
            overview.parse_month(bad)


# ---------- Search ----------

def _search(db, q):
    return list(fi.search_finance(db, q))


def test_search_by_counterparty_description_category_and_account_never_sensitive(db, account):
    _seed(db, account)
    import_rows(db, account, row("2026-10-08", "-42.00", "20", "Lekarna U Lva", CANARY_ACCOUNT, CANARY_VS,
                                  "recept platba"))
    found = _search(db, "lekarna")
    assert len(found) == 1
    typ, tx_id, title, sub, extra, area, href = found[0]
    assert (typ, title, area, href) == ("transaction", "Lekarna U Lva", "finance",
                                        f"/finance/transactions?transaction={tx_id}")
    assert sub == "8. 10. 2026 · −42\u00a0Kč · Nezařazeno · Běžný"
    assert [r[1] for r in _search(db, "recept")] == [tx_id]                      # popis
    assert {r[2] for r in _search(db, "potraviny")} == {"Albert Praha"}          # kategorie
    assert len(_search(db, "bezny")) == 10                                       # účet (bez zrušeného řádku)
    assert len(_search(db, "bezny albert")) == 4                                 # všechna slova
    # kanárky: VS ani číslo protiúčtu se nehledají ani nevrací; zrušený řádek se nenajde
    for q in (CANARY_VS, "2000145399", "zrusit", "test"):
        assert _search(db, q) == [], q
    blob = repr(_search(db, "a"))
    assert CANARY_VS not in blob and "2000145399" not in blob


def test_search_runs_in_sql_with_limit_and_like_escaping(db, account):
    import_rows(db, account, *[row("2026-10-%02d" % (i % 28 + 1), "-1.00", str(i), f"Shop {i}") for i in range(70)])
    hits = _search(db, "shop")
    assert len(hits) == fi.SEARCH_LIMIT
    days = [h[3].split(" · ")[0] for h in hits]
    assert days[0].startswith("28. 10.")
    assert _search(db, "%") == [] and _search(db, "_") == []


# ---------- What Changed ----------

def _changes(db):
    since = datetime.now(timezone.utc) - timedelta(days=30)
    items, _ = cf.collect(db, ModuleAccess({"finance": True}), since=since)
    return [i for i in items if i.module_id == "finance" and i.source == "event"]


def test_one_change_per_import_without_private_fields(db, account):
    now = datetime.now(timezone.utc).replace(tzinfo=None)
    import_rows(db, account, row("2026-10-01", "-10.00", "1", "Tajny Obchod", CANARY_ACCOUNT, CANARY_VS, "tajny popis"),
                row("2026-10-03", "-20.00", "2", "Tajny Obchod"), now=now)
    import_rows(db, account, row("2026-10-01", "-10.00", "1", "Tajny Obchod", CANARY_ACCOUNT, CANARY_VS, "tajny popis"),
                row("2026-10-05", "-30.00", "3", "Jiny"), now=now)
    imports = [i for i in _changes(db) if i.entity_type == "import"]
    assert len(imports) == 2
    titles = sorted(i.title for i in imports)
    assert titles == ["Import výpisu: 1 nová, 1 duplicita, 1. 10. 2026 – 5. 10. 2026",
                      "Import výpisu: 2 nové, 0 duplicit, 1. 10. 2026 – 3. 10. 2026"]
    for i in imports:
        assert i.href.startswith("/finance/transactions?import_id=")
        blob = repr(i)
        assert "Tajny" not in blob and "tajny" not in blob and CANARY_VS not in blob


def test_import_title_names_the_bank():
    payload = {"adapter": "mbank_gpc", "counts": {"new": 12, "duplicate": 3, "possible_duplicate": 1},
               "date_from": "2026-10-01", "date_to": "2026-10-31"}
    assert fi.import_change_title(payload) == "Import mBank: 12 nových, 4 duplicity, 1. 10. 2026 – 31. 10. 2026"
    assert fi.import_change_title({}) == "Import výpisu: 0 nových, 0 duplicit"


def test_category_overrides_collapse_per_day(db, account):
    import_rows(db, account, row("2026-10-01", "-10.00", "1", "A"), row("2026-10-02", "-20.00", "2", "B"),
                row("2026-10-03", "-30.00", "3", "C"))
    ids = [t.id for t in db.query(FinanceTransaction).order_by(FinanceTransaction.id)]
    for tx_id in ids:
        ledger.set_category(db, tx_id, cat(db, "food"))
    db.commit()
    overrides = [i for i in _changes(db) if i.entity_type != "import"]
    assert len(overrides) == 1
    assert overrides[0].title == "Změny kategorií transakcí: 3"
    assert overrides[0].href == "/finance/transactions" and overrides[0].entity_id is None
    # starší den = samostatná položka; jediná změna dne zůstane jako běžná položka s odkazem na transakci
    first = (db.query(DomainEvent).filter(DomainEvent.event_type == "finance.transaction.category_overridden")
             .order_by(DomainEvent.id).first())
    first.occurred_at = first.occurred_at - timedelta(days=2)
    db.commit()
    overrides = [i for i in _changes(db) if i.entity_type != "import"]
    assert [o.title for o in overrides][0] == "Změny kategorií transakcí: 2"
    assert overrides[1].href == f"/finance/transactions?transaction={ids[0]}"


# ---------- dashboard + cíle ----------

def test_dashboard_month_excludes_transfers_and_goal_is_unchanged(db, account):
    _seed(db, account)
    db.add(Goal(area="finance", title="Rezerva", status="active", tracking_type="automatic",
                source="finance_balance", target_value=100000))
    db.commit()
    dash = fi.get_finance_with_goal(db, today=TODAY)
    assert (dash["this_month_income"], dash["this_month_expenses"]) == (45000.0, 1334.47)
    # celkový zůstatek: všechny CZK řádky (i převody), bez zrušených – beze změny proti dřívějšku
    total = fs.totals_minor(db)
    assert dash["balance"] == round((total["income_minor"] - total["expenses_minor"]) / 100, 2)
    assert dash["goal"]["current_value"] == dash["balance"]


# ---------- REST ----------

def test_rest_overview(api, db, account):
    _seed(db, account)
    r = api.get("/finance/overview", params={"month": "2026-10"})
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["totals"]["income_minor"] == 4500000 and body["review"]["uncategorized"] == 2
    assert CANARY_VS not in r.text and "2000145399" not in r.text
    assert api.get("/finance/overview", params={"month": "2026-13"}).status_code == 422
    assert api.get("/finance/overview").status_code == 200
