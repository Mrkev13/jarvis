"""MRK-99: /ship – plán kontrol podle změněných souborů (.claude/skills/ship/plan.py), bez sítě a gitu."""
import importlib.util
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
_spec = importlib.util.spec_from_file_location("ship_plan", ROOT / ".claude" / "skills" / "ship" / "plan.py")
ship = importlib.util.module_from_spec(_spec)
sys.modules["ship_plan"] = ship  # dataclasses look the module up while the class is built
_spec.loader.exec_module(ship)


def test_backend_only():
    p = ship.plan(["backend/modules/school/exam_prep.py", "backend/tests/test_exam_prep.py"])
    assert p.groups == ["backend"] and not p.manual_merge and not p.ui_change
    assert any("pyflakes" in c for c in p.commands) and any("pytest backend/tests" in c for c in p.commands)


def test_migration_is_critical_and_named():
    f = "backend/alembic/versions/0042_exam_prep.py"
    p = ship.plan([f, "backend/modules/school/models.py"], added={f})
    assert p.groups == ["backend", "migration"]
    assert p.migrations == ["0042_exam_prep"] and p.critical == ["migrace"] and p.manual_merge
    assert any("Migrace" in n for n in p.notes)


def test_ui_change_needs_frontend_and_ui_checks():
    p = ship.plan(["frontend/app/school/page.tsx"])
    assert p.ui_change and p.groups == ["frontend", "ui"]
    assert not ship.plan(["frontend/modules/school/examPrepLib.test.mjs"]).ui_change, "test alone is no UI change"


def test_desktop_and_deploy():
    assert ship.plan(["desktop/agent-core/src/life.rs"]).groups == ["desktop"]
    p = ship.plan(["deploy/v3/lib/auto-update-v3.sh", "backend/tests/test_deploy_v3.py"])
    assert "deploy" in p.groups and p.deploy_base and p.manual_merge
    assert any("mrk-101-ubuntu-production" in n for n in p.notes)


def test_critical_paths_match_the_review_gate():
    cases = {
        "backend/auth_service.py": "přihlašování a bezpečnost",
        "frontend/proxy.ts": "přihlašování a bezpečnost",
        "backend/backup_service.py": "zálohy a obnova",
        ".github/workflows/ci.yml": "CI, review a deploy",
        "scripts/setup-dev.sh": "CI, review a deploy",
        "backend/Dockerfile": "CI, review a deploy",
        "compose.yaml": "CI, review a deploy",
    }
    for path, label in cases.items():
        assert label in ship.plan([path]).critical, path
    assert ship.plan(["docs/study-planner.md"]).critical == []
    # the plan names the same categories as the review gate (and adds deploy/ under CI, review a deploy)
    gate = (ROOT / ".github" / "workflows" / "review-gate.yml").read_text(encoding="utf-8")
    for label, _ in ship.CRITICAL:
        assert f"['{label}'," in gate, label


def test_markdown_lists_commands_and_empty_branch():
    md = ship.markdown(ship.plan(["backend/main.py"]))
    assert "Kontroly: backend" in md and "pytest" in md and "manual-merge`): ne" in md
    assert "není co shipovat" in ship.markdown(ship.plan([]))
