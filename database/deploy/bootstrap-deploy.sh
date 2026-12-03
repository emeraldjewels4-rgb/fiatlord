#!/usr/bin/env bash
#
# bootstrap-deploy.sh - one entry point for install, upgrade and config-only
# updates of the multi-node MariaDB/Kafka stack.
#
# Usage:
#   ./bootstrap-deploy.sh install
#   ./bootstrap-deploy.sh upgrade
#   ./bootstrap-deploy.sh --config-only
#   ./bootstrap-deploy.sh verify
#
# Credentials come from deploy/secrets.env, which is untracked and sourced, not
# printed. Schema changes are additive; the script never drops tables.

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DEPLOY="${ROOT}/deploy"
SECRETS="${DEPLOY}/secrets.env"
SCHEMA="${ROOT}/sql/schema.sql"

MODE="install"
CONFIG_ONLY=0
for arg in "$@"; do
  case "${arg}" in
    install|upgrade|verify) MODE="${arg}" ;;
    --config-only) CONFIG_ONLY=1 ;;
    -h|--help)
      sed -n '2,16p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *)
      echo "usage: $0 [install|upgrade|verify] [--config-only]" >&2
      exit 64
      ;;
  esac
done

log() { printf '%s %s\n' "$(date '+%Y-%m-%dT%H:%M:%S%z')" "$*"; }
die() { log "ERROR: $*"; exit 1; }

if [[ -f "${SECRETS}" ]]; then
  # shellcheck disable=SC1090
  set -a
  . "${SECRETS}"
  set +a
fi

require() {
  local name="$1"
  [[ -n "${!name:-}" ]] || die "${name} is required (set it in deploy/secrets.env)"
}

MYSQL_HOST="${MYSQL_HOST:-}"
MYSQL_PORT="${MYSQL_PORT:-3306}"
MYSQL_USER="${MYSQL_USER:-}"
MYSQL_DATABASE="${MYSQL_DATABASE:-fiatgodx_scan}"
MYSQL_PASSWORD="${MYSQL_PASSWORD:-}"

mysql_cmd() {
  require MYSQL_HOST
  require MYSQL_USER
  command -v mysql >/dev/null 2>&1 || die "mysql client is required"
  MYSQL_PWD="${MYSQL_PASSWORD}" mysql \
    --protocol=TCP \
    --host="${MYSQL_HOST}" \
    --port="${MYSQL_PORT}" \
    --user="${MYSQL_USER}" \
    "${MYSQL_DATABASE}"
}

apply_schema() {
  [[ -f "${SCHEMA}" ]] || die "missing ${SCHEMA}"
  log "applying ${SCHEMA} to ${MYSQL_DATABASE}"
  mysql_cmd < "${SCHEMA}"
}

register_connectors() {
  local node="${NODE:-}"
  local connect_url="${KAFKA_CONNECT_URL:-}"
  [[ -n "${node}" && -n "${connect_url}" ]] || {
    log "KAFKA_CONNECT_URL/NODE not set; skipping connector registration"
    return 0
  }

  case "${node}" in
    windows|linux|x10) ;;
    *) die "NODE must be windows, linux or x10" ;;
  esac

  command -v curl >/dev/null 2>&1 || die "curl is required to register connectors"
  command -v jq >/dev/null 2>&1 || die "jq is required to register connectors"

  local file name config
  for file in "${DEPLOY}/connectors/source-mariadb-${node}.json" \
              "${DEPLOY}/connectors/sink-${node}-mutable.json" \
              "${DEPLOY}/connectors/sink-${node}-ledger.json"; do
    [[ -f "${file}" ]] || die "missing connector config: ${file}"
    name="$(jq -r '.name' "${file}")"
    config="$(jq -c '.config' "${file}")"
    log "registering connector ${name}"
    curl --fail --silent --show-error \
      --request PUT \
      --header 'content-type: application/json' \
      --data "${config}" \
      "${connect_url%/}/connectors/${name}/config" >/dev/null
  done
}

verify() {
  require MYSQL_HOST
  require MYSQL_USER
  command -v python3 >/dev/null 2>&1 || die "python3 is required"
  python3 "${ROOT}/scripts/recon_check.py"
}

if [[ "${CONFIG_ONLY}" == "1" ]]; then
  register_connectors
  verify
  log "config update passed"
  exit 0
fi

case "${MODE}" in
  install|upgrade)
    apply_schema
    register_connectors
    verify
    ;;
  verify)
    verify
    ;;
esac

log "gates passed"
