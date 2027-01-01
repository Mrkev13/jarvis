# Performance regression checks (MRK-275)

Deterministic, repeatable measurements that run in the normal CI jobs – no real server, no LLM, no production DB.
They catch **obvious** regressions (an N+1 query, a bloated response or bundle); they are not a benchmark.

## Backend read endpoints – `backend/tests/test_perf_budget.py`

- Synthetic data of one user after a few years of use, with a frozen clock. The counts are in the test:
  - 1,500 personal tasks;
  - a year of calendar events (700, some recurring);
  - 240 school assignments and 40 exams;
  - 300 reminders, 40 goals and 200 notifications.
- For each endpoint the test measures three values:
  - the **SQL query count** (SQLAlchemy `before_cursor_execute`);
  - the **response size** (JSON bytes);
  - the **median time** of 3 runs.
- Endpoints: `/tasks` (today / upcoming / done), `/calendar/occurrences` (month, quarter), `/today`, `/dashboard`,
  `/reminders`, `/school/assignments`, `/school/exams`.
- **Limits** come from `backend/tests/perf_baseline.json`:
  - queries ≤ baseline + max(2, 25 %);
  - bytes ≤ baseline + 30 %.
- **Time is only reported.** Cloud runners vary too much for a time limit without flaky tests.
- **Report**: `PERF_REPORT_DIR=<dir>` writes `perf-report.json`. CI uploads it as the artifact `perf-report`.
- **Intentional change**: run `PERF_UPDATE_BASELINE=1 python -m pytest backend/tests/test_perf_budget.py` (with the CI
  env from AGENTS.md), commit the baseline and explain the change in the PR.

Known debt recorded in the first baseline (follow-up, not fixed here):

| Endpoint | Queries | Cause |
|---|---|---|
| `/school/assignments` | 241 | a subject lookup for every assignment (N+1) |
| `/reminders` | 90 | 300 reminders; cause not analyzed yet |
| `/today` | 162 | many sources; cause not analyzed yet |

Once one is fixed, lower the baseline: the ratchet then keeps it down.

## Frontend bundle – `frontend/scripts/bundle-size.mjs`

- Runs after `npm run build` (CI job `frontend`) and measures gzip sizes:
  - all client JS (`.next/static/chunks`) and the largest chunk;
  - the **first-load JS** of the key pages (`/`, `/today`, `/tasks`, `/calendar`, `/school`, `/finance`, `/settings`,
    `/server`), meaning the scripts referenced by their prerendered HTML.
- The check fails when any value exceeds `frontend/scripts/bundle-baseline.json` by more than **15 %**.
- Report: `frontend/scripts/.ui-check/bundle-report.json`. CI uploads it as the artifact `bundle-report`.
- Intentional change: run `node scripts/bundle-size.mjs --update` and explain it in the PR.
