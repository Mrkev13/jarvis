"""MRK-177: retention of deployment snapshots (secrets) - mrk108/prune-snapshots.py and lib/prune-snapshots-v3.sh.

Only snapshot files of old TERMINAL transactions go; journals stay, non-terminal transactions keep everything.
The integration test deploys real commits through the v3 updater (fake docker) and prunes in between.
"""
import json
import os
import shutil
import subprocess
from pathlib import Path

import pytest

from tests.test_deploy_v3 import V3, World, out

HELPER = V3 / 'mrk108' / 'prune-snapshots.py'
SHA = '{:040x}'


def tx(root: Path, name: str, state, mtime: float, files=('backend.json', 'frontend.json')):
    d = root / name
    d.mkdir(parents=True)
    if state is not None:
        (d / 'journal.json').write_text(json.dumps({'state': state}))
        os.utime(d / 'journal.json', (mtime, mtime))
    for f in files:
        (d / f).write_text('{"secret": "x"}')
    return d


def prune(root, *args):
    return subprocess.run(['python3', '-I', str(HELPER), str(root), *args], capture_output=True, text=True)


def test_keeps_recent_and_unfinished_prunes_the_rest(tmp_path):
    root = tmp_path / 'state'
    old = [tx(root, f'transaction-v3-{SHA.format(i)}', 'deployed', 1000 + i) for i in range(4)]
    rolled = tx(root, f'transaction-v3-{SHA.format(10)}', 'rolled_back', 900)
    pending = tx(root, f'transaction-v3-{SHA.format(11)}', 'rollback_required', 1)
    broken = tx(root, f'transaction-v3-{SHA.format(12)}', None, 1)
    (broken / 'journal.json').write_text('{not json')
    restart = tx(root, 'restart-v3-20261101T000000Z-1', 'restarted', 950, files=('env.previous', 'env.target'))
    migration = tx(root / 'archive', f'migration-v3-{SHA.format(13)}.aborted-20261101-abc', 'aborted', 800)
    staging = tx(root, f'.staging-v3-{SHA.format(14)}.XXXX', 'deployed', 1)
    other = tx(root, 'provenance', 'deployed', 1)

    r = prune(root, '--keep', '2')
    assert r.returncode == 0 and 'SNAPSHOTS_PRUNE_CHECK_ONLY: prune=5' in r.stdout, r.stdout + r.stderr
    assert (old[0] / 'backend.json').exists(), 'report only by default'

    r = prune(root, '--keep', '2', '--apply')
    assert r.returncode == 0, r.stderr
    for d in (old[3], old[2]):
        assert (d / 'backend.json').exists(), 'the two newest terminal ones keep their snapshots'
    for d in (old[0], old[1], rolled, restart, migration):
        assert sorted(p.name for p in d.iterdir()) == ['journal.json'], d.name
    for d in (pending, broken, staging, other):
        assert (d / 'backend.json').exists(), d.name
    assert 'NOT_TERMINAL:rollback_required' in r.stdout and 'JOURNAL_UNREADABLE' in r.stdout
    assert 'secret' not in r.stdout

    again = prune(root, '--keep', '2', '--apply')
    assert 'prune=0' in again.stdout, 'idempotent; already pruned directories do not count'


def test_symlinks_and_unknown_files_are_left_alone(tmp_path):
    root = tmp_path / 'state'
    target = tmp_path / 'outside'
    target.mkdir()
    (target / 'backend.json').write_text('x')
    d = tx(root, f'transaction-v3-{SHA.format(1)}', 'deployed', 1, files=('backend.json', 'notes.txt'))
    (root / f'transaction-v3-{SHA.format(2)}').symlink_to(target)
    tx(root, f'transaction-v3-{SHA.format(3)}', 'deployed', 5)
    os.symlink(target / 'backend.json', d / 'frontend.json')
    assert prune(root, '--keep', '1', '--apply').returncode == 0
    assert sorted(p.name for p in d.iterdir()) == ['frontend.json', 'journal.json', 'notes.txt']
    assert (target / 'backend.json').exists()


def test_invalid_arguments(tmp_path):
    assert prune(tmp_path / 'missing').returncode == 1
    assert prune(tmp_path, '--keep', '0').returncode == 2


@pytest.fixture
def w(tmp_path):
    world = World(tmp_path)
    world.prune = tmp_path / 'prune-snapshots-v3.sh'
    shutil.copy(V3 / 'lib' / 'prune-snapshots-v3.sh', world.prune)
    world.prune.chmod(0o755)
    return world


def test_wrapper_requires_lock_and_trusted_paths(w):
    r = subprocess.run(['bash', str(w.prune), '--apply'], env=w.env, capture_output=True, text=True)
    assert r.returncode == 1 and 'ROOT_AND_MAINTENANCE_LOCK_REQUIRED' in r.stderr
    (w.trusted / 'prune-snapshots.py').chmod(0o666)
    r = w._locked(str(w.prune), '--check')
    assert r.returncode == 1 and 'UNTRUSTED_HELPER' in out(r)
    (w.trusted / 'prune-snapshots.py').chmod(0o644)
    r = w._locked(str(w.prune), '--check', extra={'DEPLOY_SNAPSHOT_KEEP': '0'})
    assert r.returncode == 1 and 'INVALID_SNAPSHOT_KEEP' in out(r)
    r = w._locked(str(w.prune), '--check')
    assert r.returncode == 0 and 'SNAPSHOTS_PRUNE_CHECK_ONLY' in r.stdout, out(r)


def test_pruned_history_keeps_updates_working(w):
    deployed = []
    for name in ('B', 'C', 'D'):
        sha = w.commit(name)
        w.ci_success(sha)
        r = w.update()
        assert r.returncode == 0 and 'AUTO_UPDATE_DEPLOYED' in r.stdout, out(r)
        deployed.append(sha)
    r = w._locked(str(w.prune), '--apply', extra={'DEPLOY_SNAPSHOT_KEEP': '1'})
    assert r.returncode == 0 and 'prune=2' in r.stdout, out(r)
    for sha in deployed[:2]:
        d = w.state / f'transaction-v3-{sha}'
        assert sorted(p.name for p in d.iterdir()) == ['journal.json'] and w.journal(sha)['state'] == 'deployed'
    assert (w.state / f'transaction-v3-{deployed[2]}' / 'backend.json').exists()
    # the next update after the cleanup still deploys (and still checks the current transaction)
    e = w.commit('E')
    w.ci_success(e)
    r = w.update()
    assert r.returncode == 0 and 'AUTO_UPDATE_DEPLOYED' in r.stdout, out(r)
