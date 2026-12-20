#!/usr/bin/env bash
# MRK-217: protected off-site backup secrets on the Ubuntu production host (restic → Backblaze B2).
#
#   sudo scripts/linux/offsite-secrets.sh prepare [--generate-password]
#   sudo scripts/linux/offsite-secrets.sh check
#
# The folder lives inside the backups mount, so the backend container sees it as /data/backups/offsite without a
# compose template change. It is root-only (0700, files 0600) and is never part of a backup run or an upload:
# backup_service and offsite_restic only touch runs/, dumps and media/.
# The script NEVER prints a value: only file names, booleans and fixed codes. Linux counterpart of
# scripts/windows/offsite-secrets.ps1.
set -euo pipefail

DIR="${OFFSITE_DIR:-/srv/standa-hub-data/backups/offsite}"
EXPECT_UID="${OFFSITE_EXPECT_UID:-0}"   # tests only override this
B2="$DIR/b2.env"
PASSWORD="$DIR/restic-password.txt"
ALLOWED='^[[:space:]]*(RESTIC_REPOSITORY|AWS_ACCESS_KEY_ID|AWS_SECRET_ACCESS_KEY|AWS_DEFAULT_REGION)[[:space:]]*='

usage() { echo "usage: $0 prepare [--generate-password] | check" >&2; exit 2; }

require_owner() {
  if [ "$(id -u)" != "$EXPECT_UID" ]; then
    echo "OFFSITE_SECRETS_NOT_ROOT (run with sudo)" >&2
    exit 2
  fi
}

prepare() {
  local generate="${1:-}"
  require_owner
  umask 077
  install -d -m 0700 "$DIR"
  chmod 0700 "$DIR"
  if [ ! -e "$B2" ]; then
    printf '%s\n' \
      '# Fill in, then run: sudo scripts/linux/offsite-secrets.sh check' \
      'RESTIC_REPOSITORY=' \
      'AWS_ACCESS_KEY_ID=' \
      'AWS_SECRET_ACCESS_KEY=' > "$B2"
    echo "created: b2.env (template)"
  else
    echo "kept: b2.env"
  fi
  if [ ! -e "$PASSWORD" ]; then
    if [ "$generate" = "--generate-password" ]; then
      head -c 33 /dev/urandom | base64 | tr -d '\n=' > "$PASSWORD"
      echo "created: restic-password.txt (generated - copy it into your password manager)"
    else
      : > "$PASSWORD"
      echo "created: restic-password.txt (empty - paste the repository password)"
    fi
  else
    echo "kept: restic-password.txt"
  fi
  chmod 0600 "$B2" "$PASSWORD"
}

check() {
  set +e   # every probe below may fail; each one only flips its own line and `ready`
  local ok=1
  say() {   # name, condition result (0 = true)
    if [ "$2" -eq 0 ]; then echo "$1: True"; else echo "$1: False"; ok=0; fi
  }
  mode() { stat -c '%a' "$1" 2>/dev/null || echo none; }
  owner() { stat -c '%u' "$1" 2>/dev/null || echo none; }
  # Same semantics as offsite_restic.read_secrets: the last KEY=VALUE line wins, the value is stripped of
  # whitespace and then of surrounding double quotes, so `KEY=""` or `KEY=   ` counts as empty (Codex review #232).
  value_of() {
    grep -E "^[[:space:]]*$1[[:space:]]*=" "$B2" 2>/dev/null | tail -n 1 |
      sed -E 's/^[^=]*=//; s/^[[:space:]]+//; s/[[:space:]]+$//; s/^"+//; s/"+$//'
  }
  value_set() { [ -n "$(value_of "$1")" ]; }

  [ -d "$DIR" ]; say dir_exists $?
  [ "$(mode "$DIR")" = 700 ]; say dir_mode_0700 $?
  [ "$(owner "$DIR")" = "$EXPECT_UID" ]; say dir_owner_root $?
  [ -f "$B2" ] && [ ! -L "$B2" ]; say b2_env_regular_file $?
  [ "$(mode "$B2")" = 600 ] && [ "$(owner "$B2")" = "$EXPECT_UID" ]; say b2_env_mode_0600_root $?
  case "$(value_of RESTIC_REPOSITORY)" in s3:https://*) true ;; *) false ;; esac; say repository_is_s3_https $?
  value_set AWS_ACCESS_KEY_ID; say key_id_set $?
  value_set AWS_SECRET_ACCESS_KEY; say application_key_set $?
  ! grep -Ev '^[[:space:]]*(#|$)' "$B2" 2>/dev/null | grep -Evq "$ALLOWED"; say only_known_keys $?
  [ -f "$PASSWORD" ] && [ ! -L "$PASSWORD" ]; say password_regular_file $?
  [ "$(mode "$PASSWORD")" = 600 ] && [ "$(owner "$PASSWORD")" = "$EXPECT_UID" ]; say password_mode_0600_root $?
  [ -s "$PASSWORD" ] && grep -q '[^[:space:]]' "$PASSWORD"; say password_set $?
  if [ "$ok" -eq 1 ]; then echo "ready: True"; else echo "ready: False"; return 1; fi
}

case "${1:-}" in
  prepare) shift; [ $# -le 1 ] || usage; [ -z "${1:-}" ] || [ "$1" = "--generate-password" ] || usage; prepare "${1:-}" ;;
  check) [ $# -eq 1 ] || usage; check ;;
  *) usage ;;
esac
