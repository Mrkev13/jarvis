# MRK-108 deployment v3 (audited copy + review fixes)

`deploy/v3/` started as an exact, sanitized copy of the production files (`SHA256SUMS.original`, `REDACTIONS.md`,
commit 4f5049e). Later commits in PR #65 change them on purpose; the diff against 4f5049e is the review record.
Changes made on the server after the import are recorded in `PRODUCTION_CHANGES.md`.
**Nothing here is installed automatically, and `--apply` stays off** until the isolated test on a second commit
(MRK-108 step 5) has passed.

## Review fixes (PR #65)

| Finding | Fix |
| --- | --- |
| `prepared` journal could block every later deployment | `prepared` → new terminal state `aborted` (on failure automatically, after power loss via `--recover`), only when both containers still run the journal's previous image IDs; the directory is renamed `transaction-v3-<SHA>.aborted-<UTC>` so the target can be retried |
| Transaction directory without journal | Assembled in `.staging-v3-<SHA>.*` and published by one atomic rename (a visible directory always has a journal). Staging leftovers never touched a container and are removed by `--apply` / `--recover`; a journal-less directory from the old script is removed by `--recover` after the running services are verified unchanged and healthy |
| Interrupted rollback | Stays `rollback_required`; `--recover` repeats it (tested) |
| After a rollback every update stopped on `*_COMPOSE_DRIFT` | Rollback starts the previous images through the same managed templates (the old snapshot + `pull_policy` override changed the config-hash); the template rendered with the previous values must equal the saved snapshot, otherwise `MANAGED_CONFIG_CHANGED_SINCE_SNAPSHOT` → manual |
| After a successful v3 deploy every `--check` failed with `TRANSACTION_ALREADY_EXISTS` | The existence check comes after the "already deployed" case |
| Image trusted by its revision label | The updater always builds from the verified release with `--iidfile` and writes a root-only provenance record (`$STATE_DIR/provenance/<SHA>.json`, 0600); the transaction requires the target tags to point at exactly those IDs and records them in the journal |
| CI gate not bound to the branch | `check-ci.sh` (root-owned copy in `mrk108/`) accepts only the newest `ci.yml` push run for exactly this SHA on the production branch, completed with success |
| Tailnet hostname in scripts | `DEPLOY_NEXT_PUBLIC_API_URL` from a local systemd drop-in (`20-local.conf.example`); the placeholder is refused |
| `--check` built the images (MRK-176) | `--check` is read-only: no release directory, no build; it reuses images with a provenance record (the transaction verifies the tags) or reports `TARGET_IMAGES_NOT_BUILT` + `UPDATE_AVAILABLE_CHECK_ONLY`. `--prepare` builds and records provenance without deploying (the old `--check`) |
| Inherited `TEMP` removed by the updater (MRK-176) | With `TEMP=/tmp` in the environment and an existing release directory the EXIT trap ran `rm -rf -- "$TEMP"`; the updater now resets `TEMP` at start |

Open: snapshots in `/var/lib/standa-hub/deployments` hold secrets (root, 0700; retention since MRK-177, see below);
Alembic head changes still block automatic deployment (migration `0029` needs a controlled
procedure); no restart without a version change; WoT game-assets as an external read-only volume.

## Tests

`backend/tests/test_deploy_v3.py` runs the real updater, transaction, journal, release and backup checks against a fake
`docker` / `curl` / `gh` and a real git repository with a local origin: happy path, `--check` (builds nothing), `--prepare`, migration head change,
unhealthy backend, failed frontend start, power loss while deploying, during the rollback and in `prepared`, a changed
container in `prepared`, journal-less and staging directories, re-tagged or unrecorded target images, the CI gate.
`DEPLOY_*` variables point the scripts at temporary paths and the current UID; the systemd unit sets only
`DEPLOY_NEXT_PUBLIC_API_URL`.

## Installing (only after step 5 of MRK-108)

Root-owned, no symlinks: `lib/*.sh` → `/usr/local/lib/standa-hub/`, `mrk108/*` and `../scripts/check-ci.sh` →
`/usr/local/lib/standa-hub/mrk108/`, `systemd/` units and drop-ins → `/etc/systemd/system/`, plus the local
`20-local.conf`. Keep the updater on `--check` until the second-commit test (including a failure, rollback and an
interrupted transaction) has passed on the isolated environment.


## Codex BLOCK review fixes (13 November 2026)

- **Trusted paths:** the updater rejects group/other-writable trusted directory, scripts and helpers; the transaction additionally checks its own executable, the journal helper and both managed Compose YAML files. Production installation must keep the trusted directory root-owned with mode `0755` or tighter, executable scripts `0755` or tighter, and configuration files `0644` or tighter. Never grant group/other write permissions.
- **Interrupted `aborted` archive:** `--recover` handles a terminal `aborted` journal still in its canonical transaction directory after a crash between the atomic state update and directory rename. It checks that the original container image IDs are unchanged and then archives with a unique filename.
- **Git ownership:** `verify-release.py` runs Git with `git -C DEPLOY_ROOT` under `DEPLOY_GIT_USER` (production: `standa`), avoiding root's `dubious ownership` rejection for the user's checkout. A simulated runuser boundary is tested in CI. An actual root/standa differing-UID integration test is still required.

Regression tests are added in `backend/tests/test_deploy_v3.py`. These code changes are **not** installed on the production server. Do not change systemd to `--apply` or merge the draft PR until fresh CI and independent re-review are complete.

## Restart after a change of `.env.production` (MRK-120)

Compose reads `env_file` only when it **creates** the container and inlines the values into the service config. An
edited `backend/.env.production` is therefore not used by the running backend, and it changes the backend config-hash:
`deploy-transaction-v3.sh` (the timer) stops on `BACKEND_COMPOSE_DRIFT` until the backend is recreated. Never use a
manual `docker compose up` / `restart` for that. `lib/restart-v3.sh` recreates **only the backend**, with the **same
image and commit**, under the same maintenance lock:

```bash
L=/usr/local/lib/standa-hub
sudo $L/with-deployment-lock.sh $L/restart-v3.sh --check     # preflight, lists changed variable NAMES, no change
sudo $L/with-deployment-lock.sh $L/restart-v3.sh --apply     # recreate + verify, rollback on failure
sudo $L/with-deployment-lock.sh $L/restart-v3.sh --recover   # after an interruption
```

1. Preflight: no pending deployment / migration / restart; the backend runs, is healthy, its image tag still points
   at the running image ID. **Exception (MRK-261):** `/health` `degraded` only because of the scheduler (database
   `reachable`, migrations `current`, `scheduler.status` `degraded`, backup fresh with its job on or disabled,
   off-site not degraded) prints `SCHEDULER_ONLY_DEGRADED` and the restart is allowed. A job with ≥ 3 failures in a
   row keeps health degraded, the counter lives in the process, and the updater and the migration (which stay strict,
   `healthy` only) cannot deploy the fix - the restart resets the counter. With an unchanged file it recreates with the
   same environment (`SAME_ENVIRONMENT_RESTART`) instead of `NOTHING_TO_RESTART`. Anything else degraded or
   unhealthy is still `BACKEND_HEALTH_FAILED`.
2. The **previous environment** is reconstructed from the running container (its env minus the image's own env and
   `APP_COMMIT`) and accepted only if the managed template rendered with it gives exactly the running config-hash
   (`PREVIOUS_ENV_NOT_RECONSTRUCTABLE` otherwise). It is the rollback source, so an in-place edit is fine.
3. The new file must be root-owned, not group/other-writable. It is copied into the transaction (0600), rendered by
   Compose and validated in a throwaway container of the running image **without network**:
   `production.validate_environment` plus "Web Push on ⇒ `WEB_PUSH_VAPID_*` and `WEB_PUSH_CONTACT` set". Output:
   `ENV_ADDED/REMOVED/CHANGED` with names only, `ENV_VALID` or `ENV_INVALID: <value-free message>`. Same hash as
   running → `NOTHING_TO_RESTART`.
4. Journal `$STATE_DIR/restart-v3-<UTC>-<pid>/journal.json` (helper `mrk108/restart-journal.py`), assembled in
   `.staging-restart-v3-*` and published by an atomic rename: `prepared → recreating → verifying → restarted`. The
   backend is recreated from the validated copy; image ID, config-hash and health are checked.
5. Failure while recreating / verifying → `rollback_required → rolled_back`: the previous environment with the same
   image, hash and health verified. After the restart the backend must be `healthy`; the rollback may return to the
   state recorded in the journal before the change (`preflight_health`: `HEALTHY` or `SCHEDULER_ONLY_DEGRADED`),
   never to a worse one. The live file still holds the new values (`RESTART_ROLLED_BACK`), so the timer
   keeps refusing until it is fixed and restarted. After a crash `--recover` rolls back (or aborts `prepared`).
6. A pending restart blocks `deploy-transaction-v3.sh` (`PENDING_RESTART`) and `deploy-migration-v3.sh`.

Install: `lib/restart-v3.sh` → `/usr/local/lib/standa-hub/` (root, 0755), `mrk108/restart-journal.py` →
`/usr/local/lib/standa-hub/mrk108/` (root, 0644), together with the updated `deploy-transaction-v3.sh` and
`deploy-migration-v3.sh`. Tests: `backend/tests/test_restart_v3.py` (fake docker with `FAKE_COMPOSE_ENV_FILE=1`).

## Frontend template change, e.g. the game-assets volume (MRK-121)

`deploy-transaction-v3.sh` renders the **installed** `$TRUSTED/frontend-managed.yaml` and compares its config-hash
with the running frontend. Installing a changed template alone makes every update stop on `FRONTEND_COMPOSE_DRIFT`.
`lib/frontend-template-v3.sh` changes the template and recreates **only the frontend** with the **same image** as one
transaction, under the maintenance lock:

```bash
L=/usr/local/lib/standa-hub; R=origin/mrk-101-ubuntu-production; T=$(mktemp -d)
git show $R:deploy/v3/mrk108/frontend-managed.yaml > $T/frontend-managed.yaml
sudo install -o root -g root -m 644 $T/frontend-managed.yaml /root/frontend-managed.new.yaml; rm -rf $T
sudo $L/with-deployment-lock.sh $L/frontend-template-v3.sh --check /root/frontend-managed.new.yaml   # diff, no change
sudo $L/with-deployment-lock.sh $L/frontend-template-v3.sh --apply /root/frontend-managed.new.yaml
sudo $L/with-deployment-lock.sh $L/frontend-template-v3.sh --recover                                # after an interruption
```

1. Preflight: no pending deployment / migration / restart / template change; the frontend runs and is healthy, its
   tag points at the running image ID. `NEXT_PUBLIC_API_URL` is read from the running container (nothing to pass, no
   hostname printed or stored) and accepted only if the **installed** template rendered with it gives exactly the
   running config-hash (`INSTALLED_TEMPLATE_DRIFT` otherwise).
2. The new template must be root-owned and not group/other-writable; Compose validates it; the template diff is
   printed (values stay variables). Same hash → `NOTHING_TO_CHANGE`.
3. Journal `$STATE_DIR/template-v3-<UTC>-<pid>/journal.json` (states of `mrk108/restart-journal.py`), staging +
   atomic rename: `prepared → recreating` (frontend recreated from the copy in the transaction; image ID, config-hash
   and `/login` checked) `→ verifying` (only now the new template is installed atomically, root 0644)
   `→ restarted` (`FRONTEND_TEMPLATE_APPLIED`).
4. Failure or `--recover`: `rollback_required → rolled_back` = the previous template installed again **and** the
   frontend recreated with it (hash and health verified). The proven API URL is saved in the transaction (0600) before
   the first recreate, so recovery works even when Compose removed the old container and failed.
5. A pending template change blocks the repository versions of `deploy-transaction-v3.sh` (`PENDING_RESTART`),
   `deploy-migration-v3.sh` and `restart-v3.sh`. The installed updater is still `02a965c` (`PRODUCTION_CHANGES.md`):
   if `--apply` does not end with `FRONTEND_TEMPLATE_APPLIED` or `ROLLBACK_VERIFIED`, stop
   `standa-hub-auto-update.timer`, run `--recover`, start the timer again once the journal is terminal.

Install: `lib/frontend-template-v3.sh` → `/usr/local/lib/standa-hub/` (root, 0755); `mrk108/restart-journal.py` is
already installed (MRK-120). Tests: `backend/tests/test_frontend_template_v3.py` (fake docker with
`FAKE_COMPOSE_TEMPLATE_HASH=1`). The game-assets directory and how to fill it: `docs/game-assets.md`.

## Controlled migration deployment (MRK-114)

A release that changes the Alembic head is never deployed by the timer: `deploy-transaction-v3.sh` compares the heads
in the old and the new image (not the database state) and stops on `MIGRATION_HEAD_CHANGED`. Its run has already
built the target images from the verified release and written their provenance record. Such a release is then
deployed **by hand** with `lib/deploy-migration-v3.sh`, under the same maintenance lock:

```bash
TARGET=<40-character SHA of the release on mrk-101-ubuntu-production>
L=/usr/local/lib/standa-hub
sudo $L/with-deployment-lock.sh $L/deploy-migration-v3.sh --check "$TARGET"    # preflight + rehearsal, no production change
sudo $L/with-deployment-lock.sh $L/deploy-migration-v3.sh --apply "$TARGET"    # backup, rehearsal, migrate, deploy
sudo $L/with-deployment-lock.sh $L/deploy-migration-v3.sh --recover "$TARGET"  # after an interruption
```

(The systemd drop-in that holds `DEPLOY_NEXT_PUBLIC_API_URL` is not used here: pass it as for the updater, e.g.
`sudo env DEPLOY_NEXT_PUBLIC_API_URL=... $L/with-deployment-lock.sh ...`.)

What it does - journal `$STATE_DIR/migration-v3-<SHA>/journal.json`, helper `mrk108/migration-journal.py`:

1. **Preflight** (both modes): no pending deployment or migration transaction; healthy production on an ancestor
   commit; CI gate; verified release and image provenance; old and new head from the images (must differ, single
   head each); the production database **exactly at the old head** (a database migrated outside this procedure is
   never accepted); `mrk108/check-migration.py` allows only additive operations (`create_table`, `create_index`,
   `add_column` with `nullable=True` or a `server_default`) and, only on a column added earlier in the same
   migration (MRK-206), a `col IN (...)` check constraint built from string constants (printed as
   `MIGRATION_CHECK`), a foreign key and dropping its `server_default` (printed as `MIGRATION_NOTE`) - necessary,
   not sufficient.
2. **Rehearsal** on a throwaway PostgreSQL (same image as production, internal network, tmpfs, no ports) restored from
   the newest verified backup: the old app passes health + ORM smoke (baseline), `alembic upgrade head` with the new
   image, the **new app** is healthy + ORM smoke, the **old app on the migrated copy** passes the ORM smoke of every
   mapped entity (`mrk108/compat-smoke.py`) with the database at the new head. Rehearsal containers have every
   outward feature switched off (scheduler, reminders, delivery, backups) and no network beyond the copy.
3. **`--apply`**: a fresh backup (`backup.sh`) + `check-backup.py`; the rehearsal runs on that backup; then
   `prepared → rehearsed → db_migrating → alembic upgrade head on production → database verified at the new head →
   db_migrated → deploying → verifying → deployed` (deployment through the managed templates, as every deploy).
4. **Failures**: before `db_migrating` → `aborted` (containers verified unchanged, database at the old head, archived to
   `$STATE_DIR/archive/`, retry possible). Interrupted `db_migrating` → `--recover` reads the production revision: old
   head → `aborted`; new head → `db_migrated` and roll forward (the old app keeps serving meanwhile, its compatibility
   was rehearsed). Failure while deploying → previous images through the managed templates → `rolled_back_app` **only
   after** the old app passes the compatibility check on the production database (ORM smoke + database at the new
   head + `/login`); otherwise `app_rollback_required` and manual recovery. **The database is never downgraded**; the
   way back is a manual restore of the backup taken in step 3.
5. A pending migration journal blocks the automatic updater (`PENDING_MIGRATION`); after `rolled_back_app` the
   updater's strict health check keeps failing until a fixed release is deployed - deliberate.

Tests: `backend/tests/test_deploy_migration_v3.py` (fake docker models the production revision, throwaway copies,
rehearsal apps and `alembic upgrade`; a production-like backend environment with `FAKE_RENDER_ENV_FILE=1`: the
throwaway copy carries the production database name, the rendered env is unescaped `$$` → `$`). Before the first real migration (`0029_attendance_schedule`, PR #64): LXD test,
restore of a real backup, old/new app compatibility on a real copy - MRK-114.

## Update interval (MRK-108, 15 November 2026)

The production timer polls every **10 minutes** (`systemd/standa-hub-auto-update.timer.d/20-interval.conf`; the
audited base timer keeps `1h`). Install on the server:

```bash
sudo install -d -o root -g root -m 755 /etc/systemd/system/standa-hub-auto-update.timer.d
sudo install -o root -g root -m 644 deploy/v3/systemd/standa-hub-auto-update.timer.d/20-interval.conf \
  /etc/systemd/system/standa-hub-auto-update.timer.d/
sudo systemctl daemon-reload && sudo systemctl restart standa-hub-auto-update.timer
systemctl show standa-hub-auto-update.timer -p TimersMonotonic   # OnUnitInactiveUSec=10min
```

Delivery after a merge to `mrk-101-ubuntu-production` = up to 10 minutes of waiting + push CI on that SHA + image
build. It is measured, not guaranteed. Commits that change the Alembic head are still blocked by the updater and
need the controlled migration procedure.

## Updater status for Hub notifications (MRK-151)

`lib/updater-status-v3.sh` runs as `ExecStopPost=` of `standa-hub-auto-update.service` (drop-in
`systemd/standa-hub-auto-update.service.d/30-status.conf`), i.e. after **every** updater run, also a failed one. It
reads only the journal of that run (`$INVOCATION_ID`) and writes `{at, state, reason, target}` (no hostname, URL or
command output) to `/srv/standa-hub-data/backups/ops/updater-status.json` (root, 0644). The backend already sees that
directory as `/data/backups/ops` (no compose template change, no drift) and its hourly job turns
`state=blocked` into one Hub notification + push per target (`backend/deploy_notice.py` on `main`, PR #131):

| Log of the run | `state` / `reason` |
| --- | --- |
| `MIGRATION_HEAD_CHANGED` | `blocked` / `MIGRATION_HEAD_CHANGED` („Nasazení čeká na migraci“) |
| `CI_NOT_FOUND`, `CI_NOT_APPROVED` | `waiting` (ignored by Hub – CI of the new version still running) |
| `BACKUP_*` check failure | `blocked` / `BACKUP_NOT_FRESH` |
| other failure | `blocked` / `DEPLOY_FAILED` |
| success (`NO_UPDATE_NEEDED`, `AUTO_UPDATE_DEPLOYED`) | `ok` (resolves an open notification) |

A run that ends before it knows the target writes nothing; the script always exits 0 (never fails the updater).

Install (once, under the maintenance lock is not needed – nothing in production changes until the next timer run):

```bash
L=/usr/local/lib/standa-hub; R=origin/mrk-101-ubuntu-production; T=$(mktemp -d)
git -C /home/standa/projects/jarvis-mrk101 fetch -q origin mrk-101-ubuntu-production
git -C /home/standa/projects/jarvis-mrk101 show $R:deploy/v3/lib/updater-status-v3.sh > $T/s.sh
git -C /home/standa/projects/jarvis-mrk101 show $R:deploy/v3/systemd/standa-hub-auto-update.service.d/30-status.conf > $T/30-status.conf
sudo install -o root -g root -m 755 $T/s.sh $L/updater-status-v3.sh
sudo install -o root -g root -m 644 $T/30-status.conf /etc/systemd/system/standa-hub-auto-update.service.d/30-status.conf
rm -rf $T; sudo systemctl daemon-reload
```

Tests: `backend/tests/test_updater_status_v3.py` (fake `journalctl`).

## Snapshot retention (MRK-177)

Transaction directories keep the compose snapshots (`backend.json`, `frontend.json` – including the backend
environment), restart env files and template copies. `lib/prune-snapshots-v3.sh` (helper `mrk108/prune-snapshots.py`)
removes these **files** from old finished transactions; directories and `journal.json` stay as history, so
`TRANSACTION_ALREADY_EXISTS` and the other rules based on existing directories do not change.

- Kept: every transaction whose journal is not terminal (or unreadable) – a rollback / `--recover` may need it – and
  the newest `DEPLOY_SNAPSHOT_KEEP` (default 5) terminal ones. Staging directories, symlinks and unknown files are
  never touched. Output lists only directory and file names.
- Runs under the maintenance lock: automatically after every successful updater run (drop-in `40-prune.conf`,
  `ExecStartPost=-…`, a failure never marks the run failed), or by hand:

```bash
L=/usr/local/lib/standa-hub
sudo $L/with-deployment-lock.sh $L/prune-snapshots-v3.sh --check   # what would be removed
sudo $L/with-deployment-lock.sh $L/prune-snapshots-v3.sh --apply
```

Install like the other files: `lib/prune-snapshots-v3.sh` → `/usr/local/lib/standa-hub/` (root 0755),
`mrk108/prune-snapshots.py` → `/usr/local/lib/standa-hub/mrk108/` (root 0644), `40-prune.conf` →
`/etc/systemd/system/standa-hub-auto-update.service.d/` + `systemctl daemon-reload`. Tests:
`backend/tests/test_deploy_prune_v3.py`.

## Server watchdog (MRK-162)

`lib/watchdog-v3.py` runs every minute as root (`systemd/standa-hub-watchdog.timer` → `standa-hub-watchdog.service`,
`python3 -I`, standard library only). It never touches the Hub containers, git or the deployment lock:

- **Network** (ping `1.1.1.1` / `9.9.9.9`): offline longer than 5 minutes → one repair step every 5 minutes, at most 6
  per outage, alternating `wifi_reconfigure` (`iw dev <wifi> set power_save off` + `networkctl reconfigure <wifi>`;
  Wi-Fi power saving caused the outage of 7 December 2026) and `netplan apply`. After the network comes back it records
  `network_restored` (minutes offline, which step helped or `self`).
- **Hub**: backend `/health` (healthy, DB reachable, migrations current) and frontend `/login` on 127.0.0.1. Only
  observed; an outage longer than 5 minutes (longer than a deploy restart) records `hub_restored` when it ends.
- **Disk** (`/srv`, percent) and **local backup** (newest `backups/runs/backup_*.json`: `ok` / `failed` / `stale`
  > 26 h / `missing`).

It writes `/srv/standa-hub-data/backups/ops/watchdog-status.json` (root, 0644; the backend sees it as
`/data/backups/ops/watchdog-status.json`, no compose change) with only fixed codes, numbers and ISO times – no
hostname, configured IP, SSID or command output – and its own state to `/var/lib/standa-hub/watchdog/state.json`
(0600). The last 10 events (max. 7 days) stay in the file, so an outage of the network is reported by the Hub once it
is back online (`backend/server_watchdog.py` on `main` → Hub notification + push). The journal gets one line
`WATCHDOG NET_… | HUB_… | disk=…% backup=…`; any error prints only `WATCHDOG_ERROR <type>` and exits 0.

Install (once; nothing in the Hub changes, no maintenance lock needed):

```bash
L=/usr/local/lib/standa-hub; R=origin/mrk-101-ubuntu-production; G=/home/standa/projects/jarvis-mrk101; T=$(mktemp -d)
git -C $G fetch -q origin mrk-101-ubuntu-production
git -C $G show $R:deploy/v3/lib/watchdog-v3.py > $T/w.py
git -C $G show $R:deploy/v3/systemd/standa-hub-watchdog.service > $T/w.service
git -C $G show $R:deploy/v3/systemd/standa-hub-watchdog.timer > $T/w.timer
sudo install -o root -g root -m 755 $T/w.py $L/watchdog-v3.py
sudo install -o root -g root -m 644 $T/w.service /etc/systemd/system/standa-hub-watchdog.service
sudo install -o root -g root -m 644 $T/w.timer /etc/systemd/system/standa-hub-watchdog.timer
rm -rf $T; sudo systemctl daemon-reload && sudo systemctl enable --now standa-hub-watchdog.timer
sleep 150; journalctl -u standa-hub-watchdog.service -n 3 --no-pager -o cat
```

Expected last line: `WATCHDOG NET_OK | HUB_OK | disk=…% backup=ok`. Stop it with
`sudo systemctl disable --now standa-hub-watchdog.timer`. Tests: `backend/tests/test_watchdog_v3.py` (fake `ping`,
`networkctl`, `netplan`, `iw`, a local HTTP server, fake time).
