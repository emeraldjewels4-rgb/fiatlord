#!/usr/bin/env bash
# deploy/bootstrap-deploy.sh
#
# One-shot installer for one node of the fiatgod multi-node sync stack.
#
# Operator entry points (README, "Install, upgrade, update" -- install and
# upgrade are deliberately the same entry point):
#
#   bootstrap-deploy.sh install <node>   fresh node, empty data directory:
#                                        database, Connect worker, connectors,
#                                        then 'make verify'
#   bootstrap-deploy.sh upgrade <node>   existing node, schema-only mode:
#                                        additive migrations only, no table
#                                        drops, connectors re-registered under
#                                        the same names
#
# 'update' is not a mode here: per the README it is 'make upgrade', which
# re-applies config and restarts only the affected connector.
#
#   bootstrap-deploy.sh gate              the pre-deploy gate on its own, no
#                                        node: selftests, coins, highest
#                                        severity wins
#
# 'verify' and 'recon' exist only so that 'make verify' / 'make recon' have one
# implementation to call. They are not separate operator procedures, and 'gate'
# is a property of the machine rather than of a node.
#
# Exit codes (README, "Exit codes"), shared with every other check in the
# bundle: 0 PASS, 1 FAIL, 2 HARNESS ERROR, 3 BLOCKED, 4 NOT RUN, 64 usage.
# Where several checks run, the worst severity wins. The README fixes the
# vocabulary and "worst wins" but not the ordering, so the ladder used here is
# spelled out in rc_rank() below: 1 > 2 > 3 > 4 > 0.
#
# Per-node secrets live in deploy/secrets.env or in exported environment
# variables with the same names. A key is written <KEY>__<NODE> for one node,
# and the bare <KEY> is the fallback a single-node file uses, so one node needs
# no suffixes at all. An exported variable overrides a file entry with the same
# name. The suffix is the node name uppercased with '-' folded to '_', because
# '-' cannot appear in an env-file name. A node-qualified set fails closed
# (BLOCKED, 3) for a node it does not mention, and two node names that fold to
# one suffix are rejected, so a missing entry never falls back to a shared value
# that belongs to another node.
#
# Install and upgrade use the files in this checkout: sql/schema.sql and
# sql/soft-delete.sql for MariaDB, deploy/connect-distributed.properties for
# the Connect worker, and deploy/connectors/*.json for the three connectors.
# The scripts read credentials from the project environment and
# deploy/secrets.env and keep them out of the repository; temporary request files
# are mode 0600 and removed after use.
# The install and upgrade steps create the database and its required grants
# before applying the schema files. The database user account is documented in
# docs/DATABASE-OPTIONS.md and must already exist.

set -uo pipefail

PROG=${0##*/}
DEPLOY_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
# main's gate called the machine-side commands in /opt/scripts. The directory is
# overridable so the fallback can be exercised without writing to /opt; "make
# gate" on a real machine never sets it.
OPT_SCRIPTS=${OPT_SCRIPTS:-/opt/scripts}

ROOT_DIR=$(cd -- "$DEPLOY_DIR/.." && pwd)
SECRETS_FILE=$DEPLOY_DIR/secrets.env

E_PASS=0
E_FAIL=1
E_HARNESS=2
E_BLOCKED=3
E_NOTRUN=4
E_USAGE=64

MODE=${1:-}
NODE=${2:-}

# ---------------------------------------------------------------- exit codes

# Name plus the numeric code, so a summary line is unambiguous even where the
# caller (make) rewrites the shell exit status of its own children.
rc_name() {
  case $1 in
    0) printf '%s\n' 'PASS (0)' ;;
    1) printf '%s\n' 'FAIL (1)' ;;
    2) printf '%s\n' 'HARNESS ERROR (2)' ;;
    3) printf '%s\n' 'BLOCKED (3)' ;;
    4) printf '%s\n' 'NOT RUN (4)' ;;
    64) printf '%s\n' 'usage (64)' ;;
    *) printf '%s\n' 'HARNESS ERROR (2)' ;;
  esac
}

# Severity ladder. Anything outside the vocabulary is treated as a harness
# error rather than silently ranking as a pass.
rc_rank() {
  case $1 in
    0) printf '%s\n' 0 ;;
    4) printf '%s\n' 1 ;;
    3) printf '%s\n' 2 ;;
    2) printf '%s\n' 3 ;;
    1) printf '%s\n' 4 ;;
    *) printf '%s\n' 3 ;;
  esac
}

norm() {
  case $1 in
    0|1|2|3|4) printf '%s\n' "$1" ;;
    *) printf '%s\n' "$E_HARNESS" ;;
  esac
}

worst() {
  local best=0 code
  for code in "$@"; do
    if [ "$(rc_rank "$code")" -gt "$(rc_rank "$best")" ]; then
      best=$code
    fi
  done
  printf '%s\n' "$best"
}

# ------------------------------------------------------------------ messages

note() { printf '%s\n' "$*"; }
blocked() { printf 'BLOCKED: %s\n' "$*" >&2; }

usage() {
  cat >&2 <<EOF
usage: $PROG <install|upgrade|verify|recon> <node>
       $PROG gate

  install   fresh node, empty data directory: provision the database, the
            Connect worker and the connectors, then run 'make verify'
  upgrade   existing node, schema-only mode: additive migrations only, no
            table drops, connectors re-registered under the same names
  verify    run this node's share of the common checks ('make verify')
  recon     read-only drift report ('make recon')
  gate      pre-deploy gate on its own: selftests, coins, worst severity
            wins; install and upgrade run it before anything else.
            No node: the gate checks the machine, not a node

  <node>    node name; the connector files are deploy/connectors/source-mariadb-<node>.json,
            deploy/connectors/sink-<node>-mutable.json and sink-<node>-ledger.json
            when the deposit carries one set per node, or the single-node
            source-mariadb.json / sink-mutable.json / sink-ledger.json

exit: 0 PASS, 1 FAIL, 2 HARNESS ERROR, 3 BLOCKED, 4 NOT RUN, 64 usage
EOF
}

# ------------------------------------------------------------------- secrets

# Key names below are exactly the ones deploy/secrets.env.example already
# defines; none are invented here. X10_* are required: scripts/x10_push.php
# authenticates with them and exits BLOCKED (3) rather than connect with a
# placeholder, so a missing one is caught here instead of at push time.
# RECON_SCHEDULE_MINS stays out because the recon cron entry owns it.
#
# Each name resolves in two steps: <KEY>__<SUFFIX> for this node, then the bare
# <KEY> that a single-node file uses.
REQUIRED_KEYS=(
  MYSQL_HOST MYSQL_PORT MYSQL_USER MYSQL_PASSWORD
  KAFKA_CONNECT_HOST KAFKA_CONNECT_PORT KAFKA_CONNECT_USER KAFKA_CONNECT_PASSWORD
  CONNECT_SOURCE_DB_HOST CONNECT_SOURCE_DB_PORT
  CONNECT_SOURCE_DB_USER CONNECT_SOURCE_DB_PASSWORD
  CONNECT_SINK_DB_HOST CONNECT_SINK_DB_PORT
  CONNECT_SINK_DB_USER CONNECT_SINK_DB_PASSWORD
  X10_HOST X10_PORT X10_USER X10_PASSWORD
)

# Suffix for a node name: uppercased, with '-' folded to '_' because '-' is not
# legal in an environment-file name. That fold is why two node names differing
# only by '-' versus '_' cannot coexist; preflight rejects the collision.
suffix_for() {
  local suffix=${1^^}
  printf '%s' "${suffix//-/_}"
}

declare -A SECRET=()

# The value a secrets.env line carries, with surrounding whitespace and one
# layer of matching quotes removed. The quotes are a delimiter only when the
# pair wraps the whole value, so abc"def keeps its quote. A pair that exposes
# nothing but whitespace ("   ", or '') is empty, and check_secrets rejects it
# like any other blank: a quoted blank is not a three-character secret.
value_of() {
  local value=$1
  value=${value#"${value%%[![:space:]]*}"}
  value=${value%"${value##*[![:space:]]}"}
  case $value in
    \"*\"|\'*\')
      value=${value:1:${#value}-2}
      value=${value#"${value%%[![:space:]]*}"}
      value=${value%"${value##*[![:space:]]}"}
      ;;
  esac
  printf '%s' "$value"
}

load_secrets_file() {
  local line key value
  while IFS= read -r line || [ -n "$line" ]; do
    case $line in
      ''|'#'*) continue ;;
      *=*) ;;
      *) continue ;;
    esac
    key=${line%%=*}
    value=$(value_of "${line#*=}")
    key=${key//[[:space:]]/}
    [ -n "$key" ] || continue
    SECRET[$key]=$value
  done < "$SECRETS_FILE"
}

is_required_key() {
  local candidate=$1 key
  for key in "${REQUIRED_KEYS[@]}"; do
    [ "$key" = "$candidate" ] && return 0
  done
  return 1
}

# Load exported project variables for the required keys, including
# <KEY>__<SUFFIX> forms. The environment is applied after the file, so an
# exported variable with the same name wins; unrelated environment variables
# are ignored. Values use the same whitespace and quote handling as the file.
load_env_secrets() {
  local name key value
  while IFS= read -r name; do
    [ -n "$name" ] || continue
    case $name in
      *__*) key=${name%%__*}; [ -n "${name#*__}" ] || continue ;;
      *) key=$name ;;
    esac
    is_required_key "$key" || continue
    [ -n "${!name+x}" ] || continue
    value=$(value_of "${!name}")
    SECRET[$name]=$value
  done < <(compgen -e)
  return 0
}

load_secrets() {
  local had_file=0
  SECRET=()
  if [ -f "$SECRETS_FILE" ]; then
    load_secrets_file || return 1
    had_file=1
  fi
  load_env_secrets || return 1
  [ "$had_file" -eq 1 ] || [ "${#SECRET[@]}" -gt 0 ]
}

# BLOCKED lines are counted so preflight can report every problem at once.
PROBLEMS=0
problem() {
  blocked "$*"
  PROBLEMS=$((PROBLEMS + 1))
}

# Node names present in deploy/connectors/, parsed from the README's file naming scheme.
# A node name may itself contain '-', so only the known prefix/suffix is removed.
connector_nodes() {
  local file base node
  for file in "$ROOT_DIR"/deploy/connectors/*.json; do
    [ -e "$file" ] || continue
    base=${file##*/}
    base=${base%.json}
    case $base in
      source-mariadb-*) node=${base#source-mariadb-} ;;
      sink-*-mutable) node=${base#sink-}; node=${node%-mutable} ;;
      sink-*-ledger) node=${base#sink-}; node=${node%-ledger} ;;
      *) continue ;;
    esac
    [ -n "$node" ] && printf '%s\n' "$node"
  done | sort -u
}

# Two node names that fold to one suffix would share a single credential block,
# so the fold is rejected here instead of resolved at lookup time.
check_suffix_collisions() {
  local node suffix
  declare -A owner=()
  while IFS= read -r node; do
    [ -n "$node" ] || continue
    suffix=$(suffix_for "$node")
    if [ -n "${owner[$suffix]+set}" ]; then
      problem "nodes '${owner[$suffix]}' and '$node' both fold to suffix $suffix; rename one ('-' and '_' fold to the same character)"
    else
      owner[$suffix]=$node
    fi
  done < <(connector_nodes)
}

# A file with no suffixed keys at all is a valid single-node file: every key
# falls back to its bare form. A file that is qualified for some nodes fails
# closed for a node it does not mention, rather than borrowing a value that
# belongs to another node -- the same stance OriginNodePredicate takes on an
# unknown origin_node.
check_secrets() {
  local key qualified suffix
  local -A seen=()

  suffix=$(suffix_for "$NODE")

  if ! load_secrets; then
    if [ ! -f "$SECRETS_FILE" ]; then
      problem "missing deploy/secrets.env (copy deploy/secrets.env.example; untracked, never committed) and no required secrets in the environment"
    else
      problem "cannot read deploy/secrets.env"
    fi
    return
  fi

  for key in "${!SECRET[@]}"; do
    case $key in
      *__*) seen[${key##*__}]=1 ;;
    esac
  done

  if [ "${#seen[@]}" -gt 0 ] && [ -z "${seen[$suffix]+set}" ]; then
    problem "unknown node '$NODE' (suffix $suffix): secrets are qualified for ${!seen[*]} and have no $suffix entries"
    return
  fi

  for key in "${REQUIRED_KEYS[@]}"; do
    qualified="${key}__${suffix}"

    # X10_* are not per-node: scripts/x10_push.php reads the bare name only, so
    # a suffixed copy would satisfy the installer and never reach the pusher.
    case $key in
      X10_*)
        if [ -n "${SECRET[$qualified]+set}" ]; then
          problem "deploy/secrets.env/environment: $qualified is per-node, but $key is not; write the bare $key"
        elif [ -n "${SECRET[$key]+set}" ]; then
          # x10_push.php trims its values, so whitespace-only is empty there too.
          # Any value with a non-space character still counts as set.
          case ${SECRET[$key]} in
            *[![:space:]]*) ;;
            *) problem "deploy/secrets.env/environment: $key is empty" ;;
          esac
        else
          problem "deploy/secrets.env/environment: $key missing (required by scripts/x10_push.php)"
        fi
        continue
        ;;
    esac

    if [ -n "${SECRET[$qualified]+set}" ]; then
      [ -n "${SECRET[$qualified]}" ] || problem "deploy/secrets.env/environment: $qualified is empty"
    elif [ -n "${SECRET[$key]+set}" ]; then
      [ -n "${SECRET[$key]}" ] || problem "deploy/secrets.env/environment: $key is empty (bare key, used by node '$NODE')"
    else
      problem "deploy/secrets.env/environment: $qualified missing, and no bare $key fallback"
    fi
  done
}

# ----------------------------------------------------------------- preflight

# A connector triple is written per node (…-<node>.json); the deposit in this
# repository carries windows, linux and x10 sets. A node-specific filename is
# preferred when present; the single unsuffixed set remains a fallback for
# older deposits.
connector_file() {
  local per_node=$1 single=$2
  [ -f "$ROOT_DIR/deploy/connectors/$per_node.json" ] && return 0
  [ -f "$ROOT_DIR/deploy/connectors/$single.json" ] && return 0
  return 1
}

db_options_file() {
  [ -f "$ROOT_DIR/deploy/DATABASE-OPTIONS.md" ] || \
    [ -f "$ROOT_DIR/docs/DATABASE-OPTIONS.md" ]
}

# Presence only: this asks whether the deposit has landed and whether the
# untracked secrets file resolves for this node. It asserts nothing about a node.
preflight() {
  local file

  PROBLEMS=0
  check_suffix_collisions
  check_secrets

  # sql/ sits at the root; the worker properties and connector configs live
  # inside deploy/. The database-options command set is under deploy/ in the
  # README's layout and under docs/ in the working project; both are accepted.
  for file in \
    sql/schema.sql \
    sql/soft-delete.sql \
    deploy/connect-distributed.properties \
    kafka-connect/OriginNodePredicate.java
  do
    if [ ! -f "$ROOT_DIR/$file" ]; then
      problem "missing $file"
    fi
  done

  db_options_file || problem \
    "missing deploy/DATABASE-OPTIONS.md or docs/DATABASE-OPTIONS.md"

  if ! connector_file "source-mariadb-$NODE" source-mariadb; then
    problem "missing deploy/connectors/source-mariadb-$NODE.json or deploy/connectors/source-mariadb.json"
  fi
  if ! connector_file "sink-$NODE-mutable" sink-mutable; then
    problem "missing deploy/connectors/sink-$NODE-mutable.json or deploy/connectors/sink-mutable.json"
  fi
  if ! connector_file "sink-$NODE-ledger" sink-ledger; then
    problem "missing deploy/connectors/sink-$NODE-ledger.json or deploy/connectors/sink-ledger.json"
  fi

  if [ "$PROBLEMS" -gt 0 ]; then
    blocked "$PROBLEMS prerequisite(s) unresolved for node '$NODE'; nothing was changed"
    return "$E_BLOCKED"
  fi
  return "$E_PASS"
}

# ------------------------------------------------------------- secret lookup

# Resolve one key the same way check_secrets does: the node-qualified name
# first, then the bare name. Values stay out of stdout unless the caller asks.
secret() {
  local key=$1 suffix
  if [ "${#SECRET[@]}" -eq 0 ]; then
    load_secrets || return 1
  fi
  suffix=$(suffix_for "$NODE")
  if [ -n "${SECRET[${key}__${suffix}]+set}" ] && [ -n "${SECRET[${key}__${suffix}]}" ]; then
    printf '%s' "${SECRET[${key}__${suffix}]}"
  elif [ -n "${SECRET[$key]+set}" ] && [ -n "${SECRET[$key]}" ]; then
    printf '%s' "${SECRET[$key]}"
  else
    return 1
  fi
}

find_db_client() {
  local requested=${MYSQL_CLIENT:-}
  if [ -n "$requested" ]; then
    [ -x "$requested" ] && { printf '%s' "$requested"; return 0; }
    return 1
  fi
  command -v mysql 2>/dev/null || command -v mariadb 2>/dev/null
}

find_curl() {
  command -v curl 2>/dev/null
}

find_python() {
  command -v python3 2>/dev/null
}

mysql_database() {
  printf '%s' "${MYSQL_DATABASE:-fiatgodx_scan}"
}

# Run a SQL file with the MYSQL_* provisioning credentials. The password goes
# through MYSQL_PWD, never through argv. In upgrade mode the base schema is
# rewritten to CREATE TABLE IF NOT EXISTS and CREATE OR REPLACE TRIGGER so a
# re-run adds objects without dropping or rewriting existing tables.
mysql_run_script() {
  local client=$1 file=$2 mode=$3 host port user pass database
  host=$(secret MYSQL_HOST) || return 1
  port=$(secret MYSQL_PORT) || return 1
  user=$(secret MYSQL_USER) || return 1
  pass=$(secret MYSQL_PASSWORD) || return 1
  database=$(mysql_database)
  if [ "$mode" = upgrade ]; then
    sed -E \
      -e 's/^CREATE TABLE /CREATE TABLE IF NOT EXISTS /' \
      -e 's/^CREATE TRIGGER /CREATE OR REPLACE TRIGGER /' \
      "$file" | \
      MYSQL_PWD="$pass" "$client" -h "$host" -P "$port" -u "$user" -D "$database"
  else
    MYSQL_PWD="$pass" "$client" -h "$host" -P "$port" -u "$user" -D "$database" < "$file"
  fi
}

mysql_query() {
  local client=$1 sql=$2 host port user pass database
  host=$(secret MYSQL_HOST) || return 1
  port=$(secret MYSQL_PORT) || return 1
  user=$(secret MYSQL_USER) || return 1
  pass=$(secret MYSQL_PASSWORD) || return 1
  database=$(mysql_database)
  MYSQL_PWD="$pass" "$client" --batch --skip-column-names \
    -h "$host" -P "$port" -u "$user" -D "$database" -e "$sql"
}

# Run one SQL statement with the MYSQL_* provisioning credentials, without
# selecting a database. A fresh server has no fiatgodx_scan yet, so the
# database and grants must be created before any -D connection. The password
# goes through MYSQL_PWD, never through argv.
mysql_admin_sql() {
  local client=$1 sql=$2 host port user pass
  host=$(secret MYSQL_HOST) || return 1
  port=$(secret MYSQL_PORT) || return 1
  user=$(secret MYSQL_USER) || return 1
  pass=$(secret MYSQL_PASSWORD) || return 1
  MYSQL_PWD="$pass" "$client" --batch --skip-column-names \
    -h "$host" -P "$port" -u "$user" -e "$sql"
}

# Create the database and the two documented grant sets before the schema
# files run with -D. Every statement is idempotent, so upgrade can reuse this
# on an existing server.
mysql_provision_database() {
  local client=$1 database database_sql user account
  database=$(mysql_database)
  user=$(secret MYSQL_USER) || return 1
  database_sql=${database//\`/\`\`}
  account="'${user//\'/\'\'}'@'%'"
  mysql_admin_sql "$client" "CREATE DATABASE IF NOT EXISTS \`$database_sql\`" || return 1
  mysql_admin_sql "$client" "GRANT SELECT, INSERT, UPDATE, LOCK TABLES ON \`$database_sql\`.* TO $account" || return 1
  mysql_admin_sql "$client" "GRANT RELOAD, REPLICATION SLAVE, REPLICATION CLIENT ON *.* TO $account" || return 1
  mysql_admin_sql "$client" 'FLUSH PRIVILEGES' || return 1
}

connect_base_url() {
  local host port
  host=$(secret KAFKA_CONNECT_HOST) || return 1
  port=$(secret KAFKA_CONNECT_PORT) || return 1
  case $host in
    http://*|https://*) printf '%s' "${host%/}" ;;
    *) printf 'http://%s:%s' "$host" "$port" ;;
  esac
}

# Call the Connect REST API. The worker credentials go in a mode-0600 temporary
# curl config file, never on curl's command line where another user can read
# them from the process list. The config file is deleted after every call. The
# response body goes to the caller's temporary file. A non-empty fourth argument
# is the path to a temporary JSON request body.
connect_curl() { # method path outfile [datafile]
  local curl_bin method path out data user pass base config user_esc pass_esc rc
  curl_bin=$(find_curl) || return 1
  method=$1
  path=${2#/}
  out=$3
  data=${4:-}
  user=$(secret KAFKA_CONNECT_USER) || return 1
  pass=$(secret KAFKA_CONNECT_PASSWORD) || return 1
  base=$(connect_base_url) || return 1
  config=$(mktemp "${TMPDIR:-/tmp}/fiatgodx-curl.XXXXXX") || return 1
  if ! chmod 0600 "$config"; then
    rm -f "$config"
    return 1
  fi
  user_esc=${user//\\/\\\\}
  user_esc=${user_esc//\"/\\\"}
  pass_esc=${pass//\\/\\\\}
  pass_esc=${pass_esc//\"/\\\"}
  if ! printf 'user = "%s:%s"\n' "$user_esc" "$pass_esc" > "$config"; then
    rm -f "$config"
    return 1
  fi
  local -a args=(
    --config "$config" --silent --show-error --connect-timeout 5 --max-time 30
    --request "$method" --output "$out" --write-out '%{http_code}'
  )
  if [ -n "$data" ]; then
    args+=(--header 'Content-Type: application/json' --data-binary "@$data")
  fi
  "$curl_bin" "${args[@]}" "$base/$path"
  rc=$?
  rm -f "$config"
  return "$rc"
}

worker_http_code() {
  local out=${1:-/dev/null} code
  code=$(connect_curl GET connectors "$out" 2>/dev/null) || true
  printf '%s' "${code:-000}"
}

connector_path_for() { # kind
  local kind=$1 per single
  case $kind in
    source) per="source-mariadb-$NODE"; single='source-mariadb' ;;
    sink-mutable) per="sink-$NODE-mutable"; single='sink-mutable' ;;
    sink-ledger) per="sink-$NODE-ledger"; single='sink-ledger' ;;
    *) return 1 ;;
  esac
  if [ -f "$ROOT_DIR/deploy/connectors/$per.json" ]; then
    printf '%s' "$ROOT_DIR/deploy/connectors/$per.json"
  elif [ -f "$ROOT_DIR/deploy/connectors/$single.json" ]; then
    printf '%s' "$ROOT_DIR/deploy/connectors/$single.json"
  else
    return 1
  fi
}

connector_name() {
  local path=$1 python
  python=$(find_python) || return 1
  "$python" - "$path" <<'PY'
import json, sys
with open(sys.argv[1], encoding="utf-8") as handle:
    doc = json.load(handle)
name = doc.get("name")
if not isinstance(name, str) or not name.strip():
    raise SystemExit("connector name is missing")
print(name.strip())
PY
}

# Render one connector template with the real node values. 'full' prints the
# POST body; 'config' prints the config object for PUT /connectors/<name>/config.
# The caller writes it to a mode-0600 temporary file and removes it after use.
render_connector() { # path kind mode
  local path=$1 kind=$2 mode=$3 python
  python=$(find_python) || return 1
  RENDER_KIND=$kind RENDER_MODE=$mode \
  SOURCE_HOST="$(secret CONNECT_SOURCE_DB_HOST)" \
  SOURCE_PORT="$(secret CONNECT_SOURCE_DB_PORT)" \
  SOURCE_USER="$(secret CONNECT_SOURCE_DB_USER)" \
  SOURCE_PASSWORD="$(secret CONNECT_SOURCE_DB_PASSWORD)" \
  SINK_HOST="$(secret CONNECT_SINK_DB_HOST)" \
  SINK_PORT="$(secret CONNECT_SINK_DB_PORT)" \
  SINK_USER="$(secret CONNECT_SINK_DB_USER)" \
  SINK_PASSWORD="$(secret CONNECT_SINK_DB_PASSWORD)" \
  "$python" - "$path" <<'PY'
import json, os, re, sys

with open(sys.argv[1], encoding="utf-8") as handle:
    doc = json.load(handle)
if not isinstance(doc, dict) or not isinstance(doc.get("name"), str):
    raise SystemExit("connector template has no name")
config = doc.get("config")
if not isinstance(config, dict):
    raise SystemExit("connector template has no config object")

kind = os.environ["RENDER_KIND"]
if kind == "source":
    config["database.hostname"] = os.environ["SOURCE_HOST"]
    port = os.environ["SOURCE_PORT"]
    if isinstance(config.get("database.port"), int) and port.isdigit():
        config["database.port"] = int(port)
    else:
        config["database.port"] = port
    config["database.user"] = os.environ["SOURCE_USER"]
    config["database.password"] = os.environ["SOURCE_PASSWORD"]
    if not config["database.hostname"] or config["database.hostname"] == "HOST":
        raise SystemExit("source database host is empty")
    if not str(config.get("database.user", "")) or not str(config.get("database.password", "")):
        raise SystemExit("source database credentials are empty")
else:
    old_url = str(config.get("connection.url", ""))
    match = re.search(r"jdbc:mysql://[^/]+/([^?]+)", old_url)
    database = match.group(1) if match else "fiatgodx_scan"
    if not os.environ["SINK_HOST"] or not os.environ["SINK_PORT"]:
        raise SystemExit("sink database host or port is empty")
    config["connection.url"] = "jdbc:mysql://%s:%s/%s" % (
        os.environ["SINK_HOST"], os.environ["SINK_PORT"], database
    )
    config["connection.user"] = os.environ["SINK_USER"]
    config["connection.password"] = os.environ["SINK_PASSWORD"]
    if "//HOST:" in config["connection.url"]:
        raise SystemExit("sink database host is empty")
    if not str(config.get("connection.user", "")) or not str(config.get("connection.password", "")):
        raise SystemExit("sink database credentials are empty")

if os.environ["RENDER_MODE"] == "full":
    print(json.dumps(doc, separators=(",", ":")))
elif os.environ["RENDER_MODE"] == "config":
    print(json.dumps(config, separators=(",", ":")))
else:
    raise SystemExit("unknown render mode")
PY
}

find_connect_launcher() {
  local candidate
  if [ -n "${KAFKA_CONNECT_LAUNCHER:-}" ]; then
    [ -x "$KAFKA_CONNECT_LAUNCHER" ] && { printf '%s' "$KAFKA_CONNECT_LAUNCHER"; return 0; }
    return 1
  fi
  if [ -n "${KAFKA_HOME:-}" ] && [ -x "$KAFKA_HOME/bin/connect-distributed.sh" ]; then
    printf '%s' "$KAFKA_HOME/bin/connect-distributed.sh"
    return 0
  fi
  for candidate in connect-distributed connect-distributed.sh; do
    if command -v "$candidate" >/dev/null 2>&1; then
      command -v "$candidate"
      return 0
    fi
  done
  return 1
}

connect_config_target() {
  if [ -n "${KAFKA_CONNECT_CONFIG_FILE:-}" ]; then
    printf '%s' "$KAFKA_CONNECT_CONFIG_FILE"
    return 0
  fi
  if [ -d /etc/kafka-connect ] && [ -w /etc/kafka-connect ]; then
    printf '%s' '/etc/kafka-connect/connect-distributed.properties'
    return 0
  fi
  if [ "$(id -u)" = 0 ]; then
    printf '%s' '/etc/kafka-connect/connect-distributed.properties'
    return 0
  fi
  printf '%s/kafka-connect-%s.properties' "${TMPDIR:-/tmp}" "$NODE"
}

# Install the worker properties with the listener settings from secrets. The
# tracked template stays unchanged; the installed copy is outside the repo when
# the account can write /etc, or in TMPDIR for an unprivileged run.
install_connect_config() {
  local target=$1 source=$ROOT_DIR/deploy/connect-distributed.properties host port dir
  host=$(secret KAFKA_CONNECT_HOST) || return 1
  port=$(secret KAFKA_CONNECT_PORT) || return 1
  case $host in
    http://*|https://*) host=${host#*://}; host=${host%%/*} ;;
  esac
  dir=$(dirname "$target")
  mkdir -p "$dir" || return 1
  {
    cat "$source"
    printf '\n# Effective listener added by bootstrap-deploy.sh\n'
    printf 'listeners=http://0.0.0.0:%s\n' "$port"
    printf 'rest.advertised.host.name=%s\n' "$host"
    printf 'rest.port=%s\n' "$port"
  } > "$target" || return 1
  chmod 0644 "$target" 2>/dev/null || true
}

# -------------------------------------------------------------- deploy steps

step_database() {
  local client sql_schema sql_soft
  if ! client=$(find_db_client); then
    blocked 'no mysql/mariadb client found on PATH; cannot set up MariaDB'
    return "$E_BLOCKED"
  fi
  if ! command -v sed >/dev/null 2>&1; then
    blocked 'sed is required to apply the additive upgrade schema'
    return "$E_BLOCKED"
  fi
  for key in MYSQL_HOST MYSQL_PORT MYSQL_USER MYSQL_PASSWORD; do
    if ! secret "$key" >/dev/null; then
      blocked "deploy/secrets.env/environment: $key is missing or empty"
      return "$E_BLOCKED"
    fi
  done
  sql_schema=$ROOT_DIR/sql/schema.sql
  sql_soft=$ROOT_DIR/sql/soft-delete.sql
  for file in "$sql_schema" "$sql_soft"; do
    if [ ! -f "$file" ]; then
      blocked "missing $file"
      return "$E_BLOCKED"
    fi
  done

  note "database: creating database and grants"
  if ! mysql_provision_database "$client"; then
    note 'database: database or grant setup failed' >&2
    return "$E_FAIL"
  fi
  note "database: applying sql/schema.sql (mode: $MODE)"
  if ! mysql_run_script "$client" "$sql_schema" "$MODE"; then
    note 'database: sql/schema.sql failed' >&2
    return "$E_FAIL"
  fi
  note 'database: applying sql/soft-delete.sql'
  if ! mysql_run_script "$client" "$sql_soft" "$MODE"; then
    note 'database: sql/soft-delete.sql failed' >&2
    return "$E_FAIL"
  fi
  note 'database: schema applied'
  return "$E_PASS"
}

step_connect_worker() {
  local code launcher target logfile pid wait_time elapsed
  if ! find_curl >/dev/null 2>&1; then
    blocked 'curl is missing; cannot probe or start Kafka Connect'
    return "$E_BLOCKED"
  fi
  for key in KAFKA_CONNECT_HOST KAFKA_CONNECT_PORT KAFKA_CONNECT_USER KAFKA_CONNECT_PASSWORD; do
    if ! secret "$key" >/dev/null; then
      blocked "deploy/secrets.env/environment: $key is missing or empty"
      return "$E_BLOCKED"
    fi
  done

  code=$(worker_http_code /dev/null)
  case $code in
    200)
      note "connect-worker: REST API is already up at $(connect_base_url)/connectors"
      return "$E_PASS"
      ;;
    401|403)
      blocked "Kafka Connect at $(connect_base_url) rejected the worker REST credentials (HTTP $code)"
      return "$E_BLOCKED"
      ;;
  esac

  if ! launcher=$(find_connect_launcher); then
    blocked 'Connect worker is not answering and no connect-distributed launcher was found (set KAFKA_CONNECT_LAUNCHER or KAFKA_HOME)'
    return "$E_BLOCKED"
  fi
  target=$(connect_config_target)
  if ! install_connect_config "$target"; then
    blocked "cannot install Kafka Connect worker config at $target"
    return "$E_BLOCKED"
  fi
  note "connect-worker: installed $target"

  logfile=${KAFKA_CONNECT_LOG:-/var/log/kafka-connect.log}
  if ! ( : >> "$logfile" ) 2>/dev/null; then
    logfile=${TMPDIR:-/tmp}/kafka-connect-${NODE}.log
    if ! ( : >> "$logfile" ) 2>/dev/null; then
      blocked "cannot write Kafka Connect log file at $logfile"
      return "$E_BLOCKED"
    fi
  fi
  nohup "$launcher" "$target" </dev/null >>"$logfile" 2>&1 &
  pid=$!
  note "connect-worker: started $launcher (pid $pid, log $logfile)"

  wait_time=${KAFKA_CONNECT_WAIT_SECS:-30}
  elapsed=0
  while :; do
    code=$(worker_http_code /dev/null)
    case $code in
      200)
        note 'connect-worker: REST API is ready'
        return "$E_PASS"
        ;;
      401|403)
        blocked "Kafka Connect at $(connect_base_url) rejected the worker REST credentials (HTTP $code)"
        return "$E_BLOCKED"
        ;;
    esac
    if ! kill -0 "$pid" 2>/dev/null && [ "$elapsed" -ge 1 ]; then
      blocked "Connect worker exited before its REST API became ready; see $logfile"
      return "$E_FAIL"
    fi
    if [ "$elapsed" -ge "$wait_time" ]; then
      break
    fi
    sleep 1
    elapsed=$((elapsed + 1))
  done
  blocked "Connect worker did not answer at $(connect_base_url) within ${wait_time}s; see $logfile"
  return "$E_FAIL"
}

register_connector() { # path kind
  local path=$1 kind=$2 name resp data code rc
  if ! name=$(connector_name "$path"); then
    blocked "connector config $path has no usable name"
    return "$E_BLOCKED"
  fi
  resp=$(mktemp "${TMPDIR:-/tmp}/connector-response.XXXXXX") || {
    note 'connectors: cannot create a response file' >&2
    return "$E_HARNESS"
  }
  data=$(mktemp "${TMPDIR:-/tmp}/connector-body.XXXXXX") || {
    note 'connectors: cannot create a request file' >&2
    rm -f "$resp"
    return "$E_HARNESS"
  }
  chmod 600 "$resp" "$data" 2>/dev/null || true

  code=$(connect_curl GET "/connectors/$name" "$resp" 2>/dev/null) || true
  code=${code:-000}
  case $code in
    404)
      if ! render_connector "$path" "$kind" full > "$data"; then
        blocked "connector config $path cannot be rendered"
        rm -f "$resp" "$data"
        return "$E_BLOCKED"
      fi
      code=$(connect_curl POST '/connectors' "$resp" "$data")
      rc=$?
      if [ "$rc" -ne 0 ] || { [ "$code" != 200 ] && [ "$code" != 201 ]; }; then
        note "connectors: create $name failed (HTTP ${code:-unknown})" >&2
        rm -f "$resp" "$data"
        return "$E_FAIL"
      fi
      note "connectors: created $name"
      rm -f "$resp" "$data"
      return "$E_PASS"
      ;;
    200)
      if ! render_connector "$path" "$kind" config > "$data"; then
        blocked "connector config $path cannot be rendered"
        rm -f "$resp" "$data"
        return "$E_BLOCKED"
      fi
      code=$(connect_curl PUT "/connectors/$name/config" "$resp" "$data")
      rc=$?
      if [ "$rc" -ne 0 ] || { [ "$code" != 200 ] && [ "$code" != 201 ]; }; then
        note "connectors: update $name failed (HTTP ${code:-unknown})" >&2
        rm -f "$resp" "$data"
        return "$E_FAIL"
      fi
      code=$(connect_curl POST "/connectors/$name/restart?includeTasks=true&onlyFailed=false" "$resp" 2>/dev/null) || true
      code=${code:-000}
      case $code in
        200|202|204)
          note "connectors: updated and restarted $name"
          ;;
        404|405)
          note "connectors: updated $name (restart endpoint not accepted; config update applies it)"
          ;;
        *)
          note "connectors: updated $name but restart returned HTTP ${code:-unknown}" >&2
          rm -f "$resp" "$data"
          return "$E_FAIL"
          ;;
      esac
      rm -f "$resp" "$data"
      return "$E_PASS"
      ;;
    401|403)
      blocked "Kafka Connect at $(connect_base_url) rejected the REST credentials (HTTP $code)"
      rm -f "$resp" "$data"
      return "$E_BLOCKED"
      ;;
    000)
      blocked "Kafka Connect at $(connect_base_url) is not reachable"
      rm -f "$resp" "$data"
      return "$E_BLOCKED"
      ;;
    *)
      note "connectors: cannot read $name from Kafka Connect (HTTP ${code:-unknown})" >&2
      rm -f "$resp" "$data"
      return "$E_FAIL"
      ;;
  esac
}

step_connectors() {
  local path kind rc=0 step_rc
  if ! find_curl >/dev/null 2>&1; then
    blocked 'curl is missing; cannot register connectors'
    return "$E_BLOCKED"
  fi
  if ! find_python >/dev/null 2>&1; then
    blocked 'python3 is missing; cannot render connector configs'
    return "$E_BLOCKED"
  fi
  for key in KAFKA_CONNECT_HOST KAFKA_CONNECT_PORT KAFKA_CONNECT_USER KAFKA_CONNECT_PASSWORD \
    CONNECT_SOURCE_DB_HOST CONNECT_SOURCE_DB_PORT CONNECT_SOURCE_DB_USER CONNECT_SOURCE_DB_PASSWORD \
    CONNECT_SINK_DB_HOST CONNECT_SINK_DB_PORT CONNECT_SINK_DB_USER CONNECT_SINK_DB_PASSWORD; do
    if ! secret "$key" >/dev/null; then
      blocked "deploy/secrets.env/environment: $key is missing or empty"
      return "$E_BLOCKED"
    fi
  done
  for kind in source sink-mutable sink-ledger; do
    if ! path=$(connector_path_for "$kind"); then
      blocked "missing connector config for $kind"
      return "$E_BLOCKED"
    fi
    register_connector "$path" "$kind"
    step_rc=$?
    if [ "$step_rc" -ne "$E_PASS" ]; then
      rc=$(worst "$rc" "$step_rc")
    fi
  done
  return "$rc"
}

cmd_deploy() {
  local steps=() name rc

  printf '== %s node %s ==\n' "$MODE" "$NODE"

  # The pre-deploy gate is its own target, not a step here. Its checks are about
  # the machine -- pytest, a live coins endpoint -- and none
  # of them is a prerequisite for provisioning a database and a worker, so
  # gating this path on them kept install from ever reaching its own NOT RUN
  # steps on a machine without that tooling. It is named rather than silently
  # skipped: run 'gate' first.
  note "pre-deploy gate: NOT RUN here; run 'deploy/deploy gate' before deploying (see README, install path)"

  preflight
  rc=$?
  if [ "$rc" -ne "$E_PASS" ]; then
    printf '== preflight: %s ==\n' "$(rc_name "$rc")" >&2
    return "$rc"
  fi

  if [ "$MODE" = install ]; then
    steps=(database connect-worker connectors)
  else
    # upgrade: schema-only, no worker provisioning, connectors re-registered.
    steps=(database connectors)
  fi

  for name in "${steps[@]}"; do
    printf '\n-- %s --\n' "$name"
    "step_${name//-/_}"
    rc=$?
    if [ "$rc" -ne "$E_PASS" ]; then
      printf '\n== %s: %s; stopping (later steps depend on this one) ==\n' \
        "$name" "$(rc_name "$rc")" >&2
      return "$rc"
    fi
  done

  printf '\n-- verify --\n'
  # The README's install path ends here, on 'make verify'. Two deliberate
  # differences from entering the target: the checks run in-process, because
  # make rewrites a failed recipe's status to 2 and the check's own code would
  # be lost; and preflight is not repeated, because this run already passed it
  # above. 'make verify' remains the manual entry point and does its own
  # preflight.
  run_checks
  rc=$?
  printf '\n== verify: %s ==\n' "$(rc_name "$rc")" >&2
  return "$rc"
}

# -------------------------------------------------------------------- checks

CHECKS=(
  schema
  connect-worker
  source-connector
  sink-connectors
  apply-consumer
  recon
)

check_connector_status() { # label path
  local label=$1 path=$2 name resp code rc detail python
  if ! python=$(find_python); then
    note "$label: BLOCKED -- python3 is missing"
    return "$E_BLOCKED"
  fi
  if ! find_curl >/dev/null 2>&1; then
    note "$label: BLOCKED -- curl is missing"
    return "$E_BLOCKED"
  fi
  if ! name=$(connector_name "$path"); then
    note "$label: BLOCKED -- connector name is missing in $path"
    return "$E_BLOCKED"
  fi
  resp=$(mktemp "${TMPDIR:-/tmp}/connector-status.XXXXXX") || {
    note "$label: HARNESS ERROR -- cannot create a response file"
    return "$E_HARNESS"
  }
  chmod 600 "$resp" 2>/dev/null || true
  code=$(connect_curl GET "/connectors/$name/status" "$resp" 2>/dev/null) || true
  code=${code:-000}
  case $code in
    200)
      detail=$(
        "$python" - "$resp" <<'PY'
import json, sys
with open(sys.argv[1], encoding="utf-8") as handle:
    doc = json.load(handle)
connector = doc.get("connector") or {}
tasks = doc.get("tasks") or []
state = connector.get("state")
bad = [task.get("state") for task in tasks if task.get("state") != "RUNNING"]
if state == "RUNNING" and not bad:
    print("RUNNING")
else:
    print("state=%s tasks=%s" % (state or "unknown", ",".join(str(x) for x in bad) or "ok"))
    sys.exit(1)
PY
      )
      rc=$?
      if [ "$rc" -eq 0 ]; then
        note "$label: PASS -- $name is RUNNING"
        rm -f "$resp"
        return "$E_PASS"
      fi
      note "$label: FAIL -- $name is not RUNNING ($detail)"
      rm -f "$resp"
      return "$E_FAIL"
      ;;
    404)
      note "$label: FAIL -- connector $name is not registered"
      rm -f "$resp"
      return "$E_FAIL"
      ;;
    401|403)
      note "$label: BLOCKED -- Kafka Connect rejected the REST credentials (HTTP $code)"
      rm -f "$resp"
      return "$E_BLOCKED"
      ;;
    000)
      note "$label: BLOCKED -- Kafka Connect at $(connect_base_url) is not reachable"
      rm -f "$resp"
      return "$E_BLOCKED"
      ;;
    *)
      note "$label: FAIL -- status check for $name returned HTTP ${code:-unknown}"
      rm -f "$resp"
      return "$E_FAIL"
      ;;
  esac
}

run_check() {
  case $1 in
    schema)
      local client out rc
      if ! client=$(find_db_client); then
        note 'schema: BLOCKED -- no mysql/mariadb client found on PATH'
        return "$E_BLOCKED"
      fi
      out=$(mysql_query "$client" "SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN ('ledger_entries', 'cached_balance');" 2>/dev/null)
      rc=$?
      out=${out//[[:space:]]/}
      if [ "$rc" -ne 0 ]; then
        note 'schema: FAIL -- database query failed'
        return "$E_FAIL"
      fi
      if [ "$out" = "2" ]; then
        note 'schema: PASS -- ledger_entries and cached_balance exist'
        return "$E_PASS"
      fi
      note "schema: FAIL -- expected ledger_entries and cached_balance (found '${out:-none}')"
      return "$E_FAIL"
      ;;
    connect-worker)
      local code
      if ! find_curl >/dev/null 2>&1; then
        note 'connect-worker: BLOCKED -- curl is missing'
        return "$E_BLOCKED"
      fi
      code=$(worker_http_code /dev/null)
      case $code in
        200)
          note 'connect-worker: PASS -- REST API answers'
          return "$E_PASS"
          ;;
        401|403)
          note "connect-worker: BLOCKED -- Kafka Connect rejected the REST credentials (HTTP $code)"
          return "$E_BLOCKED"
          ;;
        000)
          note "connect-worker: BLOCKED -- Kafka Connect at $(connect_base_url) is not reachable"
          return "$E_BLOCKED"
          ;;
        *)
          note "connect-worker: FAIL -- REST API returned HTTP $code"
          return "$E_FAIL"
          ;;
      esac
      ;;
    source-connector)
      local path
      if ! path=$(connector_path_for source); then
        note 'source-connector: BLOCKED -- source connector config is missing'
        return "$E_BLOCKED"
      fi
      check_connector_status source-connector "$path"
      return "$?"
      ;;
    sink-connectors)
      local path rc=0 step_rc kind label
      for kind in sink-mutable sink-ledger; do
        if ! path=$(connector_path_for "$kind"); then
          note "sink-connectors: BLOCKED -- $kind connector config is missing"
          rc=$(worst "$rc" "$E_BLOCKED")
          continue
        fi
        label=$kind
        check_connector_status "sink-connectors:$label" "$path"
        step_rc=$?
        rc=$(worst "$rc" "$step_rc")
      done
      return "$rc"
      ;;
    apply-consumer)
      note 'apply-consumer: NOT RUN -- scripts/apply_consumer.py main() is still a stub'
      return "$E_NOTRUN"
      ;;
    recon)
      note 'recon: delegating to the read-only drift report'
      cmd_recon
      return "$?"
      ;;
    *)
      note "$1: HARNESS ERROR -- unknown check"
      return "$E_HARNESS"
      ;;
  esac
}

# The checks without preflight. cmd_deploy has already run preflight by the time
# it gets here, so it calls this and a blocked node states its problems once.
run_checks() {
  local codes=() id rc
  for id in "${CHECKS[@]}"; do
    run_check "$id"
    codes+=("$?")
  done
  # worst prints the code; capture it here so the callers get it as a status
  # without swallowing the check output.
  rc=$(worst "${codes[@]}")
  return "$rc"
}

cmd_verify() {
  local prereq rc

  printf '== verify node %s ==\n' "$NODE"
  note 'note: NOT RUN is not a pass; this node is only verified once every check returns PASS'

  preflight
  prereq=$?
  run_checks
  rc=$(worst "$prereq" "$?")

  printf '\n== verify: %s ==\n' "$(rc_name "$rc")" >&2
  return "$rc"
}

cmd_recon() {
  local script=$ROOT_DIR/scripts/recon_check.py rc
  local config=${RECON_CONFIG:-/etc/recon/config}

  printf '== recon node %s ==\n' "$NODE"
  # A missing checker is BLOCKED, not NOT RUN: "verify" folds recon's code in,
  # and 3 outranks 4 on the ladder, so a deposit whose read-only check never
  # ran cannot report the checklist's pass condition.
  if [ ! -f "$script" ]; then
    blocked 'scripts/recon_check.py is not in this checkout; nothing was read'
    printf '== recon: %s ==\n' "$(rc_name "$E_BLOCKED")" >&2
    return "$E_BLOCKED"
  fi
  if ! command -v python3 >/dev/null 2>&1; then
    blocked 'python3 is missing; cannot run scripts/recon_check.py'
    printf '== recon: %s ==\n' "$(rc_name "$E_BLOCKED")" >&2
    return "$E_BLOCKED"
  fi
  # The checker takes no arguments on either path. Connection details arrive in
  # the environment, exactly as scripts/recon-wrapper.sh provides them: the same
  # config file, sourced with `set -a`, so RECON_HOST and RECON_TOKEN are
  # exported to the child. The wrapper's cron path adds nothing else; this path
  # adds RECON_NODE so the report can name the node being verified, and the
  # checker must treat that as optional. docs/runbook.md records the contract.
  if [ ! -f "$config" ]; then
    note "recon: config not found: $config (RECON_CONFIG overrides); the wrapper exits 2 in this case too"
    printf '== recon: %s ==\n' "$(rc_name "$E_HARNESS")" >&2
    return "$E_HARNESS"
  fi
  set -a
  # shellcheck disable=SC1090
  if ! . "$config"; then
    set +a
    note "recon: cannot source $config; the wrapper exits 2 in this case too"
    printf '== recon: %s ==\n' "$(rc_name "$E_HARNESS")" >&2
    return "$E_HARNESS"
  fi
  set +a
  if [ -z "${RECON_HOST:-}" ] || [ -z "${RECON_TOKEN:-}" ]; then
    note "recon: RECON_HOST/RECON_TOKEN are not set in $config; the wrapper exits 2 in this case too"
    printf '== recon: %s ==\n' "$(rc_name "$E_HARNESS")" >&2
    return "$E_HARNESS"
  fi

  note "recon: running scripts/recon_check.py with no arguments (RECON_* from $config)"
  RECON_NODE=$NODE python3 "$script"
  rc=$(norm "$?")
  printf '== recon: %s ==\n' "$(rc_name "$rc")" >&2
  return "$rc"
}

# -------------------------------------------------------- pre-deploy gate

# main's bootstrap-deploy.sh ran the gate as sequential calls under `set -e`,
# stopping at the first failure. The sequence and the highest-severity result
# are kept; the short-circuit is deliberately dropped, so one failure does not
# hide the state of the other check.
#
# It runs two checks: selftests and coins. The explorer probe is not one of
# them -- this repository carries no explorer endpoint or payload contract, so a
# probe here could only be a stub that always passes. It stays an
# operator-supplied machine command; see the note in scripts/gate.py.
#
# Both implementations fetch the live coins endpoint named by COINS_URL (default
# https://fiatgod.x10.mx/api/web9999/coins.php) and pass its HTTP status and body
# to coins_check.py. The checks are run here rather than by handing over to
# scripts/gate.py, because the gate has one reading gate.py cannot express: a
# coins check that finds no timestamp provider at all has not produced a verdict
# about the node either. A step whose own script is absent goes the other way --
# both implementations report it as HARNESS ERROR (2), naming the path, because
# a 4 ranks below a failure and would let the gate pass without the check. The
# sequence, the commands and the severity order are gate.py's.

# The coins check reports `unreadable-timestamp` both for data it could not
# parse and for a machine with no timestamp source configured. Only the second
# is "nothing to report": its JSON has `source: null` and no `error`.
coins_has_no_source() { # coins_check.py --json on stdin
  python3 -c '
import json, sys
try:
    result = json.load(sys.stdin)
except Exception:
    sys.exit(1)
no_source = (
    result.get("status") == "unreadable-timestamp"
    and result.get("source") is None
    and "error" not in result
)
sys.exit(0 if no_source else 1)
' 2>/dev/null
}

gate_check() { # label, skip reason (empty when it can run), command...
  local label=$1 reason=$2
  shift 2

  if [ -n "$reason" ]; then
    note "$label: NOT RUN -- $reason"
    skipped+=("$label ($reason)")
    codes+=("$E_NOTRUN")
    return
  fi
  note "$label: running $*"
  ( cd "$ROOT_DIR" && "$@" )
  codes+=("$(norm "$?")")
}

gate_harness() { # label, repository-relative script, absolute path looked for
  note "$1: HARNESS ERROR -- $2 is not in this repository (looked for $3); the gate cannot verify this step, and reporting it as not-run would let the gate pass without it"
  harnessed+=("$1 ($2 missing)")
  codes+=("$E_HARNESS")
}

gate_report() { # rc
  local extra=
  [ "${#harnessed[@]}" -gt 0 ] && extra="; harness error: ${harnessed[*]}"
  [ "${#skipped[@]}" -gt 0 ] && extra="$extra; skipped: ${skipped[*]}"
  printf '== gate: %s%s ==\n' "$(rc_name "$1")" "$extra" >&2
}

run_gate() {
  local rc script=$ROOT_DIR/scripts/gate.py
  local -a codes=() skipped=() harnessed=()

  printf '== pre-deploy gate ==\n'

  if [ -f "$script" ]; then
    if ! command -v python3 >/dev/null 2>&1; then
      blocked 'python3 is missing; cannot run the gate'
      gate_report "$E_BLOCKED"
      return "$E_BLOCKED"
    fi

    # The probes look where the checks will run: the repository root, not the
    # directory this wrapper happens to be invoked from.
    local pytest_reason= coins_missing=
    ( cd "$ROOT_DIR" && python3 -c 'import pytest' ) >/dev/null 2>&1 || \
      pytest_reason='pytest not installed'
    [ -f "$ROOT_DIR/scripts/coins_check.py" ] || \
      coins_missing=$ROOT_DIR/scripts/coins_check.py

    gate_check selftests "$pytest_reason" python3 -m pytest scripts/test_coins_check.py -v

    if [ -n "$coins_missing" ]; then
      gate_harness coins scripts/coins_check.py "$coins_missing"
    else
      local coins_json
      note 'coins: fetching live status/body and running scripts/coins_check.py --coins-check --json'
      coins_json=$(
        cd "$ROOT_DIR" && python3 - <<'PY'
import importlib.util
import subprocess
import sys

spec = importlib.util.spec_from_file_location("predeploy_gate", "scripts/gate.py")
gate = importlib.util.module_from_spec(spec)
spec.loader.exec_module(gate)

try:
    url = gate.resolve_coins_url()
    timeout = gate.resolve_timeout()
    live = gate.get_live_coins_input(url, timeout)
except (RuntimeError, ValueError) as exc:
    print(
        f"coins: BLOCKED -- live status/body unavailable from {url}: {exc}",
        file=sys.stderr,
    )
    sys.exit(gate.BLOCKED)

cmd = gate.coins_check_command(
    [sys.executable, "scripts/coins_check.py", "--coins-check", "--json"], live
)
result = subprocess.run(cmd, capture_output=True, text=True)
if result.stdout:
    print(result.stdout, end="")
if result.stderr:
    print(result.stderr, end="", file=sys.stderr)
sys.exit(result.returncode)
PY
      )
      rc=$(norm "$?")
      if [ "$rc" = "$E_HARNESS" ] && printf '%s' "$coins_json" | coins_has_no_source; then
        note 'coins: NOT RUN -- unreadable-timestamp with no source: no timestamp provider is configured'
        skipped+=('coins (no timestamp provider)')
        codes+=("$E_NOTRUN")
      else
        codes+=("$rc")
      fi
    fi

    rc=$(worst "${codes[@]}")
    gate_report "$rc"
    return "$rc"
  fi

  # No gate.py in this checkout: fall back to the machine-side commands main's
  # bootstrap-deploy.sh called, keeping the gate's two steps -- selftests, then
  # coins -- with the same sequence and aggregation.
  if [ -x "$OPT_SCRIPTS/selftest.sh" ]; then
    local cmd
    for cmd in "$OPT_SCRIPTS/selftest.sh" "$OPT_SCRIPTS/coins-check.sh"; do
      if [ -x "$cmd" ]; then
        note "$cmd: running"
        bash "$cmd"
        codes+=("$(norm "$?")")
      else
        note "${cmd##*/}: HARNESS ERROR -- $cmd is missing or not executable; the gate cannot verify this step, and reporting it as not-run would let the gate pass without it"
        harnessed+=("${cmd##*/} ($cmd missing)")
        codes+=("$E_HARNESS")
      fi
    done
    rc=$(worst "${codes[@]}")
    gate_report "$rc"
    return "$rc"
  fi

  note "gate: NOT RUN -- neither scripts/gate.py nor $OPT_SCRIPTS/selftest.sh is present"
  gate_report "$E_NOTRUN"
  return "$E_NOTRUN"
}

# ---------------------------------------------------------------------- main

case $MODE in
  install|upgrade|verify|recon|gate) ;;
  ''|-h|--help|help)
    usage
    exit "$E_USAGE"
    ;;
  *)
    printf '%s: unknown subcommand %s\n' "$PROG" "$MODE" >&2
    usage
    exit "$E_USAGE"
    ;;
esac

# The gate is a property of the machine, so it takes no node; the other four
# targets act on exactly one named node.
if [ "$MODE" = gate ]; then
  [ -n "$NODE" ] && note "gate: ignoring node '$NODE' (the gate checks the machine, not a node)"
else
  if [ -z "$NODE" ]; then
    printf '%s: %s needs a node name\n' "$PROG" "$MODE" >&2
    usage
    exit "$E_USAGE"
  fi

  case $NODE in
    *[!A-Za-z0-9_-]*|[-_]*)
      printf '%s: node name %s must match [A-Za-z0-9][A-Za-z0-9_-]*\n' "$PROG" "$NODE" >&2
      exit "$E_USAGE"
      ;;
  esac
fi

case $MODE in
  install|upgrade) cmd_deploy ;;
  verify) cmd_verify ;;
  recon) cmd_recon ;;
  gate) run_gate ;;
esac
exit $?
