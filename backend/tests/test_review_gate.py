"""MRK-97: the review gate workflow - static guards plus its script run in Node against a fake GitHub API."""
import re
from pathlib import Path

import pytest
import yaml

ROOT = Path(__file__).resolve().parents[2]
GATE_TEXT = (ROOT / '.github' / 'workflows' / 'review-gate.yml').read_text(encoding='utf-8')
GATE = yaml.safe_load(GATE_TEXT)
CI = yaml.safe_load((ROOT / '.github' / 'workflows' / 'ci.yml').read_text(encoding='utf-8'))
OPS = (ROOT / 'docs' / 'operations.md').read_text(encoding='utf-8')
AGENTS = (ROOT / 'AGENTS.md').read_text(encoding='utf-8')
TRIGGERS = GATE.get('on') or GATE.get(True)   # PyYAML reads the bare key `on` as True


def gate_step():
    return GATE['jobs']['gate']['steps'][0]


def gate_script():
    return gate_step()['with']['script']


def verdict_regex():
    js = re.search(r'/(\^Codex-Verdict:[^/]+)/m\.exec', gate_script()).group(1)
    return re.compile(js, re.MULTILINE)


@pytest.mark.parametrize('body,verdict', [
    ('Bez nálezů.\n\nCodex-Verdict: MERGE', 'MERGE'),
    ('Codex-Verdict: BLOCK\n', 'BLOCK'),
    ('Codex-Verdict:   MERGE  ', 'MERGE'),
    ('Doporučení: MERGE', None),                         # prose is not a verdict
    ('text Codex-Verdict: MERGE', None),                 # must be its own line
    ('Codex-Verdict: MERGE please', None),
    ('Codex-Verdict: merge', None),
])
def test_only_a_standalone_verdict_line_counts(body, verdict):
    m = verdict_regex().search(body)
    assert (m.group(1) if m else None) == verdict


def test_gate_runs_only_the_trusted_copy_from_the_default_branch():
    """Review MRK-97 P1: a PR must not run its own copy of the gate (pull_request would)."""
    assert set(TRIGGERS) == {'workflow_run', 'workflow_dispatch', 'schedule'}
    assert TRIGGERS['schedule'] == [{'cron': '*/10 * * * *'}], 'periodic trusted pass as a safety net'
    # GitHub blocks pull_request_target on public repos by default (startup_failure): the untrusted signal wakes us
    assert TRIGGERS['workflow_run'] == {'workflows': ['Review signal'], 'types': ['completed']}
    assert 'pull_request' not in TRIGGERS and 'pull_request_review' not in TRIGGERS
    assert 'pull_request_target' not in TRIGGERS
    assert 'actions/checkout' not in GATE_TEXT, 'never check out PR code with a write token'
    assert "context.eventName === 'workflow_dispatch' && context.ref !== trusted" in gate_script()


def test_least_privilege_and_no_untrusted_text_in_expressions():
    assert GATE['permissions'] == {'contents': 'read'}
    assert GATE['jobs']['gate']['permissions'] == {'contents': 'read', 'pull-requests': 'write', 'statuses': 'write'}
    assert 'enablePullRequestAutoMerge' not in GATE_TEXT, 'the gate never merges and never enables auto-merge'
    assert set(gate_step()['env']) == {'PR_INPUT'}, 'the dispatch input reaches the script only through env'
    assert all('run' not in st for st in GATE['jobs']['gate']['steps']), 'no shell step at all'
    for risky in ('pull_request.title', 'pull_request.body', 'review.body', 'head.ref', 'head_ref', 'head_branch',
                  'display_title', 'head_commit'):
        assert risky not in GATE_TEXT, risky


# ---------- behaviour: the gate script run in Node against a fake GitHub API ----------

NODE_HARNESS = r"""
const fs = require('fs');
const [scriptFile, scenarioFile] = process.argv.slice(2);
const sc = JSON.parse(fs.readFileSync(scenarioFile, 'utf8'));
const out = { statuses: [], labels: [], automerge: 0, automergeOff: 0, failed: null, notices: [], evaluated: [], compared: [], lookedUp: [] };
const list = (name) => async () => sc[name];
const github = {
  paginate: async (fn, args) => fn(args),
  rest: {
    pulls: { get: async (a) => { out.evaluated.push(a.pull_number); return { data: { ...sc.pr, number: a.pull_number } }; },
             list: async () => sc.open || [], listFiles: list('files'),
             listReviews: async () => { if (sc.reviewsFail) throw new Error('API down'); return sc.reviews; } },
    repos: { listPullRequestsAssociatedWithCommit: async (a) => { out.lookedUp.push(a.commit_sha);
               return { data: sc.commitPrs || [] }; }, createCommitStatus: async (a) => { out.statuses.push([a.sha, a.state, a.context]); },
             compareCommitsWithBasehead: async (a) => { out.compared.push(a.basehead);
               return { data: (sc.compare || {})[a.basehead] || { behind_by: 1, files: [] } }; } },
    issues: { addLabels: async (a) => { out.labels.push(...a.labels); } },
  },
  graphql: async (q) => {
    if (q.includes('disablePullRequestAutoMerge')) {
      if (sc.automergeOffFails) throw new Error('permission denied');
      out.automergeOff += 1; return;
    }
    out.automerge += 1;
  },
};
const core = { setFailed: (m) => { out.failed = m; }, notice: (m) => out.notices.push(m), warning: (m) => out.notices.push(m) };
const context = { repo: { owner: 'Mrkev13', repo: 'jarvis' }, eventName: sc.event, ref: sc.ref,
  payload: { repository: { default_branch: 'main' }, ...(sc.event === 'workflow_run' ? { workflow_run: { head_sha: sc.runSha } } : {}) } };
process.env.PR_INPUT = sc.input || '';
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
new AsyncFunction('github', 'context', 'core', 'process', fs.readFileSync(scriptFile, 'utf8'))(github, context, core, process)
  // like actions/github-script: an uncaught error fails the step
  .catch((e) => { out.failed = out.failed || `uncaught: ${e.message}`; })
  .then(() => console.log(JSON.stringify(out)));
"""

HEAD = 'a' * 40


def run_gate(tmp_path, *, reviews=(), files=('backend/x.py',), labels=(), event='workflow_dispatch', ref='refs/heads/main',
             inp='7', draft=False, auto_merge=None, open_prs=(), reviews_fail=False, changed_files=None,
             auto_merge_off_fails=False, base='main', compare=None, run_sha=None, commit_prs=None):
    import json
    import subprocess
    pr = {'number': 7, 'state': 'open', 'draft': draft, 'node_id': 'PR_x', 'head': {'sha': HEAD}, 'base': {'ref': base},
          'labels': [{'name': n} for n in labels], 'auto_merge': auto_merge,
          'changed_files': len(files) if changed_files is None else changed_files}
    scenario = {'pr': pr, 'files': [{'filename': f} for f in files], 'reviews': list(reviews), 'event': event,
                'ref': ref, 'input': inp, 'reviewsFail': reviews_fail, 'automergeOffFails': auto_merge_off_fails,
                'open': [{'number': n} for n in open_prs], 'compare': compare or {},
                'runSha': run_sha, 'commitPrs': commit_prs if commit_prs is not None else []}
    (tmp_path / 'gate.js').write_text(gate_script())
    (tmp_path / 'scenario.json').write_text(json.dumps(scenario))
    (tmp_path / 'harness.js').write_text(NODE_HARNESS)
    r = subprocess.run(['node', str(tmp_path / 'harness.js'), str(tmp_path / 'gate.js'), str(tmp_path / 'scenario.json')],
                       capture_output=True, text=True, timeout=30)
    assert r.returncode == 0, r.stderr
    return json.loads(r.stdout)


def review(body, login='Mrkev13', commit=HEAD, state='COMMENTED', at='2026-11-09T10:00:00Z'):
    return {'body': body, 'user': {'login': login}, 'commit_id': commit, 'state': state, 'submitted_at': at}


MERGE, BLOCK = 'ok\nCodex-Verdict: MERGE', 'no\nCodex-Verdict: BLOCK'
needs_node = pytest.mark.skipif(__import__('shutil').which('node') is None, reason='needs node')


def final(out):
    """The status a PR ends with (every pass first sets pending)."""
    return out['statuses'][-1][1]


@needs_node
def test_merge_on_the_head_sets_success_and_never_enables_auto_merge(tmp_path):
    out = run_gate(tmp_path, reviews=[review(MERGE)])
    assert out['statuses'][0] == [HEAD, 'pending', 'Review gate (Codex verdict)'], 'pending first (fail closed)'
    assert final(out) == 'success' and out['automerge'] == 0 and out['labels'] == [] and out['failed'] is None


@needs_node
@pytest.mark.parametrize('reviews,state', [
    ([], 'pending'),
    ([review(BLOCK)], 'failure'),
    ([review(MERGE, commit='b' * 40)], 'pending'),                     # verdict on an older commit
    ([review(MERGE, login='someone-else')], 'pending'),                # not the owner
    ([review(MERGE, state='DISMISSED')], 'pending'),                   # dismissed
    ([review(MERGE, at='2026-11-09T10:00:00Z'), review(BLOCK, at='2026-11-09T11:00:00Z')], 'failure'),  # newest wins
    ([review(BLOCK, at='2026-11-09T10:00:00Z'), review(MERGE, at='2026-11-09T11:00:00Z')], 'success'),
])
def test_only_the_owners_newest_live_verdict_on_the_head_counts(tmp_path, reviews, state):
    out = run_gate(tmp_path, reviews=reviews)
    assert final(out) == state and out['automerge'] == 0


@needs_node
@pytest.mark.parametrize('path', ['backend/alembic/versions/0028_x.py', '.github/workflows/ci.yml', 'frontend/proxy.ts'])
def test_critical_change_gets_the_manual_merge_label(tmp_path, path):
    out = run_gate(tmp_path, reviews=[review(MERGE)], files=['frontend/app/page.tsx', path])
    assert final(out) == 'success' and out['labels'] == ['manual-merge']


@needs_node
def test_more_files_than_the_api_lists_is_treated_as_critical(tmp_path):
    """Review MRK-97 P1: the files API stops at 3000 - a critical path could hide behind it (fail closed)."""
    hidden = run_gate(tmp_path, reviews=[review(MERGE)], files=['frontend/a.ts'], changed_files=3500)
    assert hidden['labels'] == ['manual-merge']
    at_limit = run_gate(tmp_path, reviews=[review(MERGE)], files=[f'frontend/f{i}.ts' for i in range(3000)])
    assert at_limit['labels'] == ['manual-merge']
    normal = run_gate(tmp_path, reviews=[review(MERGE)], files=[f'frontend/f{i}.ts' for i in range(10)])
    assert normal['labels'] == []


@needs_node
def test_auto_merge_stays_only_on_a_non_critical_pr_into_main(tmp_path):
    """Auto-merge (Standa's choice) may wait for green CI + gate; a critical PR or another base is always manual."""
    for reviews in ([review(MERGE)], [review(BLOCK)], []):
        kept = run_gate(tmp_path, reviews=reviews, auto_merge={'merge_method': 'merge'})
        assert kept['automergeOff'] == 0 and kept['automerge'] == 0
        critical = run_gate(tmp_path, reviews=reviews, auto_merge={'merge_method': 'merge'},
                            files=['backend/alembic/versions/0050_x.py'])
        assert critical['automergeOff'] == 1 and critical['automerge'] == 0
        labelled = run_gate(tmp_path, reviews=reviews, auto_merge={'merge_method': 'merge'}, labels=['manual-merge'])
        assert labelled['automergeOff'] == 1
        release = run_gate(tmp_path, reviews=reviews, auto_merge={'merge_method': 'merge'}, base='mrk-101-ubuntu-production')
        assert release['automergeOff'] == 1


@needs_node
@pytest.mark.parametrize('event,files', [('workflow_dispatch', ['frontend/a.ts']),
                                         ('schedule', ['backend/alembic/versions/0029_x.py'])])
def test_failing_to_switch_auto_merge_off_never_ends_green(tmp_path, event, files):
    """Review MRK-97 P1: a leftover auto-merge that cannot be switched off must not get a green status - else the
    last CI check would let GitHub merge, even a critical PR."""
    out = run_gate(tmp_path, reviews=[review(MERGE)], files=files, auto_merge={'merge_method': 'merge'},
                   auto_merge_off_fails=True, event=event, open_prs=[7], labels=['manual-merge'])
    assert [s[1] for s in out['statuses']] == ['pending', 'error'], out['statuses']
    assert out['failed'] and out['automerge'] == 0


@needs_node
def test_edited_or_dismissed_review_turns_the_status_back(tmp_path):
    assert final(run_gate(tmp_path, reviews=[review(MERGE)])) == 'success'
    edited = run_gate(tmp_path, reviews=[review(BLOCK)], event='schedule', open_prs=[7])
    assert edited['evaluated'] == [7] and final(edited) == 'failure'
    dismissed = run_gate(tmp_path, reviews=[review(MERGE, state='DISMISSED')], event='schedule', open_prs=[7])
    assert final(dismissed) == 'pending'


@needs_node
def test_an_api_error_never_keeps_a_green_status(tmp_path):
    out = run_gate(tmp_path, reviews=[review(MERGE)], reviews_fail=True, event='schedule', open_prs=[7])
    assert [s[1] for s in out['statuses']] == ['pending', 'error'] and out['failed'], 'fail closed'


@needs_node
def test_schedule_evaluates_every_open_pr(tmp_path):
    out = run_gate(tmp_path, reviews=[review(MERGE)], event='schedule', open_prs=[7, 8, 9])
    assert out['evaluated'] == [7, 8, 9] and len(out['statuses']) == 6


@needs_node
def test_dispatch_runs_only_from_main_with_a_numeric_pr(tmp_path):
    ok = run_gate(tmp_path, reviews=[review(MERGE)], event='workflow_dispatch', inp='7')
    assert final(ok) == 'success'
    other = run_gate(tmp_path, reviews=[review(MERGE)], event='workflow_dispatch', inp='7', ref='refs/heads/feature')
    assert other['failed'] and other['statuses'] == []
    bad = run_gate(tmp_path, reviews=[review(MERGE)], event='workflow_dispatch', inp='7; rm -rf /')
    assert bad['failed'] == 'No valid PR number.' and bad['statuses'] == []


def test_docs_list_every_required_check_by_its_real_name():
    names = [job['name'] for job in CI['jobs'].values()] + ['Review gate (Codex verdict)']
    for name in names:
        assert f'`{name}`' in OPS, name
    assert 'required approvals **0**' in OPS and 'merges by hand' in OPS
    assert 'Codex-Verdict: MERGE' in AGENTS and 'nikdy autor kódu' in AGENTS


def critical_rules():
    """The CRITICAL list from the gate script → [(label, compiled regex)] (JS regex syntax is Python-compatible here)."""
    block = re.search(r'const CRITICAL = \[(.*?)\];', gate_script(), re.S).group(1)
    rules = []
    for line in block.strip().splitlines():
        label, pattern, flags = re.match(r"\s*\['([^']+)', /(.*)/(i?)\],?\s*$", line).groups()
        rules.append((label, re.compile(pattern, re.I if flags else 0)))
    assert len(rules) == 4
    return rules


@pytest.mark.parametrize('path,label', [
    ('backend/alembic/versions/0028_school_progress.py', 'migrace'),
    ('backend/auth_service.py', 'přihlašování a bezpečnost'),
    ('frontend/proxy.ts', 'přihlašování a bezpečnost'),
    ('backend/backup_service.py', 'zálohy a obnova'),
    ('backend/offsite_restic.py', 'zálohy a obnova'),
    ('scripts/windows/offsite-secrets.ps1', 'zálohy a obnova'),
    ('.github/workflows/review-gate.yml', 'CI, review a deploy'),
    ('scripts/linux/claude-fix.sh', 'CI, review a deploy'),
    ('docker-compose.yml', 'CI, review a deploy'),
    ('backend/Dockerfile', 'CI, review a deploy'),
    ('backend/modules/school/progress.py', None),
    ('frontend/app/page.tsx', None),
    ('docs/backups.md', None),
    ('backend/tests/test_backup.py', None),
])
def test_critical_changes_need_a_manual_merge(path, label):
    hits = [name for name, rx in critical_rules() if rx.search(path)]
    assert (hits[0] if hits else None) == label, (path, hits)


def test_critical_areas_are_documented_for_people_and_agents():
    for label, _ in critical_rules():
        assert label in OPS, label
    assert 'manual-merge' in AGENTS and 'merge dělá Standa ručně' in AGENTS


# ---------- a MERGE verdict carried over a clean merge of the base branch ----------

OLD = 'b' * 40


def patch(body, start=10):
    return f'@@ -{start},3 +{start},4 @@ def f():\n ctx\n+{body}\n ctx'


def cmp(files, behind=0):
    return {'behind_by': behind, 'files': files}


def carry_case(tmp_path, *, old_files, head_files, behind=0, reviews=None, **kw):
    f = lambda body, start=10, name='backend/x.py': {'filename': name, 'status': 'modified', 'changes': 1,
                                                       'patch': patch(body, start)}
    compare = {f'{OLD}...{HEAD}': cmp([], behind),
               f'main...{OLD}': cmp([f(*x) for x in old_files]), f'main...{HEAD}': cmp([f(*x) for x in head_files])}
    return run_gate(tmp_path, reviews=reviews or [review(MERGE, commit=OLD)], compare=compare, **kw)


@needs_node
def test_merge_verdict_survives_a_clean_merge_of_main(tmp_path):
    # main moved the PR's hunk 40 lines down: line numbers differ, the PR's change is the same
    out = carry_case(tmp_path, old_files=[('x = 1',)], head_files=[('x = 1', 50)])
    assert final(out) == 'success', out['statuses']
    assert out['compared'] == [f'{OLD}...{HEAD}', f'main...{OLD}', f'main...{HEAD}']


@needs_node
@pytest.mark.parametrize('case', ['changed', 'extra file', 'not an ancestor', 'newer block', 'binary'])
def test_anything_but_the_same_pr_changes_needs_a_new_review(tmp_path, case):
    kw = {'old_files': [('x = 1',)], 'head_files': [('x = 1',)]}
    if case == 'changed':
        kw['head_files'] = [('x = 2',)]                    # conflict resolved by hand / new commit
    elif case == 'extra file':
        kw['head_files'] = [('x = 1',), ('y = 1', 10, 'backend/y.py')]
    elif case == 'not an ancestor':
        kw['behind'] = 3                                   # force-pushed history
    elif case == 'newer block':
        kw['reviews'] = [review(MERGE, commit=OLD, at='2026-11-09T10:00:00Z'),
                         review(BLOCK, commit=OLD, at='2026-11-09T11:00:00Z')]
    out = carry_case(tmp_path, **kw) if case != 'binary' else run_gate(
        tmp_path, reviews=[review(MERGE, commit=OLD)],
        compare={f'{OLD}...{HEAD}': cmp([]), f'main...{OLD}': cmp([{'filename': 'a.png', 'status': 'modified', 'changes': 2}]),
                 f'main...{HEAD}': cmp([{'filename': 'a.png', 'status': 'modified', 'changes': 2}])})
    assert final(out) == 'pending', (case, out['statuses'])


def binary_case(tmp_path, old, now):
    one = lambda extra: cmp([{'filename': 'asset.bin', 'status': 'modified', 'changes': 0, **extra}])
    return run_gate(tmp_path, reviews=[review(MERGE, commit=OLD)],
                    compare={f'{OLD}...{HEAD}': cmp([]), f'main...{OLD}': one(old), f'main...{HEAD}': one(now)})


@needs_node
@pytest.mark.parametrize('old,now', [
    ({}, {}),                                   # Codex review #310: no patch, changes=0, no blob SHA
    ({'sha': '1' * 40}, {'sha': '2' * 40}),     # binary content changed since the verdict
    ({'sha': '1' * 40}, {}),
])
def test_a_file_without_a_patch_is_carried_only_with_the_same_blob(tmp_path, old, now):
    assert final(binary_case(tmp_path, old, now)) == 'pending'


@needs_node
def test_an_unchanged_binary_file_keeps_the_verdict(tmp_path):
    assert final(binary_case(tmp_path, {'sha': '1' * 40}, {'sha': '1' * 40})) == 'success'


@needs_node
def test_too_many_files_to_compare_is_never_carried(tmp_path):
    many = [{'filename': f'f{i}.ts', 'status': 'added', 'changes': 1, 'patch': '@@ -0,0 +1 @@\n+x'} for i in range(300)]
    out = run_gate(tmp_path, reviews=[review(MERGE, commit=OLD)],
                   compare={f'{OLD}...{HEAD}': cmp([]), f'main...{OLD}': cmp(many), f'main...{HEAD}': cmp(many)})
    assert final(out) == 'pending'


@needs_node
def test_a_verdict_on_the_head_needs_no_comparison(tmp_path):
    out = run_gate(tmp_path, reviews=[review(MERGE, commit=OLD), review(MERGE, at='2026-11-09T12:00:00Z')])
    assert final(out) == 'success' and out['compared'] == []


# ---------- trigger: the permission-less "Review signal" wakes the trusted gate (workflow_run) ----------

SIGNAL = yaml.safe_load((ROOT / '.github' / 'workflows' / 'review-signal.yml').read_text(encoding='utf-8'))
SIGNAL_TEXT = (ROOT / '.github' / 'workflows' / 'review-signal.yml').read_text(encoding='utf-8')


def test_review_signal_is_permission_less_and_does_nothing():
    """It runs the PR's own copy (pull_request / pull_request_review), so it must hold no token and no logic."""
    assert SIGNAL['name'] == 'Review signal'                 # the name the gate's workflow_run listens to
    assert SIGNAL['permissions'] == {}
    triggers = SIGNAL[True]                                  # yaml 1.1 reads `on` as True
    assert set(triggers) == {'pull_request', 'pull_request_review'}
    assert set(triggers['pull_request']['types']) >= {'opened', 'synchronize', 'reopened', 'labeled', 'unlabeled'}
    assert set(triggers['pull_request_review']['types']) == {'submitted', 'edited', 'dismissed'}
    steps = [st for job in SIGNAL['jobs'].values() for st in job['steps']]
    assert all(set(st) == {'run'} and st['run'].startswith('echo ') for st in steps)
    assert 'uses:' not in SIGNAL_TEXT and 'secrets' not in SIGNAL_TEXT and '${{ github.event' not in SIGNAL_TEXT.split('jobs:')[1]


SHA = 'c' * 40


@needs_node
def test_a_signal_evaluates_the_open_prs_whose_head_is_that_commit(tmp_path):
    prs = [{'number': 7, 'state': 'open', 'head': {'sha': SHA}}, {'number': 8, 'state': 'closed', 'head': {'sha': SHA}},
           {'number': 9, 'state': 'open', 'head': {'sha': 'd' * 40}}]   # 9: the commit is in it, but not its head
    out = run_gate(tmp_path, reviews=[review(MERGE)], event='workflow_run', inp='', run_sha=SHA, commit_prs=prs)
    assert out['lookedUp'] == [SHA] and out['evaluated'] == [7] and final(out) == 'success'


@needs_node
@pytest.mark.parametrize('run_sha', [None, 'main', 'c' * 39, 'C' * 40])
def test_a_signal_without_a_valid_commit_evaluates_nothing(tmp_path, run_sha):
    out = run_gate(tmp_path, reviews=[review(MERGE)], event='workflow_run', inp='', run_sha=run_sha,
                   commit_prs=[{'number': 7, 'state': 'open', 'head': {'sha': SHA}}])
    assert out['evaluated'] == [] and out['statuses'] == [] and out['failed']


@needs_node
def test_a_signal_for_a_commit_that_no_open_pr_has_as_head_is_a_no_op(tmp_path):
    out = run_gate(tmp_path, reviews=[review(MERGE)], event='workflow_run', inp='', run_sha=SHA, commit_prs=[])
    assert out['evaluated'] == [] and out['statuses'] == [] and not out['failed']
