"""MRK-65: deterministic rules, override invariants, transactions page API, accounts/categories/rules API, events.
Synthetic statements only (tests/finance_fakes.py) – no real bank data, no network, no LLM."""
import json
from datetime import date, datetime
from unittest.mock import patch

import pytest

from models import ActivityLog, DomainEvent, FinanceTransaction
from modules.finance import ledger, rules, service as fs
from modules.finance.importing import core, storage
from modules.finance.importing.rows import REGISTRY, NormalizedRow
from modules.finance.legacy_compat import builtin_category_id
from modules.finance.models import FinanceRule
from tests.finance_fakes import SyntheticAdapter, row, statement

NOW = datetime(2026, 10, 20, 12, 0)
SECRET = "PRIVATNI7Q"  # ve vzoru/popisu pravidla – nesmí do událostí ani Aktivity


@pytest.fixture
def db(tmp_path, monkeypatch):
    from sqlalchemy import create_engine
    from sqlalchemy.orm import sessionmaker
    from sqlalchemy.pool import StaticPool
    from database import Base

    monkeypatch.setenv("FINANCE_IMPORT_TMP_DIR", str(tmp_path / "finance-import"))
    engine = create_engine("sqlite+pysqlite:///:memory:", connect_args={"check_same_thread": False},
                           poolclass=StaticPool)
    Base.metadata.create_all(engine)
    session = sessionmaker(bind=engine)()
    fs.ensure_builtin_categories(session)
    session.commit()
    REGISTRY.register(SyntheticAdapter())
    yield session
    REGISTRY.unregister(SyntheticAdapter.id)
    session.close()
    engine.dispose()


@pytest.fixture
def account(db):
    acc = fs.create_account(db, name="Běžný", kind="current")
    db.commit()
    return acc


def cat(db, key):
    return builtin_category_id(db.connection(), key)


def import_rows(db, account, *rows, now=NOW):
    path = storage.new_upload_path()
    path.write_bytes(statement(*rows))
    p = core.preview_import(db, account_id=account.id, upload=path, now=now)
    return core.commit_import(db, p["preview_token"], now=now)


def add_rule(db, **data):
    data.setdefault("category_id", cat(db, "food"))
    r = rules.create_rule(db, data)
    db.commit()
    return r


def candidate(**kw):
    base = dict(account_id=1, amount_minor=-10000, direction="out", merchant="albert", description="albert praha",
                counterparty_account_hash=None, vs="")
    base.update(kw)
    return rules.Candidate(**base)


# ---------- engine ----------

def test_rule_types_and_constraints(db, account):
    _, digest = fs.account_identifier("123-4567890/0800")
    norm = NormalizedRow(row_no=2, booked_on=date(2026, 10, 1), amount_minor=-25000, currency="CZK",
                         counterparty_name="ALBERT Česká", counterparty_account_hash=digest, vs="0042",
                         description="Platba kartou ŠKODA")
    c = rules.Candidate.from_row(norm, account.id)
    assert (c.merchant, c.description, c.vs) == ("albert ceska", "platba kartou skoda", "42")

    def match(**data):
        data.setdefault("category_id", cat(db, "food"))
        return rules.matches(FinanceRule(**rules._clean(db, data, None)), c)

    assert match(rule_type="merchant_exact", pattern="Albert Česká")
    assert not match(rule_type="merchant_exact", pattern="Albert")
    assert match(rule_type="merchant_contains", pattern="ALBERT")
    assert match(rule_type="description_contains", pattern="škoda")
    assert not match(rule_type="counterparty_account", pattern="123-4567891/0800")  # jiné číslo
    assert match(rule_type="counterparty_account", pattern="123-4567890/0800")
    assert match(rule_type="vs", pattern="42") and match(rule_type="vs", pattern="00042")
    # volitelná omezení
    assert not match(rule_type="merchant_contains", pattern="albert", direction="in")
    assert match(rule_type="merchant_contains", pattern="albert", direction="out", account_id=account.id)
    assert match(rule_type="merchant_contains", pattern="albert", amount_min_minor=25000, amount_max_minor=25000)
    assert not match(rule_type="merchant_contains", pattern="albert", amount_min_minor=25001)
    assert not match(rule_type="merchant_contains", pattern="albert", amount_max_minor=24999)
    # bez jména protistrany (mBank GPC) je obchodníkem text řádku
    no_party = rules.Candidate.from_row(NormalizedRow(row_no=2, booked_on=date(2026, 10, 1), amount_minor=-1,
                                                      currency=None, description="LIDL 123"), account.id)
    assert no_party.merchant == "lidl 123"


def test_precedence_priority_then_specificity_then_id_including_ties(db, account):
    food, shop, other = cat(db, "food"), cat(db, "shopping"), cat(db, "other")
    contains = add_rule(db, rule_type="merchant_contains", pattern="albert", category_id=other, priority=100)
    exact = add_rule(db, rule_type="merchant_exact", pattern="albert", category_id=shop, priority=100)
    on_account = add_rule(db, rule_type="merchant_contains", pattern="albert", category_id=food, priority=100,
                          account_id=account.id)
    c = candidate(account_id=account.id)
    # stejná priorita: účet > přesná > obsahuje
    assert rules.first_match(rules.active_rules(db), c).id == on_account.id
    assert rules.first_match(rules.active_rules(db), candidate(account_id=999)).id == exact.id
    # nižší priorita vyhrává před specifičností
    low = add_rule(db, rule_type="description_contains", pattern="praha", category_id=other, priority=10)
    assert rules.first_match(rules.active_rules(db), c).id == low.id
    # úplná shoda priority i specifičnosti → nižší id; výsledek nezávisí na pořadí v DB
    twin = add_rule(db, rule_type="description_contains", pattern="albert", category_id=shop, priority=10)
    assert low.id < twin.id
    import random
    ordered = rules.active_rules(db)
    for seed in range(5):
        shuffled = ordered[:]
        random.Random(seed).shuffle(shuffled)
        assert sorted(shuffled, key=rules.sort_key) == ordered  # pořadí nezávisí na pořadí z DB
    assert [r.id for r in rules.active_rules(db)] == [low.id, twin.id, on_account.id, exact.id, contains.id]
    # neaktivní a archivované pravidlo se nepoužije
    rules.update_rule(db, low.id, {"active": False})
    rules.archive_rule(db, twin.id)
    db.commit()
    assert rules.first_match(rules.active_rules(db), c).id == on_account.id


def test_import_uses_rules_and_records_the_rule(db, account):
    rule = add_rule(db, rule_type="merchant_contains", pattern="albert", description="Albert = potraviny")
    import_rows(db, account, row(bank_id="1", party="ALBERT 0123"), row(bank_id="2", party="Kino"))
    albert, kino = db.query(FinanceTransaction).order_by(FinanceTransaction.txn_key).all()
    assert (albert.system_category_id, albert.effective_category_id, albert.rule_id, albert.category_source) == \
        (cat(db, "food"), cat(db, "food"), rule.id, "rule")
    assert (kino.effective_category_id, kino.rule_id, kino.category_source) == (cat(db, "uncategorized"), None, "none")
    origin = ledger.ledger_detail(db, albert.id)["category_origin"]
    assert origin["kind"] == "rule" and origin["rule"]["id"] == rule.id
    assert origin["rule"]["description"] == "Albert = potraviny"
    assert ledger.ledger_detail(db, kino.id)["category_origin"]["kind"] == "none"


# ---------- invarianty ----------

def test_override_survives_reimport_correction_and_rule_change(db, account):
    add_rule(db, rule_type="merchant_contains", pattern="albert")
    import_rows(db, account, row(bank_id="7", party="Albert", amount="-100.00"))
    tx = db.query(FinanceTransaction).one()
    ledger.set_category(db, tx.id, cat(db, "entertainment"))
    db.commit()
    # oprava stejné transakce bankou (jiná částka) + nové pravidlo s vyšší prioritou
    add_rule(db, rule_type="merchant_exact", pattern="albert", category_id=cat(db, "shopping"), priority=1)
    import_rows(db, account, row(bank_id="7", party="Albert", amount="-120.00"), now=datetime(2026, 10, 21, 9))
    db.refresh(tx)
    assert tx.amount_minor == -12000  # oprava proběhla
    assert (tx.override_category_id, tx.effective_category_id, tx.category_source) == \
        (cat(db, "entertainment"), cat(db, "entertainment"), "manual")
    # zrušení ruční volby → zpět na systémovou kategorii z pravidla
    ledger.set_category(db, tx.id, None)
    db.commit()
    db.refresh(tx)
    assert (tx.override_category_id, tx.effective_category_id) == (None, cat(db, "food"))
    assert ledger.ledger_detail(db, tx.id)["category_origin"]["kind"] == "rule"


def test_new_rule_only_affects_new_imports(db, account):
    import_rows(db, account, row(bank_id="1", party="Albert"))
    old = db.query(FinanceTransaction).one()
    assert old.effective_category_id == cat(db, "uncategorized")
    rule = add_rule(db, rule_type="merchant_contains", pattern="albert")
    rules.update_rule(db, rule.id, {"category_id": cat(db, "shopping")})
    db.commit()
    # tentýž výpis znovu = duplicita, nic se nezmění; nový řádek dostane kategorii z pravidla
    import_rows(db, account, row(bank_id="1", party="Albert"), row(bank_id="2", party="Albert", booked_on="2026-10-02"),
                now=datetime(2026, 10, 21, 9))
    db.refresh(old)
    new = db.query(FinanceTransaction).filter(FinanceTransaction.id != old.id).one()
    assert old.effective_category_id == cat(db, "uncategorized") and old.rule_id is None
    assert new.effective_category_id == cat(db, "shopping") and new.rule_id == rule.id


def test_archived_category_and_rule_stay_readable(db, account):
    custom = fs.create_category(db, name="Kavárny", kind="expense")
    db.commit()
    rule = add_rule(db, rule_type="merchant_contains", pattern="kava", category_id=custom.id,
                    description="Kavárny")
    import_rows(db, account, row(bank_id="1", party="Kava bar"))
    tx = db.query(FinanceTransaction).one()
    rules.archive_rule(db, rule.id)
    fs.archive_category(db, custom.id)
    db.commit()
    detail = ledger.ledger_detail(db, tx.id)
    assert detail["category_name"] == "Kavárny"
    assert detail["category_origin"]["rule"] == {"id": rule.id, "description": "Kavárny",
                                                  "rule_label": "Obchodník obsahuje", "archived": True}
    assert [r["id"] for r in rules.list_rules(db)] == []
    assert [r["id"] for r in rules.list_rules(db, include_archived=True)] == [rule.id]
    ledger.set_category(db, tx.id, cat(db, "food"))
    db.commit()
    with pytest.raises(fs.FinanceError):  # archivovanou kategorii nejde nově přiřadit
        ledger.set_category(db, tx.id, custom.id)
    with pytest.raises(fs.FinanceError):
        rules.update_rule(db, rule.id, {"priority": 5})


def test_active_rule_into_archived_category_is_skipped(db, account):
    # regrese (review #188): archivace kategorie bez archivace pravidla – nové importy ji už nedostanou
    custom = fs.create_category(db, name="Kavárny", kind="expense")
    db.commit()
    rule = add_rule(db, rule_type="merchant_contains", pattern="kava", category_id=custom.id, priority=1)
    fallback = add_rule(db, rule_type="merchant_contains", pattern="bar", category_id=cat(db, "restaurants"))
    import_rows(db, account, row(bank_id="1", party="Kava bar"))
    old = db.query(FinanceTransaction).one()
    assert (old.effective_category_id, old.rule_id) == (custom.id, rule.id)
    fs.archive_category(db, custom.id)
    db.commit()
    import_rows(db, account, row(bank_id="2", party="Kava bar"), row(bank_id="3", party="Kava doma"),
                now=datetime(2026, 10, 21, 9))
    new = {t.counterparty_name: t for t in db.query(FinanceTransaction).filter(FinanceTransaction.id != old.id)}
    assert (new["Kava bar"].effective_category_id, new["Kava bar"].rule_id) == (cat(db, "restaurants"), fallback.id)
    assert (new["Kava doma"].effective_category_id, new["Kava doma"].rule_id) == (cat(db, "uncategorized"), None)
    db.refresh(old)
    assert (old.effective_category_id, old.rule_id) == (custom.id, rule.id)  # historie beze změny
    assert db.get(FinanceRule, rule.id).active is True  # pravidlo samo zůstává


def test_rule_validation_never_echoes_the_pattern(db):
    bad = [
        {"rule_type": "regex", "pattern": "x"},
        {"rule_type": "merchant_contains", "pattern": "   "},
        {"rule_type": "vs", "pattern": "abc"},
        {"rule_type": "vs", "pattern": "12345678901"},
        {"rule_type": "counterparty_account", "pattern": ""},
        {"rule_type": "merchant_contains", "pattern": "x", "amount_min_minor": 500, "amount_max_minor": 100},
        {"rule_type": "merchant_contains", "pattern": "x", "direction": "sideways"},
        {"rule_type": "merchant_contains", "pattern": "x", "category_id": cat(db, "uncategorized")},
        {"rule_type": "merchant_contains", "pattern": "x", "category_id": 9999},
        {"rule_type": "merchant_contains", "pattern": "x", "priority": -1},
        {"rule_type": "merchant_contains", "pattern": "x", "amount_min_minor": 1.5},
    ]
    for data in bad:
        data.setdefault("category_id", cat(db, "food"))
        with pytest.raises(fs.FinanceError) as exc:
            rules.create_rule(db, {**data, "description": SECRET})
        assert SECRET not in exc.value.message and "regex" not in exc.value.message
    assert db.query(FinanceRule).count() == 0


# ---------- události a soukromí ----------

def test_events_and_activity_carry_ids_only(db, account):
    rule = add_rule(db, rule_type="merchant_contains", pattern=f"albert {SECRET}", description=f"Pravidlo {SECRET}")
    rules.update_rule(db, rule.id, {"pattern": f"lidl {SECRET}", "priority": 5})
    rules.archive_rule(db, rule.id)
    acc_rule = add_rule(db, rule_type="counterparty_account", pattern="19-2000145399/0800")
    assert rules.rule_dict(acc_rule)["pattern"] is None  # otisk čísla se neukazuje
    import_rows(db, account, row(bank_id="1", party="Kino"))
    tx = db.query(FinanceTransaction).one()
    ledger.set_category(db, tx.id, cat(db, "entertainment"))
    db.commit()
    events = {e.event_type: e for e in db.query(DomainEvent).all()}
    assert {"finance.rule.created", "finance.rule.updated", "finance.rule.archived",
            "finance.transaction.category_overridden"} <= set(events)
    override = events["finance.transaction.category_overridden"]
    assert override.payload == {"transaction_id": tx.id, "category_id": cat(db, "entertainment"),
                                "previous_category_id": cat(db, "uncategorized"), "override": True}
    dumped = json.dumps([e.payload for e in events.values()], ensure_ascii=False)
    assert SECRET.lower() not in dumped.lower() and "albert" not in dumped and "19-2000145399" not in dumped
    activity = db.query(ActivityLog).filter(ActivityLog.entity_type.in_(["FinanceRule", "FinanceTransaction"])).all()
    text = json.dumps([(a.summary, a.delta_json) for a in activity], ensure_ascii=False, default=str)
    assert "albert" not in text.lower() and "lidl" not in text.lower() and "2000145399" not in text
    assert any(a.entity_type == "FinanceTransaction" and "Zábava" in a.summary for a in activity)


# ---------- seznam transakcí ----------

def test_ledger_filters_search_and_keyset_paging(db, account):
    import_rows(db, account, *[row(bank_id=str(i), booked_on=f"2026-10-{i:02d}", party=f"Obchod {i}",
                                   amount="250.00" if i % 5 == 0 else "-100.00") for i in range(1, 13)])
    manual = fs.create_manual_transaction(db, amount_minor=5000, direction="out", category="Potraviny",
                                          description="hotovost trh")
    db.commit()
    voided = fs.create_manual_transaction(db, amount_minor=700, direction="out", category="Ostatní")
    fs.void_transaction(db, voided.id)
    db.commit()

    seen, cursor = [], None
    while True:
        page = ledger.list_ledger(db, account_id=account.id, limit=5, cursor=cursor)
        seen += [t["id"] for t in page["transactions"]]
        cursor = page["next_cursor"]
        if not cursor:
            break
    assert len(seen) == len(set(seen)) == 12
    days = [t["booked_on"] for t in ledger.list_ledger(db, account_id=account.id)["transactions"]]
    assert days == sorted(days, reverse=True)

    assert {t["direction"] for t in ledger.list_ledger(db, direction="in")["transactions"]} == {"in"}
    assert len(ledger.list_ledger(db, direction="in", account_id=account.id)["transactions"]) == 2
    rng = ledger.list_ledger(db, date_from=date(2026, 10, 3), date_to=date(2026, 10, 4))["transactions"]
    assert sorted(t["booked_on"] for t in rng) == ["2026-10-03", "2026-10-04"]
    assert [t["id"] for t in ledger.list_ledger(db, q="obchod 11")["transactions"]] != []
    assert ledger.list_ledger(db, q="OBCHOD 1%")["transactions"] == []  # % je doslovný znak, ne zástupný
    assert [t["id"] for t in ledger.list_ledger(db, q="hotovost")["transactions"]] == [manual.id]
    uncategorized = ledger.list_ledger(db, review="uncategorized")["transactions"]
    assert len(uncategorized) == 12 and manual.id not in [t["id"] for t in uncategorized]
    food = ledger.list_ledger(db, category_id=cat(db, "food"))["transactions"]
    assert [t["id"] for t in food] == [manual.id]
    # podkategorie: filtr na Příjmy zahrne Výplatu
    tx = ledger.list_ledger(db, direction="in")["transactions"][0]
    ledger.set_category(db, tx["id"], cat(db, "salary"))
    db.commit()
    assert tx["id"] in [t["id"] for t in ledger.list_ledger(db, category_id=cat(db, "income"))["transactions"]]
    # zrušené jen na požádání
    assert voided.id not in [t["id"] for t in ledger.list_ledger(db)["transactions"]]
    shown = {t["id"]: t for t in ledger.list_ledger(db, show_voided=True, limit=200)["transactions"]}
    assert shown[voided.id]["voided"] is True
    with pytest.raises(fs.FinanceError):
        ledger.list_ledger(db, cursor="nesmysl")
    with pytest.raises(fs.FinanceError):
        ledger.list_ledger(db, review="all")


def test_possible_duplicate_filter(db, account):
    import_rows(db, account, row(bank_id="1"))
    tx = db.query(FinanceTransaction).one()
    tx.review_flag = True
    db.commit()
    assert [t["id"] for t in ledger.list_ledger(db, review="possible_duplicate")["transactions"]] == [tx.id]


# ---------- REST ----------

@pytest.fixture
def api(db, monkeypatch):
    from fastapi.testclient import TestClient
    import database
    import main
    from module_registry import ModuleAccess

    monkeypatch.setattr(database, "SessionLocal", lambda: db)
    monkeypatch.setattr(main, "SessionLocal", lambda: db)
    monkeypatch.setattr(db, "close", lambda: None)
    client = TestClient(main.app)
    with patch.object(main, "auth_enabled", return_value=False), \
            patch.object(main, "current_access", return_value=ModuleAccess({})):
        yield client
    client.close()


def test_rest_accounts_categories_rules_and_ledger(api, db, account):
    # účty: číslo účtu → jen maska
    r = api.post("/finance/accounts", json={"name": "Spořicí", "kind": "savings", "identifier": "670100-2201234567/6210"})
    assert r.status_code == 200, r.text
    saved = r.json()
    assert saved["masked_identifier"] == "…4567/6210" and "2201234567" not in r.text
    assert api.patch(f"/finance/accounts/{saved['id']}", json={"name": "Spoření"}).json()["name"] == "Spoření"
    assert api.post(f"/finance/accounts/{saved['id']}/archive").json()["archived"] is True
    manual = next(a for a in api.get("/finance/accounts").json() if a["builtin"])
    assert api.post(f"/finance/accounts/{manual['id']}/archive").status_code == 409

    # kategorie: nejvýš dvě úrovně, vestavěné nejdou archivovat
    parent = api.post("/finance/categories", json={"name": "Koníčky", "kind": "expense"}).json()
    child = api.post("/finance/categories", json={"name": "Foto", "kind": "expense", "parent_id": parent["id"]}).json()
    assert api.post("/finance/categories", json={"name": "X", "kind": "expense",
                                                  "parent_id": child["id"]}).status_code == 422
    assert api.patch(f"/finance/categories/{child['id']}", json={"name": "Fotografie"}).json()["name"] == "Fotografie"
    assert api.post(f"/finance/categories/{cat(db, 'food')}/archive").status_code == 409
    assert api.post(f"/finance/categories/{parent['id']}/archive").status_code == 409  # nejdřív podkategorie
    assert api.post(f"/finance/categories/{child['id']}/archive").json()["archived"] is True
    assert child["id"] not in [c["id"] for c in api.get("/finance/categories").json()]
    assert child["id"] in [c["id"] for c in api.get("/finance/categories?include_archived=true").json()]

    # pravidla
    r = api.post("/finance/rules", json={"rule_type": "merchant_contains", "pattern": "Albert",
                                          "category_id": cat(db, "food"), "description": "Potraviny"})
    assert r.status_code == 200, r.text
    rule = r.json()
    assert rule["pattern"] == "albert" and rule["rule_label"] == "Obchodník obsahuje"
    assert api.post("/finance/rules", json={"rule_type": "merchant_contains", "pattern": "",
                                             "category_id": cat(db, "food")}).status_code == 422
    assert api.patch(f"/finance/rules/{rule['id']}", json={"priority": 7}).json()["priority"] == 7
    assert api.patch(f"/finance/rules/{rule['id']}", json={"active": False}).json()["active"] is False
    assert api.post(f"/finance/rules/{rule['id']}/archive").json()["archived"] is True
    assert api.get("/finance/rules").json() == []

    # transakce: seznam, detail, ruční kategorie
    import_rows(db, account, row(bank_id="1", party="Kino"))
    page = api.get(f"/finance/ledger?account_id={account.id}").json()
    tx_id = page["transactions"][0]["id"]
    assert page["next_cursor"] is None
    r = api.put(f"/finance/ledger/{tx_id}/category", json={"category_id": cat(db, "entertainment")})
    assert r.status_code == 200, r.text
    assert r.json()["category_origin"]["kind"] == "manual" and r.json()["overridden"] is True
    assert api.get(f"/finance/ledger/{tx_id}").json()["category_name"] == "Zábava"
    assert api.put(f"/finance/ledger/{tx_id}/category", json={"category_id": None}).json()["overridden"] is False
    assert api.put("/finance/ledger/99999/category", json={"category_id": None}).status_code == 404
    assert api.get("/finance/ledger?direction=up").status_code == 422
    assert api.get("/finance/ledger/99999").status_code == 404
