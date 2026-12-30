#!/usr/bin/env bash
#
# Deploy a committed branch to an existing Loveriver VPS over SSH.
# Run this on your workstation, from anywhere inside the repository:
#
#   ./chain/deploy/deploy-remote.sh root@203.0.113.10
#   ./chain/deploy/deploy-remote.sh --profile ember root@203.0.113.10
#
# The selected profile is updated over SSH through its own bootstrap. Ember
# and Tide use only their own paths, units and service. Entangle is untouched.
#
# The branch is pushed to origin first, so the server can pull it. Then the
# local bootstrap is streamed over SSH in update-only mode: it fetches the
# exact commit, reinstalls the profile's units, restarts the node and waits for
# health. Ember and Tide also get the follower, monitor, backup, restore and
# heal units refreshed and their timers enabled automatically.
# The wallet, existing env values, data, users and firewall are left untouched.
# Pass --adopt-existing on Ember or Tide hosts that were copied manually and
# have no .git directory; the old checkout is kept as a sibling backup first.
# A failed install, restart or health check restores the previous checkout and
# units.
#
# SSH credentials stay in your ssh-agent/config (or --identity). Git push uses
# your normal Git credentials. Nothing secret is read from or written to this
# repository.

set -euo pipefail

usage() {
  cat <<'EOF'
Deploy a committed branch to an existing Loveriver VPS over SSH.

Usage:
  deploy-remote.sh [options] <user@host>

Options:
  --branch NAME       Branch to deploy (default: the checked-out branch)
  --profile NAME      Chain profile: entangle, ember or tide (default: entangle)
  --adopt-existing    Migrate an Ember/Tide install without .git before update
  --identity FILE     SSH private key (or use ssh-agent/ssh config)
  --port PORT         SSH port
  --ssh-option OPT    Extra ssh -o option; repeat for more than one
  --no-push           Do not push the branch; require origin to already match
  --no-sudo           Run the remote bootstrap without sudo (root SSH login)
  --dry-run           Print the remote command without pushing or connecting
  -h, --help          Show this help

The server must already have been installed with bootstrap-vps.sh using the
selected profile's standard paths (or custom units that match those paths). This
script only updates an existing install; commit your changes first. The update
reinstalls and re-enables the selected profile's monthly fee-wallet burn timer.
On Ember and Tide it also refreshes the follower, monitor, backup, restore
and heal units and enables their timers, so the scheduled recovery jobs run.
For an Ember or Tide host that was copied manually and has no .git directory,
pass --adopt-existing. The old checkout is saved as a sibling backup first and
is restored if the update fails.
A failed update restores only that profile's checkout, units and service.
EOF
}

die() { printf 'error: %s\n' "$*" >&2; exit 1; }
log() { printf '\n==> %s\n' "$*"; }

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(git -C "${SCRIPT_DIR}" rev-parse --show-toplevel 2>/dev/null)" \
  || die "run this from inside the git checkout"
BOOTSTRAP_PATH="chain/deploy/bootstrap-vps.sh"
BOOTSTRAP_CONTENT=""

BRANCH=""
PROFILE="${PROFILE:-entangle}"
HOST=""
SSH_IDENTITY=""
SSH_PORT=""
SSH_OPTIONS=()
PUSH=1
NO_SUDO=0
DRY_RUN=0
ADOPT_EXISTING=0

while (($#)); do
  case "$1" in
    -h|--help)
      usage
      exit 0
      ;;
    --branch)
      [[ $# -ge 2 && -n "$2" ]] || die "--branch needs a value"
      BRANCH="$2"
      shift 2
      ;;
    --profile)
      [[ $# -ge 2 && -n "$2" ]] || die "--profile needs a value"
      PROFILE="$2"
      shift 2
      ;;
    --identity)
      [[ $# -ge 2 && -n "$2" ]] || die "--identity needs a value"
      SSH_IDENTITY="$2"
      shift 2
      ;;
    --port)
      [[ $# -ge 2 && -n "$2" ]] || die "--port needs a value"
      SSH_PORT="$2"
      shift 2
      ;;
    --ssh-option)
      [[ $# -ge 2 && -n "$2" ]] || die "--ssh-option needs a value"
      SSH_OPTIONS+=("$2")
      shift 2
      ;;
    --no-push)
      PUSH=0
      shift
      ;;
    --no-sudo)
      NO_SUDO=1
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
    --)
      shift
      [[ $# -eq 1 && -n "$1" ]] || die "expected one SSH host after --"
      HOST="$1"
      shift
      break
      ;;
    -*)
      die "unknown option: $1 (try --help)"
      ;;
    *)
      [[ -z "${HOST}" ]] || die "expected one SSH host, got more than one"
      HOST="$1"
      shift
      ;;
  esac
done

[[ -n "${HOST}" ]] || { usage >&2; exit 2; }
[[ "${HOST}" != -* ]] || die "host must be user@hostname, not an option"
case "${PROFILE}" in
  entangle|ember|tide) ;;
  *) die "unknown profile ${PROFILE} (expected entangle, ember or tide)" ;;
esac
if [[ "${ADOPT_EXISTING}" == "1" && "${PROFILE}" == "entangle" ]]; then
  die "--adopt-existing is only supported for ember and tide profiles"
fi

git -C "${ROOT}" remote get-url origin >/dev/null 2>&1 \
  || die "no git remote named origin"

CURRENT_BRANCH=""
if ! CURRENT_BRANCH="$(git -C "${ROOT}" symbolic-ref --quiet --short HEAD 2>/dev/null)"; then
  CURRENT_BRANCH=""
fi
if [[ -z "${BRANCH}" ]]; then
  [[ -n "${CURRENT_BRANCH}" ]] || die "HEAD is detached; pass --branch NAME"
  BRANCH="${CURRENT_BRANCH}"
fi

git -C "${ROOT}" check-ref-format --branch "${BRANCH}" >/dev/null 2>&1 \
  || die "not a valid branch name: ${BRANCH}"
git -C "${ROOT}" show-ref --verify --quiet "refs/heads/${BRANCH}" \
  || die "no local branch named ${BRANCH}"

if ! git -C "${ROOT}" diff-index --quiet HEAD --; then
  die "working tree has tracked changes; commit or stash them first (uncommitted files are never deployed)"
fi

COMMIT="$(git -C "${ROOT}" rev-parse --verify "refs/heads/${BRANCH}^{commit}")"
if ! BOOTSTRAP_CONTENT="$(git -C "${ROOT}" show "${COMMIT}:${BOOTSTRAP_PATH}" 2>/dev/null)"; then
  die "commit ${COMMIT} has no ${BOOTSTRAP_PATH}"
fi
grep -q '^REMOTE_DEPLOY_PROTOCOL=1$' <<<"${BOOTSTRAP_CONTENT}" \
  || die "${BRANCH} has an old bootstrap without update-only support"

remote_sha() {
  local output
  if ! output="$(git -C "${ROOT}" ls-remote --heads origin "refs/heads/${BRANCH}")"; then
    die "could not read origin; check the network and your Git credentials"
  fi
  printf '%s\n' "${output}" | awk 'NR == 1 { print $1 }'
}

if [[ -n "${SSH_PORT}" ]]; then
  [[ "${SSH_PORT}" =~ ^[0-9]+$ ]] || die "--port must be a number"
  (( 10#${SSH_PORT} >= 1 && 10#${SSH_PORT} <= 65535 )) || die "--port is out of range"
fi
if [[ -n "${SSH_IDENTITY}" && ! -r "${SSH_IDENTITY}" ]]; then
  die "SSH identity is not readable: ${SSH_IDENTITY}"
fi

SSH_ARGS=(-T -o ConnectTimeout=15)
[[ -n "${SSH_IDENTITY}" ]] && SSH_ARGS+=(-i "${SSH_IDENTITY}")
[[ -n "${SSH_PORT}" ]] && SSH_ARGS+=(-p "${SSH_PORT}")
if ((${#SSH_OPTIONS[@]} > 0)); then
  for option in "${SSH_OPTIONS[@]}"; do
    SSH_ARGS+=(-o "${option}")
  done
fi

quote() { printf '%q' "$1"; }
REMOTE_ENV="UPDATE_ONLY=1 PROFILE=$(quote "${PROFILE}") BRANCH=$(quote "${BRANCH}") EXPECTED_COMMIT=$(quote "${COMMIT}")"
if [[ "${ADOPT_EXISTING}" == "1" ]]; then
  REMOTE_ENV+=" ADOPT_EXISTING=1"
fi
REMOTE_COMMAND="env ${REMOTE_ENV} bash -s"
if [[ "${NO_SUDO}" == "0" ]]; then
  REMOTE_COMMAND="sudo ${REMOTE_COMMAND}"
fi

if [[ "${DRY_RUN}" == "1" ]]; then
  log "dry run: profile ${PROFILE}; no push and no SSH connection"
  if [[ "${PUSH}" == "1" ]]; then
    printf '  git push origin %s\n' "${BRANCH}"
  else
    printf '  require origin/%s at %s\n' "${BRANCH}" "${COMMIT}"
  fi
  printf '  ssh %s %s\n' "${HOST}" "${REMOTE_COMMAND}"
  exit 0
fi

REMOTE_SHA="$(remote_sha)"
if [[ "${REMOTE_SHA}" == "${COMMIT}" ]]; then
  log "origin/${BRANCH} already has ${COMMIT}; not pushing"
elif [[ "${PUSH}" == "1" ]]; then
  log "pushing ${BRANCH} to origin"
  if ! git -C "${ROOT}" push --porcelain origin "refs/heads/${BRANCH}:refs/heads/${BRANCH}"; then
    die "git push failed; nothing was deployed"
  fi
  REMOTE_SHA="$(remote_sha)"
  [[ "${REMOTE_SHA}" == "${COMMIT}" ]] \
    || die "origin/${BRANCH} did not end up at ${COMMIT}; nothing was deployed"
else
  die "origin/${BRANCH} is ${REMOTE_SHA:-missing}, but local ${BRANCH} is ${COMMIT}; push it or omit --no-push"
fi

log "updating ${HOST} over SSH"
if ! printf '%s' "${BOOTSTRAP_CONTENT}" | ssh "${SSH_ARGS[@]}" "${HOST}" "${REMOTE_COMMAND}"; then
  die "remote update failed; see the output above"
fi
log "deployment finished"
