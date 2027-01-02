# Monitoring foundation (MRK-26)

Audit baseline: origin/main `cf783a0`; MRK-23 inspected read-only at
`78fe88f`. No MRK-23 merge or dependency import. No MRK-25 branch was
available. This branch provides policy and logging helpers, **not live alerts**.
No new endpoint, scheduler task, push registration or System panel is installed.

## Signal inventory

| Signal | Current source | Available? / missing data | Proposed threshold | Delivery |
| --- | --- | --- | --- | --- |
| External uptime | MRK-23 `/health` (not on baseline) | Pending MRK-23 deployment | 2 consecutive failures at 60-second intervals; JSON status also checked | Independent email/push outside Hub |
| Repeated job failure | `scheduler_service.py`; MRK-23 `scheduler_health.py` run history | Baseline has no run tracker; MRK-23 has last result, no failure streak; process restart resets history | 3 consecutive failures per job; reset on success | Hub system notification + existing push queue after integration |
| Backup | `BackupLog`, `backup_service.py` | Last attempt/status and last successful finish available; raw errors/filenames private | Last success older than 26h or latest attempt failed | Hub notification + push |
| Off-machine copy | MRK-25/MRK-57 | `/health.offsite` (restic → B2): last attempt/outcome, last success, age, check/prune status | Failed attempt immediately; daily successful copy older than 26h | Hub notification + push |
| Groq daily exhaustion | `ai.DailyLimitError`, `llm_usage.py`, `structured_llm.py` | TPD/RPD classified per call; no shared durable exhausted/reset state. `llm_budget.py` estimates request size, not daily spending | Observed TPD/RPD; TPM/RPM are transient, not daily exhaustion | One Hub notification per exhaustion incident + push |
| Disk space | No current check | OS sample needed for DB, media, backup volumes; sample errors mean unknown | Warning: free <2 GiB OR <10%; critical: <512 MiB OR <3% | Hub notification + push |
| Running version | No current metadata exposure | Helper accepts explicit `APP_VERSION` and `APP_COMMIT`; injection not configured | Informational, unset/invalid means unknown | Authenticated System panel |
| Logs | Stream handlers, raw prints; no rotation | Isolated rotating monitoring helper available; existing logs still need call-site hardening | 2 MiB/file, 3 rotated files plus current | Protected local files |

## Implemented independent foundations

`backend/monitoring_service.py` contains deterministic threshold functions. Backup
age must come from the latest **successful** finish (fallback start if legacy data
requires it), never a failed attempt. Exactly 26h is current; greater is stale.
Invalid/future age is unknown. Explicit failure warns even with a recent success.
`None` is unknown, never evidence of health. Job streaks must be supplied by a
future tracker; do not infer repeated failure from one MRK-23 last-result field.
Daily budget input requires an explicit observation; no polling or Groq calls.

`version_metadata(mapping)` reads only supplied APP_VERSION (an ASCII three-part release label with optional prerelease/build suffix)
and APP_COMMIT (7–40 hexadecimal characters). It does not run git or expose paths
or arbitrary environment values. Runtime/build integration remains deferred.

`backend/monitoring_logging.py` supplies an explicit opt-in logger. Example from
an application adapter (no startup hook added here):

```python
from monitoring_logging import configure_monitoring_logger
logger = configure_monitoring_logger("/protected/logs/monitoring.log")
logger.info("", extra={"monitoring": {
    "signal": "backup", "state": "warning", "age_seconds": 95000,
}})
```

Use an existing writable directory with restricted permissions (Windows ACLs or
Linux owner-only directory); path is deployment configuration, never published.
Repeated configuration with identical rotation settings keeps one handler.
This logger is isolated and does not change root/Uvicorn/application logging.

### No-secrets rules

Only allowlisted signal/state enums and finite nonnegative numeric measurements
up to the signed 64-bit maximum are emitted. Logging failures emit only the fixed
`monitoring_log_write_failed` category to stderr, never the original record.
Arbitrary messages, arguments, exception text/tracebacks, stack
information, unknown fields, paths, URLs, user content and secrets are dropped.
Never log prompts, chat, notification bodies, personal records, auth/cookie
headers, DB URLs, VAPID keys, tokens, backup names or off-machine destinations.
Do not add string fields without an explicit allowlist and regression tests.
These guarantees apply **only to the monitoring logger**. Existing scheduler
prints, backup error/retention logging and startup exception paths can include
raw exceptions. Audit/harden those call sites before collecting application
stdout/stderr centrally; rotation does not sanitize them.

## Diagnostics panel (MRK-85)

`GET /system/diagnostics` (`backend/diagnostics.py`, behind login – unlike `/health`) feeds the **Diagnostika** card
on `/server` (Settings → *Systém → Diagnostika*). Read-only, numbers, states and times only:

- `health` – the same bounded output as `/health`;
- `backups` – the last 7 local runs: `started_at`, `status` (`success`/`failed`/`running`/`unknown`), `size_bytes`,
  `duration_seconds` – never the file name or error text;
- `activity.weeks` – Activity record counts per area for the last 8 weeks (Monday–Sunday, Europe/Prague), empty weeks
  included – never summaries or deltas. Finance appears only as a count, like every other area;
- `notifications.open_ops_alerts` – count of open system alerts;
- `ai.day` / `ai.week` – AI chat in the last 24 h / 7 days: requests, LLM calls, errors (request failed or API
  error), 429s, tokens, latency average and p95. Source: table `ai_call_metrics` (migration `0046_ai_call_metrics`),
  one row per chat request that called the LLM or failed, written by `ai.ask_ai` next to the existing
  `log_request_summary` (`backend/ai_metrics.py`): numbers and the tool-route code only – never the question, answer,
  tool arguments or error text. Own short session, no Activity row (telemetry, like `backup_logs`); a failed write
  never affects the chat. Retention 30 days (hourly job).

Access log: `backend/access_log.py` strips the query string from every `uvicorn.access` line (`GET /search?… 200`),
so search terms, filters and tokens never reach the container log.

Not in the app: file logs with rotation – in Docker that is the log driver configuration on the production branch
(`deploy/`), not backend code.

## Operational errors and safe retry (MRK-249)

`GET /system/errors` (`backend/ops_center.py`, behind login) feeds the **Provozní chyby** card on `/server#chyby`.
It is an aggregator over the diagnostics that already exist – no new log, table or migration. Each adapter in
`backend/ops_sources.py` reads stored state and returns only **active** failures as `OpsIssue`
(`backend/ops_contracts.py`, a leaf module); after recovery the item disappears by itself:

| Source (group) | Reads | Active while | Recovered when |
|---|---|---|---|
| `server` | open `ops_alert` notifications per `source_type` (disk, server backup, blocked deploy, off-site, other) | alert open | alert resolved |
| `backup` | `backup_logs`, `offsite_backup_runs` | latest finished run failed (streak = count) / no success > 26 h with `BACKUP_ENABLED` | next success |
| `scheduler` | `scheduler_snapshot()` (process memory) | enabled job's last run failed | next successful run |
| `delivery` | `deliveries` per channel, 7 days | failed and no later `sent` on the channel, or pending after a failed attempt | later successful delivery |
| `watch` | `watch_rule_settings.last_error` of available rules | last evaluation failed | next successful evaluation |
| `ai` | today's `daily_briefings`, this/last week's `weekly_reviews`, `ai_call_metrics` (24 h) | status `failed` / the latest chat request failed | regenerated / next successful request |

Output per issue: fixed Czech `label` and `impact`, `severity` (`warning`/`critical`), `detail` = category code only
(`safe_code`: short identifier, anything else → `null`), `first_seen_at` (start of the current failure streak, `null`
when unknown), `last_seen_at`, `last_ok_at`, `next_attempt_at`, `count`, in-app `href`, `retry`. Never exception
text, record content, URLs, paths, hostnames or secrets. A failing adapter is isolated (`ops:<name>` item, no detail).
`recovered` lists network / Hub outages the server watchdog already fixed (7 days).

`POST /system/errors/retry {"action": id}` runs only actions from the explicit allowlist `RETRY_ACTIONS`, and only
while an active issue offers that action (otherwise 409 `nothing_to_retry`, unknown action 404):

- `watch_rules` – one forced Proactive Engine run (idempotent: dedupe keys, cooldown);
- `deliveries` – `delivery_service.requeue_failed`: failed deliveries with an exhausted **transient** error
  (`exhausted:*`) of an unresolved, unexpired and still fresh notification go back to `pending` on the **same row**
  (unique `dedupe_key`, conditional UPDATE) – exactly one more attempt, no new delivery, no duplicate push.

The action and its Activity row (`system`, `OpsRetry`) commit in one transaction. Everything else (backups, jobs,
briefings, alerts) is diagnostics with a link only – no automatic destructive repair.

Follow-ups build on the same contract: MRK-248 adds the per-device delivery history next to `delivery_service`.

## Integration status and data freshness (MRK-247)

`GET /system/integrations` (`backend/integration_status.py`, behind login) feeds the **Integrace** card on
`/server#integrace`. One adapter for every external source instead of per-module logging: modules contribute
`ModuleIntegrations.connectors` ([module-framework.md](module-framework.md)); a disabled module shows nothing.

| Connector | Module | State from | Refresh | Safe retry |
|---|---|---|---|---|
| `calendar:moodle`, `calendar:google` | calendar | `integration_sync_states`, written by `POST /calendar/sync[/{key}]` | manual | ✓ `sync_source` (idempotent ICS import of that source only) |
| `moodle_materials` | school | `integration_sync_states`, written by `POST /school/materials/sync` | manual | – (the sync owns per-course transactions) |
| `trading` | trading | `integration_sync_states`, written by `GET /trading` | on page view | ✓ one read of the overview (nothing is written to standa-trading) |
| `wot` | wot | `integration_sync_states`, written by the hourly mastery step | hourly | ✓ one forced read of the public API |
| `wot_account` | wot | `wot_account_links` (`last_sync_at`, `last_error`, `status`) | hourly | – (a refresh may prolong the token – not read-only) |
| `wow` | wow | `wow_characters` (`last_synced_at` = last success, `last_attempt_at`, `sync_status`) | hourly (6 h per character) | ✓ `sync_due(force)` |

Table `integration_sync_states` (migration `0049_integration_sync_states`): `key`, `last_attempt_at`,
`last_success_at`, `last_failure_at`, `last_error` (category code via `safe_code`, anything else → `error`),
`consecutive_failures`. A failure moves only the attempt / failure time – **never** `last_success_at`. Freshness is
computed from the last success: `failing` (last attempt failed, even if the old data are still within `max_age`),
`stale` (last success older than `max_age`), `fresh`, `never`, `not_configured`. The router paths record in their own
short transaction after the main one (so a rolled-back sync is still recorded); scheduled steps and retries record in
the same session. No Activity row (telemetry, like `ai_call_metrics`); a failed write never breaks the sync.

Output: fixed labels, times, `age_seconds`, error code, failures in a row, in-app link – never URLs, keys, tokens,
hostnames or API responses. `failing` / `stale` sources also appear in Provozní chyby (`source="integration"`) and,
where the connector offers it, can be re-fetched through `POST /system/errors/retry {"action": "connector:<key>"}`
(same rules: only while the issue is active, Activity row in the same transaction).

## Personal data consistency check (MRK-273)

Systém → **Kontrola dat** (`backend/consistency_checks.py`). Read-only checks of clear domain invariants the database
does not enforce itself (no foreign key, a cross-column state, or a duplicate the code assumes cannot exist):

| Key | Invariant |
|---|---|
| `notifications_duplicate_open` | at most one unresolved notification per `dedupe_key` (the newer duplicate is reported) |
| `notifications_orphan_reminder` | a `reminder` notification points to an existing reminder |
| `deliveries_orphan_notification` / `deliveries_orphan_subscription` | a delivery points to its notification / Web Push subscription |
| `deliveries_sent_without_time` | a `sent` delivery has `sent_at` |
| `delivery_events_orphan` | delivery history belongs to an existing delivery |
| `reminders_unknown_status` | reminder status is one of scheduled / fired / done / cancelled |
| `memories_supersede_cycle` | following `supersedes_id` never leads back to the same memory (a cycle of any length; a recursive CTE with a depth limit of 500) |
| `goals_progress_range` | goal progress is 0–100 |
| `work_sessions_invalid` | a work session has 0 < hours ≤ 24 and a rate ≥ 0 |

- **On request only** (`GET /system/consistency`, a button in the UI): no scheduling, no stored report, no automatic
  repair and no write (the session is rolled back at the end). Every check returns the count and at most 10 sample ids –
  numbers only, never content.
- **Isolation**: an exception in one check is reported as `error` with the exception type name; the others still run.
- **Finance separately** (MRK-60): `GET /system/consistency/finance` (404 when the module is off), its own button in
  the UI. It checks that `effective_category_id` equals the override or the system category, and that a historical work
  session → transaction link still exists. Never part of the core report, Operational errors or AI.

## Deferred integration and System panel contract

After MRK-23/MRK-25 stabilize, add an authenticated read-only status endpoint:

```json
{
  "version": {"version": null, "commit": null},
  "observed_at": "UTC ISO-8601 timestamp",
  "jobs": [{"id": "standa_hub_hourly", "last_run": null,
            "last_result": null, "consecutive_failures": null}],
  "backup": {"last_attempt_at": null, "last_attempt_status": null,
             "last_success_at": null, "age_seconds": null, "state": "unknown"},
  "off_machine": {"last_attempt_at": null, "last_attempt_status": null,
                  "last_success_at": null, "age_seconds": null, "state": "unknown"},
  "disk": {"free_bytes": null, "free_percent": null, "state": "unknown"},
  "groq_budget": {"exhausted": null, "observed_at": null, "reset_at": null,
                  "state": "unknown"}
}
```

This is a proposed contract, not a shipped API. Display unknown/disabled explicitly.
Allowlist job IDs; include no raw error messages, paths, DB details or personal
content. Sample each configured storage volume internally; expose only the worst
state and aggregate safe measurements or allowlisted logical volume names.
Panel: compact job rows, backup/copy timestamps and status, version/commit.
No panel now because truthful job/copy observations are unfinished.

Reuse MRK-23 tracker and health observations. Add failure counts at its existing
tracking boundary, without changing scheduling/reminder behavior. Document
restart semantics (prefer persistent incidents if alerts must survive restarts).
MRK-23 v2 uses this canonical 26h threshold directly (no 36h override).
Its process-local scheduler tracker supplies failure streaks; see [operations](operations.md).
Reuse MRK-25 copy metadata, never implement a second copy job here.

Reuse existing notification dedupe/recovery and delivery queue. Currently
`delivery_service.deliverable_types()` allows reminder/briefing/review, **not
system alerts**. Integration must explicitly enable system delivery, dedupe one
notification per signal/job/incident, avoid push on every check, resolve on
recovery, and keep monitoring failures from blocking reminder delivery. Groq
reset time must come from observed provider state; do not assume local midnight.

## External uptime recommendation and acceptance

For a single-user private deployment, start with a managed uptime monitor only
if `/health` is already reachable over HTTPS. Require both successful HTTP and
JSON `status == healthy`; MRK-23 returns HTTP 200 for degraded state. Keep the
endpoint free of private data. Never open public access solely for monitoring.
For Tailscale-only access, use an independent always-on device on the tailnet
with a simple scheduled probe and its own alert delivery. A monitor on the same
PC cannot detect PC/power outages. No hosting/Funnel/phone configuration here.

Local acceptance after dependency merges: confirm running commit; test scheduler
failure/recovery, >26h backup, copy failure/recovery, fake daily-limit observation,
and disk samples. Verify dedupe and push delivery with test subscriptions; check
unknown states and restart behavior. Kill Hub to verify independent uptime alert.
Inspect protected rotated files for secrets using dummy canaries, not real keys.

## External heartbeat on the Windows host (MRK-90)

The Hub cannot report its own outage: Web Push is sent by the Hub itself. So the host **pings out** instead of being
probed in: `scripts/windows/heartbeat.ps1` runs every 5 minutes as SYSTEM, checks loopback `/health`
(`healthy`/`degraded` count as up) and `/login`, then calls a [healthchecks.io](https://healthchecks.io) check URL.
No inbound access, no Funnel, nothing new on the tailnet.

| Situation | What the service sees | Alert |
|---|---|---|
| Hub serves | ping every 5 min | none |
| Backend/frontend down or `unhealthy` | `<url>/fail` | immediately |
| Host off, asleep, offline, task disabled | no ping | after period + grace (5 + 5 min) |
| Back up | ping | "up" notification |

`degraded` (e.g. a stale backup) is not an outage here; the Hub reports it through its own push (`OPS_ALERT_PUSH`).

**Secret:** the check URL lets anyone fake "up". It lives only in `C:\ProgramData\StandaHub\heartbeat\ping-url.txt`
(SYSTEM + Administrators, same ACL policy as `offsite-secrets.ps1`). Never in git, Linear, chat, task arguments or
logs; the script prints only booleans and `hub=up|down; ping=sent`.

Setup (elevated PowerShell, from `C:\StandaHub`):

1. healthchecks.io: create a check with **Period 5 minutes, Grace 5 minutes**, add the phone integration (their app,
   email or ntfy). Copy the ping URL (`https://hc-ping.com/<uuid>`).
2. `powershell -ExecutionPolicy Bypass -File scripts\windows\heartbeat.ps1 -Mode Prepare`
3. `notepad C:\ProgramData\StandaHub\heartbeat\ping-url.txt` (notepad started from the elevated shell), paste, save.
4. `powershell -ExecutionPolicy Bypass -File scripts\windows\heartbeat.ps1 -Mode Ping` → `hub=up; ping=sent`; the check
   turns green on healthchecks.io.
5. `powershell -ExecutionPolicy Bypass -File scripts\windows\heartbeat.ps1 -Mode Register`, then
   `Start-ScheduledTask -TaskName StandaHub-Heartbeat`.
6. `powershell -ExecutionPolicy Bypass -File scripts\windows\heartbeat.ps1 -Mode Check` → `ready: True`.

Exit codes of `-Mode Ping`: `0` up and pinged, `3` Hub down and `/fail` sent, `2` URL missing/not https (nothing
sent), `1` ping not delivered (no internet: the service alerts after grace). `Check`: `0` ready, `2` not ready.

Acceptance (local, Standa): stop `StandaHub-Backend` → alert within 10 min; restart → "up"; shut the host down or
unplug the network → alert within 10 min. The task needs `C:\StandaHub` writable only by Administrators/SYSTEM
(it runs the script as SYSTEM), same as the production tasks. Antivirus "gaming" modes that disable scheduled tasks
silence the heartbeat too; that then shows up as an alert, not as silence.

**Antivirus (MRK-93):** AVG's behaviour shield treated the SYSTEM task with an outgoing HTTP request as a threat.
It quarantined `heartbeat.ps1`, deleted the `StandaHub-Heartbeat` task and removed `ping-url.txt`. Two exclusions are
needed: `C:\StandaHub\scripts\windows\*` and `C:\ProgramData\StandaHub\*`. The simpler option is to keep only the
built-in Microsoft Defender on the server.

Recovery:
1. Restore the script from git, not from quarantine: `git checkout -- scripts/windows/heartbeat.ps1`. AVG may block
   it until its protection is paused for a few minutes.
2. Run `-Mode Prepare`, paste the URL again, then `-Mode Register` and `-Mode Check`.

`-Mode Check` reports `ready: False` (exit 2) when anything is missing. Before MRK-93 a bug made it print
`ready: True` regardless.

## Cloud verification

Focused regressions cover backup/failure/disk boundaries, unknown observations,
release metadata, rotation, idempotence, unsafe handler replacement, and dummy
private-content canaries during normal logging, formatter failure and I/O failure.
Run from the repository root with backend development dependencies installed:

```sh
python -m pytest backend/tests/test_monitoring.py --disable-socket --allow-unix-socket -q
python -m pyflakes backend/*.py backend/scripts/*.py
```

The complete backend suite uses the exact CI dummy environment and
`python -m pytest backend/tests --disable-socket --allow-unix-socket -x -q`.
Network sockets are prohibited; there are zero real Groq requests. No frontend
files or schema changed. Cloud tests do not prove live alert delivery, off-machine
copy, Windows disk/ACL behavior or independent uptime detection.
