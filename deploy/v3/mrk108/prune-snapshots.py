#!/usr/bin/env python3
"""MRK-177: retention of deployment snapshots in $STATE_DIR (they hold secrets: compose configs with the backend
environment, previous/target env files, frontend API URL).

Only snapshot FILES are removed; every transaction directory and its journal.json stay as history, so the scripts'
rules built on directory existence (TRANSACTION_ALREADY_EXISTS for a rolled-back target, ...) do not change.

A directory is pruned only when ALL of this holds:
  - it is a direct child of STATE_DIR or STATE_DIR/archive, a real directory (no symlink), named like a transaction
    of the v2/v3 scripts (transaction-v2/v3-<SHA>[.aborted-…], migration-v3-<SHA>…, restart-v3-…, template-v3-…);
    hidden staging directories (.staging-*) belong to the scripts themselves and are never touched;
  - its journal.json is readable and in a TERMINAL state (deployed, rolled_back, aborted, restarted, rolled_back_app):
    a rollback / --recover may still need the snapshot of anything else;
  - it is not among the KEEP newest terminal directories that still hold snapshot files (journal mtime).
Unknown files or subdirectories inside are left alone and reported. Usage:
  prune-snapshots.py STATE_DIR [--keep N] [--apply]       (default: report only)
"""
from __future__ import annotations

import argparse
import json
import os
import re
import stat
import sys
from pathlib import Path

TERMINAL = {"deployed", "rolled_back", "aborted", "restarted", "rolled_back_app"}
NAME = re.compile(r"^(transaction-v[23]-[0-9a-f]{40}(\.aborted-[A-Za-z0-9._-]+)?"
                  r"|migration-v3-[0-9a-f]{40}([.][A-Za-z0-9._-]+)?"
                  r"|restart-v3-[A-Za-z0-9._-]+|template-v3-[A-Za-z0-9._-]+)$")
# snapshot files the v2/v3 scripts write into a transaction directory
SNAPSHOT_FILES = {"backend.json", "frontend.json", "env.previous", "env.target", ".container.env", ".image.env",
                  "api_url", "template.previous", "template.target"}
KEEP_DEFAULT = 5


def candidates(root: Path):
    for parent in (root, root / "archive"):
        if not parent.is_dir() or parent.is_symlink():
            continue
        for d in sorted(parent.iterdir()):
            if NAME.match(d.name) and not d.is_symlink() and d.is_dir():
                yield d


def journal_state(d: Path):
    j = d / "journal.json"
    try:
        st = os.lstat(j)
        if not stat.S_ISREG(st.st_mode):
            return None, 0.0
        return json.loads(j.read_text()).get("state"), st.st_mtime
    except (OSError, ValueError, AttributeError):
        return None, 0.0


def snapshot_files(d: Path) -> list[Path]:
    out = []
    for f in d.iterdir():
        if f.name in SNAPSHOT_FILES and not f.is_symlink() and f.is_file():
            out.append(f)
    return sorted(out)


def plan(root: Path, keep: int):
    """-> (prune: [(dir, files)], kept: [(dir, reason)])"""
    terminal, kept = [], []
    for d in candidates(root):
        state, mtime = journal_state(d)
        files = snapshot_files(d)
        if not files:
            continue  # nothing secret left (already pruned)
        if state is None:
            kept.append((d, "JOURNAL_UNREADABLE"))
        elif state not in TERMINAL:
            kept.append((d, f"NOT_TERMINAL:{state}"))
        else:
            terminal.append((mtime, d.name, d, files))
    terminal.sort(reverse=True)
    for _, _, d, _ in terminal[:keep]:
        kept.append((d, "RECENT"))
    return [(d, files) for _, _, d, files in terminal[keep:]], kept


def main(argv=None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("state_dir")
    ap.add_argument("--keep", type=int, default=KEEP_DEFAULT)
    ap.add_argument("--apply", action="store_true")
    args = ap.parse_args(argv)
    if args.keep < 1:
        print("KEEP_MUST_BE_POSITIVE", file=sys.stderr)
        return 2
    root = Path(args.state_dir)
    if not root.is_dir() or root.is_symlink():
        print("STATE_DIR_MISSING", file=sys.stderr)
        return 1
    prune, kept = plan(root, args.keep)
    for d, reason in kept:
        print(f"SNAPSHOT_KEPT: {d.relative_to(root)} ({reason})")
    removed = 0
    for d, files in prune:
        names = ",".join(f.name for f in files)
        if args.apply:
            for f in files:
                f.unlink()
                removed += 1
            fd = os.open(d, os.O_RDONLY)
            try:
                os.fsync(fd)
            finally:
                os.close(fd)
            print(f"SNAPSHOT_PRUNED: {d.relative_to(root)} ({names})")
        else:
            print(f"SNAPSHOT_WOULD_PRUNE: {d.relative_to(root)} ({names})")
    print(f"SNAPSHOTS_PRUNE_{'DONE' if args.apply else 'CHECK_ONLY'}: prune={len(prune)} kept={len(kept)}"
          + (f" files={removed}" if args.apply else ""))
    return 0


if __name__ == "__main__":
    sys.exit(main())
