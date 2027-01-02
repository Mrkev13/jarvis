"""CI job selection (.github/scripts/ci_changes.py + .github/workflows/ci.yml): skip only what a PR cannot affect."""
import importlib.util
import subprocess
import sys
from pathlib import Path

import pytest
import yaml

ROOT = Path(__file__).resolve().parents[2]
SCRIPT = ROOT / '.github' / 'scripts' / 'ci_changes.py'
spec = importlib.util.spec_from_file_location('ci_changes', SCRIPT)
ci_changes = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ci_changes)
CI = yaml.safe_load((ROOT / '.github' / 'workflows' / 'ci.yml').read_text(encoding='utf-8'))
DESKTOP = yaml.safe_load((ROOT / '.github' / 'workflows' / 'desktop.yml').read_text(encoding='utf-8'))


@pytest.mark.parametrize('files,app,backend', [
    (['desktop/agent-core/src/roam.rs', 'desktop/ui/mascot3d.js'], False, False),   # desktop only: skip app jobs
    (['frontend/app/page.tsx'], True, False),                                         # no backend: skip PG only
    (['docs/operations.md'], True, False),                                            # backend tests read docs
    (['backend/models.py', 'frontend/lib/api.ts'], True, True),
    (['desktop/src/x.rs', 'scripts/arch_baseline.json'], True, False),
    (['desktop/src/x.rs', '.github/workflows/ci.yml'], True, True),                  # CI change: everything
    (['desktop/src/x.rs', '.github/scripts/ci_changes.py'], True, True),
    ([], True, True),                                                                 # nothing readable: everything
    (['', '  '], True, True),
])
def test_only_a_pr_that_cannot_affect_a_job_skips_it(files, app, backend):
    assert ci_changes.needs(files) == {'app': app, 'backend': backend}


def test_script_prints_github_outputs():
    out = subprocess.run([sys.executable, str(SCRIPT)], input='desktop/a.rs\n', capture_output=True, text=True,
                         check=True).stdout
    assert out.splitlines() == ['app=false', 'backend=false']


def test_app_jobs_fail_closed_when_the_selection_job_fails():
    jobs = CI['jobs']
    for name, output in [('backend', 'app'), ('frontend', 'app'), ('ui', 'app'), ('migrations', 'backend')]:
        assert jobs[name]['needs'] == 'changes', name
        # runs unless the selection said exactly 'false'; a failed selection (empty output) still runs the job
        assert jobs[name]['if'] == f"${{{{ !cancelled() && needs.changes.outputs.{output} != 'false' }}}}", name
    assert 'needs' not in jobs['architecture'] and 'if' not in jobs['architecture']
    step = next(s for s in jobs['changes']['steps'] if s.get('id') == 'diff')
    assert step['if'] == "github.event_name == 'pull_request'"      # push runs: no outputs → everything runs


def test_push_runs_only_on_main_and_production():
    # yaml 1.1 reads the key `on` as True
    for workflow in (CI, DESKTOP):
        assert workflow[True]['push']['branches'] == ['main', 'mrk-101-ubuntu-production']
        assert 'pull_request' in workflow[True]
