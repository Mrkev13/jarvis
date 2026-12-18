#!/usr/bin/env bash
# MRK-177: retention of deployment snapshots (they hold secrets). Run under the maintenance lock:
#   with-deployment-lock.sh prune-snapshots-v3.sh --check   # lists what would be removed, no change
#   with-deployment-lock.sh prune-snapshots-v3.sh --apply   # removes snapshot files of old terminal transactions
# Keeps journals (history) and the snapshots of every non-terminal transaction plus the newest DEPLOY_SNAPSHOT_KEEP
# (default 5) terminal ones - rules in mrk108/prune-snapshots.py. The updater runs --apply after each successful run
# (drop-in 40-prune.conf). Prints only names and counts, never file contents.
set -Eeuo pipefail
umask 077

MODE=${1:-}
[[ $# == 1 && ($MODE == --check || $MODE == --apply) ]] || { echo 'Usage: prune-snapshots-v3.sh --check|--apply' >&2; exit 2; }

TRUSTED=${DEPLOY_TRUSTED:-/usr/local/lib/standa-hub/mrk108}
STATE_DIR=${DEPLOY_STATE_DIR:-/var/lib/standa-hub/deployments}
REQUIRED_UID=${DEPLOY_REQUIRED_UID:-0}
KEEP=${DEPLOY_SNAPSHOT_KEEP:-5}

[[ "$EUID" -eq "$REQUIRED_UID" && -e /proc/self/fd/9 ]] || { echo 'ROOT_AND_MAINTENANCE_LOCK_REQUIRED' >&2; exit 1; }
[[ $KEEP =~ ^[1-9][0-9]?$ ]] || { echo 'INVALID_SNAPSHOT_KEEP' >&2; exit 1; }
trusted_path() {
  local path=$1 mode
  [[ -e $path && ! -L $path && $(stat -c %u -- "$path") == "$REQUIRED_UID" ]] || return 1
  mode=$(stat -c %a -- "$path") || return 1
  (( (8#$mode & 0022) == 0 ))
}
for path in "$TRUSTED" "$TRUSTED/prune-snapshots.py" "$0"; do
  trusted_path "$path" || { echo "UNTRUSTED_HELPER: $path" >&2; exit 1; }
done
[[ -d $STATE_DIR && ! -L $STATE_DIR && $(stat -c '%u:%a' "$STATE_DIR") == "$REQUIRED_UID:700" ]] || {
  echo 'INSECURE_STATE_DIR' >&2; exit 1; }

args=("$STATE_DIR" --keep "$KEEP")
[[ $MODE == --apply ]] && args+=(--apply)
python3 -I "$TRUSTED/prune-snapshots.py" "${args[@]}"
