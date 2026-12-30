#!/usr/bin/env bash
# Update Ember or Tide followers in small batches and pause on bad health.
#
# Usage:
#   bash chain/deploy/rollout-followers.sh --profile ember \
#     --hosts root@seed-host,root@follower-host [options]
#
# Options:
#   --profile NAME          ember or tide (required)
#   --branch NAME           branch to deploy (passed to deploy-remote.sh)
#   --hosts LIST            comma-separated SSH targets
#   --hosts-file FILE       file with one SSH target per line (# comments allowed)
#   --batch-size N          hosts per batch (default 1)
#   --pause-seconds N       wait between deploy and health check (default 30)
#   --max-lag-blocks N      maximum follower lag after each batch (default 10)
#   --max-restarts N        maximum NRestarts increase per batch (default 2)
#   --identity FILE         SSH private key (passed to deploy-remote.sh and ssh)
#   --port PORT             SSH port
#   --ssh-option OPT        extra ssh -o option; repeatable
#   --no-sudo               SSH login is root; do not prefix remote commands with sudo
#   --no-push               require origin to already have the commit
#   --dry-run               print batches and checks without pushing or connecting
#   -h, --help              show this help
#
# After each batch the script checks every follower deployed so far with
# chain-monitor.mjs (sync lag, peers, health) and checks the follower unit's
# systemd restart count. If any follower lags, loses peers, or restarts too
# often, the rollout stops before the next batch and exits non-zero. Re-run with
# the remaining hosts after fixing the problem; nothing resumes automatically.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEPLOY_REMOTE_BIN="${DEPLOY_REMOTE_BIN:-${SCRIPT_DIR}/deploy-remote.sh}"
SSH_BIN="${SSH_BIN:-ssh}"

die() { printf 'error: %s\n' "$*" >&2; exit 1; }
log() { printf '\n==> %s\n' "$*"; }

usage() {
  sed -n '2,31p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
}

PROFILE=""
BRANCH=""
HOSTS_VALUE=""
HOSTS_FILE=""
BATCH_SIZE=1
PAUSE_SECONDS=30
MAX_LAG_BLOCKS=10
MAX_RESTARTS=2
SSH_IDENTITY=""
SSH_PORT=""
SSH_OPTIONS=()
NO_SUDO=0
NO_PUSH=0
DRY_RUN=0

while (($#)); do
  case "$1" in
    --profile) [[ $# -ge 2 && -n "$2" ]] || die "--profile needs a value"; PROFILE="$2"; shift 2 ;;
    --branch) [[ $# -ge 2 && -n "$2" ]] || die "--branch needs a value"; BRANCH="$2"; shift 2 ;;
    --hosts) [[ $# -ge 2 && -n "$2" ]] || die "--hosts needs a value"; HOSTS_VALUE="${HOSTS_VALUE:+${HOSTS_VALUE},}$2"; shift 2 ;;
    --hosts-file) [[ $# -ge 2 && -n "$2" ]] || die "--hosts-file needs a value"; HOSTS_FILE="$2"; shift 2 ;;
    --batch-size) [[ $# -ge 2 && -n "$2" ]] || die "--batch-size needs a value"; BATCH_SIZE="$2"; shift 2 ;;
    --pause-seconds) [[ $# -ge 2 && -n "$2" ]] || die "--pause-seconds needs a value"; PAUSE_SECONDS="$2"; shift 2 ;;
    --max-lag-blocks) [[ $# -ge 2 && -n "$2" ]] || die "--max-lag-blocks needs a value"; MAX_LAG_BLOCKS="$2"; shift 2 ;;
    --max-restarts) [[ $# -ge 2 && -n "$2" ]] || die "--max-restarts needs a value"; MAX_RESTARTS="$2"; shift 2 ;;
    --identity) [[ $# -ge 2 && -n "$2" ]] || die "--identity needs a value"; SSH_IDENTITY="$2"; shift 2 ;;
    --port) [[ $# -ge 2 && -n "$2" ]] || die "--port needs a value"; SSH_PORT="$2"; shift 2 ;;
    --ssh-option) [[ $# -ge 2 && -n "$2" ]] || die "--ssh-option needs a value"; SSH_OPTIONS+=("$2"); shift 2 ;;
    --no-sudo) NO_SUDO=1; shift ;;
    --no-push) NO_PUSH=1; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) die "unknown option: $1 (try --help)" ;;
  esac
done

case "$PROFILE" in
  ember|tide) ;;
  entangle) die "--profile entangle is not a follower rollout profile; use ember or tide" ;;
  *) die "unknown profile ${PROFILE} (expected ember or tide)" ;;
esac
[[ "$BATCH_SIZE" =~ ^[1-9][0-9]*$ ]] || die "--batch-size must be a positive integer"
[[ "$PAUSE_SECONDS" =~ ^[0-9]+$ ]] || die "--pause-seconds must be a non-negative integer"
[[ "$MAX_LAG_BLOCKS" =~ ^[0-9]+$ ]] || die "--max-lag-blocks must be a non-negative integer"
[[ "$MAX_RESTARTS" =~ ^[0-9]+$ ]] || die "--max-restarts must be a non-negative integer"
[[ -z "$SSH_PORT" || "$SSH_PORT" =~ ^[0-9]+$ ]] || die "--port must be a number"

declare -a HOSTS_ARRAY=()
if [[ -n "$HOSTS_VALUE" ]]; then
  IFS=',' read -ra RAW_HOSTS <<<"$HOSTS_VALUE"
  for host in "${RAW_HOSTS[@]}"; do
    host="${host//[[:space:]]/}"
    [[ -n "$host" ]] && HOSTS_ARRAY+=("$host")
  done
fi
if [[ -n "$HOSTS_FILE" ]]; then
  [[ -f "$HOSTS_FILE" ]] || die "hosts file not found: ${HOSTS_FILE}"
  while IFS= read -r line || [[ -n "$line" ]]; do
    line="${line%%#*}"
    line="${line//[[:space:]]/}"
    [[ -n "$line" ]] && HOSTS_ARRAY+=("$line")
  done <"$HOSTS_FILE"
fi
(( ${#HOSTS_ARRAY[@]} > 0 )) || die "pass --hosts LIST or --hosts-file FILE"
declare -A SEEN_HOSTS=()
for host in "${HOSTS_ARRAY[@]}"; do
  [[ -n "${SEEN_HOSTS[$host]:-}" ]] && die "duplicate host: ${host}"
  SEEN_HOSTS["$host"]=1
done

DEPLOY_ARGS=(--profile "$PROFILE")
[[ -n "$BRANCH" ]] && DEPLOY_ARGS+=(--branch "$BRANCH")
[[ -n "$SSH_IDENTITY" ]] && DEPLOY_ARGS+=(--identity "$SSH_IDENTITY")
[[ -n "$SSH_PORT" ]] && DEPLOY_ARGS+=(--port "$SSH_PORT")
for option in "${SSH_OPTIONS[@]}"; do DEPLOY_ARGS+=(--ssh-option "$option"); done
[[ "$NO_SUDO" == "1" ]] && DEPLOY_ARGS+=(--no-sudo)

SSH_CHECK_ARGS=(-T -o ConnectTimeout=10 -o BatchMode=yes)
[[ -n "$SSH_IDENTITY" ]] && SSH_CHECK_ARGS+=(-i "$SSH_IDENTITY")
[[ -n "$SSH_PORT" ]] && SSH_CHECK_ARGS+=(-p "$SSH_PORT")
for option in "${SSH_OPTIONS[@]}"; do SSH_CHECK_ARGS+=(-o "$option"); done
REMOTE_PREFIX="sudo "
[[ "$NO_SUDO" == "1" ]] && REMOTE_PREFIX=""

FOLLOWER_UNIT="loveriver-${PROFILE}-follower.service"
MONITOR_SCRIPT="/opt/loveriver-${PROFILE}/chain/scripts/chain-monitor.mjs"
HEALTH_COMMAND="${REMOTE_PREFIX}node ${MONITOR_SCRIPT} --chain ${PROFILE} --max-lag-blocks ${MAX_LAG_BLOCKS} --skip-backup --min-free-disk 0 --state-dir /tmp/loveriver-rollout-check"
RESTART_COMMAND="${REMOTE_PREFIX}systemctl show -p NRestarts --value ${FOLLOWER_UNIT} 2>/dev/null || echo 0"

if [[ "$DRY_RUN" == "1" ]]; then
  log "dry run: profile ${PROFILE}, ${#HOSTS_ARRAY[@]} host(s), batch size ${BATCH_SIZE}"
  batch=0
  index=0
  while (( index < ${#HOSTS_ARRAY[@]} )); do
    batch=$((batch + 1))
    end=$((index + BATCH_SIZE))
    (( end > ${#HOSTS_ARRAY[@]} )) && end=${#HOSTS_ARRAY[@]}
    printf '  batch %d: %s\n' "$batch" "${HOSTS_ARRAY[*]:index:end-index}"
    for host in "${HOSTS_ARRAY[@]:index:end-index}"; do
      printf '    deploy %s\n' "$host"
      printf '    check  %s: %s\n' "$host" "$HEALTH_COMMAND"
      printf '    restarts %s: %s\n' "$host" "$RESTART_COMMAND"
    done
    index=$end
  done
  exit 0
fi

[[ -x "$DEPLOY_REMOTE_BIN" || -f "$DEPLOY_REMOTE_BIN" ]] || die "deploy helper not found: ${DEPLOY_REMOTE_BIN}"
command -v "$SSH_BIN" >/dev/null 2>&1 || die "ssh binary not found: ${SSH_BIN}"

declare -A BASELINES=()
declare -a DEPLOYED_HOSTS=()
PUSHED=0

print_remaining() {
  local start="$1"
  if (( start < ${#HOSTS_ARRAY[@]} )); then
    printf '  remaining hosts: %s\n' "${HOSTS_ARRAY[*]:start}"
  else
    printf '  no hosts remain in this rollout\n'
  fi
}

pause_rollout() {
  local remaining_start="$1"
  local reason="$2"
  printf '\nROLLOUT PAUSED: %s\n' "$reason" >&2
  print_remaining "$remaining_start" >&2
  printf 'Fix the follower, then re-run the rollout for the remaining hosts.\n' >&2
  exit 1
}

restart_count() {
  local host="$1"
  local output
  if ! output="$("$SSH_BIN" "${SSH_CHECK_ARGS[@]}" "$host" "$RESTART_COMMAND")"; then
    return 1
  fi
  output="$(printf '%s' "$output" | tr -d '[:space:]')"
  [[ "$output" =~ ^[0-9]+$ ]] || return 1
  printf '%s' "$output"
}

batch=0
index=0
while (( index < ${#HOSTS_ARRAY[@]} )); do
  batch=$((batch + 1))
  end=$((index + BATCH_SIZE))
  (( end > ${#HOSTS_ARRAY[@]} )) && end=${#HOSTS_ARRAY[@]}
  mapfile -t BATCH_HOSTS < <(printf '%s\n' "${HOSTS_ARRAY[@]:index:end-index}")
  log "batch ${batch}: ${BATCH_HOSTS[*]}"

  # Read the restart baseline before touching any host in this batch.
  for host in "${BATCH_HOSTS[@]}"; do
    if ! baseline="$(restart_count "$host")"; then
      pause_rollout "$index" "cannot read follower restart count on ${host}"
    fi
    BASELINES["$host"]="$baseline"
  done

  for host in "${BATCH_HOSTS[@]}"; do
    extra=()
    if [[ "$NO_PUSH" == "1" || "$PUSHED" == "1" ]]; then extra+=(--no-push); fi
    log "deploying ${host}"
    if ! "$DEPLOY_REMOTE_BIN" "${DEPLOY_ARGS[@]}" "${extra[@]}" "$host"; then
      pause_rollout "$index" "deploy failed on ${host}"
    fi
    if [[ "$NO_PUSH" != "1" ]]; then PUSHED=1; fi
    DEPLOYED_HOSTS+=("$host")
  done

  if (( PAUSE_SECONDS > 0 )); then
    log "waiting ${PAUSE_SECONDS}s before checking batch ${batch}"
    sleep "$PAUSE_SECONDS"
  fi

  for host in "${DEPLOYED_HOSTS[@]}"; do
    log "checking follower health on ${host}"
    if ! health_output="$("$SSH_BIN" "${SSH_CHECK_ARGS[@]}" "$host" "$HEALTH_COMMAND" 2>&1)"; then
      printf '%s\n' "$health_output" >&2
      pause_rollout "$end" "follower health check failed on ${host}"
    fi
    if ! after="$(restart_count "$host")"; then
      pause_rollout "$end" "cannot read follower restart count on ${host}"
    fi
    delta=$((after - BASELINES["$host"]))
    (( delta < 0 )) && delta=0
    if (( delta > MAX_RESTARTS )); then
      pause_rollout "$end" "follower ${host} restarted ${delta} time(s) during this rollout (max ${MAX_RESTARTS})"
    fi
    BASELINES["$host"]="$after"
  done
  printf 'batch %d healthy; %d host(s) checked\n' "$batch" "${#DEPLOYED_HOSTS[@]}"
  index=$end
done

log "rollout finished: ${#DEPLOYED_HOSTS[@]} follower(s) updated and healthy"
