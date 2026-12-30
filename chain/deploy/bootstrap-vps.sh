#!/usr/bin/env bash
#
# Turn a fresh Debian 12 (or Ubuntu 22.04/24.04) VPS into a Loveriver node.
# The default profile is Entangle. Ember and Tide use their own users, paths,
# ports and units, and never change the live Entangle install.
#
#   sudo PROFILE=ember REPO_URL=https://github.com/you/fiatlord.git \
#        PEERS=203.0.113.10:20110 \
#        bash chain/deploy/bootstrap-vps.sh
#
# Safe to re-run: the wallet, env file and data directory are only created when
# missing, and code is fast-forwarded to the branch. Options, all optional:
#
#   PROFILE    entangle, ember or tide       (default: entangle)
#   REPO_URL   git remote to clone            (default: this repository)
#   BRANCH     branch to run                  (default: main)
#   NODE_USER  unprivileged service account   (profile default)
#   INSTALL_DIR checkout                      (profile default)
#   DATA_DIR   chain data                     (profile default)
#   FEE_DIR    fee-wallet keys                (default: $DATA_DIR/fee-wallets)
#   P2P_PORT   peer port                      (profile default)
#   RPC_PORT   API port                       (profile default)
#   MINER      1 to mine, 0 to follow only    (1 for Entangle, 0 for Ember/Tide)
#   PEERS      comma-separated host:port list (default: none)
#   EXPOSE_RPC 1 to open the API in ufw       (default: 0, loopback only)
#   FUSION_BIN runner for Fusion scripts      (profile default)
#   SNAPSHOT_DIR verified snapshot to restore (default: none)
#   SNAPSHOT_FORCE 1 to replace existing data (default: 0)
#
# Use --profile NAME to set the profile instead of the PROFILE variable.
# Use --dry-run to print the plan without changing anything.
#
# For a code-only update of an existing install (used by deploy-remote.sh):
#
#   UPDATE_ONLY=1 PROFILE=ember BRANCH=... EXPECTED_COMMIT=... \
#     sudo bash chain/deploy/bootstrap-vps.sh
#
# To migrate a live Ember or Tide install that has no .git directory:
#
#   UPDATE_ONLY=1 ADOPT_EXISTING=1 PROFILE=ember BRANCH=... EXPECTED_COMMIT=... \
#     sudo bash chain/deploy/bootstrap-vps.sh
#
# ADOPT_EXISTING keeps the old checkout as a sibling backup named
# ${INSTALL_DIR}.pre-adopt-<stamp>, verifies the fetched config genesis against
# the live config and chain, and replaces the install with a normal git checkout
# before the update runs. It is refused for Entangle and for incomplete installs.
#
# UPDATE_ONLY skips OS package installation, user/data/wallet setup, firewall
# changes and rewriting existing env values, so custom ports and peers survive.
# It still refreshes the selected profile's units and chain dependencies. On
# Ember and Tide, both a full install and an update also install/refresh the
# local follower and the monitor, backup, restore and heal services and timers,
# then enable the timers. A missing follower env file is created from the
# profile template; an existing follower env file is kept. The update also
# moves legacy checkout-local fee wallets into the data directory before the
# timer runs. EXPECTED_COMMIT makes the checkout fail closed if origin moved.
# For Ember and Tide, an update checks that the repo config has the same
# genesis as the live config and live chain before checkout, and refuses before
# changing files or restarting services when they differ.
# A failed update restores only that profile's checkout, units and service.
#
# BOOTSTRAP_TEST_ROOT is for the deploy tests only. It must be an absolute
# existing directory other than /, is allowed only with UPDATE_ONLY=1, and
# redirects every managed path under that directory so the adoption and
# rollback paths can be exercised without touching the host.
#
# Ember and Tide require an existing miner key before a full install. The
# script never creates a miner key for them. The other wallets are created by
# the operator from the launch plan before genesis.
#
# For a new Ember or Tide follower, create a snapshot on a synced node, copy
# the snapshot directory to the new server, and run the same full install with
# SNAPSHOT_DIR=/path/to/snapshot. The snapshot is verified against this
# profile's config before restore, so a wrong chain or genesis is refused.

set -euo pipefail

PROFILE="${PROFILE:-entangle}"
DRY_RUN="${DRY_RUN:-0}"

log() { printf '\n==> %s\n' "$*"; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }

usage() {
  cat <<'EOF'
Usage: bootstrap-vps.sh [--profile entangle|ember|tide] [--dry-run]

Environment options:
  PROFILE          entangle, ember or tide (default: entangle)
  REPO_URL         git remote to clone
  BRANCH           branch to run (default: main)
  UPDATE_ONLY      1 for a code-only update of an existing install
  ADOPT_EXISTING   1 to migrate an existing Ember/Tide checkout without .git
  EXPECTED_COMMIT  required commit for an update
  PEERS            comma-separated host:port list
  MINER            1 to mine, 0 to follow only
  EXPOSE_RPC       1 to open the API in ufw (default: 0)
  SNAPSHOT_DIR     snapshot directory to restore before first start
  SNAPSHOT_FORCE   1 to replace existing chain data (default: 0)
  --dry-run        print profile paths and units without changing anything
EOF
}

while (($#)); do
  case "$1" in
    --profile)
      [[ $# -ge 2 && -n "$2" ]] || { usage >&2; exit 2; }
      PROFILE="$2"
      shift 2
      ;;
    --profile=*)
      PROFILE="${1#*=}"
      shift
      ;;
    --adopt-existing)
      ADOPT_EXISTING=1
      shift
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      printf 'error: unknown option: %s\n' "$1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

load_profile() {
  case "${PROFILE}" in
    entangle)
      PROFILE_LABEL="Entangle"
      PROFILE_CHAIN_ID="loveriver-entangle-1"
      PROFILE_NATIVE_SYMBOL="NIGHTOWL"
      PROFILE_CONFIG_NAME="chain.config.json"
      PROFILE_SERVICE_USER="loveriver-entangle"
      PROFILE_INSTALL_DIR="/opt/loveriver-entangle"
      PROFILE_DATA_DIR="/var/lib/loveriver-entangle"
      PROFILE_FEE_DIR="/var/lib/loveriver-entangle/fee-wallets"
      PROFILE_CONF_DIR="/etc/loveriver-entangle"
      PROFILE_ENV_FILE="/etc/loveriver-entangle.env"
      PROFILE_P2P_PORT="20100"
      PROFILE_RPC_PORT="8545"
      PROFILE_EVM_PORT="8546"
      PROFILE_EVM_CHAIN_ID="7712"
      PROFILE_MINER="1"
      PROFILE_REDIS_PREFIX="loveriver:ratelimit"
      PROFILE_NODE_UNIT="loveriver-entangle.service"
      PROFILE_FEE_UNIT="loveriver-entangle-fee-burn.service"
      PROFILE_FEE_TIMER="loveriver-entangle-fee-burn.timer"
      PROFILE_FOLLOWER_UNIT=""
      PROFILE_MONITOR_UNIT=""
      PROFILE_MONITOR_TIMER=""
      PROFILE_BACKUP_UNIT=""
      PROFILE_BACKUP_TIMER=""
      PROFILE_RESTORE_UNIT=""
      PROFILE_RESTORE_TIMER=""
      PROFILE_HEAL_UNIT=""
      PROFILE_HEAL_TIMER=""
      PROFILE_FUSION_BIN="/usr/local/bin/loveriver-fusion"
      PROFILE_MAY_GENERATE_MINER_KEY=1
      ;;
    ember)
      PROFILE_LABEL="Ember"
      PROFILE_CHAIN_ID="loveriver-ember-1"
      PROFILE_NATIVE_SYMBOL="EMBR"
      PROFILE_CONFIG_NAME="ember.config.json"
      PROFILE_SERVICE_USER="loveriver-ember"
      PROFILE_INSTALL_DIR="/opt/loveriver-ember"
      PROFILE_DATA_DIR="/var/lib/loveriver-ember"
      PROFILE_FEE_DIR="/var/lib/loveriver-ember/fee-wallets"
      PROFILE_CONF_DIR="/etc/loveriver-ember"
      PROFILE_ENV_FILE="/etc/loveriver-ember.env"
      PROFILE_P2P_PORT="20110"
      PROFILE_RPC_PORT="8555"
      PROFILE_EVM_PORT="8556"
      PROFILE_EVM_CHAIN_ID="7713"
      PROFILE_MINER="0"
      PROFILE_REDIS_PREFIX="loveriver:ratelimit:ember"
      PROFILE_NODE_UNIT="loveriver-ember.service"
      PROFILE_FEE_UNIT="loveriver-ember-fee-burn.service"
      PROFILE_FEE_TIMER="loveriver-ember-fee-burn.timer"
      PROFILE_FOLLOWER_UNIT="loveriver-ember-follower.service"
      PROFILE_MONITOR_UNIT="loveriver-ember-monitor.service"
      PROFILE_MONITOR_TIMER="loveriver-ember-monitor.timer"
      PROFILE_BACKUP_UNIT="loveriver-ember-backup.service"
      PROFILE_BACKUP_TIMER="loveriver-ember-backup.timer"
      PROFILE_RESTORE_UNIT="loveriver-ember-restore.service"
      PROFILE_RESTORE_TIMER="loveriver-ember-restore.timer"
      PROFILE_HEAL_UNIT="loveriver-ember-heal.service"
      PROFILE_HEAL_TIMER="loveriver-ember-heal.timer"
      PROFILE_FUSION_BIN="/usr/local/bin/loveriver-ember-fusion"
      PROFILE_MAY_GENERATE_MINER_KEY=0
      ;;
    tide)
      PROFILE_LABEL="Tide"
      PROFILE_CHAIN_ID="loveriver-tide-1"
      PROFILE_NATIVE_SYMBOL="TIDE"
      PROFILE_CONFIG_NAME="tide.config.json"
      PROFILE_SERVICE_USER="loveriver-tide"
      PROFILE_INSTALL_DIR="/opt/loveriver-tide"
      PROFILE_DATA_DIR="/var/lib/loveriver-tide"
      PROFILE_FEE_DIR="/var/lib/loveriver-tide/fee-wallets"
      PROFILE_CONF_DIR="/etc/loveriver-tide"
      PROFILE_ENV_FILE="/etc/loveriver-tide.env"
      PROFILE_P2P_PORT="20120"
      PROFILE_RPC_PORT="8565"
      PROFILE_EVM_PORT="8566"
      PROFILE_EVM_CHAIN_ID="7714"
      PROFILE_MINER="0"
      PROFILE_REDIS_PREFIX="loveriver:ratelimit:tide"
      PROFILE_NODE_UNIT="loveriver-tide.service"
      PROFILE_FEE_UNIT="loveriver-tide-fee-burn.service"
      PROFILE_FEE_TIMER="loveriver-tide-fee-burn.timer"
      PROFILE_FOLLOWER_UNIT="loveriver-tide-follower.service"
      PROFILE_MONITOR_UNIT="loveriver-tide-monitor.service"
      PROFILE_MONITOR_TIMER="loveriver-tide-monitor.timer"
      PROFILE_BACKUP_UNIT="loveriver-tide-backup.service"
      PROFILE_BACKUP_TIMER="loveriver-tide-backup.timer"
      PROFILE_RESTORE_UNIT="loveriver-tide-restore.service"
      PROFILE_RESTORE_TIMER="loveriver-tide-restore.timer"
      PROFILE_HEAL_UNIT="loveriver-tide-heal.service"
      PROFILE_HEAL_TIMER="loveriver-tide-heal.timer"
      PROFILE_FUSION_BIN="/usr/local/bin/loveriver-tide-fusion"
      PROFILE_MAY_GENERATE_MINER_KEY=0
      ;;
    *)
      die "unknown profile ${PROFILE} (expected entangle, ember or tide)"
      ;;
  esac
}

load_profile

REPO_URL="${REPO_URL:-https://github.com/emeraldjewels4-rgb/fiatlord.git}"
BRANCH="${BRANCH:-main}"
NODE_USER="${NODE_USER:-${PROFILE_SERVICE_USER}}"
INSTALL_DIR="${INSTALL_DIR:-${PROFILE_INSTALL_DIR}}"
DATA_DIR="${DATA_DIR:-${PROFILE_DATA_DIR}}"
FEE_DIR="${FEE_DIR:-${DATA_DIR}/fee-wallets}"
CONF_DIR="${CONF_DIR:-${PROFILE_CONF_DIR}}"
# Resolve a relative fee directory the same way the CLI does: from the chain
# checkout, which is the timer's working directory.
case "${FEE_DIR}" in
  /*) ;;
  *) FEE_DIR="${INSTALL_DIR}/chain/${FEE_DIR}" ;;
esac
# Older installs created fee wallets beside the checkout, before the timer and
# its data-directory default existed.
LEGACY_FEE_DIR="${INSTALL_DIR}/chain/fee-wallets"
ENV_FILE="${ENV_FILE:-${PROFILE_ENV_FILE}}"
P2P_PORT="${P2P_PORT:-${PROFILE_P2P_PORT}}"
RPC_PORT="${RPC_PORT:-${PROFILE_RPC_PORT}}"
MINER="${MINER:-${PROFILE_MINER}}"
PEERS="${PEERS:-}"
EXPOSE_RPC="${EXPOSE_RPC:-0}"
FUSION_BIN="${FUSION_BIN:-${PROFILE_FUSION_BIN}}"
UPDATE_ONLY="${UPDATE_ONLY:-0}"
ADOPT_EXISTING="${ADOPT_EXISTING:-0}"
EXPECTED_COMMIT="${EXPECTED_COMMIT:-}"
SNAPSHOT_DIR="${SNAPSHOT_DIR:-}"
SNAPSHOT_FORCE="${SNAPSHOT_FORCE:-0}"
CONFIG_REL="chain/${PROFILE_CONFIG_NAME}"
FOLLOWER_ENV_FILE=""
FOLLOWER_DIR=""
BACKUP_DIR=""
PROFILE_RECOVERY_UNITS=()
PROFILE_RECOVERY_TIMERS=()
# deploy-remote.sh checks this marker before streaming an update. Keep it in
# sync with the remote interface: an older bootstrap must not be run with flags
# it would ignore and then perform a full reinstall.
REMOTE_DEPLOY_PROTOCOL=1

# Non-Entangle profiles use canonical paths and ports from their unit templates.
# Refuse overrides that could collide with another chain, especially Entangle.
if [[ "${PROFILE}" != "entangle" ]]; then
  [[ "${NODE_USER}" == "${PROFILE_SERVICE_USER}" ]] \
    || die "profile ${PROFILE} requires NODE_USER=${PROFILE_SERVICE_USER}"
  [[ "${INSTALL_DIR}" == "${PROFILE_INSTALL_DIR}" ]] \
    || die "profile ${PROFILE} requires INSTALL_DIR=${PROFILE_INSTALL_DIR}"
  [[ "${DATA_DIR}" == "${PROFILE_DATA_DIR}" ]] \
    || die "profile ${PROFILE} requires DATA_DIR=${PROFILE_DATA_DIR}"
  [[ "${FEE_DIR}" == "${PROFILE_FEE_DIR}" ]] \
    || die "profile ${PROFILE} requires FEE_DIR=${PROFILE_FEE_DIR}"
  [[ "${CONF_DIR}" == "${PROFILE_CONF_DIR}" ]] \
    || die "profile ${PROFILE} requires CONF_DIR=${PROFILE_CONF_DIR}"
  [[ "${ENV_FILE}" == "${PROFILE_ENV_FILE}" ]] \
    || die "profile ${PROFILE} requires ENV_FILE=${PROFILE_ENV_FILE}"
  [[ "${P2P_PORT}" == "${PROFILE_P2P_PORT}" ]] \
    || die "profile ${PROFILE} requires P2P_PORT=${PROFILE_P2P_PORT}"
  [[ "${RPC_PORT}" == "${PROFILE_RPC_PORT}" ]] \
    || die "profile ${PROFILE} requires RPC_PORT=${PROFILE_RPC_PORT}"
  case "${FUSION_BIN}" in
    /usr/local/bin/loveriver-fusion|/usr/local/bin/loveriver-ember-fusion|/usr/local/bin/loveriver-tide-fusion)
      [[ "${FUSION_BIN}" == "${PROFILE_FUSION_BIN}" ]] \
        || die "profile ${PROFILE} requires FUSION_BIN=${PROFILE_FUSION_BIN}"
      ;;
  esac
fi

# Ember and Tide also run the local follower and its recovery units. Entangle
# keeps only its node and fee-burn units; these variables stay empty for it.
if [[ -n "${PROFILE_FOLLOWER_UNIT}" ]]; then
  FOLLOWER_ENV_FILE="/etc/loveriver-${PROFILE}-follower.env"
  FOLLOWER_DIR="${DATA_DIR}/follower"
  BACKUP_DIR="/var/backups/loveriver-${PROFILE}"
  PROFILE_RECOVERY_UNITS=(
    "${PROFILE_FOLLOWER_UNIT}"
    "${PROFILE_MONITOR_UNIT}"
    "${PROFILE_MONITOR_TIMER}"
    "${PROFILE_BACKUP_UNIT}"
    "${PROFILE_BACKUP_TIMER}"
    "${PROFILE_RESTORE_UNIT}"
    "${PROFILE_RESTORE_TIMER}"
    "${PROFILE_HEAL_UNIT}"
    "${PROFILE_HEAL_TIMER}"
  )
  PROFILE_RECOVERY_TIMERS=(
    "${PROFILE_MONITOR_TIMER}"
    "${PROFILE_BACKUP_TIMER}"
    "${PROFILE_RESTORE_TIMER}"
    "${PROFILE_HEAL_TIMER}"
  )
fi

case "${UPDATE_ONLY}" in 0|1) ;; *) die "UPDATE_ONLY must be 0 or 1" ;; esac
case "${ADOPT_EXISTING}" in 0|1) ;; *) die "ADOPT_EXISTING must be 0 or 1" ;; esac
case "${MINER}" in 0|1) ;; *) die "MINER must be 0 or 1" ;; esac
case "${SNAPSHOT_FORCE}" in 0|1) ;; *) die "SNAPSHOT_FORCE must be 0 or 1" ;; esac
if [[ "${ADOPT_EXISTING}" == "1" && "${UPDATE_ONLY}" != "1" ]]; then
  die "ADOPT_EXISTING is only supported with UPDATE_ONLY=1"
fi
if [[ "${ADOPT_EXISTING}" == "1" && "${PROFILE}" == "entangle" ]]; then
  die "ADOPT_EXISTING is only supported for ember and tide profiles"
fi
if [[ -n "${SNAPSHOT_DIR}" && "${UPDATE_ONLY}" == "1" ]]; then
  die "SNAPSHOT_DIR is only supported on a full install; restore an existing node with snapshot.mjs"
fi

# Test-only sandbox: redirect every managed path under one temporary root.
# Refuse / and allow only the code-only update path, so the production install
# and normal update paths are unchanged.
TEST_ROOT=""
UNIT_DIR="/etc/systemd/system"
if [[ -n "${BOOTSTRAP_TEST_ROOT:-}" ]]; then
  TEST_ROOT="${BOOTSTRAP_TEST_ROOT%/}"
  [[ -n "${TEST_ROOT}" && "${TEST_ROOT}" == /* && -d "${TEST_ROOT}" ]] \
    || die "BOOTSTRAP_TEST_ROOT must be an absolute existing directory other than /"
  [[ "${UPDATE_ONLY}" == "1" ]] \
    || die "BOOTSTRAP_TEST_ROOT is only supported with UPDATE_ONLY=1"
  UNIT_DIR="${TEST_ROOT}${UNIT_DIR}"
  INSTALL_DIR="${TEST_ROOT}${INSTALL_DIR}"
  DATA_DIR="${TEST_ROOT}${DATA_DIR}"
  FEE_DIR="${TEST_ROOT}${FEE_DIR}"
  LEGACY_FEE_DIR="${TEST_ROOT}${LEGACY_FEE_DIR}"
  CONF_DIR="${TEST_ROOT}${CONF_DIR}"
  ENV_FILE="${TEST_ROOT}${ENV_FILE}"
  FUSION_BIN="${TEST_ROOT}${FUSION_BIN}"
  if [[ -n "${PROFILE_FOLLOWER_UNIT}" ]]; then
    FOLLOWER_ENV_FILE="${TEST_ROOT}${FOLLOWER_ENV_FILE}"
    FOLLOWER_DIR="${TEST_ROOT}${FOLLOWER_DIR}"
    BACKUP_DIR="${TEST_ROOT}${BACKUP_DIR}"
  fi
fi

if [[ "${DRY_RUN}" == "1" ]]; then
  if [[ "${PROFILE_MAY_GENERATE_MINER_KEY}" == "1" ]]; then
    WALLET_PLAN="generated if missing"
  else
    WALLET_PLAN="must exist before install"
  fi
  cat <<EOF
profile ${PROFILE}: ${PROFILE_CHAIN_ID} (${PROFILE_NATIVE_SYMBOL})
user ${NODE_USER}
install ${INSTALL_DIR}
data ${DATA_DIR}
config ${INSTALL_DIR}/${CONFIG_REL}
env ${ENV_FILE}
ports p2p ${P2P_PORT}, api ${RPC_PORT}
unit ${PROFILE_NODE_UNIT}
fee unit ${PROFILE_FEE_UNIT}
fee timer ${PROFILE_FEE_TIMER}
EOF
  if [[ -n "${PROFILE_FOLLOWER_UNIT}" ]]; then
    cat <<EOF
follower unit ${PROFILE_FOLLOWER_UNIT}
monitor unit ${PROFILE_MONITOR_UNIT}
monitor timer ${PROFILE_MONITOR_TIMER}
backup unit ${PROFILE_BACKUP_UNIT}
backup timer ${PROFILE_BACKUP_TIMER}
restore unit ${PROFILE_RESTORE_UNIT}
restore timer ${PROFILE_RESTORE_TIMER}
heal unit ${PROFILE_HEAL_UNIT}
heal timer ${PROFILE_HEAL_TIMER}
follower env ${FOLLOWER_ENV_FILE}
backup dir ${BACKUP_DIR}
EOF
  fi
  cat <<EOF
wallet ${CONF_DIR}/miner.json (${WALLET_PLAN})
fusion ${FUSION_BIN}
snapshot ${SNAPSHOT_DIR:-none}
writes: []
starts: []
EOF
  exit 0
fi

PREVIOUS_COMMIT=""
PREVIOUS_BRANCH=""
ADOPTED_BACKUP_DIR=""
UPDATE_APPLIED=0
FEE_TIMER_WAS_ENABLED=""
FEE_TIMER_WAS_ACTIVE=""
declare -A RECOVERY_UNIT_WAS_ENABLED=()
declare -A RECOVERY_UNIT_WAS_ACTIVE=()

env_value() {
  sed -n "s/^$1=//p" "${ENV_FILE}" | tail -n 1
}

dir_has_entries() {
  [[ -d "$1" ]] && find "$1" -mindepth 1 -maxdepth 1 -print -quit | grep -q .
}

health_port() {
  local configured
  configured="$(env_value CHAIN_RPC_PORT)"
  if [[ "${configured}" =~ ^[0-9]+$ ]]; then
    printf '%s' "${configured}"
  else
    printf '%s' "${RPC_PORT}"
  fi
}

health_ok() {
  local port
  port="$(health_port)"
  for _ in $(seq 1 30); do
    if curl -fsS "http://127.0.0.1:${port}/health" >/dev/null 2>&1; then return 0; fi
    sleep 1
  done
  return 1
}

# Refuse an Ember or Tide update that would replace the live config with a
# config for a different genesis. Runs before checkout, dependency install,
# unit changes or service restart, so a mismatch leaves every live file and
# service untouched.
verify_update_config_genesis() {
  local repo_dir commit live_config tmp_dir
  repo_dir="${1:-${INSTALL_DIR}}"
  commit="${2:-${FETCHED_COMMIT}}"
  live_config="${INSTALL_DIR}/${CONFIG_REL}"
  if [[ ! -f "${live_config}" ]]; then
    die "cannot verify ${PROFILE} config genesis: live config ${live_config} is missing; refusing to update"
  fi
  tmp_dir="$(mktemp -d)"
  if ! git -C "${repo_dir}" show "${commit}:${CONFIG_REL}" > "${tmp_dir}/repo.config.json"; then
    rm -rf "${tmp_dir}"
    die "cannot verify ${PROFILE} config genesis: fetched commit has no ${CONFIG_REL}; refusing to update"
  fi
  if ! git -C "${repo_dir}" show "${commit}:chain/deploy/check-config-genesis.mjs" > "${tmp_dir}/check-config-genesis.mjs"; then
    rm -rf "${tmp_dir}"
    die "cannot verify ${PROFILE} config genesis: fetched commit has no genesis checker; refusing to update"
  fi
  log "checking ${PROFILE} config genesis against the live genesis"
  if ! node "${tmp_dir}/check-config-genesis.mjs" \
    --profile "${PROFILE}" \
    --live "${live_config}" \
    --repo "${tmp_dir}/repo.config.json" \
    --data-dir "${DATA_DIR}"; then
    rm -rf "${tmp_dir}"
    die "refusing to overwrite ${PROFILE} config: repo genesis does not match live genesis"
  fi
  rm -rf "${tmp_dir}"
}

capture_recovery_unit_states() {
  (( ${#PROFILE_RECOVERY_UNITS[@]} > 0 )) || return 0
  local unit
  for unit in "${PROFILE_FOLLOWER_UNIT}" "${PROFILE_RECOVERY_TIMERS[@]}"; do
    RECOVERY_UNIT_WAS_ENABLED["${unit}"]="$(systemctl is-enabled "${unit}" 2>/dev/null || true)"
    RECOVERY_UNIT_WAS_ACTIVE["${unit}"]="$(systemctl is-active "${unit}" 2>/dev/null || true)"
  done
}

restore_recovery_units() {
  (( ${#PROFILE_RECOVERY_UNITS[@]} > 0 )) || return 0
  local unit
  for unit in "${PROFILE_RECOVERY_UNITS[@]}"; do
    if [[ -f "${INSTALL_DIR}/chain/deploy/${unit}" ]]; then
      install -m 0644 "${INSTALL_DIR}/chain/deploy/${unit}" "${UNIT_DIR}/${unit}"
    else
      systemctl stop "${unit}" >/dev/null 2>&1 || true
      systemctl disable "${unit}" >/dev/null 2>&1 || true
      rm -f "${UNIT_DIR}/${unit}"
    fi
  done
}

restore_recovery_unit_state() {
  (( ${#PROFILE_RECOVERY_UNITS[@]} > 0 )) || return 0
  local unit was_enabled was_active
  for unit in "${PROFILE_FOLLOWER_UNIT}" "${PROFILE_RECOVERY_TIMERS[@]}"; do
    [[ -f "${UNIT_DIR}/${unit}" ]] || continue
    was_enabled="${RECOVERY_UNIT_WAS_ENABLED[${unit}]:-}"
    was_active="${RECOVERY_UNIT_WAS_ACTIVE[${unit}]:-}"
    case "${was_enabled}" in
      enabled|enabled-runtime) systemctl enable "${unit}" >/dev/null 2>&1 || true ;;
      *) systemctl disable "${unit}" >/dev/null 2>&1 || true ;;
    esac
    if [[ "${was_active}" == "active" ]]; then
      systemctl restart "${unit}" >/dev/null 2>&1 || true
    else
      systemctl stop "${unit}" >/dev/null 2>&1 || true
    fi
  done
}

# Turn a live Ember/Tide install without git metadata into a normal checkout.
# The old directory is kept as a sibling backup and restored on any failure.
# Live env, wallet and chain data stay outside this directory and are untouched.
adopt_existing_checkout() {
  local parent stamp backup_dir new_dir fetched old_file rel
  parent="$(dirname "${INSTALL_DIR}")"
  stamp="$(date -u +%Y%m%dT%H%M%SZ)"
  backup_dir="${INSTALL_DIR}.pre-adopt-${stamp}"
  if [[ -e "${backup_dir}" ]]; then
    die "adoption backup path already exists: ${backup_dir}; nothing was changed"
  fi
  log "migrating ${PROFILE} install at ${INSTALL_DIR} to a git checkout"
  new_dir="$(mktemp -d "${parent}/.loveriver-${PROFILE}-adopt.XXXXXX")"
  if ! git clone --depth 1 --branch "${BRANCH}" "${REPO_URL}" "${new_dir}" >/dev/null; then
    rm -rf "${new_dir}"
    die "cannot clone ${REPO_URL} to migrate ${INSTALL_DIR}; nothing was changed"
  fi
  fetched="$(git -C "${new_dir}" rev-parse --verify 'HEAD^{commit}')"
  if [[ -n "${EXPECTED_COMMIT}" && "${fetched}" != "${EXPECTED_COMMIT}" ]]; then
    rm -rf "${new_dir}"
    die "origin/${BRANCH} is ${fetched}, expected ${EXPECTED_COMMIT}; nothing was changed"
  fi
  if ! ( verify_update_config_genesis "${new_dir}" "${fetched}" ); then
    rm -rf "${new_dir}"
    die "cannot migrate ${INSTALL_DIR}: fetched config genesis check failed; nothing was changed"
  fi
  # Capture service state before any directory move so a failed update after
  # migration can restore the original units and timers too.
  capture_recovery_unit_states
  if [[ -z "${FEE_TIMER_WAS_ENABLED}" ]]; then
    FEE_TIMER_WAS_ENABLED="$(systemctl is-enabled "${PROFILE_FEE_TIMER}" 2>/dev/null || true)"
    FEE_TIMER_WAS_ACTIVE="$(systemctl is-active "${PROFILE_FEE_TIMER}" 2>/dev/null || true)"
  fi
  # Preserve operator files that are not part of the new checkout. node_modules
  # is rebuilt from the lockfile by npm ci after migration.
  while IFS= read -r -d '' old_file; do
    rel="${old_file#"${INSTALL_DIR}/"}"
    if [[ ! -e "${new_dir}/${rel}" ]]; then
      mkdir -p "$(dirname "${new_dir}/${rel}")"
      cp -a "${old_file}" "${new_dir}/${rel}"
    fi
  done < <(find "${INSTALL_DIR}" -path "${INSTALL_DIR}/chain/node_modules" -prune -o -type f -print0)
  if ! mv "${INSTALL_DIR}" "${backup_dir}"; then
    rm -rf "${new_dir}"
    die "cannot move ${INSTALL_DIR} to ${backup_dir}; nothing was changed"
  fi
  if ! mv "${new_dir}" "${INSTALL_DIR}"; then
    mv "${backup_dir}" "${INSTALL_DIR}" || true
    rm -rf "${new_dir}"
    die "cannot install migrated checkout at ${INSTALL_DIR}; previous checkout restored"
  fi
  ADOPTED_BACKUP_DIR="${backup_dir}"
  UPDATE_APPLIED=1
  log "migrated ${INSTALL_DIR} to a git checkout; previous checkout saved at ${backup_dir}"
}

restore_checkout_services() {
  chown -R "${NODE_USER}:${NODE_USER}" "${INSTALL_DIR}"
  install -m 0644 "${INSTALL_DIR}/chain/deploy/${PROFILE_NODE_UNIT}" "${UNIT_DIR}/${PROFILE_NODE_UNIT}"
  if [[ -f "${INSTALL_DIR}/chain/deploy/${PROFILE_FEE_UNIT}" \
    && -f "${INSTALL_DIR}/chain/deploy/${PROFILE_FEE_TIMER}" ]]; then
    install -m 0644 "${INSTALL_DIR}/chain/deploy/${PROFILE_FEE_UNIT}" "${UNIT_DIR}/${PROFILE_FEE_UNIT}"
    install -m 0644 "${INSTALL_DIR}/chain/deploy/${PROFILE_FEE_TIMER}" "${UNIT_DIR}/${PROFILE_FEE_TIMER}"
    systemctl enable "${PROFILE_FEE_TIMER}" >/dev/null 2>&1 || true
  else
    systemctl disable --now "${PROFILE_FEE_TIMER}" >/dev/null 2>&1 || true
    rm -f "${UNIT_DIR}/${PROFILE_FEE_UNIT}" "${UNIT_DIR}/${PROFILE_FEE_TIMER}"
  fi
  restore_recovery_units
  systemctl daemon-reload
  if [[ "${FEE_TIMER_WAS_ENABLED}" == "enabled" || "${FEE_TIMER_WAS_ENABLED}" == "enabled-runtime" ]]; then
    systemctl enable "${PROFILE_FEE_TIMER}" >/dev/null 2>&1 || true
  fi
  if [[ "${FEE_TIMER_WAS_ACTIVE}" == "active" ]]; then
    systemctl start "${PROFILE_FEE_TIMER}" >/dev/null 2>&1 || true
  fi
  systemctl restart "${PROFILE_NODE_UNIT}"
  restore_recovery_unit_state
  if health_ok; then
    printf 'Previous checkout restored; the node is healthy again.\n'
  else
    printf 'Previous checkout restored, but the node still does not answer. Check:\n  journalctl -u %s -n 80 --no-pager\n' "${PROFILE_NODE_UNIT}"
  fi
}

restore_adopted_checkout() {
  set +e
  printf '\n==> update failed; restoring original pre-migration checkout from %s for profile %s\n' "${ADOPTED_BACKUP_DIR}" "${PROFILE}"
  local failed_dir="${INSTALL_DIR}.failed-adopt-$(date -u +%Y%m%dT%H%M%SZ)"
  if [[ -e "${failed_dir}" ]]; then failed_dir="${failed_dir}-$$"; fi
  if ! mv "${INSTALL_DIR}" "${failed_dir}"; then
    printf 'could not move failed checkout aside; original remains at %s\n' "${ADOPTED_BACKUP_DIR}" >&2
    return 1
  fi
  if ! mv "${ADOPTED_BACKUP_DIR}" "${INSTALL_DIR}"; then
    printf 'could not restore %s; moving failed checkout back\n' "${ADOPTED_BACKUP_DIR}" >&2
    mv "${failed_dir}" "${INSTALL_DIR}" || true
    return 1
  fi
  rm -rf "${failed_dir}"
  ADOPTED_BACKUP_DIR=""
  restore_checkout_services
}

restore_previous_checkout() {
  if [[ "${UPDATE_ONLY}" == "1" && -n "${ADOPTED_BACKUP_DIR}" ]]; then
    restore_adopted_checkout
    return $?
  fi
  [[ "${UPDATE_ONLY}" == "1" && -n "${PREVIOUS_COMMIT}" ]] || return 0
  set +e
  printf '\n==> update failed; restoring %s for profile %s\n' "${PREVIOUS_COMMIT}" "${PROFILE}"
  local restored=1
  if [[ -n "${PREVIOUS_BRANCH}" ]] \
    && git -C "${INSTALL_DIR}" checkout --force "${PREVIOUS_BRANCH}" \
    && git -C "${INSTALL_DIR}" reset --hard "${PREVIOUS_COMMIT}"; then
    restored=0
  fi
  if (( restored != 0 )); then
    git -C "${INSTALL_DIR}" checkout --force "${PREVIOUS_COMMIT}" && restored=0
  fi
  if (( restored != 0 )); then
    printf 'could not restore %s; leaving the checkout for inspection\n' "${PREVIOUS_COMMIT}" >&2
    return 1
  fi
  restore_checkout_services
}

rollback_on_exit() {
  local status=$?
  if [[ "${UPDATE_APPLIED}" == "1" ]]; then
    trap - EXIT
    restore_previous_checkout
  fi
  exit "${status}"
}

[[ "${EUID}" -eq 0 || -n "${TEST_ROOT}" ]] || die "run as root: sudo bash chain/deploy/bootstrap-vps.sh"

if [[ "${UPDATE_ONLY}" == "1" ]]; then
  trap rollback_on_exit EXIT
  for tool in git node npm systemctl curl; do
    command -v "${tool}" >/dev/null 2>&1 || die "UPDATE_ONLY needs ${tool} on the server"
  done
  if [[ ! -d "${INSTALL_DIR}/.git" ]]; then
    if [[ "${ADOPT_EXISTING}" != "1" ]]; then
      die "no git checkout at ${INSTALL_DIR}; run the full bootstrap first, or set ADOPT_EXISTING=1 for an Ember/Tide migration"
    fi
    [[ "${PROFILE}" == "ember" || "${PROFILE}" == "tide" ]] \
      || die "ADOPT_EXISTING is only supported for ember and tide profiles"
    [[ -d "${INSTALL_DIR}/chain" ]] \
      || die "no existing checkout at ${INSTALL_DIR}/chain; nothing to migrate"
    [[ -f "${INSTALL_DIR}/chain/package.json" && -f "${INSTALL_DIR}/chain/src/cli.ts" ]] \
      || die "existing install at ${INSTALL_DIR} does not look like a chain checkout; refusing to migrate"
    [[ -f "${INSTALL_DIR}/${CONFIG_REL}" ]] \
      || die "existing install is missing ${INSTALL_DIR}/${CONFIG_REL}; refusing to migrate"
  fi
  [[ -f "${ENV_FILE}" ]] || die "no ${ENV_FILE}; run the full bootstrap first"
  [[ -f "${CONF_DIR}/miner.json" ]] || die "no ${CONF_DIR}/miner.json; run the full bootstrap first"
  [[ "$(node -p 'Number(process.versions.node.split(".")[0])')" -ge 22 ]] || die "UPDATE_ONLY needs Node.js 22 or newer"
else
  if [[ "${PROFILE_MAY_GENERATE_MINER_KEY}" != "1" && ! -f "${CONF_DIR}/miner.json" ]]; then
    die "profile ${PROFILE} needs an existing miner key at ${CONF_DIR}/miner.json; create the profile wallets before installing"
  fi
  command -v apt-get >/dev/null 2>&1 || die "this script supports Debian/Ubuntu only"

  log "installing base packages"
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -qq
  apt-get install -y -qq ca-certificates curl git ufw python3 >/dev/null

  if ! command -v node >/dev/null 2>&1 || [[ "$(node -p 'Number(process.versions.node.split(".")[0])')" -lt 22 ]]; then
    log "installing Node.js 24"
    curl -fsSL https://deb.nodesource.com/setup_24.x | bash - >/dev/null
    apt-get install -y -qq nodejs >/dev/null
  fi
  log "node $(node --version)"
fi

command -v npm >/dev/null 2>&1 || die "npm is required to install the chain's EVM dependencies"

if ! id -u "${NODE_USER}" >/dev/null 2>&1; then
  if [[ "${UPDATE_ONLY}" == "1" ]]; then
    die "service user ${NODE_USER} does not exist; run the full bootstrap first"
  fi
  log "creating service user ${NODE_USER}"
  useradd --system --create-home --shell /usr/sbin/nologin "${NODE_USER}"
fi

log "fetching origin/${BRANCH}"
if [[ "${UPDATE_ONLY}" == "0" ]]; then
  mkdir -p "$(dirname "${INSTALL_DIR}")"
fi
if [[ "${UPDATE_ONLY}" == "1" && "${ADOPT_EXISTING}" == "1" && ! -d "${INSTALL_DIR}/.git" ]]; then
  adopt_existing_checkout
fi
if [[ -d "${INSTALL_DIR}/.git" ]]; then
  if [[ "${UPDATE_ONLY}" == "1" ]]; then
    PREVIOUS_COMMIT="$(git -C "${INSTALL_DIR}" rev-parse HEAD)"
    PREVIOUS_BRANCH="$(git -C "${INSTALL_DIR}" symbolic-ref --quiet --short HEAD || true)"
  fi
  # `--add` appends on every run, so only add the path the first time.
  SAFE_DIRECTORIES="$(git config --global --get-all safe.directory || true)"
  if ! grep -Fxq "${INSTALL_DIR}" <<<"${SAFE_DIRECTORIES}"; then
    git config --global --add safe.directory "${INSTALL_DIR}"
  fi
  git -C "${INSTALL_DIR}" fetch --depth 1 origin "${BRANCH}"
  FETCHED_COMMIT="$(git -C "${INSTALL_DIR}" rev-parse --verify 'FETCH_HEAD^{commit}')"
  if [[ -n "${EXPECTED_COMMIT}" && "${FETCHED_COMMIT}" != "${EXPECTED_COMMIT}" ]]; then
    die "origin/${BRANCH} is ${FETCHED_COMMIT}, expected ${EXPECTED_COMMIT}; nothing was checked out"
  fi
  if [[ "${UPDATE_ONLY}" == "1" && ( "${PROFILE}" == "ember" || "${PROFILE}" == "tide" ) ]]; then
    verify_update_config_genesis
  fi
  if [[ "${UPDATE_ONLY}" == "1" ]]; then
    capture_recovery_unit_states
    UPDATE_APPLIED=1
  fi
  git -C "${INSTALL_DIR}" checkout "${BRANCH}"
  git -C "${INSTALL_DIR}" reset --hard "${FETCHED_COMMIT}"
  if [[ -n "${EXPECTED_COMMIT}" ]]; then
    ACTUAL_COMMIT="$(git -C "${INSTALL_DIR}" rev-parse HEAD)"
    [[ "${ACTUAL_COMMIT}" == "${EXPECTED_COMMIT}" ]] || die "checkout is ${ACTUAL_COMMIT}, expected ${EXPECTED_COMMIT}"
  fi
else
  [[ "${UPDATE_ONLY}" == "1" ]] && die "no git checkout at ${INSTALL_DIR}; run the full bootstrap first"
  git clone --depth 1 --branch "${BRANCH}" "${REPO_URL}" "${INSTALL_DIR}"
fi
log "installing chain dependencies"
( cd "${INSTALL_DIR}/chain" && npm ci --omit=dev --no-audit --no-fund )
chown -R "${NODE_USER}:${NODE_USER}" "${INSTALL_DIR}"

# Fusion is the dependency-free interpreter in this checkout. The node keeps it
# so a script can be run on the host without another toolchain, through one
# fixed path per profile. It stays outside the chain: nothing in chain/src
# imports it, and the runner only reads the script it is given.
log "installing the Fusion interpreter"
if ! command -v python3 >/dev/null 2>&1; then
  if [[ "${UPDATE_ONLY}" == "1" ]]; then
    die "python3 is missing; Fusion needs it: apt-get install -y python3"
  fi
  apt-get install -y -qq python3 >/dev/null
fi
cat > "${FUSION_BIN}" <<WRAP
#!/bin/sh
# Run a Fusion script with the interpreter that ships in this node's checkout.
#   ${FUSION_BIN##*/} script.fusion
cd "${INSTALL_DIR}" || exit 1
exec python3 -m fusion "\$@"
WRAP
chmod 0755 "${FUSION_BIN}"
if ! ( cd "${INSTALL_DIR}" && python3 -m fusion -e 'print("fusion ok")' ) >/dev/null 2>&1; then
  die "Fusion does not run from ${INSTALL_DIR}; check python3 and the checkout"
fi
printf 'fusion: %s runs %s/fusion\n' "${FUSION_BIN}" "${INSTALL_DIR}"

if [[ "${UPDATE_ONLY}" == "0" ]]; then
  log "preparing data and config directories"
  mkdir -p "${DATA_DIR}" "${CONF_DIR}" "${FEE_DIR}"
  chown -R "${NODE_USER}:${NODE_USER}" "${DATA_DIR}" "${FEE_DIR}"
  chmod 750 "${DATA_DIR}"
  chmod 700 "${FEE_DIR}"

  # The service user has to traverse the config directory and read its key, so
  # the directory is root-owned but group-readable by the service group. Without
  # the group bit the unit starts as the service user and cannot reach miner.json.
  chown "root:${NODE_USER}" "${CONF_DIR}"
  chmod 750 "${CONF_DIR}"
fi

if [[ ! -f "${CONF_DIR}/miner.json" ]]; then
  if [[ "${UPDATE_ONLY}" == "1" ]]; then
    die "no ${CONF_DIR}/miner.json; run the full bootstrap first"
  fi
  if [[ "${PROFILE_MAY_GENERATE_MINER_KEY}" != "1" ]]; then
    die "profile ${PROFILE} needs an existing miner key at ${CONF_DIR}/miner.json; create the profile wallets before installing"
  fi
  log "generating a wallet for this node"
  ( cd "${INSTALL_DIR}/chain" && node src/cli.ts wallet new --out "${CONF_DIR}/miner.json" )
else
  log "keeping the existing wallet at ${CONF_DIR}/miner.json"
fi

if [[ "${UPDATE_ONLY}" == "0" ]]; then
  # Also repairs an install made by an older version of this script, where the
  # wallet was 0600 inside a directory the service user could not enter. Updates
  # leave an existing wallet's ownership and mode alone.
  chown "root:${NODE_USER}" "${CONF_DIR}/miner.json"
  chmod 640 "${CONF_DIR}/miner.json"
fi

ADDRESS="$(node -e 'process.stdout.write(JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).address)' "${CONF_DIR}/miner.json")"

if [[ "${UPDATE_ONLY}" == "1" ]]; then
  [[ -f "${ENV_FILE}" ]] || die "UPDATE_ONLY needs ${ENV_FILE}; run the full bootstrap first"
  log "keeping ${ENV_FILE}"
else
  log "writing ${ENV_FILE}"
  if [[ "${PROFILE}" == "entangle" ]]; then
    cat > "${ENV_FILE}" <<EOF
CHAIN_CONFIG=${INSTALL_DIR}/${CONFIG_REL}
CHAIN_DATA_DIR=${DATA_DIR}
CHAIN_P2P_HOST=0.0.0.0
CHAIN_P2P_PORT=${P2P_PORT}
CHAIN_P2P_PEERS=${PEERS}
CHAIN_RPC_HOST=127.0.0.1
CHAIN_RPC_PORT=${RPC_PORT}
CHAIN_RPC_MINE=0
CHAIN_MINE=${MINER}
CHAIN_MINER_KEY=${CONF_DIR}/miner.json
CHAIN_LOG_LEVEL=info
CHAIN_FEES_DIR=${FEE_DIR}
CHAIN_FEE_BURN_EVM_RPC=https://robinhood-mainnet.gateway.tatum.io
# Fiat quotes: the shipped chain.config.json sets fiat.enabled true. Set
# CHAIN_FIAT_ENABLED=0 to turn the node's fiat endpoints off.
CHAIN_FIAT_ENABLED=1
# Fee-bearing LI.FI quotes need LIFI_INTEGRATOR set to the desk's verified
# integrator id. Without it those quotes fail closed with lifi_integrator_missing.
# LIFI_INTEGRATOR=
EOF
  else
    cat > "${ENV_FILE}" <<EOF
CHAIN_CONFIG=${INSTALL_DIR}/${CONFIG_REL}
CHAIN_DATA_DIR=${DATA_DIR}
CHAIN_P2P_HOST=0.0.0.0
CHAIN_P2P_PORT=${P2P_PORT}
CHAIN_P2P_PEERS=${PEERS}
CHAIN_RPC_HOST=127.0.0.1
CHAIN_RPC_PORT=${RPC_PORT}
CHAIN_RPC_MINE=0
CHAIN_MINE=${MINER}
CHAIN_MINER_KEY=${CONF_DIR}/miner.json
CHAIN_LOG_LEVEL=info
CHAIN_FEES_DIR=${FEE_DIR}
CHAIN_FEE_BURN_EVM_RPC=https://robinhood-mainnet.gateway.tatum.io
# Keep the AUD reference quote endpoint enabled for Ember and Tide.
CHAIN_FIAT_ENABLED=1
CHAIN_EVM_RPC_ENABLED=0
CHAIN_EVM_RPC_HOST=127.0.0.1
CHAIN_EVM_RPC_PORT=${PROFILE_EVM_PORT}
CHAIN_EVM_CHAIN_ID=${PROFILE_EVM_CHAIN_ID}
CHAIN_RATE_LIMIT_REDIS_PREFIX=${PROFILE_REDIS_PREFIX}
EOF
  fi
  chmod 600 "${ENV_FILE}"
  chown root:root "${ENV_FILE}"
fi

# Existing Entangle installs predate the timer's fee-wallet directory. Keep
# their configured path when it exists. If it does not, move any legacy
# checkout-local wallets into the data directory before recording it, so the
# timer cannot start against an empty directory and strand the old keys.
if [[ "${UPDATE_ONLY}" == "1" ]]; then
  ENV_FEE_DIR="$(env_value CHAIN_FEES_DIR)"
  if [[ -n "${ENV_FEE_DIR}" ]]; then
    FEE_DIR="${ENV_FEE_DIR}"
    case "${FEE_DIR}" in
      /*) ;;
      *) FEE_DIR="${INSTALL_DIR}/chain/${FEE_DIR}" ;;
    esac
  elif [[ "${PROFILE}" == "entangle" ]] && dir_has_entries "${LEGACY_FEE_DIR}" && [[ "${FEE_DIR}" != "${LEGACY_FEE_DIR}" ]]; then
    if dir_has_entries "${FEE_DIR}"; then
      die "both ${LEGACY_FEE_DIR} and ${FEE_DIR} contain fee wallets; set CHAIN_FEES_DIR in ${ENV_FILE} to the one to keep"
    fi
    FEE_TIMER_WAS_ENABLED="$(systemctl is-enabled "${PROFILE_FEE_TIMER}" 2>/dev/null || true)"
    FEE_TIMER_WAS_ACTIVE="$(systemctl is-active "${PROFILE_FEE_TIMER}" 2>/dev/null || true)"
    systemctl stop "${PROFILE_FEE_TIMER}" >/dev/null 2>&1 || true
    if systemctl is-active --quiet "${PROFILE_FEE_UNIT}" 2>/dev/null; then
      die "the monthly fee burn is running; wait for it to finish and rerun the update"
    fi
    log "migrating fee wallets from ${LEGACY_FEE_DIR} to ${FEE_DIR}"
    mkdir -p "$(dirname "${FEE_DIR}")"
    if [[ -e "${FEE_DIR}" ]]; then
      rmdir "${FEE_DIR}" || die "cannot replace ${FEE_DIR}; it is not an empty directory"
    fi
    mv "${LEGACY_FEE_DIR}" "${FEE_DIR}"
    chown -R "${NODE_USER}:${NODE_USER}" "${FEE_DIR}"
    chmod 700 "${FEE_DIR}"
    printf '\nCHAIN_FEES_DIR=%s\n' "${FEE_DIR}" >> "${ENV_FILE}"
  else
    printf '\nCHAIN_FEES_DIR=%s\n' "${FEE_DIR}" >> "${ENV_FILE}"
  fi
fi
mkdir -p "${FEE_DIR}"
chown -R "${NODE_USER}:${NODE_USER}" "${FEE_DIR}"
chmod 700 "${FEE_DIR}"

# The local follower and its recovery timers must be able to start after a full
# install or an update. Keep an existing follower env file; create it from the
# checked-in profile template only when it is missing.
if [[ -n "${PROFILE_FOLLOWER_UNIT}" ]]; then
  log "preparing ${PROFILE} follower and recovery paths"
  mkdir -p "${FOLLOWER_DIR}" "${FOLLOWER_DIR}/fee-wallets" "${BACKUP_DIR}"
  chown "${NODE_USER}:${NODE_USER}" "${FOLLOWER_DIR}" "${FOLLOWER_DIR}/fee-wallets" "${BACKUP_DIR}"
  chmod 700 "${FOLLOWER_DIR}" "${FOLLOWER_DIR}/fee-wallets" "${BACKUP_DIR}"
  if [[ ! -f "${FOLLOWER_ENV_FILE}" ]]; then
    FOLLOWER_ENV_TEMPLATE="${INSTALL_DIR}/chain/deploy/loveriver-${PROFILE}-follower.env"
    [[ -f "${FOLLOWER_ENV_TEMPLATE}" ]] || die "missing follower env template: ${FOLLOWER_ENV_TEMPLATE}"
    install -m 0600 "${FOLLOWER_ENV_TEMPLATE}" "${FOLLOWER_ENV_FILE}"
  fi
  chown root:root "${FOLLOWER_ENV_FILE}"
  chmod 600 "${FOLLOWER_ENV_FILE}"
fi

# The service reads these from the env file, so use the file rather than the
# bootstrap defaults for the health check and summary (important on updates).
ENV_RPC_PORT="$(env_value CHAIN_RPC_PORT)"
if [[ "${ENV_RPC_PORT}" =~ ^[0-9]+$ ]]; then RPC_PORT="${ENV_RPC_PORT}"; fi
ENV_P2P_PORT="$(env_value CHAIN_P2P_PORT)"
if [[ "${ENV_P2P_PORT}" =~ ^[0-9]+$ ]]; then P2P_PORT="${ENV_P2P_PORT}"; fi
ENV_MINER="$(env_value CHAIN_MINE)"
if [[ "${ENV_MINER}" == "0" || "${ENV_MINER}" == "1" ]]; then MINER="${ENV_MINER}"; fi

if [[ -n "${SNAPSHOT_DIR}" ]]; then
  [[ -d "${SNAPSHOT_DIR}" ]] || die "snapshot directory ${SNAPSHOT_DIR} does not exist"
  log "restoring chain snapshot into ${DATA_DIR}"
  if systemctl is-active --quiet "${PROFILE_NODE_UNIT}" 2>/dev/null; then
    systemctl stop "${PROFILE_NODE_UNIT}" || die "cannot stop ${PROFILE_NODE_UNIT} before snapshot restore"
  fi
  SNAPSHOT_RESTORE_ARGS=(
    restore "${SNAPSHOT_DIR}" "${DATA_DIR}"
    --config "${INSTALL_DIR}/${CONFIG_REL}"
  )
  if [[ "${SNAPSHOT_FORCE}" == "1" ]]; then
    SNAPSHOT_RESTORE_ARGS+=(--force)
  fi
  ( cd "${INSTALL_DIR}/chain" && node scripts/snapshot.mjs "${SNAPSHOT_RESTORE_ARGS[@]}" )
  chown -R "${NODE_USER}:${NODE_USER}" "${DATA_DIR}"
  log "snapshot restored; the node will replay it and fetch only newer blocks"
fi

log "installing ${PROFILE} systemd units"
install -m 0644 "${INSTALL_DIR}/chain/deploy/${PROFILE_NODE_UNIT}" "${UNIT_DIR}/${PROFILE_NODE_UNIT}"
install -m 0644 "${INSTALL_DIR}/chain/deploy/${PROFILE_FEE_UNIT}" "${UNIT_DIR}/${PROFILE_FEE_UNIT}"
install -m 0644 "${INSTALL_DIR}/chain/deploy/${PROFILE_FEE_TIMER}" "${UNIT_DIR}/${PROFILE_FEE_TIMER}"
if [[ -n "${PROFILE_FOLLOWER_UNIT}" ]]; then
  install -m 0644 "${INSTALL_DIR}/chain/deploy/${PROFILE_FOLLOWER_UNIT}" "${UNIT_DIR}/${PROFILE_FOLLOWER_UNIT}"
  install -m 0644 "${INSTALL_DIR}/chain/deploy/${PROFILE_MONITOR_UNIT}" "${UNIT_DIR}/${PROFILE_MONITOR_UNIT}"
  install -m 0644 "${INSTALL_DIR}/chain/deploy/${PROFILE_MONITOR_TIMER}" "${UNIT_DIR}/${PROFILE_MONITOR_TIMER}"
  install -m 0644 "${INSTALL_DIR}/chain/deploy/${PROFILE_BACKUP_UNIT}" "${UNIT_DIR}/${PROFILE_BACKUP_UNIT}"
  install -m 0644 "${INSTALL_DIR}/chain/deploy/${PROFILE_BACKUP_TIMER}" "${UNIT_DIR}/${PROFILE_BACKUP_TIMER}"
  install -m 0644 "${INSTALL_DIR}/chain/deploy/${PROFILE_RESTORE_UNIT}" "${UNIT_DIR}/${PROFILE_RESTORE_UNIT}"
  install -m 0644 "${INSTALL_DIR}/chain/deploy/${PROFILE_RESTORE_TIMER}" "${UNIT_DIR}/${PROFILE_RESTORE_TIMER}"
  install -m 0644 "${INSTALL_DIR}/chain/deploy/${PROFILE_HEAL_UNIT}" "${UNIT_DIR}/${PROFILE_HEAL_UNIT}"
  install -m 0644 "${INSTALL_DIR}/chain/deploy/${PROFILE_HEAL_TIMER}" "${UNIT_DIR}/${PROFILE_HEAL_TIMER}"
fi
systemctl daemon-reload
systemctl enable "${PROFILE_NODE_UNIT}" >/dev/null
systemctl restart "${PROFILE_NODE_UNIT}"
systemctl enable --now "${PROFILE_FEE_TIMER}" >/dev/null

if [[ "${UPDATE_ONLY}" == "0" ]]; then
  log "configuring the firewall"
  ufw allow 22/tcp >/dev/null 2>&1 || true
  ufw allow "${P2P_PORT}/tcp" >/dev/null
  if [[ "${EXPOSE_RPC}" == "1" ]]; then
    ufw allow "${RPC_PORT}/tcp" >/dev/null
  fi
  ufw --force enable >/dev/null
fi

log "waiting for the node"
if ! health_ok; then
  printf '\nThe service did not answer yet. Check:\n  journalctl -u %s -n 80 --no-pager\n' "${PROFILE_NODE_UNIT}"
  exit 1
fi

# Start the local follower only after its seed is healthy. On an update the
# restart makes the follower load the new checkout, then the timers are enabled
# so monitor, backup, drill and self-heal jobs run without manual steps.
if [[ -n "${PROFILE_FOLLOWER_UNIT}" ]]; then
  log "starting ${PROFILE} follower and recovery timers"
  systemctl enable "${PROFILE_FOLLOWER_UNIT}" >/dev/null
  systemctl restart "${PROFILE_FOLLOWER_UNIT}"
  systemctl enable --now "${PROFILE_MONITOR_TIMER}" >/dev/null
  systemctl enable --now "${PROFILE_BACKUP_TIMER}" >/dev/null
  systemctl enable --now "${PROFILE_RESTORE_TIMER}" >/dev/null
  systemctl enable --now "${PROFILE_HEAL_TIMER}" >/dev/null
fi
if [[ "${UPDATE_ONLY}" == "1" ]]; then
  UPDATE_APPLIED=0
  trap - EXIT
fi

FIREWALL_NOTE=" (open in ufw)"
WALLET_NOTE="(root:${NODE_USER}, 0640)"
if [[ "${UPDATE_ONLY}" == "1" ]]; then
  FIREWALL_NOTE=""
  WALLET_NOTE="(unchanged)"
fi

cat <<EOF

============================================================
Loveriver ${PROFILE_LABEL} node is running.

  chain        ${PROFILE_CHAIN_ID} (${PROFILE_NATIVE_SYMBOL})
  address      ${ADDRESS}
  p2p          ********:${P2P_PORT}${FIREWALL_NOTE}
  api          http://127.0.0.1:${RPC_PORT}/api/status (loopback only)
  data         ${DATA_DIR}
  fee wallets  ${FEE_DIR} (monthly burn timer)
  wallet       ${CONF_DIR}/miner.json ${WALLET_NOTE}
  mining       ${MINER}
  fusion       ${FUSION_BIN} (a Fusion script: ${FUSION_BIN##*/} script.fusion)

  systemctl status ${PROFILE_NODE_UNIT}
  systemctl list-timers ${PROFILE_FEE_TIMER}
  journalctl -u ${PROFILE_NODE_UNIT} -f
  curl -s http://127.0.0.1:${RPC_PORT}/api/status

Fund the address above, or let it mine its own block rewards.
Back up ${CONF_DIR}/miner.json: it is the only copy of this node's key.

To join this chain from another VPS, run the same script with:
  PROFILE=${PROFILE} PEERS=<this-server-public-ip>:${P2P_PORT}
============================================================
EOF
