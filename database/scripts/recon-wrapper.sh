#!/usr/bin/env bash
# recon-wrapper.sh - hourly read-only reconciliation job.
#
# Exit codes (shared convention):
#   0  PASS
#   1  FAIL
#   2  HARNESS ERROR
#   3  BLOCKED
#   4  NOT RUN
#   64 EX_USAGE
#
# The wrapper validates its environment, runs the read-only check, and passes
# the child's exit code through unchanged. Unmapped codes become 2.

set -uo pipefail

CONFIG="${RECON_CONFIG:-/etc/recon/config}"
LOG="${RECON_LOG:-/var/log/recon.log}"
CHECK="${RECON_CHECK:-/usr/local/bin/recon_check.py}"

EXIT_PASS=0
EXIT_FAIL=1
EXIT_HARNESS=2
EXIT_BLOCKED=3
EXIT_NOT_RUN=4
EXIT_USAGE=64

log() {
    printf '%s %s\n' "$(date '+%Y-%m-%dT%H:%M:%S%z')" "$*" >>"$LOG" 2>/dev/null || true
}

# Fail closed if the config is missing: never report PASS without it.
if [[ ! -f "$CONFIG" ]]; then
    log "ERROR config not found: $CONFIG"
    exit "$EXIT_HARNESS"
fi

# shellcheck disable=SC1090
set -a
. "$CONFIG"
set +a

if [[ -z "${RECON_HOST:-}" || -z "${RECON_TOKEN:-}" ]]; then
    log "ERROR RECON_HOST/RECON_TOKEN not configured in $CONFIG"
    exit "$EXIT_HARNESS"
fi

if [[ ! -x "$CHECK" ]]; then
    log "ERROR recon check missing or not executable: $CHECK"
    exit "$EXIT_HARNESS"
fi

log "BEGIN recon"
"$CHECK" "$@"
rc=$?
log "END recon rc=$rc"

case "$rc" in
    0|1|2|3|4|64) exit "$rc" ;;
    *) log "ERROR unmapped exit code $rc from $CHECK"; exit "$EXIT_HARNESS" ;;
esac
