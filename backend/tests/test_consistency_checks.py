"""MRK-273: read-only kontrola konzistence – testovací nekonzistence se najde, platné záznamy se neoznačí, výpadek
jedné kontroly nezablokuje ostatní, nic se nezapíše, žádný obsah ve výstupu, Finance jen odděleně. Bez sítě."""
import json
from datetime import date, datetime, timedelta

import pytest
from sqlalchemy import func, inspect, text

import consistency_checks as cc
from delivery_models import DeliveryEvent
from models import Delivery, FinanceTransaction, Goal, Memory, Notification, PushSubscription, Reminder, WorkSession
from tests.finance_fakes import row
from tests import test_finance_rules as _rules

db, account, api = _rules.db, _rules.account, _rules.api
NOW = datetime(2026, 11, 10, 12, 0)
SECRET = "Tajný obsah připomínky"


def _note(db, key, *, resolved=False, source_type="system", source_id=None):
    n = Notification(title=SECRET, message=SECRET, notification_type="x", source_type=source_type, source_id=source_id,
                     dedupe_key=key, resolved=resolved, created_at=NOW, last_triggered_at=NOW)
    db.add(n)
    db.flush()
    return n


def _valid(db):
    """Platná data, která žádná kontrola nesmí označit."""
    r = Reminder(title=SECRET, due_at=NOW, status="scheduled")
    db.add_all([r, Reminder(title="b", due_at=NOW, status="done"), Reminder(title="c", due_at=NOW, status="cancelled")])
    db.flush()
    n = _note(db, "reminder:1", source_type="reminder", source_id=r.id)
    _note(db, "reminder:1", resolved=True)  # vyřešená kopie stejného klíče je v pořádku
    sub = PushSubscription(endpoint_hash="h" * 64, endpoint="https://push.example/secret", p256dh="k", auth="a")
    db.add(sub)
    db.flush()
    d = Delivery(notification_id=n.id, channel="webpush", target_id=sub.id, dedupe_key="ok|webpush|1", status="sent",
                 attempts=1, next_attempt_at=NOW, sent_at=NOW)
    db.add(d)
    db.flush()
    db.add(DeliveryEvent(delivery_id=d.id, kind="attempt", at=NOW, attempt=1, trigger="first", outcome="sent"))
    m1 = Memory(content=SECRET, status="superseded")
    db.add(m1)
    db.flush()
    db.add(Memory(content="novější", supersedes_id=m1.id))
    db.add_all([Goal(area="general", title="g", progress=0), Goal(area="general", title="h", progress=100)])
    db.add(WorkSession(date=date(2026, 11, 2), hours=8, hourly_rate=200))
    db.commit()


def _broken(db):
    """Jedna nekonzistence pro každou kontrolu mimo Finance."""
    _note(db, "dup")
    dup = _note(db, "dup")
    orphan_note = _note(db, "reminder:999", source_type="reminder", source_id=999)
    d1 = Delivery(notification_id=99999, channel="webpush", target_id=None, dedupe_key="a", status="pending",
                  attempts=0, next_attempt_at=NOW)
    d2 = Delivery(notification_id=dup.id, channel="webpush", target_id=4242, dedupe_key="b", status="pending",
                  attempts=0, next_attempt_at=NOW)
    d3 = Delivery(notification_id=dup.id, channel="fake", target_id=1, dedupe_key="c", status="sent",
                  attempts=1, next_attempt_at=NOW, sent_at=None)
    db.add_all([d1, d2, d3])
    db.add(DeliveryEvent(delivery_id=777777, kind="shown", at=NOW))
    db.add(Reminder(title="x", due_at=NOW, status="weird"))
    a = Memory(content="a")
    db.add(a)
    db.flush()
    b = Memory(content="b", supersedes_id=a.id)
    db.add(b)
    db.flush()
    a.supersedes_id = b.id  # cyklus a ↔ b
    db.add(Goal(area="general", title="g", progress=140))
    db.add(WorkSession(date=date(2026, 11, 3), hours=0, hourly_rate=200))
    db.commit()
    return {"dup": dup.id, "orphan_note": orphan_note.id, "d1": d1.id, "d2": d2.id, "d3": d3.id}


def _by_key(report):
    return {c["key"]: c for c in report["checks"]}


def test_valid_data_is_not_flagged(db):
    _valid(db)
    report = cc.run_checks(db, cc.CORE_CHECKS)
    assert report["summary"] == {"ok": len(cc.CORE_CHECKS), "issues": 0, "error": 0}, [
        (c["key"], c["count"]) for c in report["checks"] if c["status"] != "ok"]


def test_each_inconsistency_is_found_with_ids(db):
    _valid(db)
    ids = _broken(db)
    checks = _by_key(cc.run_checks(db, cc.CORE_CHECKS))
    assert {k for k, c in checks.items() if c["status"] == "issues"} == {c.key for c in cc.CORE_CHECKS}
    assert checks["notifications_duplicate_open"]["sample_ids"] == [ids["dup"]], "starší z dvojice se neoznačí"
    assert checks["notifications_orphan_reminder"]["sample_ids"] == [ids["orphan_note"]]
    assert checks["deliveries_orphan_notification"]["sample_ids"] == [ids["d1"]]
    assert checks["deliveries_orphan_subscription"]["sample_ids"] == [ids["d2"]]
    assert checks["deliveries_sent_without_time"]["sample_ids"] == [ids["d3"]]
    assert checks["memories_supersede_cycle"]["count"] == 2
    assert all(c["count"] == 1 for k, c in checks.items() if k != "memories_supersede_cycle")


def test_self_supersede_is_found(db):
    m = Memory(content="x")
    db.add(m)
    db.flush()
    m.supersedes_id = m.id
    db.commit()
    assert _by_key(cc.run_checks(db, cc.CORE_CHECKS))["memories_supersede_cycle"]["sample_ids"] == [m.id]


def test_long_supersede_cycle_is_found_but_chain_and_tail_are_not(db):
    """Codex P2: cyklus délky ≥ 3 (1→2→3→1). Řetězec bez cyklu a vzpomínka, která do cyklu jen vede, se neoznačí."""
    ms = [Memory(content=f"m{i}") for i in range(7)]
    db.add_all(ms)
    db.flush()
    a, b, c, tail, x, y, z = ms
    a.supersedes_id, b.supersedes_id, c.supersedes_id = b.id, c.id, a.id  # cyklus délky 3
    tail.supersedes_id = a.id                                             # do cyklu jen vede
    x.supersedes_id, y.supersedes_id = y.id, z.id                         # řetězec bez cyklu
    db.commit()
    check = _by_key(cc.run_checks(db, cc.CORE_CHECKS))["memories_supersede_cycle"]
    assert (check["status"], check["count"], check["sample_ids"]) == ("issues", 3, sorted([a.id, b.id, c.id]))


def test_sample_is_limited_but_count_is_full(db):
    for i in range(cc.SAMPLE_LIMIT + 5):
        db.add(Goal(area="general", title=f"g{i}", progress=-1))
    db.commit()
    c = _by_key(cc.run_checks(db, cc.CORE_CHECKS))["goals_progress_range"]
    assert c["count"] == cc.SAMPLE_LIMIT + 5 and len(c["sample_ids"]) == cc.SAMPLE_LIMIT


def test_failing_check_does_not_block_others(db, monkeypatch):
    _broken(db)

    def boom(_db):
        raise RuntimeError("secret connection string postgres://user:pw@host")

    broken = cc.Check("boom", "x", "Rozbitá kontrola", "-", boom)
    report = cc.run_checks(db, (broken,) + cc.CORE_CHECKS)
    checks = _by_key(report)
    assert checks["boom"]["status"] == "error" and checks["boom"]["error"] == "RuntimeError"
    assert report["summary"]["issues"] == len(cc.CORE_CHECKS)
    assert "postgres://" not in json.dumps(report)


def test_read_only_and_no_content(db):
    _valid(db)
    _broken(db)
    tables = inspect(db.get_bind()).get_table_names()
    before = {t: db.execute(text(f'SELECT COUNT(*) FROM "{t}"')).scalar() for t in tables}
    report = cc.run_checks(db, cc.CORE_CHECKS)
    after = {t: db.execute(text(f'SELECT COUNT(*) FROM "{t}"')).scalar() for t in tables}
    assert before == after
    assert not db.new and not db.dirty and not db.deleted
    body = json.dumps(report, ensure_ascii=False)
    for secret in (SECRET, "push.example", "novější"):
        assert secret not in body


def test_finance_checks_are_separate(db, account):
    _rules.import_rows(db, account, row("2026-10-02", "-100.00", "1", "Obchod"))
    tx = db.query(FinanceTransaction).one()
    ws = WorkSession(date=date(2026, 11, 2), hours=4, hourly_rate=200, finance_transaction_id=tx.id)
    db.add(ws)
    db.commit()
    assert cc.run_checks(db, cc.FINANCE_CHECKS)["summary"] == {"ok": 2, "issues": 0, "error": 0}
    # jiná než systémová a bez ruční volby – jen přímým SQL (ORM ji při flush přepočítá, legacy_compat)
    db.execute(text("UPDATE finance_transactions SET effective_category_id = :c WHERE id = :i"),
               {"c": _rules.cat(db, "food"), "i": tx.id})
    ws2 = WorkSession(date=date(2026, 11, 3), hours=4, hourly_rate=200, finance_transaction_id=987654)
    db.add(ws2)
    db.commit()
    checks = _by_key(cc.run_checks(db, cc.FINANCE_CHECKS))
    assert checks["finance_effective_category"]["sample_ids"] == [tx.id]
    assert checks["work_sessions_missing_finance_tx"]["sample_ids"] == [ws2.id]
    # souhrnná kontrola Finance neobsahuje
    assert not {c.key for c in cc.CORE_CHECKS} & {c.key for c in cc.FINANCE_CHECKS}
    assert all(c.area != "finance" for c in cc.CORE_CHECKS)


def test_rest_endpoints_and_finance_gate(api, db, monkeypatch):
    _broken(db)
    r = api.get("/system/consistency")
    assert r.status_code == 200 and r.headers["cache-control"] == "no-store"
    assert r.json()["summary"]["issues"] == len(cc.CORE_CHECKS)
    assert api.get("/system/consistency/finance").status_code == 200
    monkeypatch.setattr(cc, "_finance_enabled", lambda: False)
    assert api.get("/system/consistency/finance").status_code == 404


def test_not_exposed_to_ai():
    import os
    backend = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
    for name in ("tool_registry.py", "ai.py", "ai_context.py", "context_format.py", "tools.py", "ops_center.py"):
        path = os.path.join(backend, name)
        if os.path.exists(path):
            with open(path, encoding="utf-8") as fh:
                assert "consistency_checks" not in fh.read(), name
