#!/bin/bash
# deploy/dry-run.sh — replay deploy/DEPOSIT.md against this repository
#
# Copies this checkout to a temporary directory, writes deploy/secrets.env from
# the example, then runs the checks DEPOSIT.md names against the deposit as it
# stands here — no stub files and no invented connector names — plus the four
# deploy commands from step 15.
#
# Covers steps 1, 2, 5, 9, 10 and 15, the gate's /opt/scripts fallback against a
# stand-in directory, and its decision table (deploy/test-gate-cases.sh). Step
# 14's staging guards need a commit and are not replayed; nothing here writes to
# this checkout. The pre-deploy gate is run as its own target and its code is
# only reported, never asserted: it is the machine's own state, and its NOT RUN
# readings are pinned by the decision table instead. install and upgrade run
# against stub mysql and curl commands below, and end at the recon HARNESS
# ERROR (2) because this machine has no /etc/recon/config; recon is checked
# against its own code too, and verify against the worst of that and the
# remaining NOT RUN check (apply-consumer).
#
# Exit: 0 every check passed,
#       1 a check failed, 2 the harness could not run, 64 usage.
#       NODE=<name> runs the four commands for another node; KEEP=1 keeps the
#       temporary tree and prints its path.

set -u

usage() {
  sed -n '2,/^$/{/^$/d;s/^# \{0,1\}//;p}' "$0"
  exit 64
}

case ${1:-} in
  -h | --help) usage ;;
  '') ;;
  *) printf 'usage: %s [-h]\n' "$0" >&2; exit 64 ;;
esac

ROOT=$(cd "$(dirname "$0")/.." && pwd) || exit 2
NODE=${NODE:-linux}

# Required secret names, matching REQUIRED_KEYS in bootstrap-deploy.sh. Clear
# them from the caller's environment so this dry run does not depend on the
# project's own saved secrets; the environment probes below set them explicitly.
ENV_SECRET_KEYS=(
  MYSQL_HOST MYSQL_PORT MYSQL_USER MYSQL_PASSWORD
  KAFKA_CONNECT_HOST KAFKA_CONNECT_PORT KAFKA_CONNECT_USER KAFKA_CONNECT_PASSWORD
  CONNECT_SOURCE_DB_HOST CONNECT_SOURCE_DB_PORT
  CONNECT_SOURCE_DB_USER CONNECT_SOURCE_DB_PASSWORD
  CONNECT_SINK_DB_HOST CONNECT_SINK_DB_PORT
  CONNECT_SINK_DB_USER CONNECT_SINK_DB_PASSWORD
  X10_HOST X10_PORT X10_USER X10_PASSWORD
)
clear_secret_env() {
  local var key
  while IFS= read -r var; do
    for key in "${ENV_SECRET_KEYS[@]}"; do
      case $var in
        "$key"|"$key"__*) unset "$var" || true; break ;;
      esac
    done
  done < <(compgen -e)
}
clear_secret_env

for tool in git tar; do
  command -v "$tool" >/dev/null 2>&1 || {
    printf 'HARNESS ERROR: %s is not installed\n' "$tool" >&2
    exit 2
  }
done

WORK=$(mktemp -d "${TMPDIR:-/tmp}/deposit-dry-run.XXXXXX") || {
  printf 'HARNESS ERROR: cannot create a temporary directory\n' >&2
  exit 2
}
cleanup() { [ "${KEEP:-0}" = 1 ] || rm -rf "$WORK" ${FB_TREE:+"$FB_TREE"}; }
trap cleanup EXIT

fails=0
pass() { printf 'PASS  %s\n' "$1"; }
fail() { printf 'FAIL  %s\n' "$1"; fails=$((fails + 1)); }
check() { # label expected actual
  if [ "$2" = "$3" ]; then
    pass "$1 -> $3"
  else
    fail "$1 -> got '$3', want '$2'"
  fi
}

tar --exclude=./.git --exclude=./node_modules --exclude=./deploy/secrets.env \
  -cf - -C "$ROOT" . | tar -xf - -C "$WORK" || {
  printf 'HARNESS ERROR: cannot copy %s to %s\n' "$ROOT" "$WORK" >&2
  exit 2
}

cd "$WORK" || exit 2
git init -q
git add -A

# ----------------------------------------------------------- deploy stubs
# The install and upgrade steps talk to MariaDB and Kafka Connect. Put small
# stubs in front of PATH so the dry run stays off the network and off any real
# database, while still exercising the real script and its real checks.
STUB_BIN=$WORK/stub-bin
STUB_LOG=$WORK/stub.log
STUB_STATE=$WORK/stub-state
mkdir -p "$STUB_BIN" "$STUB_STATE"
cat > "$STUB_BIN/mysql" <<'SH'
#!/usr/bin/env bash
printf 'mysql %s\n' "$*" >> "${STUB_LOG:?}"
db= sql= has_e=0
while [ $# -gt 0 ]; do
  case "$1" in
    -D) shift; db=${1:-} ;;
    -e) shift; sql=${1:-}; has_e=1 ;;
  esac
  shift
done
case "$sql" in
  *information_schema.TABLES*) printf '2\n' ;;
esac
case "$sql" in
  *'CREATE DATABASE IF NOT EXISTS'*) : > "$STUB_STATE/database-exists" ;;
  *'GRANT SELECT, INSERT, UPDATE, LOCK TABLES ON'*) : > "$STUB_STATE/grant-dml" ;;
  *'GRANT RELOAD, REPLICATION SLAVE, REPLICATION CLIENT ON'*) : > "$STUB_STATE/grant-replication" ;;
  *'FLUSH PRIVILEGES'*) : > "$STUB_STATE/flushed" ;;
esac
# Emulate a fresh server: a selected database must exist, and its grants must
# be in place before the schema files are applied.
if [ -n "$db" ]; then
  if [ ! -f "$STUB_STATE/database-exists" ]; then
    printf 'ERROR 1049 (42000): Unknown database %s\n' "$db" >&2
    exit 1
  fi
  if [ ! -f "$STUB_STATE/grant-dml" ] || [ ! -f "$STUB_STATE/grant-replication" ] || [ ! -f "$STUB_STATE/flushed" ]; then
    printf 'ERROR 1044 (42000): grants are not in place for %s\n' "$db" >&2
    exit 1
  fi
fi
if [ "$has_e" = 0 ] && [ ! -t 0 ]; then cat >/dev/null; fi
exit 0
SH
cat > "$STUB_BIN/curl" <<'SH'
#!/usr/bin/env bash
args=("$@"); i=0; method=GET; out=/dev/null; body=; url=; config=; has_user=0
while [ $i -lt ${#args[@]} ]; do
  case "${args[$i]}" in
    --request|-X) i=$((i+1)); method=${args[$i]} ;;
    --output|-o) i=$((i+1)); out=${args[$i]} ;;
    --data-binary) i=$((i+1)); body=${args[$i]#@} ;;
    --config|-K) i=$((i+1)); config=${args[$i]} ;;
    --user|-u) has_user=1; i=$((i+1)) ;;
    --header|--connect-timeout|--max-time|--write-out) i=$((i+1)) ;;
    -*) ;;
    *) url=${args[$i]} ;;
  esac
  i=$((i+1))
done
config_ok=none
if [ -n "$config" ] && [ -f "$config" ]; then
  mode=$(stat -c '%a' "$config" 2>/dev/null || printf 'unknown')
  if [ "$mode" = 600 ] && grep -q '^user = "' "$config"; then
    config_ok=yes
  else
    config_ok=bad
  fi
  printf '%s\n' "$config" >> "$STUB_STATE/curl-configs"
fi
printf '%s %s has_user=%s config=%s\n' "$method" "$url" "$has_user" "$config_ok" >> "${STUB_LOG:?}"
payload=; path=
if [[ "$url" =~ https?://[^/]+(/.*)$ ]]; then path=${BASH_REMATCH[1]}; fi
name=
case "$path" in
  /connectors)
    if [ "$method" = GET ]; then code=200; payload='[]'
    else
      code=201; payload='{"name":"created"}'
      if [ -n "$body" ] && [ -f "$body" ]; then
        name=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1])).get("name",""))' "$body" 2>/dev/null || true)
        [ -n "$name" ] && touch "$STUB_STATE/$name"
      fi
    fi ;;
  /connectors/*/status)
    name=${path#/connectors/}; name=${name%/status}
    if [ -f "$STUB_STATE/$name" ]; then
      code=200; payload='{"connector":{"state":"RUNNING"},"tasks":[{"state":"RUNNING"}]}'
    else
      code=404; payload='{"error_code":404}'
    fi ;;
  /connectors/*/config)
    name=${path#/connectors/}; name=${name%/config}
    touch "$STUB_STATE/$name"; code=200; payload='{}' ;;
  /connectors/*/restart*)
    code=204; payload= ;;
  /connectors/*)
    name=${path#/connectors/}
    if [ "$method" = GET ]; then
      if [ -f "$STUB_STATE/$name" ]; then
        code=200; payload='{}'
      else
        code=404; payload='{"error_code":404}'
      fi
    elif [ "$method" = PUT ]; then
      touch "$STUB_STATE/$name"; code=200; payload='{}'
    else
      code=200; payload='{}'
    fi ;;
  *) code=200; payload='{}' ;;
esac
[ -n "$payload" ] && printf '%s' "$payload" > "$out"
printf '%s' "$code"
exit 0
SH
chmod +x "$STUB_BIN/mysql" "$STUB_BIN/curl"
export PATH="$STUB_BIN:$PATH" STUB_LOG STUB_STATE

# ---------------------------------------------------------------- step 1

cp deploy/secrets.env.example deploy/secrets.env
check "step 1: cp deploy/secrets.env.example exits 0" 0 $?
# Names may carry digits (X10_HOST, X10_PORT, X10_USER, X10_PASSWORD), so the
# class is A-Z0-9_ rather than A-Z_: a bare X10_* would otherwise stay empty and
# the preflight would read the deposit as BLOCKED rather than as deployable.
sed -i -E '/^[A-Z0-9_]+=/ s/=.*/=placeholder/' deploy/secrets.env
sed -i 's/^RECON_SCHEDULE_MINS=placeholder/RECON_SCHEDULE_MINS=15/' deploy/secrets.env
# The example's last line carries no trailing newline and sed keeps it that
# way; without this, the first probe below would be appended to it instead
# of starting a line of its own.
[ -n "$(tail -c 1 deploy/secrets.env)" ] && printf '\n' >> deploy/secrets.env

out=$(git check-ignore -v deploy/secrets.env)
check "step 1: git check-ignore exits 0" 0 $?
case $out in
  *.gitignore:*deploy/secrets.env) pass "step 1: ignore rule matches ($out)" ;;
  *) fail "step 1: ignore rule does not name deploy/secrets.env (got '$out')" ;;
esac
check "step 1: git status --porcelain prints nothing" "" \
  "$(git status --porcelain -- deploy/secrets.env)"

# --- step 1: a quoted blank is not a value ----------------------------------
# load_secrets trims surrounding whitespace and one layer of matching quotes,
# and check_secrets rejects whatever is empty after that. Each probe appends its
# line (the last assignment wins), removes it again, and goes through
# deploy/deploy install: the real preflight and loader, not a copy of them.
probe_secret() { # raw value, label, expected exit code
  printf 'MYSQL_PASSWORD=%s\n' "$1" >> deploy/secrets.env
  deploy/deploy install NODE="$NODE" >"$WORK/secrets-probe.log" 2>&1
  check "step 1: $2" "$3" $?
  sed -i '$d' deploy/secrets.env
}
probe_secret "''" 'a quoted empty MYSQL_PASSWORD is BLOCKED (3)' 3
probe_secret '" "' 'a quoted blank MYSQL_PASSWORD is BLOCKED (3)' 3
probe_secret '   ' 'a whitespace-only MYSQL_PASSWORD is BLOCKED (3)' 3
probe_secret '"s3cret"' 'a quoted MYSQL_PASSWORD still passes preflight' 2
probe_secret "'p a s s'" 'a quoted MYSQL_PASSWORD with spaces still passes' 2
probe_secret 'abc"def' 'an interior quote is not a quoting pair' 2

# --- step 1: exported project variables work and override the file ---------
# Same probes with the value in the environment, while deploy/secrets.env still
# holds the valid placeholder. A blank exported value must override the file.
probe_env_secret() { # raw value, label, expected exit code
  MYSQL_PASSWORD=$1 deploy/deploy install NODE="$NODE" >"$WORK/secrets-env-probe.log" 2>&1
  check "step 1: $2" "$3" $?
}
probe_env_secret '' 'an empty MYSQL_PASSWORD in the environment overrides the file (BLOCKED 3)' 3
probe_env_secret '   ' 'a whitespace-only MYSQL_PASSWORD in the environment is BLOCKED (3)' 3
probe_env_secret '"s3cret"' 'a quoted MYSQL_PASSWORD in the environment still passes (2)' 2
probe_env_secret 'abc"def' 'an interior quote in an environment password is kept (2)' 2

# With no deploy/secrets.env at all, all required names from the environment
# must satisfy preflight and run the install through its stubbed steps.
mv deploy/secrets.env "$WORK/secrets.env.saved"
for key in "${ENV_SECRET_KEYS[@]}"; do
  export "$key=placeholder"
done
deploy/deploy install NODE="$NODE" >"$WORK/secrets-env-only.log" 2>&1
check "step 1: environment-only secrets pass preflight without deploy/secrets.env" 2 $?
clear_secret_env
mv "$WORK/secrets.env.saved" deploy/secrets.env

# ---------------------------------------------------------------- step 2

# The SQL page may carry commands but not a usable credential. The one literal
# DEPOSIT.md allows is the named placeholder recorded under "Gaps in the
# deposit as it stands"; any other IDENTIFIED BY value is a password sitting in
# a tracked file, and fails here rather than on a node.
sql_page=
for candidate in docs/DATABASE-OPTIONS.md deploy/DATABASE-OPTIONS.md; do
  if [ -f "$candidate" ]; then
    sql_page=$candidate
    break
  fi
done

if [ -z "$sql_page" ]; then
  fail "step 2: no DATABASE-OPTIONS.md under docs/ or deploy/"
else
  literals=$(grep -hoE "IDENTIFIED BY '[^']*'" "$sql_page" \
    | sed -E "s/^IDENTIFIED BY '(.*)'\$/\1/" | sort -u)
  if [ -z "$literals" ]; then
    pass "step 2: $sql_page has no IDENTIFIED BY literal"
  else
    display=${literals//$'\n'/ }
    unexpected=$(printf '%s\n' "$literals" | grep -vxE 'strong_password|PASSWORD' || true)
    if [ -z "$unexpected" ]; then
      pass "step 2: $sql_page keeps the named placeholder ($display)"
    else
      fail "step 2: $sql_page carries a password literal: ${unexpected//$'\n'/ }"
    fi
  fi

  # The step also requires the command set, not just the credential. The checks
  # are scoped to the section each command belongs to, so moving a command out
  # of its section does not count. MariaDB has no materialized views, so the
  # corrected "DB Ingest / Refresh" section re-reads cached_balance with SELECT;
  # the refresh check accepts that or a REFRESH statement.
  section_of() { # heading
    awk -v heading="## $1" '
      $0 == heading { inside = 1; next }
      inside && /^## / { exit }
      inside { print }
    ' "$sql_page"
  }

  required_step_2=(
    "create (CREATE DATABASE)|DB Create / User / Grant|^CREATE DATABASE[[:space:]]"
    "user (CREATE USER)|DB Create / User / Grant|^CREATE USER[[:space:]]"
    "grant (GRANT)|DB Create / User / Grant|^GRANT[[:space:]]"
    "ingest (a statement in DB Ingest / Refresh)|DB Ingest / Refresh|^[A-Z]+[[:space:]]"
    "refresh (SELECT/REFRESH in DB Ingest / Refresh)|DB Ingest / Refresh|^(SELECT|REFRESH)[[:space:]]"
    "verify (SELECT in DB Verify)|DB Verify|^SELECT[[:space:]]"
  )
  missing_step_2=()
  for entry in "${required_step_2[@]}"; do
    name=${entry%%|*}
    rest=${entry#*|}
    heading=${rest%%|*}
    pattern=${rest#*|}
    section=$(section_of "$heading")
    printf '%s\n' "$section" | grep -qE "$pattern" || missing_step_2+=("$name")
  done
  if [ ${#missing_step_2[@]} -eq 0 ]; then
    pass "step 2: $sql_page carries the create/user/grant/ingest/refresh/verify commands"
  else
    fail "step 2: $sql_page is missing the command(s): $(printf '%s, ' "${missing_step_2[@]}" | sed 's/, $//')"
  fi
fi

# ---------------------------------------------------------------- step 5

count=$(ls deploy/connectors/*.json 2>/dev/null | wc -l)
check "step 5: connector count is a whole number of triples" 0 "$((count % 3))"
if [ "$count" -ge 3 ]; then
  pass "step 5: connector count is $count (3 per node set)"
else
  fail "step 5: connector count is $count, want at least 3"
fi

# Debezium 2.5 source keys: removed keys such as plugin.name and
# database.history.* must not come back. Kafka Connect owns connector.class,
# tasks.max, transforms/predicates and their prefixed settings.
if python3 - <<'PY'
try:
    import glob, json, sys
    allowed = {
        "connector.class", "tasks.max",
        "database.hostname", "database.port", "database.user", "database.password",
        "decimal.handling.mode",
        "database.server.id", "database.include.list", "table.include.list",
        "topic.prefix", "tombstones.on.delete",
        "schema.history.internal.kafka.bootstrap.servers",
        "schema.history.internal.kafka.topic",
        "transforms", "predicates",
    }
    paths = sorted(glob.glob("deploy/connectors/source-mariadb-*.json"))
    bad = []
    if not paths:
        bad.append("no source-mariadb-*.json files")
    for path in paths:
        config = json.load(open(path, encoding="utf-8")).get("config", {})
        for key in sorted(config):
            if key in allowed or key.startswith(("transforms.", "predicates.")):
                continue
            bad.append(f"{path}: {key}")
    if bad:
        print("; ".join(bad))
        sys.exit(1)
except Exception as exc:
    print(f"connector config check: {exc}")
    sys.exit(1)
PY
then
  pass "step 5: source connector configs use only Debezium 2.5 / Connect keys"
else
  fail "step 5: source connector config has unsupported keys (see above)"
fi

# A credential-shaped value in a connector is a defect; the named placeholders
# are not. The operator substitutes them from deploy/secrets.env at registration.
bad_passwords=$(grep -hoE '"(database|connection)\.password": "[^"]*"' deploy/connectors/*.json \
  | grep -vE '"(PLACEHOLDER|PASSWORD)"' || true)
if [ -z "$bad_passwords" ]; then
  pass "step 5: connector password fields hold placeholders, not values"
else
  fail "step 5: connector password field carries a value: $bad_passwords"
fi

# ---------------------------------------------------------------- step 9

test -x scripts/recon-wrapper.sh
check "step 9: test -x scripts/recon-wrapper.sh" 0 $?

RECON_CONFIG="$WORK/no-such-config" RECON_LOG="$WORK/recon.log" \
  scripts/recon-wrapper.sh >/dev/null 2>&1
check "step 9: wrapper fails closed (2) without its config" 2 $?

if grep -qE '\|[[:space:]]*(tee|cat)' scripts/recon-wrapper.sh; then
  fail "step 9: wrapper pipes the check through tee/cat"
else
  pass "step 9: wrapper passes the check's code, not a logger's"
fi

# ---------------------------------------------------------------- step 10

wrapper_log=$(sed -n 's/.*RECON_LOG:-\([^}]*\)}.*/\1/p' scripts/recon-wrapper.sh | head -n 1)
rotate_log=$(grep -oE '^/[^ ]*\.log' deploy/logrotate.d/recon-wrapper | head -n 1)
check "step 10: logrotate path matches the wrapper's log path" "$wrapper_log" "$rotate_log"

if grep -qE '^[0-9*].*root [^ ]*recon-wrapper\.sh' deploy/cron.d/recon-wrapper; then
  pass "step 10: cron entry calls the wrapper as root"
else
  fail "step 10: cron entry does not run the wrapper as root"
fi
if grep -qE 'create 0640 root adm' deploy/logrotate.d/recon-wrapper; then
  pass "step 10: rotated log is recreated as root, the cron user"
else
  fail "step 10: logrotate does not recreate the log as the cron user"
fi

# ---------------------------------------------------------------- step 15

# The gate is the machine's verdict, so only its code is reported here and not
# asserted: whether a check can run depends on this host. The NOT RUN readings
# are pinned deterministically by deploy/test-gate-cases.sh, below.
deploy/deploy gate >"$WORK/gate.log" 2>&1
gate_rc=$?
pass "step 15: gate reports $gate_rc (the machine's code; see the decision table)"

# --- the gate's fallback for a machine without scripts/gate.py --------------
# That branch runs the two commands the gate is made of -- selftest, coins --
# from /opt/scripts, in order, worst severity wins, a missing command reported as
# HARNESS ERROR (2) rather than skipped, the way scripts/gate.py reports a
# missing script. A copy of deploy/ has no scripts/ beside it, and OPT_SCRIPTS
# points the branch at a stand-in instead of writing to /opt.
FB_TREE=$(mktemp -d "${TMPDIR:-/tmp}/gate-fallback.XXXXXX") || {
  printf 'HARNESS ERROR: cannot create a temporary fallback directory\n' >&2
  exit 2
}
cp -a "$WORK/deploy" "$FB_TREE/deploy" || exit 2
mkdir -p "$FB_TREE/bin"
ORDER=$FB_TREE/order
fb_script() { # name, exit code
  {
    printf '#!/usr/bin/env bash\n'
    printf 'printf "%%s\\n" %q >> "${ORDER:?}"\n' "$1"
    printf 'exit %s\n' "$2"
  } >"$FB_TREE/bin/$1"
  chmod +x "$FB_TREE/bin/$1"
}
fb_gate() { # log
  OPT_SCRIPTS=$FB_TREE/bin ORDER=$ORDER "$FB_TREE/deploy/deploy" gate >"$1" 2>&1
}

fb_script selftest.sh 3
fb_script coins-check.sh 1
:>"$ORDER"
fb_gate "$FB_TREE/both.log"
check "fallback: worst of 3/1 is FAIL (1 > 3 in rc_rank)" 1 $?
check "fallback: commands run in the order selftest, coins" \
  "selftest.sh coins-check.sh " "$(tr '\n' ' ' <"$ORDER")"

rm -f "$FB_TREE/bin/coins-check.sh"
:>"$ORDER"
fb_gate "$FB_TREE/skip.log"
check "fallback: the missing command is the worst code (2 > 3 in rc_rank)" 2 $?
check "fallback: the remaining command still runs" \
  "selftest.sh " "$(tr '\n' ' ' <"$ORDER")"
if grep -q 'coins-check.sh: HARNESS ERROR' "$FB_TREE/skip.log"; then
  pass "fallback: the missing command is named as a harness error"
else
  fail "fallback: the missing command is not named as a harness error"
fi

fb_script selftest.sh 0
fb_script coins-check.sh 0
:>"$ORDER"
fb_gate "$FB_TREE/pass.log"
check "fallback: both passing is PASS" 0 $?

mkdir -p "$FB_TREE/empty"
OPT_SCRIPTS=$FB_TREE/empty ORDER=$ORDER "$FB_TREE/deploy/deploy" gate >"$FB_TREE/none.log" 2>&1
check "fallback: no gate.py and no commands is NOT RUN" 4 $?

# The gate's decision table (skipped check, the four coins readings) has its own
# test; run it here so it is exercised with everything else.
./deploy/test-gate-cases.sh >"$WORK/gate-cases.log" 2>&1
check "gate decision table (deploy/test-gate-cases.sh)" 0 $?

# install and upgrade run against the stubs and end at recon's 2 (no
# /etc/recon/config on this machine); both must succeed through their steps.
for target in install upgrade; do
  deploy/deploy "$target" NODE="$NODE" >"$WORK/$target.log" 2>&1
  check "step 15: $target" 2 $?
done

# The first run above is against an emulated fresh server. It must create the
# database and both grant sets before the schema files select the database.
for needle in \
  'CREATE DATABASE IF NOT EXISTS' \
  'GRANT SELECT, INSERT, UPDATE, LOCK TABLES ON' \
  'GRANT RELOAD, REPLICATION SLAVE, REPLICATION CLIENT ON' \
  'FLUSH PRIVILEGES'; do
  if grep -qF "mysql " "$STUB_LOG" && grep -qF "$needle" "$STUB_LOG"; then
    pass "step 15: database setup ran $needle"
  else
    fail "step 15: database setup did not run $needle"
  fi
done

# curl must not get the worker password on its command line. Each call uses a
# mode-0600 config file, and that file is removed before the call returns.
if grep -E '^(GET|POST|PUT|DELETE) ' "$STUB_LOG" | grep -q 'has_user=1'; then
  fail "step 15: curl used --user on the command line"
else
  pass "step 15: curl does not use --user on the command line"
fi
if grep -E '^(GET|POST|PUT|DELETE) ' "$STUB_LOG" | grep -qv 'config=yes'; then
  fail "step 15: curl did not use a private config file for every call"
else
  pass "step 15: curl used a mode-0600 config file for every call"
fi
leftover=0
if [ -s "$STUB_STATE/curl-configs" ]; then
  while IFS= read -r cfg; do
    [ ! -e "$cfg" ] || leftover=1
  done < "$STUB_STATE/curl-configs"
fi
if [ -s "$STUB_STATE/curl-configs" ] && [ "$leftover" -eq 0 ]; then
  pass "step 15: curl config files were deleted after each call"
else
  fail "step 15: a curl config file was left behind"
fi
# recon: 3 when the checker is not in the tree, otherwise its own code.
if [ -f scripts/recon_check.py ]; then
  python3 scripts/recon_check.py >"$WORK/recon-check.log" 2>&1
  recon_rc=$?
  case $recon_rc in
    0|1|2|3|4) ;;
    *) recon_rc=2 ;;
  esac
else
  recon_rc=3
fi
# verify folds recon's code in; every other check is NOT RUN (4).
case $recon_rc in
  0|4) expected_verify=4 ;;
  *) expected_verify=$recon_rc ;;
esac

deploy/deploy recon NODE="$NODE" >"$WORK/recon.log" 2>&1
check "step 15: recon" "$recon_rc" $?
deploy/deploy verify NODE="$NODE" >"$WORK/verify.log" 2>&1
check "step 15: verify (recon $recon_rc)" "$expected_verify" $?

# ---------------------------------------------------------------- result

if [ "$fails" -eq 0 ]; then
  printf '\nall checks passed: gate %s, install/upgrade 2/2, verify %s, recon %s\n' \
    "$gate_rc" "$expected_verify" "$recon_rc"
else
  printf '\n%d check(s) failed\n' "$fails" >&2
  KEEP=1
fi
[ "${KEEP:-0}" = 1 ] && printf 'scratch tree kept at %s\n' "$WORK"
[ "$fails" -eq 0 ] && exit 0
exit 1
