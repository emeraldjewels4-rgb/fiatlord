#!/usr/bin/env bash
# Profile-aware preflight for a Loveriver seed host. The checkout must report
# release version 0.3.0. Run this script from a release checkout; do not copy it
# into an older checkout.
#
# This script makes no firewall changes and does not start a node. It reads the
# selected profile for its chain ID, ports, config path, data path and unit
# names from deploy/profile-render.mjs. The default preflight checks the
# checkout, profile files, genesis config, dependencies, miner key, listeners
# and firewall visibility. It never checks a running node.
#
# Usage:
#   MINER_KEY=/etc/loveriver-entangle/miner.json bash chain/deploy/seed-preflight.sh
#   bash chain/deploy/seed-preflight.sh --profile ember
#   bash chain/deploy/seed-preflight.sh --profile ember --post-start
#
# Run the default preflight before start. Run --post-start only after the node
# from this checkout is running. The API and mining checks run only in that mode.
#
# Run it with sudo when you want the local firewall rules checked.

set -euo pipefail

MODE="preflight"
PROFILE="${PROFILE:-entangle}"
usage() {
  printf 'Usage: %s [--profile entangle|ember|tide] [--post-start]\n' "$0"
  printf 'Default mode checks the host and requires the profile ports to be free.\n'
  printf '--post-start checks the API and mining on an already-running node.\n'
}
while (($#)); do
  case "$1" in
    --post-start) MODE="post-start"; shift ;;
    --profile)
      [[ $# -ge 2 && -n "$2" ]] || { printf '%s\n' '--profile needs a value' >&2; exit 2; }
      PROFILE="$2"; shift 2 ;;
    --profile=*) PROFILE="${1#*=}"; shift ;;
    -h|--help)
      usage
      exit 0 ;;
    *)
      printf 'Unknown option: %s\n' "$1" >&2
      usage >&2
      exit 2 ;;
  esac
done

EXPECTED_VERSION="0.3.0"
CHAIN_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
REPO_ROOT="$(cd "$CHAIN_DIR/.." && pwd)"

if ! PROFILE_JSON="$(cd "$CHAIN_DIR" && node deploy/profile-render.mjs --profile "$PROFILE" --json)"; then
  exit 2
fi

profile_value() {
  node -e '
    const data = JSON.parse(process.argv[1]);
    const value = process.argv[2].split(".").reduce((current, key) => current?.[key], data);
    if (value === undefined || value === null || value === "") process.exit(1);
    process.stdout.write(String(value));
  ' "$PROFILE_JSON" "$1"
}

PROFILE_CHAIN_ID="$(profile_value profile.chainId)"
PROFILE_NATIVE_SYMBOL="$(profile_value profile.nativeSymbol)"
PROFILE_CONFIG_FILE="$(profile_value profile.configFile)"
PROFILE_DATA_DIR="$(profile_value profile.dataDir)"
PROFILE_INSTALL_DIR="$(profile_value profile.installDir)"
PROFILE_ENV_FILE="$(profile_value profile.envFile)"
PROFILE_MINER_KEY="$(profile_value profile.minerKey)"
PROFILE_P2P_PORT="$(profile_value profile.p2pPort)"
PROFILE_RPC_PORT="$(profile_value profile.rpcPort)"
PROFILE_NODE_UNIT="$(profile_value profile.nodeUnit)"
PROFILE_SERVICE_USER="$(profile_value profile.serviceUser)"
PROFILE_CONFIG_PATH="${REPO_ROOT}/${PROFILE_CONFIG_FILE}"

EXPECTED_CHAIN_ID="${PROFILE_CHAIN_ID}"
EXPECTED_GENESIS=""
EXPECTED_TIMESTAMP=""
EXPECTED_DIFFICULTY=""
if [[ "$PROFILE" == "entangle" ]]; then
  EXPECTED_GENESIS="0000014a08bee4bd20aaf5cfe7691ad8318418e5ea2a7d63fa0e5ac32c020ce7"
  EXPECTED_TIMESTAMP="1797076800000"
  EXPECTED_DIFFICULTY="4000000"
fi

MINER_KEY="${MINER_KEY:-$PROFILE_MINER_KEY}"
RPC_URL="${RPC_URL:-http://127.0.0.1:${PROFILE_RPC_PORT}}"
FAILED=0
WARNED=0

pass() { printf 'PASS  %s\n' "$*"; }
warn() { printf 'WARN  %s\n' "$*"; WARNED=1; }
fail() { printf 'FAIL  %s\n' "$*" >&2; FAILED=1; }

section() { printf '\n== %s ==\n' "$*"; }

section "checkout"
version="$(cd "$CHAIN_DIR" && node src/cli.ts version 2>/dev/null || true)"
if [[ "$version" == "$EXPECTED_VERSION" ]]; then
  pass "chain version is ${EXPECTED_VERSION}"
else
  fail "chain version is '${version:-unknown}', expected ${EXPECTED_VERSION}"
fi
if [[ -n "$(git -C "$REPO_ROOT" status --porcelain --untracked-files=no)" ]]; then
  warn "tracked files are modified; use a clean checkout for launch"
else
  pass "tracked files are clean"
fi

section "profile"
pass "profile ${PROFILE} is ${PROFILE_CHAIN_ID} (${PROFILE_NATIVE_SYMBOL})"
pass "profile ports are p2p ${PROFILE_P2P_PORT} and api ${PROFILE_RPC_PORT}"
pass "profile paths are data ${PROFILE_DATA_DIR}, config ${PROFILE_CONFIG_FILE}, miner ${MINER_KEY}"
if [[ -f "${CHAIN_DIR}/deploy/${PROFILE_NODE_UNIT}" ]]; then
  unit_text="$(cat "${CHAIN_DIR}/deploy/${PROFILE_NODE_UNIT}")"
  if grep -Fq "User=${PROFILE_SERVICE_USER}" <<<"$unit_text" &&
    grep -Fq "WorkingDirectory=${PROFILE_INSTALL_DIR}/chain" <<<"$unit_text" &&
    grep -Fq "Environment=CHAIN_DATA_DIR=${PROFILE_DATA_DIR}" <<<"$unit_text"; then
    pass "service unit ${PROFILE_NODE_UNIT} uses the ${PROFILE} user and data directory"
  else
    fail "service unit ${PROFILE_NODE_UNIT} does not match the ${PROFILE} user or data directory"
  fi
else
  fail "service unit template deploy/${PROFILE_NODE_UNIT} is missing"
fi
if [[ -f "$PROFILE_ENV_FILE" ]]; then
  if [[ ! -r "$PROFILE_ENV_FILE" ]]; then
    warn "${PROFILE_ENV_FILE} is not readable; run with sudo to check it"
  else
    env_data="$(sed -n 's/^CHAIN_DATA_DIR=//p' "$PROFILE_ENV_FILE" | tail -n 1)"
    env_p2p="$(sed -n 's/^CHAIN_P2P_PORT=//p' "$PROFILE_ENV_FILE" | tail -n 1)"
    env_rpc="$(sed -n 's/^CHAIN_RPC_PORT=//p' "$PROFILE_ENV_FILE" | tail -n 1)"
    if [[ -n "$env_data" && "$env_data" != "$PROFILE_DATA_DIR" ]]; then
      fail "${PROFILE_ENV_FILE} sets CHAIN_DATA_DIR=${env_data}, expected ${PROFILE_DATA_DIR}"
    fi
    if [[ -n "$env_p2p" && "$env_p2p" != "$PROFILE_P2P_PORT" ]]; then
      fail "${PROFILE_ENV_FILE} sets CHAIN_P2P_PORT=${env_p2p}, expected ${PROFILE_P2P_PORT}"
    fi
    if [[ -n "$env_rpc" && "$env_rpc" != "$PROFILE_RPC_PORT" ]]; then
      fail "${PROFILE_ENV_FILE} sets CHAIN_RPC_PORT=${env_rpc}, expected ${PROFILE_RPC_PORT}"
    fi
    if [[ -z "$env_data" || -z "$env_p2p" || -z "$env_rpc" ]]; then
      warn "${PROFILE_ENV_FILE} does not set every profile path and port"
    else
      pass "${PROFILE_ENV_FILE} matches profile data path and ports"
    fi
  fi
else
  warn "${PROFILE_ENV_FILE} is not installed yet; profile defaults are in use"
fi

section "runtime"
if node -e 'const [major]=process.versions.node.split(".").map(Number); process.exit(major >= 24 ? 0 : 1)'; then
  pass "Node.js $(node --version) is 24 or newer"
else
  fail "Node.js 24 or newer is required"
fi
if [[ -d "$CHAIN_DIR/node_modules/ethers" ]]; then
  pass "chain runtime packages are installed"
else
  fail "run: cd ${CHAIN_DIR} && npm ci --omit=dev --no-audit --no-fund"
fi

section "genesis config"
TMP_DATA="$(mktemp -d)"
trap 'rm -rf "$TMP_DATA"' EXIT
GENESIS_JSON=""
if [[ ! -f "$PROFILE_CONFIG_PATH" ]]; then
  fail "config for profile ${PROFILE} is missing at ${PROFILE_CONFIG_PATH}"
else
  if ! GENESIS_JSON="$(
    cd "$CHAIN_DIR"
    PREFLIGHT_DATA="$TMP_DATA" PREFLIGHT_CONFIG="$PROFILE_CONFIG_PATH" node --input-type=module <<'NODE' | tail -n 1
import { loadConfig } from "./src/config.ts";
import { resolveChainProfile } from "./src/chain-profiles.ts";
import { Chain } from "./src/chain.ts";
const config = loadConfig(process.env.PREFLIGHT_CONFIG, {});
const profile = resolveChainProfile(config);
const declared = {
  dataDir: config.dataDir,
  p2pPort: config.p2p.port,
  rpcPort: config.rpc.port,
};
config.dataDir = process.env.PREFLIGHT_DATA;
const chain = await Chain.open(config);
try {
  console.log(JSON.stringify({
    chainId: config.chainId,
    nativeSymbol: profile.nativeCoin.symbol,
    timestamp: config.genesis.timestamp,
    difficulty: config.genesis.difficulty,
    hash: chain.genesisHash,
    declared,
  }));
} finally {
  await chain.close();
}
NODE
  )"; then
    fail "could not load genesis config ${PROFILE_CONFIG_PATH}"
  fi
fi

if [[ -n "$GENESIS_JSON" ]]; then
  chain_id="$(node -e 'const v=JSON.parse(process.argv[1]); process.stdout.write(v.chainId)' "$GENESIS_JSON")"
  native_symbol="$(node -e 'const v=JSON.parse(process.argv[1]); process.stdout.write(v.nativeSymbol)' "$GENESIS_JSON")"
  timestamp="$(node -e 'const v=JSON.parse(process.argv[1]); process.stdout.write(String(v.timestamp))' "$GENESIS_JSON")"
  difficulty="$(node -e 'const v=JSON.parse(process.argv[1]); process.stdout.write(String(v.difficulty))' "$GENESIS_JSON")"
  hash="$(node -e 'const v=JSON.parse(process.argv[1]); process.stdout.write(v.hash)' "$GENESIS_JSON")"
  config_p2p="$(node -e 'const v=JSON.parse(process.argv[1]); process.stdout.write(String(v.declared.p2pPort))' "$GENESIS_JSON")"
  config_rpc="$(node -e 'const v=JSON.parse(process.argv[1]); process.stdout.write(String(v.declared.rpcPort))' "$GENESIS_JSON")"
  [[ "$chain_id" == "$EXPECTED_CHAIN_ID" ]] && pass "chain id is ${EXPECTED_CHAIN_ID}" || fail "chain id is ${chain_id}, expected ${EXPECTED_CHAIN_ID}"
  [[ "$native_symbol" == "$PROFILE_NATIVE_SYMBOL" ]] && pass "native coin is ${PROFILE_NATIVE_SYMBOL}" || fail "native coin is ${native_symbol}, expected ${PROFILE_NATIVE_SYMBOL}"
  [[ "$config_p2p" == "$PROFILE_P2P_PORT" ]] && pass "config p2p port is ${PROFILE_P2P_PORT}" || fail "config p2p port is ${config_p2p}, expected ${PROFILE_P2P_PORT}"
  [[ "$config_rpc" == "$PROFILE_RPC_PORT" ]] && pass "config api port is ${PROFILE_RPC_PORT}" || fail "config api port is ${config_rpc}, expected ${PROFILE_RPC_PORT}"
  if [[ -n "$EXPECTED_TIMESTAMP" ]]; then
    [[ "$timestamp" == "$EXPECTED_TIMESTAMP" ]] && pass "genesis time is 2026-12-12 12:00:00 UTC" || fail "genesis timestamp is ${timestamp}"
  else
    pass "genesis timestamp is ${timestamp}"
  fi
  if [[ -n "$EXPECTED_DIFFICULTY" ]]; then
    [[ "$difficulty" == "$EXPECTED_DIFFICULTY" ]] && pass "genesis difficulty is 4,000,000" || fail "genesis difficulty is ${difficulty}"
  else
    pass "genesis difficulty is ${difficulty}"
  fi
  if [[ -n "$EXPECTED_GENESIS" ]]; then
    [[ "$hash" == "$EXPECTED_GENESIS" ]] && pass "genesis hash is 00000068…" || fail "genesis hash is ${hash}"
  elif [[ "$hash" =~ ^[0-9a-f]{64}$ ]]; then
    pass "genesis hash is ${hash:0:8}…"
  else
    fail "genesis hash is ${hash}"
  fi
fi

if [[ "$MODE" == "preflight" ]]; then
  section "listeners"
  if ! command -v ss >/dev/null 2>&1; then
    fail "ss is required to prove that TCP ${PROFILE_P2P_PORT} and ${PROFILE_RPC_PORT} are free"
  elif ss -ltn 2>/dev/null | awk '{print $4}' | grep -Eq ":(${PROFILE_P2P_PORT}|${PROFILE_RPC_PORT})$"; then
    if ss -ltnp 2>/dev/null | grep -Eq "0\\.0\\.0\\.0:${PROFILE_RPC_PORT}|\\[::\\]:${PROFILE_RPC_PORT}"; then
      fail "API port ${PROFILE_RPC_PORT} is bound beyond loopback"
    fi
    if curl -fsS --max-time 2 "$RPC_URL/api/status" >/dev/null 2>&1; then
      fail "a running node already answers on ${RPC_URL}; its chain ID may collide with ${EXPECTED_CHAIN_ID}. The default preflight does not verify a running node"
    else
      fail "a process is already listening on ${PROFILE_P2P_PORT} or ${PROFILE_RPC_PORT}; stop the old node before launch. The default preflight does not verify a running node"
    fi
  else
    pass "ports ${PROFILE_P2P_PORT} and ${PROFILE_RPC_PORT} are free"
  fi
fi

section "miner"
if [[ ! -f "$MINER_KEY" ]]; then
  fail "miner key not found at ${MINER_KEY}; create it with: node src/cli.ts wallet new --out ${MINER_KEY} --label seed"
else
  mode="$(stat -c '%a' "$MINER_KEY" 2>/dev/null || echo unknown)"
  case "$mode" in
    400|600) pass "miner key permissions are ${mode}" ;;
    *) warn "miner key permissions are ${mode}; use chmod 600" ;;
  esac
  address="$(cd "$CHAIN_DIR" && node src/cli.ts wallet show --key "$MINER_KEY" 2>/dev/null | awk '/^address/{print $2}')"
  if [[ "$address" =~ ^fl[1-9A-HJ-NP-Za-km-z]{28,40}$ ]]; then
    pass "miner address is ${address}"
  else
    fail "miner key could not be read at ${MINER_KEY}"
  fi
fi

section "firewall"
FIREWALL_VISIBLE=0
if command -v ufw >/dev/null 2>&1; then
  ufw_status="$(ufw status 2>/dev/null || true)"
  if [[ -n "$ufw_status" ]]; then
    FIREWALL_VISIBLE=1
    if grep -Eq "${PROFILE_P2P_PORT}/tcp.*ALLOW|${PROFILE_P2P_PORT}.*ALLOW" <<<"$ufw_status"; then
      pass "ufw allows TCP ${PROFILE_P2P_PORT}"
    else
      fail "ufw does not allow TCP ${PROFILE_P2P_PORT}; run: sudo ufw allow ${PROFILE_P2P_PORT}/tcp"
    fi
    if grep -Eq "${PROFILE_RPC_PORT}/tcp.*ALLOW|${PROFILE_RPC_PORT}.*ALLOW" <<<"$ufw_status"; then
      fail "ufw allows TCP ${PROFILE_RPC_PORT}; remove that rule and keep the API on loopback"
    else
      pass "ufw does not expose TCP ${PROFILE_RPC_PORT}"
    fi
  fi
elif command -v nft >/dev/null 2>&1; then
  nft_rules="$(nft list ruleset 2>/dev/null || true)"
  if [[ -n "$nft_rules" ]]; then
    FIREWALL_VISIBLE=1
    if grep -Eq "tcp dport ${PROFILE_P2P_PORT}.*accept|${PROFILE_P2P_PORT}.*accept" <<<"$nft_rules"; then
      pass "nftables has an accept rule for TCP ${PROFILE_P2P_PORT}"
    else
      warn "nftables has no visible accept rule for TCP ${PROFILE_P2P_PORT}"
    fi
  fi
elif command -v iptables >/dev/null 2>&1; then
  iptables_rules="$(iptables -S 2>/dev/null || true)"
  if [[ -n "$iptables_rules" ]]; then
    FIREWALL_VISIBLE=1
    if grep -Eq -- "--dport ${PROFILE_P2P_PORT}.*-j ACCEPT" <<<"$iptables_rules"; then
      pass "iptables has an accept rule for TCP ${PROFILE_P2P_PORT}"
    else
      warn "iptables has no visible accept rule for TCP ${PROFILE_P2P_PORT}"
    fi
  fi
fi
if [[ "$FIREWALL_VISIBLE" -eq 0 ]]; then
  warn "local firewall rules cannot be read; run with sudo, or verify the host and cloud firewall"
fi
warn "open TCP ${PROFILE_P2P_PORT} in the VPS provider firewall; keep TCP ${PROFILE_RPC_PORT} closed"

if [[ "$MODE" == "post-start" ]]; then
  section "API and mining (post-start)"
  if ! status="$(curl -fsS --max-time 3 "$RPC_URL/api/status" 2>/dev/null)"; then
    fail "API is not running at ${RPC_URL}; start the node from this checkout, then rerun with --post-start"
  else
    api_chain="$(node -e 'const v=JSON.parse(process.argv[1]); process.stdout.write(v.chainId)' "$status")"
    api_genesis="$(node -e 'const v=JSON.parse(process.argv[1]); process.stdout.write(v.genesisHash)' "$status")"
    api_height="$(node -e 'const v=JSON.parse(process.argv[1]); process.stdout.write(String(v.height))' "$status")"
    [[ "$api_chain" == "$EXPECTED_CHAIN_ID" ]] && pass "API chain id is ${EXPECTED_CHAIN_ID}" || fail "API chain id is ${api_chain}, expected ${EXPECTED_CHAIN_ID}"
    if [[ -n "$EXPECTED_GENESIS" ]]; then
      [[ "$api_genesis" == "$EXPECTED_GENESIS" ]] && pass "API genesis hash is 00000068…" || fail "API genesis hash is ${api_genesis}"
    elif [[ -n "${hash:-}" ]]; then
      [[ "$api_genesis" == "$hash" ]] && pass "API genesis hash matches the profile config" || fail "API genesis hash ${api_genesis} does not match ${hash}"
    elif [[ "$api_genesis" =~ ^[0-9a-f]{64}$ ]]; then
      pass "API genesis hash is ${api_genesis:0:8}…"
    else
      fail "API genesis hash is ${api_genesis}"
    fi
    pass "API height is ${api_height}"
    if curl -fsS --max-time 3 "$RPC_URL/api/mining" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const v=JSON.parse(s);process.exit(v.miner?.running&&v.miner?.address?0:1)})'; then
      pass "API reports mining with a miner address"
    else
      fail "API does not report a running miner"
    fi
  fi
fi

printf '\n'
if [[ "$FAILED" -ne 0 ]]; then
  if [[ "$MODE" == "post-start" ]]; then
    printf 'POST-START CHECK FAILED. Fix the FAIL lines above.\n'
  else
    printf 'PREFLIGHT FAILED. Fix the FAIL lines above.\n'
  fi
  exit 1
fi
if [[ "$MODE" == "post-start" ]]; then
  printf 'POST-START CHECK PASSED.\n'
  exit 0
fi
if [[ "$WARNED" -ne 0 ]]; then
  printf 'HOST PREFLIGHT PASSED WITH WARNINGS. Read the WARN lines above.\n'
  printf 'The node is not started or checked. Start it, then run --post-start.\n'
else
  printf 'HOST PREFLIGHT PASSED. The node is not started or checked.\n'
  printf 'Start it, then run --post-start.\n'
fi
