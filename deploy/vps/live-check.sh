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
#      checkout stamps, and the cold read must come back from storage. Exit 0 and
#      exit 3 pass - 3 means the host is behind main, or is the documented
#      production exception, which is a warning and not a failure. Exit 1 records a
#      failure with report-failure.sh, so the next look at the box finds it.
#   2. If LIVE_CHECK_DISPATCH_TOKEN is set, asks GitHub to run the live-check
#      workflow too. GitHub's own schedule fires only a small fraction of its ticks
#      (37 runs in 16 days for a 30-minute cron), so this is what keeps the run and
#      its summary in Actions.
#
# Only step 1 can say the host is broken. A missing tool, a checkout that will not
# fetch, or a token GitHub refuses means the check or the dispatch did not run; it
# goes to live-check.log and LIVE-CHECK-PROBLEM and exits 2, and leaves the deploy
# marker (FAILED) alone. So FAILED still means the host failed, and nothing else.
#
# A check failure also leaves the box: when LIVE_CHECK_SLACK_WEBHOOK is set, this
# script posts one Slack message when the failure starts and one when the check
# passes again. A failure that is still current sends nothing, so a broken host
# does not fill the channel every 30 minutes.
#
# The checkout lives beside the releases, never inside one, so a deploy does not
# touch it and a rollback does not remove it. It is shallow: the check walks the
# commits that touched the worker source, which is a short list.
#
# Needs git, python3, node and curl on the host. Nothing here writes outside the
# checkout and the data directory.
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
host=$(uname -n 2>/dev/null) || host=the host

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
      ;;
    *)
      printf 'live-check: could not send the alert (HTTP %s, 000 means no answer)\n' "$code" >&2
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
  if [ "$already" -eq 1 ]; then
    printf 'live-check: this failure was already on the box, so no new alert was sent\n'
  else
    notify "loveriver-entangle live check failed on $host: $1 (see $fail_marker)" || true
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

# The problem marker names a current problem only, so a clean run removes it. The
# log keeps the history.
clear_problem() {
  if [ -f "$problem_marker" ]; then
    rm -f "$problem_marker"
    printf 'live-check: cleared the earlier live-check problem marker\n'
  fi
}

for tool in git "$python" node; do
  command -v "$tool" >/dev/null 2>&1 || problem "$tool is not installed, so the check did not run"
done

# 1. A checkout of main, shallow enough for the worker history walk.
if [ -d "$src/.git" ]; then
  git -C "$src" fetch --quiet --depth 100 origin "$branch" \
    || problem "cannot fetch $branch from $repo, so the check did not run"
  git -C "$src" reset --quiet --hard FETCH_HEAD \
    || problem "cannot reset $src to origin/$branch, so the check did not run"
else
  mkdir -p "$(dirname "$src")" || problem "cannot create $(dirname "$src")"
  git clone --quiet --depth 100 --branch "$branch" "$repo" "$src" \
    || problem "cannot clone $repo, so the check did not run"
fi

# 2. The check itself. 3 is a warning: the host is behind main, or it is the
#    documented production exception, and its storage checks still passed.
"$python" "$src/build/check_live.py"
status=$?
case $status in
  0)
    clear_failure
    ;;
  3)
    printf 'live-check: the host is behind main or is the documented exception; not a failure\n'
    clear_failure
    ;;
  *)
    fail "build/check_live.py exited $status"
    ;;
esac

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
code=$(curl -sS -o /dev/null -w '%{http_code}' -X POST \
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
