"""MRK-68: Finance v1 acceptance on real data – read-only check, prints ONLY counts, True/False and fixed codes.

Never prints an amount, counterparty, description, account number, filename, path or any value from the statement.
The output is meant to be pasted into the Linear issue as is.

In the production container (the same environment as the running backend):

    sudo docker exec -i standa-hub-backend python scripts/finance_acceptance.py

With canaries (step 7): a few unique strings from the statement (e.g. part of a counterparty name), one per line on
standard input, finished with Ctrl+D. They are read from stdin so they never end up in the shell history, and they
are reported only as "#1 found / not found":

    sudo docker exec -i standa-hub-backend python scripts/finance_acceptance.py --canaries

Covers the parts of the MRK-68 gate the database and the container can prove: imports and their counts (3–5),
duplicates, no raw file left anywhere (6), canaries outside the Finance tables and /health (7), no Finance AI tool (8),
no work → Finance transactions since the first import (9), searchable rows and one What Changed summary per import
(10), a successful local backup and the off-site state after the last import (11). Backend logs live outside the
container – check them on the host with the command printed at the end.
"""
import argparse
import hashlib
import os
import sys
import tempfile
import urllib.request
from pathlib import Path

BACKEND_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), '..'))
if BACKEND_DIR not in sys.path:
    sys.path.insert(0, BACKEND_DIR)

MIN_CANARY = 4
SKIP_TABLES = {'alembic_version'}   # plus every finance_* table: that is where statement data legitimately lives
HEALTH_URL = 'http://127.0.0.1:8000/health'


def _ok(value: bool) -> str:
    return 'OK' if value else 'CHYBA'


def imports_summary(db):
    from modules.finance.models import FinanceImport
    rows = db.query(FinanceImport).order_by(FinanceImport.id).all()
    lines = [f'importy celkem: {len(rows)}, potvrzené: {sum(r.status == "committed" for r in rows)}']
    for r in rows:
        lines.append(f'  import #{r.id}: účet #{r.account_id} stav={r.status} nové={r.count_new} '
                     f'už_zapsané={r.count_duplicate} opravené={r.count_changed} ke_kontrole={r.count_possible_duplicate} '
                     f'čekající={r.count_pending} neplatné={r.count_rejected}')
    return rows, lines


def duplicate_checks(db):
    """(ok, lines): the same file twice on one account, and the same transaction key twice among active rows."""
    from sqlalchemy import func
    from models import FinanceTransaction
    from modules.finance.models import FinanceImport
    same_file = (db.query(FinanceImport.account_id, FinanceImport.file_sha256)
                 .filter(FinanceImport.status == 'committed')
                 .group_by(FinanceImport.account_id, FinanceImport.file_sha256)
                 .having(func.count() > 1).count())
    # Uniqueness is per account (model + importer: account_id, txn_key) – the same bank id on two accounts is valid.
    same_key = (db.query(FinanceTransaction.account_id, FinanceTransaction.txn_key)
                .filter(FinanceTransaction.source == 'import', FinanceTransaction.voided_at.is_(None),
                        FinanceTransaction.txn_key.isnot(None))
                .group_by(FinanceTransaction.account_id, FinanceTransaction.txn_key).having(func.count() > 1).count())
    imported = (db.query(FinanceTransaction)
                .filter(FinanceTransaction.source == 'import', FinanceTransaction.voided_at.is_(None)).count())
    flagged = (db.query(FinanceTransaction)
               .filter(FinanceTransaction.source == 'import', FinanceTransaction.review_flag.is_(True)).count())
    ok = same_file == 0 and same_key == 0
    return ok, [f'[{_ok(ok)}] duplicity: stejný soubor 2× na účtu={same_file}, stejný klíč transakce 2×={same_key} '
                f'(importovaných aktivních transakcí {imported}, ke kontrole {flagged})']


def raw_file_hits(imports, roots):
    """{label: hits} – files whose size AND SHA-256 equal an imported statement. Labels are fixed, never paths."""
    wanted = {(r.size_bytes, r.file_sha256) for r in imports if r.size_bytes and r.file_sha256}
    sizes = {size for size, _ in wanted}
    result = {}
    for label, root in roots.items():
        hits = 0
        if root and Path(root).is_dir():
            for path in Path(root).rglob('*'):
                try:
                    if not path.is_file() or path.is_symlink() or path.stat().st_size not in sizes:
                        continue
                    digest = hashlib.sha256(path.read_bytes()).hexdigest()
                except OSError:
                    continue
                hits += (path.stat().st_size, digest) in wanted
        result[label] = hits
    return result


def default_roots():
    from modules.finance.importing.storage import upload_dir
    return {'dočasná složka importu': str(upload_dir()), 'MEDIA_DIR': os.environ.get('MEDIA_DIR', ''),
            'BACKUP_DIR': os.environ.get('BACKUP_DIR', ''), 'systémový temp': tempfile.gettempdir()}


def canary_tables(db, canaries):
    """[(index, [table names])] – every non-Finance table, every column cast to text, case-insensitive."""
    from sqlalchemy import String, cast, func, inspect, or_, select, table, column
    names = [n for n in inspect(db.get_bind()).get_table_names()
             if n not in SKIP_TABLES and not n.startswith('finance_')]
    columns = {n: [c['name'] for c in inspect(db.get_bind()).get_columns(n)] for n in names}
    found = []
    for index, canary in enumerate(canaries, 1):
        pattern = f'%{canary.lower()}%'
        tables = []
        for name in names:
            t = table(name, *(column(c) for c in columns[name]))
            cond = or_(*(func.lower(cast(t.c[c], String)).like(pattern) for c in columns[name]))
            if db.execute(select(func.count()).select_from(t).where(cond)).scalar():
                tables.append(name)
        found.append((index, tables))
    return found


def fetch_health(url=HEALTH_URL):
    """Body of /health, or None when it could not be read – unverified, never "canary not found" (Codex #234)."""
    try:
        with urllib.request.urlopen(url, timeout=5) as resp:  # noqa: S310 - pevná adresa 127.0.0.1
            return resp.read().decode('utf-8', 'replace')
    except (OSError, ValueError):
        return None


def what_changed(db, imports):
    from models import ActivityLog, DomainEvent
    committed = [r for r in imports if r.status == 'committed']
    bad = 0
    for r in committed:
        events = (db.query(DomainEvent).filter(DomainEvent.event_type == 'finance.import.completed',
                                               DomainEvent.aggregate_id == str(r.id)).count())
        activity = (db.query(ActivityLog).filter(ActivityLog.entity_type == 'FinanceImport',
                                                 ActivityLog.entity_id == r.id).count())
        bad += not (events == 1 and activity == 1)
    ok = bad == 0
    return ok, [f'[{_ok(ok)}] Co se změnilo: přesně jedno shrnutí (událost + Aktivita) na import – '
                f'odchylek {bad} z {len(committed)}']


def searchable(db):
    from models import FinanceTransaction
    q = db.query(FinanceTransaction).filter(FinanceTransaction.source == 'import',
                                            FinanceTransaction.voided_at.is_(None))
    total = q.count()
    with_text = q.filter(FinanceTransaction.search_text.isnot(None), FinanceTransaction.search_text != '').count()
    categorized = q.filter(FinanceTransaction.effective_category_id.isnot(None)).count()
    ok = total == 0 or with_text == total
    return ok, [f'[{_ok(ok)}] vyhledávání: text pro hledání má {with_text} z {total} importovaných transakcí '
                f'(s kategorií {categorized})']


def work_sync_since(db, imports):
    from models import FinanceTransaction
    first = min((r.created_at for r in imports if r.status == 'committed'), default=None)
    if first is None:
        return True, ['[OK] práce → Finance: žádný potvrzený import, není s čím porovnat']
    count = (db.query(FinanceTransaction)
             .filter(FinanceTransaction.source == 'work_sync', FinanceTransaction.created_at >= first).count())
    return count == 0, [f'[{_ok(count == 0)}] práce → Finance: nových transakcí ze směn od prvního importu = {count}']


def ai_finance_tools():
    import tool_registry
    hits = [s.name for s in tool_registry.TOOL_SPECS
            if 'financ' in s.name.lower() or any('financ' in a.lower() for a in s.areas)]
    return not hits, [f'[{_ok(not hits)}] AI: Finance tooly v registru = {len(hits)}']


def backup_after(db, imports):
    """A local backup whose dump STARTED after the last import was committed, and an off-site upload OF THAT backup
    (source_backup_id) – a fresh off-site copy of an older dump does not contain the import (Codex #234)."""
    from models import BackupLog, OffsiteBackupRun
    last = max((r.finished_at or r.created_at for r in imports if r.status == 'committed'), default=None)
    q = db.query(BackupLog).filter(BackupLog.status == 'success')
    if last is not None:
        q = q.filter(BackupLog.started_at >= last)
    after = [b.id for b in q.all()]
    local = bool(after)
    lines = [f'[{_ok(local)}] místní záloha pořízená po posledním importu: {"ano" if local else "ne"}']
    uploaded = bool(after) and db.query(OffsiteBackupRun).filter(
        OffsiteBackupRun.operation == 'backup', OffsiteBackupRun.status == 'success',
        OffsiteBackupRun.source_backup_id.in_(after)).count() > 0
    from offsite_restic import health_section
    from time_utils import utc_now
    with db.get_bind().connect() as conn:
        off = health_section(conn, utc_now())
    fresh = off.get('status') == 'fresh'
    off_ok = uploaded and fresh
    lines.append(f'[{_ok(off_ok)}] záloha mimo server obsahuje zálohu po importu: {"ano" if uploaded else "ne"}, '
                 f'configured={off.get("configured")} status={off.get("status")}' + ('' if off_ok else ' (MRK-217)'))
    return local and off_ok, lines


def read_canaries(stream) -> list[str]:
    canaries = [line.strip() for line in stream.read().splitlines() if line.strip()]
    return [c for c in canaries if len(c) >= MIN_CANARY]


def run(db, *, canaries=(), roots=None, health_fetch=None) -> tuple[bool, list[str]]:
    imports, lines = imports_summary(db)
    results = []
    for ok, part in (duplicate_checks(db),):
        results.append(ok)
        lines += part
    hits = raw_file_hits(imports, default_roots() if roots is None else roots)
    raw_ok = not any(hits.values())
    results.append(raw_ok)
    lines.append(f'[{_ok(raw_ok)}] surový soubor výpisu: ' +
                 ', '.join(f'{label} {"NALEZEN" if n else "nenalezen"}' for label, n in hits.items()))
    if canaries:
        health = fetch_health() if health_fetch is None else health_fetch()
        if health is None:
            results.append(False)
            lines.append('[CHYBA] /health: nepodařilo se načíst – kanáry v /health neověřeny')
        for index, tables in canary_tables(db, canaries):
            in_health = health is not None and canaries[index - 1].lower() in health.lower()
            ok = not tables and not in_health and health is not None
            results.append(ok)
            where = ', '.join(tables + (['/health'] if in_health else []))
            state = f'NALEZEN ({where})' if where else ('nenalezen' if health is not None
                                                        else 'v tabulkách nenalezen, /health neověřen')
            lines.append(f'[{_ok(ok)}] kanár #{index}: {state}')
    else:
        lines.append('[--] kanáry: nezadané (spusť s --canaries a vlož je přes stdin)')
    for check in (ai_finance_tools(), work_sync_since(db, imports), searchable(db), what_changed(db, imports),
                  backup_after(db, imports)):
        results.append(check[0])
        lines += check[1]
    ok = all(results) and any(r.status == 'committed' for r in imports)
    lines.append(f'výsledek: {"OK" if ok else "CHYBA – viz řádky výše"}')
    return ok, lines


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description='MRK-68 Finance acceptance (counts and True/False only).')
    parser.add_argument('--canaries', action='store_true', help='read canary strings from stdin (Ctrl+D to finish)')
    args = parser.parse_args(argv)
    canaries = []
    if args.canaries:
        if sys.stdin.isatty():
            print('Vlož kanáry, každý na řádek, a ukonči Ctrl+D (nic se nevypíše):', file=sys.stderr)
        canaries = read_canaries(sys.stdin)
        print(f'kanárů načteno: {len(canaries)} (kratší než {MIN_CANARY} znaky se ignorují)')
    from database import SessionLocal
    db = SessionLocal()
    try:
        ok, lines = run(db, canaries=canaries)
    finally:
        db.close()
    print('\n'.join(lines))
    if canaries:
        print('Logy backendu zkontroluj na hostu (vypíše jen počet shod na kanár):')
        print("  sudo docker logs standa-hub-backend 2>&1 | python3 -c 'import sys; t=sys.stdin.read().lower(); "
              "[print(f\"#{i}:\", t.count(c.strip().lower())) for i,c in enumerate(open(\"/dev/tty\"),1) if c.strip()]'")
    return 0 if ok else 1


if __name__ == '__main__':
    sys.exit(main())
