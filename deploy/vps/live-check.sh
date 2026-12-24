#!/bin/sh
# Ask production whether it still runs main, without waiting for a push.
#
#     /opt/loveriver-entangle/live-check.sh
#
# Two callers use this file: loveriver-entangle-live-check.timer, which runs it every
# 30 minutes, and an operator who wants an answer now.
#
# It does two things, in this order:
#
#   1. Runs build/check_live.py from a checkout of main. That compares the host with
#      the repository, not with itself: /api/version must name the worker this
#      checkout stamps, and the cold read must come back from storage. On this host
#      it also checks free disk space, the size of prices.sqlite and its WAL, and
#      the age of the newest backup, so a full disk is caught before the price
#      writes stop. Exit 0, 3 and 4 pass - 3 means the host is behind main, 4 means
#      it is the documented production exception, and both are warnings and not
#      failures. Exit 1 records a failure with report-failure.sh, so the next look
#      at the box finds it.
#   2. If LIVE_CHECK_DISPATCH_TOKEN is set, asks GitHub to run the live-check
#      workflow too. GitHub's own schedule fires only a small fraction of its ticks
#      (37 runs in 16 days for a 30-minute cron), so this is what keeps the run and
#      its summary in Actions.
#
# Only step 1 can say the host is broken. A missing tool, a checkout that will not
# fetch, a failed heartbeat report, or a token GitHub refuses means the check or
# its report did not go out; it goes to live-check.log and LIVE-CHECK-PROBLEM and
# exits 2, and leaves the deploy marker (FAILED) alone. So FAILED still means the
# host failed, and nothing else.
#
# A check failure also leaves the box: when LIVE_CHECK_SLACK_WEBHOOK is set, this
# script posts one Slack message when the failure starts and one when the check
# passes again. A failure that is still current sends nothing, so a broken host
# does not fill the channel every 30 minutes.
#
# A host that is behind main is not broken, so the check calls it a warning. A
# deploy that never ran is still someone's job, though, so a host that stays behind
# main for LIVE_CHECK_BEHIND_HOURS (three by default) sends the same Slack alert,
# once for each spell of being behind, and a message when it runs main again. The
# documented production exception never alerts: it is deliberate.
#
# The dead-man switch. Slack cannot report its own silence: a dead timer, a stopped
# VPS, a broken script or a revoked webhook all look the same from inside Slack - no
# message. So when LIVE_CHECK_HEARTBEAT_URL is set, every finished check reports to
# an outside service that expects one report per run, and a new failure reports to
# <url>/fail. When the reports stop, that service alerts you, because a watcher that
# lives on the box cannot notice the box is gone. A check that could not run sends
# no report on purpose: that is silence, and silence is the truth. A report that
# cannot be sent on a passing run is recorded as a problem (exit 2), so a wrong
# token cannot look green; the host itself is not marked failed.
#
#     /opt/loveriver-entangle/live-check.sh --ping   # send one report, prove it works
#
# Settings that are present must be readable. An empty BACKUP_COPY_DIR,
# LIVE_CHECK_HEARTBEAT_URL or LIVE_CHECK_TIMER_UNIT, or a misspelled setting name,
# fails the run and names the key instead of quietly turning its check off. A
# setting that is simply absent is skipped by name in the output.
#
# The checkout lives beside the releases, never inside one, so a deploy does not
# touch it and a rollback does not remove it. It is shallow: the check walks the
# commits that touched the worker source, which is a short list.
#
# Needs git, python3, node, curl and timeout on the host. Nothing here writes
# outside the checkout and the data directory.
#
# Every call that touches the network has a deadline. The timer starts the next run
# only after this one exits, so one call that hangs on a broken network would stop
# every run after it and the box would go quiet - the failure the heartbeat is for.
# The git calls get LIVE_CHECK_GIT_TIMEOUT (120 s) and the dispatch gets 30 s, and
# the unit itself carries a TimeoutStartSec as the last line of defence.
set -u

src=${LIVE_CHECK_SRC:-/opt/loveriver-entangle/check-src}
repo=${LIVE_CHECK_REPO:-https://github.com/emeraldjewels4-rgb/fiatlord.git}
branch=${LIVE_CHECK_BRANCH:-main}
here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
python=${PYTHON:-python3}
data_dir=${LOVERIVER_ENTANGLE_DATA_DIR:-${DATA_DIR:-/var/lib/loveriver-entangle}}
fail_marker="$data_dir/FAILED"
problem_log="$data_dir/live-check.log"
problem_marker="$data_dir/LIVE-CHECK-PROBLEM"
webhook=${LIVE_CHECK_SLACK_WEBHOOK:-}
heartbeat=${LIVE_CHECK_HEARTBEAT_URL:-}
behind_hours=${LIVE_CHECK_BEHIND_HOURS:-3}
git_timeout=${LIVE_CHECK_GIT_TIMEOUT:-120}
# The timer that starts this run. The check reads its state, so a schedule that was
# disabled or removed is not a green pass by the one run that still happened.
# Set LIVE_CHECK_TIMER_UNIT empty to skip that check.
timer_unit=${LIVE_CHECK_TIMER_UNIT-loveriver-entangle-live-check.timer}
behind_state="$data_dir/LIVE-CHECK-BEHIND"
behind_alerted="$data_dir/LIVE-CHECK-BEHIND-ALERTED"
alert_failed_marker="$data_dir/LIVE-CHECK-ALERT-FAILED"
host=$(uname -n 2>/dev/null) || host=the host
heartbeat_error=""

# Tell the outside service that a run finished. "pass" is the base URL; "fail"
# adds /fail, which is the convention the usual ping services use. A failed pass
# report is a problem, not a failure of the host: the caller records it and exits
# 2, so a wrong token cannot look green. A failed /fail report on a host that has
# already failed changes nothing.
ping_service() {
  [ -n "$heartbeat" ] || return 0
  if ! command -v curl >/dev/null 2>&1; then
    heartbeat_error="curl is not installed"
    printf 'live-check: curl is not installed, so no heartbeat was sent\n' >&2
    return 1
  fi
  target=$heartbeat
  if [ "$1" = fail ]; then
    target="$heartbeat/fail"
  fi
  code=$(curl -sS -o /dev/null -m 15 -w '%{http_code}' "$target" 2>/dev/null) || code=000
  case $code in
    2??)
      heartbeat_error=""
      printf 'live-check: heartbeat sent (%s)\n' "$1"
      return 0
      ;;
    *)
      heartbeat_error="HTTP $code"
      printf 'live-check: could not send the heartbeat (HTTP %s, 000 means no answer)\n' "$code" >&2
      return 1
      ;;
  esac
}

# Off-box alert. A message into Slack through an incoming webhook, so a failure is
# seen away from the box. The URL is read from the shared env file, never from this
# script. A failed alert never changes the result of the check.
notify() {
  [ -n "$webhook" ] || return 0
  if ! command -v curl >/dev/null 2>&1; then
    printf 'live-check: curl is not installed, so no alert was sent\n' >&2
    return 1
  fi
  text=$(printf '%s' "$1" | sed 's/\\/\\\\/g; s/"/\\"/g')
  code=$(curl -sS -o /dev/null -m 15 -w '%{http_code}' -X POST \
    -H 'Content-Type: application/json' -d "{\"text\":\"$text\"}" "$webhook" 2>/dev/null) \
    || code=000
  case $code in
    2??)
      printf 'live-check: alert sent to Slack\n'
      return 0
      ;;
    *)
      printf 'live-check: could not send the alert (HTTP %s, 000 means no answer)\n' "$code" >&2
      return 1
      ;;
  esac
}

# The host failed the check. report-failure.sh writes FAILED and failures.log, the
# same trace a failed deploy leaves. A marker that already carries a live-check
# failure means this one started earlier and was already reported, so the alert is
# not sent again.
fail() {
  already=0
  if [ -f "$fail_marker" ] && grep -q ' live check: ' "$fail_marker" 2>/dev/null; then
    already=1
  fi
  printf 'live-check: %s\n' "$1" >&2
  "$here/report-failure.sh" "live check: $1" || true
  if [ "$already" -eq 1 ] && [ ! -f "$alert_failed_marker" ]; then
    printf 'live-check: this failure was already on the box, so no new alert was sent\n'
  else
    if [ "$already" -eq 1 ]; then
      printf 'live-check: the earlier alert did not reach Slack, so this run tries again\n'
    fi
    ping_service fail || true
    if notify "loveriver-entangle live check failed on $host: $1 (see $fail_marker)"; then
      rm -f "$alert_failed_marker" 2>/dev/null || true
    else
      printf '%s an alert from %s did not reach Slack\n' \
        "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$host" >"$alert_failed_marker" 2>/dev/null || true
    fi
  fi
  exit 1
}

# The check or the dispatch did not run. This is not a host failure, so it must
# not touch FAILED: record it in its own log and marker and stop with 2.
problem() {
  stamp=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  printf 'live-check: %s\n' "$1" >&2
  mkdir -p "$data_dir" 2>/dev/null || true
  printf '%s %s\n' "$stamp" "$1" >>"$problem_log" 2>/dev/null || true
  printf '%s %s\n' "$stamp" "$1" >"$problem_marker" 2>/dev/null || true
  exit 2
}

# A passing run must not leave an earlier live-check failure on the box. A deploy
# failure marker is left alone: this script did not write it.
clear_failure() {
  [ -f "$fail_marker" ] || return 0
  if grep -q ' live check: ' "$fail_marker" 2>/dev/null; then
    rm -f "$fail_marker"
    printf 'live-check: cleared the earlier live-check failure marker\n'
    notified=1
  else
    notified=0
  fi
  if [ "$notified" -eq 1 ]; then
    notify "loveriver-entangle live check passes again on $host" || true
  fi
}

# The host is behind main. Remember when that started, and alert once it has lasted
# LONG enough to be a deploy that never ran. This only sees exit 3: the documented
# exception exits 4 and never reaches here.
note_behind() {
  now=$(date -u +%s 2>/dev/null) || return 0
  first=''
  [ -f "$behind_state" ] && first=$(cut -d' ' -f1 "$behind_state" 2>/dev/null)
  case $first in
    ''|*[!0-9]*)
      printf '%s %s\n' "$now" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" >"$behind_state" 2>/dev/null || true
      printf 'live-check: the host is behind main; the alert comes after %s hour(s)\n' "$behind_hours"
      return 0
      ;;
  esac
  age=$((now - first))
  if [ "$age" -lt $((behind_hours * 3600)) ]; then
    printf 'live-check: the host has been behind main for %d minute(s); the alert comes after %s hour(s)\n' \
      "$((age / 60))" "$behind_hours"
    return 0
  fi
  if [ -f "$behind_alerted" ]; then
    printf 'live-check: the host is still behind main and was already reported\n'
    return 0
  fi
  deployed=$(grep -m1 'warning    ' "$1" 2>/dev/null | sed 's/^warning    //')
  [ -n "$deployed" ] || deployed="an older worker commit"
  : >"$behind_alerted" 2>/dev/null || true
  notify "loveriver-entangle host $host has run no main deploy for $behind_hours hour(s): it still runs $deployed. Deploy this checkout to clear it" || true
}

# A host that runs main again is no longer behind, so the state goes away. If the
# alert went out, say that the host caught up.
clear_behind() {
  [ -f "$behind_state" ] || [ -f "$behind_alerted" ] || return 0
  if [ -f "$behind_alerted" ]; then
    notify "loveriver-entangle host $host now runs main again, so it is no longer behind" || true
  fi
  rm -f "$behind_state" "$behind_alerted"
  printf 'live-check: cleared the behind-main state\n'
}

# The problem marker names a current problem only, so a clean run removes it. The
# log keeps the history.
clear_problem() {
  if [ -f "$problem_marker" ]; then
    rm -f "$problem_marker"
    printf 'live-check: cleared the earlier live-check problem marker\n'
  fi
}

# A setting this host is given must be read, not quietly ignored. An empty value
# used to turn its check off, and a misspelled name was never read at all, while
# the run still went green. Both stop the run here as a host failure, before the
# check starts. A setting that is simply absent is not an error: its skip is named
# (LIVE_CHECK_HEARTBEAT_URL below, BACKUP_COPY_DIR in check_live.py), and an
# absent LIVE_CHECK_TIMER_UNIT uses the default timer unit.
audit_settings() {
  bad=
  # Names in this run's environment, from systemd's env file or a sourced file.
  # A name shaped like one of ours that no code reads is a misspelling.
  while IFS='=' read -r name value; do
    case $name in
      LIVE_CHECK_DISPATCH_TOKEN|LIVE_CHECK_SLACK_WEBHOOK|LIVE_CHECK_ALERT_DEDUPE_SECONDS|\
      LIVE_CHECK_BEHIND_HOURS|LIVE_CHECK_HEARTBEAT_URL|LIVE_CHECK_MIN_FREE_MB|\
      LIVE_CHECK_MAX_DB_MB|LIVE_CHECK_MAX_BACKUP_HOURS|LIVE_CHECK_RESTORE_TIMEOUT|\
      LIVE_CHECK_GIT_TIMEOUT|LIVE_CHECK_TIMER_UNIT|LIVE_CHECK_BACKUP_DIR|\
      LIVE_CHECK_SRC|LIVE_CHECK_REPO|LIVE_CHECK_BRANCH|BACKUP_COPY_DIR) ;;
      LIVE_CHECK*|BACKUP_*|*HEARTBEAT*|*TIMER_UNIT*)
        bad="${bad}$name is not a setting this check reads (misspelled?); "
        ;;
    esac
  done <<EOF
$(env)
EOF
  if [ "${LIVE_CHECK_HEARTBEAT_URL+x}" = x ] && [ -z "$heartbeat" ]; then
    bad="${bad}LIVE_CHECK_HEARTBEAT_URL is empty; remove the line to turn the heartbeat off; "
  fi
  if [ "${LIVE_CHECK_TIMER_UNIT+x}" = x ] && [ -z "$timer_unit" ]; then
    bad="${bad}LIVE_CHECK_TIMER_UNIT is empty; remove the line to use the default timer; "
  fi
  if [ "${BACKUP_COPY_DIR+x}" = x ] && [ -z "${BACKUP_COPY_DIR:-}" ]; then
    bad="${bad}BACKUP_COPY_DIR is empty; remove the line to keep backups local; "
  fi
  case $heartbeat in
    ''|http://?*|https://?*) ;;
    *) bad="${bad}LIVE_CHECK_HEARTBEAT_URL is not an http(s) URL; " ;;
  esac
  case "${BACKUP_COPY_DIR:-}" in
    ''|/*) ;;
    *) bad="${bad}BACKUP_COPY_DIR is not an absolute path; " ;;
  esac
  if [ -n "$bad" ]; then
    fail "${bad%; }"
  fi
}

# Prove the dead-man switch without waiting for a failure: send one report and say
# what happened. This is also the way to see whether the timer's own env file holds
# a usable URL.
case ${1:-} in
  --ping)
    if [ -z "$heartbeat" ]; then
      printf 'live-check: LIVE_CHECK_HEARTBEAT_URL is not set, so there is no report to send\n' >&2
      exit 2
    fi
    ping_service pass || exit 2
    exit 0
    ;;
  --help|-h)
    printf 'usage: %s [--ping]\n' "$0"
    printf '  no flag  run the check against the host and report\n'
    printf '  --ping   send one heartbeat to LIVE_CHECK_HEARTBEAT_URL and stop\n'
    exit 0
    ;;
  '') ;;
  *)
    printf 'live-check: unknown argument %s (try --help)\n' "$1" >&2
    exit 2
    ;;
esac

audit_settings
if [ -z "$heartbeat" ]; then
  printf 'live-check: LIVE_CHECK_HEARTBEAT_URL is not set, so no heartbeat is sent\n'
fi

for tool in git timeout "$python" node; do
  command -v "$tool" >/dev/null 2>&1 || problem "$tool is not installed, so the check did not run"
done

# 1. A checkout of main, shallow enough for the worker history walk. `timeout`
#    stops a fetch or clone that hangs, so this run fails and the next one starts
#    on time instead of waiting here for ever.
if [ -d "$src/.git" ]; then
  timeout "$git_timeout" git -C "$src" fetch --quiet --depth 100 origin "$branch"
  code=$?
  if [ "$code" -ne 0 ]; then
    case $code in
      # 124 is timeout's own status when it stops the call, and 137 is a SIGKILL
      # after it. Only those two mean the limit was reached; a DNS failure, a
      # refused key or a missing branch are git's own status and keep their reason.
      124|137) problem "cannot fetch $branch from $repo: it did not answer within $git_timeout s, so the check did not run" ;;
      *) problem "cannot fetch $branch from $repo (git exited $code), so the check did not run" ;;
    esac
  fi
  git -C "$src" reset --quiet --hard FETCH_HEAD \
    || problem "cannot reset $src to origin/$branch, so the check did not run"
else
  mkdir -p "$(dirname "$src")" || problem "cannot create $(dirname "$src")"
  timeout "$git_timeout" git clone --quiet --depth 100 --branch "$branch" "$repo" "$src"
  code=$?
  if [ "$code" -ne 0 ]; then
    case $code in
      124|137) problem "cannot clone $repo: it did not answer within $git_timeout s, so the check did not run" ;;
      *) problem "cannot clone $repo (git exited $code), so the check did not run" ;;
    esac
  fi
fi

# 2. The check itself. 3 is a warning: the host is behind main, or it is the
#    documented production exception, and its storage checks still passed. The
#    output is kept so the two warnings can be told apart afterwards.
check_out=$(mktemp 2>/dev/null) || check_out="/tmp/live-check.$$"
# Every exit path removes it: a failed run used to leave one file per 30 minutes.
trap 'rm -f "$check_out" 2>/dev/null || true' 0
"$python" "$src/build/check_live.py" \
  --data-dir "$data_dir" \
  --backup-dir "${LIVE_CHECK_BACKUP_DIR:-$here/backups}" \
  --mirror-dir "${BACKUP_COPY_DIR:-}" \
  --min-free-mb "${LIVE_CHECK_MIN_FREE_MB:-512}" \
  --max-db-mb "${LIVE_CHECK_MAX_DB_MB:-2048}" \
  --max-backup-hours "${LIVE_CHECK_MAX_BACKUP_HOURS:-48}" \
  --restore-timeout "${LIVE_CHECK_RESTORE_TIMEOUT:-20}" \
  --timer-unit "$timer_unit" >"$check_out" 2>&1
status=$?
cat "$check_out" 2>/dev/null
case $status in
  0)
    clear_failure
    clear_behind
    ;;
  3)
    printf 'live-check: the host is behind main; not a failure\n'
    clear_failure
    note_behind "$check_out"
    ;;
  4)
    printf 'live-check: the host runs the documented production exception, which is deliberate; no alert\n'
    clear_failure
    rm -f "$behind_state" "$behind_alerted" 2>/dev/null || true
    ;;
  *)
    fail "build/check_live.py exited $status"
    ;;
esac

# A check that finished is a check that ran, so the heartbeat goes out here and
# not after the dispatch: a token GitHub refuses must not make the host look
# silent to the outside service. When the report cannot be sent, the run is a
# problem rather than green; it is not a host failure, so FAILED is left alone.
if ! ping_service pass; then
  problem "the heartbeat to LIVE_CHECK_HEARTBEAT_URL did not go out (${heartbeat_error:-no answer}); the host itself passed, but the outside watcher sees silence"
fi

# 3. Ask GitHub to run the workflow as well, when a token is configured. The
#    token needs Actions: write on this repository; it is read from the shared env
#    file, never from this script.
token=${LIVE_CHECK_DISPATCH_TOKEN:-}
if [ -z "$token" ]; then
  printf 'live-check: LIVE_CHECK_DISPATCH_TOKEN is not set, so no workflow dispatch was sent\n'
  clear_problem
  exit 0
fi
command -v curl >/dev/null 2>&1 || problem "curl is not installed, so the dispatch was not sent"
url=https://api.github.com/repos/emeraldjewels4-rgb/fiatlord/actions/workflows/live-check.yaml/dispatches
code=$(curl -sS -m 30 -o /dev/null -w '%{http_code}' -X POST \
  -H "Authorization: Bearer $token" \
  -H "Accept: application/vnd.github+json" \
  -H "X-GitHub-Api-Version: 2022-11-28" \
  -d "{\"ref\":\"$branch\"}" "$url") \
  || problem "cannot reach the GitHub dispatch endpoint, so the dispatch was not sent"
case $code in
  204)
    printf 'live-check: asked GitHub to run live-check on %s\n' "$branch"
    clear_problem
    ;;
  401|403)
    problem "GitHub refused the dispatch token (HTTP $code); check Actions: write on this repository"
    ;;
  *)
    problem "GitHub dispatch answered HTTP $code"
    ;;
esac
