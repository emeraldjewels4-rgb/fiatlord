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

fail() {
  printf 'live-check: %s\n' "$1" >&2
  "$here/report-failure.sh" "live check: $1" || true
  exit 1
}

# A passing run must not leave an earlier live-check failure on the box. A deploy
# failure marker is left alone: this script did not write it.
clear_marker() {
  marker="$data_dir/FAILED"
  [ -f "$marker" ] || return 0
  if grep -q 'live check' "$marker" 2>/dev/null; then
    rm -f "$marker"
    printf 'live-check: cleared the earlier live-check failure marker\n'
  fi
}

for tool in git "$python" node; do
  command -v "$tool" >/dev/null 2>&1 || fail "$tool is not installed"
done

# 1. A checkout of main, shallow enough for the worker history walk.
if [ -d "$src/.git" ]; then
  git -C "$src" fetch --quiet --depth 100 origin "$branch" \
    || fail "cannot fetch $branch from $repo"
  git -C "$src" reset --quiet --hard FETCH_HEAD \
    || fail "cannot reset $src to origin/$branch"
else
  mkdir -p "$(dirname "$src")" || fail "cannot create $(dirname "$src")"
  git clone --quiet --depth 100 --branch "$branch" "$repo" "$src" \
    || fail "cannot clone $repo"
fi

# 2. The check itself. 3 is a warning: the host is behind main, or it is the
#    documented production exception, and its storage checks still passed.
"$python" "$src/build/check_live.py"
status=$?
case $status in
  0)
    clear_marker
    ;;
  3)
    printf 'live-check: the host is behind main or is the documented exception; not a failure\n'
    clear_marker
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
  exit 0
fi
command -v curl >/dev/null 2>&1 || fail "curl is not installed, so the dispatch was not sent"
url=https://api.github.com/repos/emeraldjewels4-rgb/fiatlord/actions/workflows/live-check.yaml/dispatches
code=$(curl -sS -o /dev/null -w '%{http_code}' -X POST \
  -H "Authorization: Bearer $token" \
  -H "Accept: application/vnd.github+json" \
  -H "X-GitHub-Api-Version: 2022-11-28" \
  -d "{\"ref\":\"$branch\"}" "$url") \
  || fail "cannot reach the GitHub dispatch endpoint"
case $code in
  204)
    printf 'live-check: asked GitHub to run live-check on %s\n' "$branch"
    ;;
  401|403)
    fail "GitHub refused the dispatch token (HTTP $code); check Actions: write on this repository"
    ;;
  *)
    fail "GitHub dispatch answered HTTP $code"
    ;;
esac
