#!/usr/bin/env bash
#
# Turn a fresh Ubuntu 22.04/24.04 or Debian 12 VPS into a Loveriver Entangle node.
#
#   sudo REPO_URL=https://github.com/you/fiatlord.git \
#        PEERS=203.0.113.10:20100 \
#        bash chain/deploy/bootstrap-vps.sh
#
# Safe to re-run: the wallet, env file and data directory are only created when
# missing, and code is fast-forwarded to the branch. Options, all optional:
#
#   REPO_URL   git remote to clone            (default: this repository)
#   BRANCH     branch to run                  (default: main)
#   NODE_USER  unprivileged service account   (default: loveriver-entangle)
#   INSTALL_DIR checkout                      (default: /opt/loveriver-entangle)
#   DATA_DIR   chain data                     (default: /var/lib/loveriver-entangle)
#   P2P_PORT   peer port                      (default: 20100)
#   RPC_PORT   API port                       (default: 8545)
#   MINER      1 to mine, 0 to follow only    (default: 1)
#   PEERS      comma-separated host:port list (default: none)
#   EXPOSE_RPC 1 to open the API in ufw       (default: 0, loopback only)

set -euo pipefail

REPO_URL="${REPO_URL:-https://github.com/emeraldjewels4-rgb/fiatlord.git}"
BRANCH="${BRANCH:-main}"
NODE_USER="${NODE_USER:-loveriver-entangle}"
INSTALL_DIR="${INSTALL_DIR:-/opt/loveriver-entangle}"
DATA_DIR="${DATA_DIR:-/var/lib/loveriver-entangle}"
CONF_DIR="${CONF_DIR:-/etc/loveriver-entangle}"
ENV_FILE="${ENV_FILE:-/etc/loveriver-entangle.env}"
P2P_PORT="${P2P_PORT:-20100}"
RPC_PORT="${RPC_PORT:-8545}"
MINER="${MINER:-1}"
PEERS="${PEERS:-}"
EXPOSE_RPC="${EXPOSE_RPC:-0}"

log() { printf '\n==> %s\n' "$*"; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }

[[ "${EUID}" -eq 0 ]] || die "run as root: sudo bash chain/deploy/bootstrap-vps.sh"
command -v apt-get >/dev/null 2>&1 || die "this script supports Ubuntu/Debian only"

log "installing base packages"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq ca-certificates curl git ufw >/dev/null

if ! command -v node >/dev/null 2>&1 || [[ "$(node -p 'Number(process.versions.node.split(".")[0])')" -lt 22 ]]; then
  log "installing Node.js 24"
  curl -fsSL https://deb.nodesource.com/setup_24.x | bash - >/dev/null
  apt-get install -y -qq nodejs >/dev/null
fi
log "node $(node --version)"

log "creating service user ${NODE_USER}"
if ! id -u "${NODE_USER}" >/dev/null 2>&1; then
  useradd --system --create-home --shell /usr/sbin/nologin "${NODE_USER}"
fi

log "fetching ${REPO_URL} (${BRANCH})"
mkdir -p "$(dirname "${INSTALL_DIR}")"
if [[ -d "${INSTALL_DIR}/.git" ]]; then
  # `--add` appends on every run, so only add the path the first time.
  SAFE_DIRECTORIES="$(git config --global --get-all safe.directory || true)"
  if ! grep -Fxq "${INSTALL_DIR}" <<<"${SAFE_DIRECTORIES}"; then
    git config --global --add safe.directory "${INSTALL_DIR}"
  fi
  git -C "${INSTALL_DIR}" fetch --depth 1 origin "${BRANCH}"
  git -C "${INSTALL_DIR}" checkout "${BRANCH}"
  git -C "${INSTALL_DIR}" reset --hard "origin/${BRANCH}"
else
  git clone --depth 1 --branch "${BRANCH}" "${REPO_URL}" "${INSTALL_DIR}"
fi
chown -R "${NODE_USER}:${NODE_USER}" "${INSTALL_DIR}"

log "preparing data and config directories"
mkdir -p "${DATA_DIR}" "${CONF_DIR}"
chown -R "${NODE_USER}:${NODE_USER}" "${DATA_DIR}"
chmod 750 "${DATA_DIR}"

# The service user has to traverse the config directory and read its key, so
# the directory is root-owned but group-readable by the service group. Without
# the group bit the unit starts as the service user and cannot reach miner.json.
chown "root:${NODE_USER}" "${CONF_DIR}"
chmod 750 "${CONF_DIR}"

if [[ ! -f "${CONF_DIR}/miner.json" ]]; then
  log "generating a wallet for this node"
  ( cd "${INSTALL_DIR}/chain" && node src/cli.ts wallet new --out "${CONF_DIR}/miner.json" )
else
  log "keeping the existing wallet at ${CONF_DIR}/miner.json"
fi

# Also repairs an install made by an older version of this script, where the
# wallet was 0600 inside a directory the service user could not enter.
chown "root:${NODE_USER}" "${CONF_DIR}/miner.json"
chmod 640 "${CONF_DIR}/miner.json"

ADDRESS="$(node -e 'process.stdout.write(JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).address)' "${CONF_DIR}/miner.json")"

log "writing ${ENV_FILE}"
cat > "${ENV_FILE}" <<EOF
CHAIN_CONFIG=${INSTALL_DIR}/chain/chain.config.json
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
EOF
chmod 600 "${ENV_FILE}"
chown root:root "${ENV_FILE}"

log "installing systemd unit"
install -m 0644 "${INSTALL_DIR}/chain/deploy/loveriver-entangle.service" /etc/systemd/system/loveriver-entangle.service
systemctl daemon-reload
systemctl enable loveriver-entangle >/dev/null
systemctl restart loveriver-entangle

log "configuring the firewall"
ufw allow 22/tcp >/dev/null 2>&1 || true
ufw allow "${P2P_PORT}/tcp" >/dev/null
if [[ "${EXPOSE_RPC}" == "1" ]]; then
  ufw allow "${RPC_PORT}/tcp" >/dev/null
fi
ufw --force enable >/dev/null

log "waiting for the node"
for _ in $(seq 1 30); do
  if curl -fsS "http://127.0.0.1:${RPC_PORT}/health" >/dev/null 2>&1; then break; fi
  sleep 1
done

if ! curl -fsS "http://127.0.0.1:${RPC_PORT}/health" >/dev/null 2>&1; then
  printf '\nThe service did not answer yet. Check:\n  journalctl -u loveriver-entangle -n 80 --no-pager\n'
  exit 1
fi

cat <<EOF

============================================================
Loveriver Entangle node is running.

  address      ${ADDRESS}
  p2p          ********:${P2P_PORT} (open in ufw)
  api          http://127.0.0.1:${RPC_PORT}/api/status (loopback only)
  data         ${DATA_DIR}
  wallet       ${CONF_DIR}/miner.json (root:${NODE_USER}, 0640)
  mining       ${MINER}

  systemctl status loveriver-entangle
  journalctl -u loveriver-entangle -f
  curl -s http://127.0.0.1:${RPC_PORT}/api/status

Fund the address above, or let it mine its own block rewards.
Back up ${CONF_DIR}/miner.json: it is the only copy of this node's key.

To join this chain from another VPS, run the same script with:
  PEERS=<this-server-public-ip>:${P2P_PORT}
============================================================
EOF
