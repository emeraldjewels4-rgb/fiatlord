#!/bin/bash
# deploy/test-gate-cases.sh — the pre-deploy gate's decision table
#
# The gate has to tell apart things the coins check reports under one exit code:
# "there is no timestamp provider here" is a check that cannot run, while
# unreadable attestation data is a check that ran and found something wrong.
# Both come back as 2 from scripts/coins_check.py, so the mapping lives in
# deploy/bootstrap-deploy.sh and is pinned here.
#
# Runs the real wrapper against a scratch copy with `pytest` absent (so the
# selftests step is skipped as NOT RUN), a passing stub for the explorer step so
# each case is about the coins reading, and a stubbed scripts/coins_check.py that
# prints one reading per case. Expected gate codes follow the ladder in
# rc_rank(): 1 > 2 > 3 > 4 > 0, so a skipped check's 4 never hides a check that
# ran. A check script that is absent is not skipped: like scripts/gate.py, the
# shell gate reports it as 2 HARNESS ERROR naming the path, which is what the
# first two cases pin.
#
# Exit: 0 every case matched, 1 a case did not, 2 the harness could not run.

set -u

usage() {
  sed -n '2,16p' "$0" | sed 's/^# \{0,1\}//'
  exit 64
}
case ${1:-} in
  -h | --help) usage ;;
  '') ;;
  *) printf 'usage: %s [-h]\n' "$0" >&2; exit 64 ;;
esac

ROOT=$(cd "$(dirname "$0")/.." && pwd) || exit 2
WORK=$(mktemp -d "${TMPDIR:-/tmp}/gate-cases.XXXXXX") || {
  printf 'HARNESS ERROR: cannot create a temporary directory\n' >&2
  exit 2
}
trap 'rm -rf "$WORK"' EXIT

command -v python3 >/dev/null 2>&1 || {
  printf 'HARNESS ERROR: python3 is not installed\n' >&2
  exit 2
}

cp -a "$ROOT/deploy" "$WORK/deploy" || exit 2
mkdir -p "$WORK/scripts" || exit 2
cp "$ROOT/scripts/gate.py" "$WORK/scripts/gate.py" || exit 2

# A passing explorer stub: the real check is operator-supplied, and leaving it
# absent here would make every case a harness error instead of a coins reading.
write_explorer() {
  printf '#!/usr/bin/env python3\nimport sys\nsys.exit(0)\n' >"$WORK/scripts/explorer_check.py" || exit 2
}

fails=0
pass() { printf 'PASS  %s\n' "$1"; }
fail() { printf 'FAIL  %s\n' "$1"; fails=$((fails + 1)); }

# The gate must report this code, and (when given) name this text in its log.
gate_case() { # name expected [log text]
  local name=$1 expected=$2 text=${3:-} rc log=$WORK/$1.log
  ( cd "$WORK" && ./deploy/deploy gate ) >"$log" 2>&1
  rc=$?
  if [ "$rc" = "$expected" ]; then
    pass "$name: gate $rc"
  else
    fail "$name: gate $rc, want $expected"
  fi
  if [ -n "$text" ]; then
    if grep -qF -- "$text" "$log"; then
      pass "$name: names '$text'"
    else
      fail "$name: does not name '$text'"
    fi
  fi
}

# A check script that cannot be found at all: HARNESS ERROR (2) naming the
# path, so the gate cannot pass without the check.
rm -f "$WORK/scripts/explorer_check.py"
gate_case "explorer and coins missing" 2 'explorer (scripts/explorer_check.py missing)'

write_explorer
rm -f "$WORK/scripts/coins_check.py"
gate_case "coins missing" 2 'coins (scripts/coins_check.py missing)'

write_coins() { # json, exit code
  {
    printf 'import sys\n'
    printf 'print(%s)\n' "'$1'"
    printf 'sys.exit(%s)\n' "$2"
  } >"$WORK/scripts/coins_check.py"
}

# No timestamp source: nothing to read, so NOT RUN — the regression this pins.
write_coins '{"status": "unreadable-timestamp", "exit_code": 2, "source": null}' 2
gate_case "no timestamp provider" 4 'coins (no timestamp provider)'

# Data that could not be read: the check ran and failed, and must stay 2.
write_coins '{"status": "unreadable-timestamp", "exit_code": 2, "error": "merkle_root contains non-hex characters"}' 2
gate_case "malformed attestation" 2

# A stale attestation is a failure, not a harness problem.
write_coins '{"status": "stale", "exit_code": 1, "stale": true}' 1
gate_case "stale attestation" 1

# An unconfigured refresh blocks the node's checks.
write_coins '{"status": "blocked", "exit_code": 3}' 3
gate_case "blocked refresh" 3

# A passing coins check does not lift the gate above the skipped checks: 4
# outranks 0 on this ladder.
write_coins '{"status": "fresh", "exit_code": 0}' 0
gate_case "coins passes while others are skipped" 4

if [ "$fails" -eq 0 ]; then
  printf '\ngate decision table: all cases matched\n'
  exit 0
fi
printf '\n%d case(s) failed\n' "$fails" >&2
exit 1
