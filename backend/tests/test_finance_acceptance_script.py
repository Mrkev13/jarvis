"""MRK-68: scripts/finance_acceptance.py – real import flow with the synthetic adapter, no real bank data, no network.
The script must find what the gate asks for and never print a value from the statement."""
import io
from datetime import datetime

import pytest

from models import ActivityLog, BackupLog, FinanceTransaction
from modules.finance import service as fs
from modules.finance.importing import core, storage
from modules.finance.importing.rows import REGISTRY
from scripts import finance_acceptance as fa
from tests.finance_fakes import SyntheticAdapter, row, statement

NOW = datetime(2026, 12, 20, 10, 0)
CANARY = "Obchodnik7QZ"
CONTENT = statement(row(bank_id="b1", party=CANARY, amount="-250.40", description="nakup potravin"),
                    row(bank_id="b2", party="Lekarna", amount="-99.00", description="leky"))


@pytest.fixture
def db(tmp_path, monkeypatch):
    from sqlalchemy import create_engine
    from sqlalchemy.orm import sessionmaker
    from sqlalchemy.pool import StaticPool
    from database import Base

    monkeypatch.setenv("FINANCE_IMPORT_TMP_DIR", str(tmp_path / "finance-import"))
    monkeypatch.setenv("OFFSITE_BACKUP_ENABLED", "false")
    engine = create_engine("sqlite+pysqlite:///:memory:", connect_args={"check_same_thread": False},
                           poolclass=StaticPool)
    Base.metadata.create_all(engine)
    session = sessionmaker(bind=engine)()
    REGISTRY.register(SyntheticAdapter())
    yield session
    REGISTRY.unregister(SyntheticAdapter.id)
    session.close()
    engine.dispose()


def imported(db):
    account = fs.create_account(db, name="Účet", kind="current")
    db.commit()
    path = storage.new_upload_path()
    path.write_bytes(CONTENT)
    token = core.preview_import(db, account_id=account.id, upload=path, now=NOW)["preview_token"]
    core.commit_import(db, token, now=NOW)
    return account


def roots(tmp_path):
    empty = tmp_path / "empty"
    empty.mkdir(exist_ok=True)
    return {"dočasná složka importu": str(storage.upload_dir()), "MEDIA_DIR": str(empty)}


def output(lines):
    return "\n".join(lines)


def test_clean_import_passes_without_printing_values(db, tmp_path):
    imported(db)
    db.add(BackupLog(started_at=datetime(2026, 12, 20, 11), finished_at=datetime(2026, 12, 20, 11), status="success"))
    db.add(ActivityLog(area="habits", action_type="update", summary="nesouvisející záznam"))
    db.commit()
    ok, lines = fa.run(db, canaries=[CANARY, "Lekarna"], roots=roots(tmp_path), health_fetch=lambda: '{"status":"healthy"}')
    text = output(lines)
    assert "importy celkem: 1, potvrzené: 1" in text and "nové=2" in text
    assert "kanár #1: nenalezen" in text and "kanár #2: nenalezen" in text
    assert "surový soubor výpisu: dočasná složka importu nenalezen, MEDIA_DIR nenalezen" in text
    assert "[OK] Co se změnilo" in text and "[OK] vyhledávání: text pro hledání má 2 z 2" in text
    assert "[OK] práce → Finance" in text and "[OK] AI: Finance tooly v registru = 0" in text
    assert "[OK] místní záloha pořízená po posledním importu: ano" in text
    # off-site off in tests → the gate stays red until MRK-217 is done on the server
    assert "[CHYBA] záloha mimo server obsahuje zálohu po importu: ne, configured=False status=disabled" in text
    assert not ok
    for value in (CANARY, "Lekarna", "250", "99.00", "potravin", "leky", str(tmp_path)):
        assert value not in text


def test_leaks_raw_file_and_work_sync_are_reported(db, tmp_path):
    account = imported(db)
    leak = tmp_path / "empty" / "kopie.bin"
    (tmp_path / "empty").mkdir()
    leak.write_bytes(CONTENT)                                          # raw statement left in MEDIA_DIR
    db.add(ActivityLog(area="chat", action_type="create", summary=f"zmínka {CANARY.lower()}"))
    db.add(FinanceTransaction(transaction_type="income", amount=10, category="Ostatní", source="work_sync",
                              account_id=account.id, created_at=datetime(2026, 12, 21)))
    db.commit()
    ok, lines = fa.run(db, canaries=[CANARY], roots=roots(tmp_path), health_fetch=lambda: f'{{"x":"{CANARY}"}}')
    text = output(lines)
    assert not ok
    assert "MEDIA_DIR NALEZEN" in text
    assert "kanár #1: NALEZEN (activity_logs, /health)" in text
    assert "[CHYBA] práce → Finance: nových transakcí ze směn od prvního importu = 1" in text
    assert CANARY not in text and CANARY.lower() not in text and "kopie.bin" not in text


def test_without_imports_the_gate_is_not_ok(db, tmp_path):
    ok, lines = fa.run(db, roots=roots(tmp_path), health_fetch=lambda: "")
    assert not ok and "importy celkem: 0" in output(lines) and "[--] kanáry: nezadané" in output(lines)


def test_canaries_from_stdin_ignore_short_and_blank_lines():
    assert fa.read_canaries(io.StringIO("Abcd\n\n  xy \n Lekarna \n")) == ["Abcd", "Lekarna"]


def test_same_bank_key_on_two_accounts_is_not_a_duplicate(db, tmp_path):
    """Codex #234: uniqueness is (account_id, txn_key)."""
    imported(db)
    second = fs.create_account(db, name="Druhý účet", kind="current")
    db.commit()
    path = storage.new_upload_path()
    path.write_bytes(CONTENT)                                  # same bank ids b1/b2, other account
    token = core.preview_import(db, account_id=second.id, upload=path, now=NOW)["preview_token"]
    core.commit_import(db, token, now=NOW)
    assert db.query(FinanceTransaction).filter_by(source="import").count() == 4
    ok, lines = fa.duplicate_checks(db)
    assert ok and "stejný klíč transakce 2×=0" in output(lines)


def test_offsite_copy_must_contain_a_backup_taken_after_the_import(db, tmp_path, monkeypatch):
    """Codex #234: a fresh upload of a dump taken BEFORE the import does not count."""
    from models import OffsiteBackupRun
    import offsite_restic
    imported(db)                                               # committed at NOW (10:00)
    old = BackupLog(started_at=datetime(2026, 12, 20, 9), finished_at=datetime(2026, 12, 20, 9, 5), status="success")
    new = BackupLog(started_at=datetime(2026, 12, 20, 11, 30), finished_at=datetime(2026, 12, 20, 11, 35),
                    status="success")
    db.add_all([old, new])
    db.commit()
    db.add(OffsiteBackupRun(operation="backup", status="success", outcome="success", source_backup_id=old.id,
                            started_at=datetime(2026, 12, 20, 10), finished_at=datetime(2026, 12, 20, 10, 1)))
    db.commit()
    monkeypatch.setattr(offsite_restic, "health_section", lambda conn, now: {"configured": True, "status": "fresh"})
    imports = fa.imports_summary(db)[0]
    ok, lines = fa.backup_after(db, imports)
    assert not ok and "obsahuje zálohu po importu: ne" in output(lines)
    db.add(OffsiteBackupRun(operation="backup", status="success", outcome="success", source_backup_id=new.id,
                            started_at=datetime(2026, 12, 20, 12), finished_at=datetime(2026, 12, 20, 12, 1)))
    db.commit()
    ok, lines = fa.backup_after(db, imports)
    assert ok and "obsahuje zálohu po importu: ano" in output(lines)
    # a dump that started before the commit (even if it finished after) is not a backup of the import
    db.query(BackupLog).filter_by(id=new.id).update({"started_at": datetime(2026, 12, 20, 9, 59)})
    db.commit()
    assert not fa.backup_after(db, imports)[0]


def test_unreachable_health_is_unverified_not_clean(db, tmp_path):
    """Codex #234: a failed /health read must never pass as "canary not found"."""
    imported(db)
    ok, lines = fa.run(db, canaries=[CANARY], roots=roots(tmp_path), health_fetch=lambda: None)
    text = output(lines)
    assert not ok
    assert "[CHYBA] /health: nepodařilo se načíst" in text
    assert "[CHYBA] kanár #1: v tabulkách nenalezen, /health neověřen" in text and CANARY not in text


def test_fetch_health_failure_returns_none(monkeypatch):
    def refused(*args, **kwargs):
        raise ConnectionRefusedError()
    monkeypatch.setattr(fa.urllib.request, "urlopen", refused)
    assert fa.fetch_health() is None
