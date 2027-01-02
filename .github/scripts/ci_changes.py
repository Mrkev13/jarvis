#!/usr/bin/env python3
"""Which CI jobs a pull request needs, from its changed files (deterministic, no network).

    python3 .github/scripts/ci_changes.py < changed-files.txt    # prints app=true|false and backend=true|false

- app: backend tests, frontend build and UI checks. They read each other's files (frontend tests read backend
  statuses, backend tests read docs and .github), so only a PR that changes nothing outside desktop/ skips them.
- backend: the PostgreSQL migration round-trip, needed only when something under backend/ (or CI itself) changes.
An empty or unreadable list means "run everything" (fail closed): a skipped required job counts as passed on GitHub.
"""
from __future__ import annotations

import sys

DESKTOP = "desktop/"
CI_FILES = (".github/workflows/ci.yml", ".github/scripts/ci_changes.py")


def needs(files: list[str]) -> dict[str, bool]:
    files = [f.strip() for f in files if f.strip()]
    if not files:
        return {"app": True, "backend": True}
    ci_changed = any(f in CI_FILES for f in files)
    return {
        "app": ci_changed or any(not f.startswith(DESKTOP) for f in files),
        "backend": ci_changed or any(f.startswith("backend/") for f in files),
    }


def main() -> int:
    for key, value in needs(sys.stdin.read().splitlines()).items():
        print(f"{key}={'true' if value else 'false'}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
