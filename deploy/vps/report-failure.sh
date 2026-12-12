#!/bin/sh
# Record a failed Loveriver Entangle deploy so the operator finds it without reading the
# journal.
#
#     /opt/loveriver-entangle/report-failure.sh "<reason>"
#
# Two callers use this file:
#
#   * loveriver-entangle-alert.service, which systemd starts through OnFailure= when the
#     unit fails (a start that will not come up, or a restart loop that hit
#     StartLimitBurst);
#   * install.sh, which calls it when the restart or the post-restart health
#     check fails, including during a rollback.
#
# Both leave the same two files:
#
#   /var/lib/loveriver-entangle/FAILED        the last failure, one line
#   /var/lib/loveriver-entangle/failures.log  every failure, oldest first
#
# A healthy install or rollback removes FAILED and adds a recovery line to the
# log, so the marker only ever names a failure that is still current.
#
# The data directory comes from LOVERIVER_ENTANGLE_DATA_DIR, then DATA_DIR (the alert unit
# reads /etc/loveriver-entangle.env), then the default below.
set -eu

reason="${1:-the loveriver-entangle unit failed}"
data_dir="${LOVERIVER_ENTANGLE_DATA_DIR:-${DATA_DIR:-/var/lib/loveriver-entangle}}"
log="$data_dir/failures.log"
marker="$data_dir/FAILED"
stamp=$(date -u +%Y-%m-%dT%H:%M:%SZ)

mkdir -p "$data_dir"
printf '%s %s\n' "$stamp" "$reason" >>"$log"
printf '%s %s\n' "$stamp" "$reason" >"$marker"
chmod 0644 "$log" "$marker" 2>/dev/null || true

echo "loveriver-entangle: $reason"
echo "loveriver-entangle: recorded in $log"
