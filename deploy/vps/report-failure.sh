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
# A failure that breaks production must also reach someone who is not reading this
# box. When LIVE_CHECK_SLACK_WEBHOOK is set, the recorder posts one Slack message
# with the same reason. The alert unit gets that value from
# /etc/loveriver-entangle.env; install.sh passes it from the same file. A failed
# message never changes the exit status, and the file trace is written first.
#
# One incident is one message. A restart that fails reaches this script twice
# within a second: systemd starts the alert unit through OnFailure=, and install.sh
# calls the recorder itself for the same restart. Both lines are kept in the log,
# but only the first restart report inside LIVE_CHECK_ALERT_DEDUPE_SECONDS (120 by
# default) posts, so one failed deploy sends one Slack message. The window applies
# to restart reasons only: two unrelated failures a few seconds apart are two
# incidents, and both speak.
#
# The data directory comes from LOVERIVER_ENTANGLE_DATA_DIR, then DATA_DIR (the alert unit
# reads /etc/loveriver-entangle.env), then the default below.
set -eu

reason="${1:-the loveriver-entangle unit failed}"
data_dir="${LOVERIVER_ENTANGLE_DATA_DIR:-${DATA_DIR:-/var/lib/loveriver-entangle}}"
log="$data_dir/failures.log"
marker="$data_dir/FAILED"
stamp=$(date -u +%Y-%m-%dT%H:%M:%SZ)
dedupe=${LIVE_CHECK_ALERT_DEDUPE_SECONDS:-120}

# The marker's age and reason decide whether this call belongs to an incident that
# was already reported, so both are read before the file is replaced. A clock that
# moved backwards counts as "no earlier failure".
previous=0
previous_reason=""
if [ -f "$marker" ]; then
  previous=$(stat -c '%Y' "$marker" 2>/dev/null) || previous=0
  case $previous in
    ''|*[!0-9]*) previous=0 ;;
  esac
  previous_reason=$(sed -n '1p' "$marker" 2>/dev/null | cut -d' ' -f2-)
fi

# A restart is the one failure two callers report at once: systemd's alert unit and
# install.sh, seconds apart, for the same restart.
is_restart() {
  case $1 in
    *"did not restart"*|*"service failed"*|*"StartLimitBurst"*) return 0 ;;
  esac
  return 1
}

mkdir -p "$data_dir"
printf '%s %s\n' "$stamp" "$reason" >>"$log"
printf '%s %s\n' "$stamp" "$reason" >"$marker"
chmod 0644 "$log" "$marker" 2>/dev/null || true

echo "loveriver-entangle: $reason"
echo "loveriver-entangle: recorded in $log"

# A live-check failure is the one reason this script does not post. live-check.sh
# alerts on its own: once when a failure starts, once when it clears, and again
# only if Slack refused the first try. Posting here as well would repeat the same
# message on every 30-minute run.
webhook=${LIVE_CHECK_SLACK_WEBHOOK:-}
case $reason in
  "live check: "*) webhook="" ;;
esac

now=$(date -u +%s)
if [ -n "$webhook" ] && [ "$previous" -gt "$now" ]; then
  previous=0
fi
if [ -n "$webhook" ] && [ "$previous" -ne 0 ] && [ $((now - previous)) -lt "$dedupe" ] \
   && is_restart "$reason" && is_restart "$previous_reason"; then
  echo "loveriver-entangle: this restart was reported $((now - previous))s ago, so no second Slack message was sent"
  webhook=""
fi

if [ -n "$webhook" ]; then
  if ! command -v curl >/dev/null 2>&1; then
    echo "loveriver-entangle: curl is not installed, so no Slack alert was sent" >&2
  else
    host=$(uname -n 2>/dev/null) || host=the host
    text=$(printf '%s' "loveriver-entangle on $host: $reason (see $marker)" \
      | sed 's/\\/\\\\/g; s/"/\\"/g')
    code=$(curl -sS -o /dev/null -m 15 -w '%{http_code}' -X POST \
      -H 'Content-Type: application/json' -d "{\"text\":\"$text\"}" "$webhook" 2>/dev/null) \
      || code=000
    case $code in
      2??)
        echo "loveriver-entangle: alert sent to Slack"
        ;;
      *)
        echo "loveriver-entangle: could not send the alert (HTTP $code, 000 means no answer)" >&2
        ;;
    esac
  fi
fi
