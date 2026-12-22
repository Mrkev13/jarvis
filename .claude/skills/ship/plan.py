#!/usr/bin/env python3
"""MRK-99: /ship – which checks and PR sections a branch needs, from its changed files (deterministic, no network).

    python3 .claude/skills/ship/plan.py [BASE]          # BASE default origin/main; prints Markdown for the agent
    python3 .claude/skills/ship/plan.py --json [BASE]

Rules mirror AGENTS.md → Ověření and the review gate's critical paths (.github/workflows/review-gate.yml);
`deploy/` is critical too (AGENTS.md → Produkce). The plan only lists what to run – it never runs, pushes or merges.
"""
from __future__ import annotations

import json
import re
import subprocess
import sys
from dataclasses import asdict, dataclass, field

BACKEND_ENV = ("DATABASE_URL='sqlite+pysqlite:///:memory:' GROQ_API_KEY=ci-placeholder-not-a-secret "
               "GROQ_BASE_URL=http://127.0.0.1:9 SCHEDULER_ENABLED=false REMINDERS_CHECK_ENABLED=false "
               "DAILY_BRIEFING_ENABLED=false WEEKLY_REVIEW_ENABLED=false EXTERNAL_DELIVERY_ENABLED=false")
ARCH = "python3 scripts/arch_check.py   # principy P4/P6/P12/P16 – dluh smí jen klesat (MRK-219)"
CHECKS = {
    "backend": [
        ARCH,
        "$PY -m pyflakes backend/*.py backend/scripts/*.py backend/modules/*.py backend/modules/*/*.py",
        f"env {BACKEND_ENV} $PY -m pytest backend/tests --disable-socket --allow-unix-socket -x -q",
    ],
    "frontend": [ARCH, "cd frontend && npm run lint && npx tsc --noEmit && npm test && npm run build"],
    "ui": ["frontend/scripts/ui-check-run.sh ui --no-build   # after the frontend build; screenshots → .ui-check/"],
    "migration": [
        "TEST_POSTGRES_URL=postgresql+psycopg2://…/<db with 'test' in its name> "
        "$PY -m pytest backend/tests/test_migration_postgres.py backend/tests/test_alembic_migration.py -q",
    ],
    "desktop": [
        ARCH,
        "cd desktop && cargo fmt --all --check && cargo clippy -p agent-core --all-targets --locked -- -D warnings",
        "cd desktop && cargo test -p agent-core --locked && cargo clippy -p jarvis-agent --locked -- -D warnings",
        "cd desktop && node --test scripts/release-manifest.test.mjs && node --test scripts/dragon/dragon.test.mjs",
    ],
    "deploy": ["$PY -m pytest backend/tests/test_deploy*.py -q   # fake docker/gh; PR base = mrk-101-ubuntu-production"],
}
CRITICAL = [
    ("migrace", re.compile(r"^backend/alembic/")),
    ("přihlašování a bezpečnost", re.compile(r"^backend/auth[^/]*\.py$|^frontend/proxy\.ts$")),
    ("zálohy a obnova", re.compile(r"^backend/(backup_service|offsite_backup|offsite_restic)\.py$"
                                   r"|^scripts/.*(backup|restore|offsite)", re.I)),
    ("CI, review a deploy", re.compile(r"^\.github/|^scripts/|^deploy/|(^|/)Dockerfile[^/]*$"
                                       r"|(^|/)(docker-)?compose[^/]*\.ya?ml$")),
]
UI_RE = re.compile(r"^frontend/(app|components|modules|hooks|lib)/.*\.(tsx|ts|css)$")
TEST_RE = re.compile(r"\.test\.mjs$|/__tests__/")
MIGRATION_RE = re.compile(r"^backend/alembic/versions/([^/]+)\.py$")


@dataclass
class Plan:
    files: int
    groups: list[str] = field(default_factory=list)
    commands: list[str] = field(default_factory=list)
    critical: list[str] = field(default_factory=list)
    manual_merge: bool = False
    migrations: list[str] = field(default_factory=list)
    ui_change: bool = False
    deploy_base: bool = False
    notes: list[str] = field(default_factory=list)


def plan(paths: list[str], added: set[str] | None = None) -> Plan:
    added = added or set()
    p = Plan(files=len(paths))
    groups = set()
    for f in paths:
        if f.startswith("backend/"):
            groups.add("backend")
        if f.startswith("frontend/"):
            groups.add("frontend")
        if UI_RE.match(f) and not TEST_RE.search(f):
            p.ui_change = True
        if f.startswith("frontend/scripts/"):
            groups.add("ui")
        if f.startswith("backend/alembic/"):
            groups.add("migration")
        m = MIGRATION_RE.match(f)
        if m and f in added:
            p.migrations.append(m.group(1))
        if f.startswith("desktop/"):
            groups.add("desktop")
        if f.startswith("deploy/") or re.match(r"^backend/tests/(test_deploy|deploy_v3_fakes)", f):
            groups.add("deploy")
    if p.ui_change:
        groups.update({"frontend", "ui"})
    if "migration" in groups:
        groups.add("backend")
    p.deploy_base = any(f.startswith("deploy/") for f in paths)
    order = ["backend", "migration", "frontend", "ui", "desktop", "deploy"]
    p.groups = [g for g in order if g in groups]
    p.commands = list(dict.fromkeys(c for g in p.groups for c in CHECKS[g]))
    p.critical = [label for label, rx in CRITICAL if any(rx.search(f) for f in paths)]
    p.manual_merge = bool(p.critical)
    if p.migrations:
        p.notes.append("PR → Migrace: revize, co dělá, výsledek upgrade → downgrade -1 → upgrade (PostgreSQL).")
    if p.ui_change:
        p.notes.append("PR → UI: artefakt `ui-check-screenshots` + názvy souborů (desktop 1366/1920 a mobil 390 px).")
    if p.deploy_base:
        p.notes.append("deploy/ patří do produkční větve: PR proti `mrk-101-ubuntu-production`, ne `main`.")
    if not paths:
        p.notes.append("Žádná změna proti základu – není co shipovat.")
    return p


def changed(base: str) -> tuple[list[str], set[str]]:
    def git(*a):
        return subprocess.run(["git", *a], check=True, capture_output=True, text=True).stdout.split("\n")
    rows = [r for r in git("diff", "--name-status", f"{base}...HEAD") if r.strip()]
    paths, added = [], set()
    for r in rows:
        parts = r.split("\t")
        for f in parts[1:]:
            paths.append(f)
        if parts[0].startswith("A"):
            added.add(parts[-1])
    return sorted(set(paths)), added


def markdown(p: Plan) -> str:
    out = [f"## /ship plán ({p.files} souborů)", "", "Kontroly: " + (", ".join(p.groups) or "žádné"), ""]
    out += [f"- `{c}`" for c in p.commands]
    out += ["", "Kritická změna (label `manual-merge`): " + (", ".join(p.critical) if p.critical else "ne")]
    if p.migrations:
        out.append("Nové migrace: " + ", ".join(p.migrations))
    out += [f"- {n}" for n in p.notes]
    return "\n".join(out)


def main(argv: list[str]) -> int:
    as_json = "--json" in argv
    rest = [a for a in argv if a != "--json"]
    base = rest[0] if rest else "origin/main"
    paths, added = changed(base)
    p = plan(paths, added)
    print(json.dumps(asdict(p), ensure_ascii=False, indent=2) if as_json else markdown(p))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
