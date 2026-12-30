#!/usr/bin/env bash
# Profile-aware preflight for a Loveriver seed host. The checkout must report
# release version 0.3.0. Run this script from a release checkout; do not copy it
# into an older checkout.
#
# This script makes no firewall changes and does not start a node. It reads the
# selected profile for its chain ID, ports, config path, data path and unit
# names from deploy/profile-render.mjs. The default preflight checks the
# checkout, profile files, genesis config, dependencies, keys, listeners and
# firewall visibility. It never checks a running node. For Ember and Tide it
# also checks the fee-wallet key against the config, the pinned live genesis
# values and hash, EVM disabled, and all three profile ports (p2p, API,
# reserved EVM).
#
# Usage:
#   MINER_KEY=/etc/loveriver-entangle/miner.json bash chain/deploy/seed-preflight.sh
#   bash chain/deploy/seed-preflight.sh --profile ember
#   bash chain/deploy/seed-preflight.sh --profile ember --post-start
#
# Optional overrides: MINER_KEY, FEE_DIR, ENV_FILE, PROFILE_CONFIG_PATH, and
# EXPECTED_GENESIS, EXPECTED_TIMESTAMP, EXPECTED_DIFFICULTY.
# For Ember and Tide the default expected genesis is the live chain: timestamp
# 1798531200000 (2026-12-29T08:00:00Z), difficulty 1000, Ember hash 00363c77…
# and Tide hash 0028fa61…. The check verifies config and genesis rules, keys,
# env file and free profile ports without starting the chain.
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
PROFILE_FEE_DIR="$(profile_value profile.feeDir)"
PROFILE_EVM_PORT="$(profile_value profile.evmPort)"
PROFILE_EVM_CHAIN_ID="$(profile_value profile.evmChainId)"
PROFILE_CONFIG_PATH="${PROFILE_CONFIG_PATH:-${REPO_ROOT}/${PROFILE_CONFIG_FILE}}"
ENV_FILE="${ENV_FILE:-${PROFILE_ENV_FILE}}"
FEE_DIR="${FEE_DIR:-${PROFILE_FEE_DIR}}"

EXPECTED_CHAIN_ID="${PROFILE_CHAIN_ID}"
EXPECTED_GENESIS="${EXPECTED_GENESIS:-}"
EXPECTED_TIMESTAMP="${EXPECTED_TIMESTAMP:-}"
EXPECTED_DIFFICULTY="${EXPECTED_DIFFICULTY:-}"
if [[ "$PROFILE" == "entangle" ]]; then
  EXPECTED_GENESIS="${EXPECTED_GENESIS:-0000014a08bee4bd20aaf5cfe7691ad8318418e5ea2a7d63fa0e5ac32c020ce7}"
  EXPECTED_TIMESTAMP="${EXPECTED_TIMESTAMP:-1797076800000}"
  EXPECTED_DIFFICULTY="${EXPECTED_DIFFICULTY:-4000000}"
elif [[ "$PROFILE" == "ember" ]]; then
  EXPECTED_GENESIS="${EXPECTED_GENESIS:-00363c77d5cc400d254fbc02f0efddda0c27aaf8b57b8332578f52400eec032c}"
  EXPECTED_TIMESTAMP="${EXPECTED_TIMESTAMP:-1798531200000}"
  EXPECTED_DIFFICULTY="${EXPECTED_DIFFICULTY:-1000}"
elif [[ "$PROFILE" == "tide" ]]; then
  EXPECTED_GENESIS="${EXPECTED_GENESIS:-0028fa617ee3a06c2bcbbef43263a417a275b1f0637181ead02eeddb4a50b271}"
  EXPECTED_TIMESTAMP="${EXPECTED_TIMESTAMP:-1798531200000}"
  EXPECTED_DIFFICULTY="${EXPECTED_DIFFICULTY:-1000}"
fi

case "$PROFILE" in
  ember) PROFILE_DISPLAY_NAME="Ember"; PROFILE_NATIVE_KEY="embr" ;;
  tide) PROFILE_DISPLAY_NAME="Tide"; PROFILE_NATIVE_KEY="tide" ;;
  *) PROFILE_DISPLAY_NAME="$PROFILE"; PROFILE_NATIVE_KEY="${PROFILE_NATIVE_SYMBOL,,}" ;;
esac

MINER_KEY="${MINER_KEY:-$PROFILE_MINER_KEY}"
FEE_KEY=""
MINER_ADDRESS=""
FEE_WALLET_ADDRESS=""
BURN_ADDRESS=""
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
if [[ -f "$ENV_FILE" ]]; then
  if [[ ! -r "$ENV_FILE" ]]; then
    warn "${ENV_FILE} is not readable; run with sudo to check it"
  else
    env_config="$(sed -n 's/^CHAIN_CONFIG=//p' "$ENV_FILE" | tail -n 1)"
    env_data="$(sed -n 's/^CHAIN_DATA_DIR=//p' "$ENV_FILE" | tail -n 1)"
    env_p2p="$(sed -n 's/^CHAIN_P2P_PORT=//p' "$ENV_FILE" | tail -n 1)"
    env_rpc_host="$(sed -n 's/^CHAIN_RPC_HOST=//p' "$ENV_FILE" | tail -n 1)"
    env_rpc="$(sed -n 's/^CHAIN_RPC_PORT=//p' "$ENV_FILE" | tail -n 1)"
    env_rpc_mine="$(sed -n 's/^CHAIN_RPC_MINE=//p' "$ENV_FILE" | tail -n 1)"
    env_mine="$(sed -n 's/^CHAIN_MINE=//p' "$ENV_FILE" | tail -n 1)"
    env_miner_key="$(sed -n 's/^CHAIN_MINER_KEY=//p' "$ENV_FILE" | tail -n 1)"
    env_fees_dir="$(sed -n 's/^CHAIN_FEES_DIR=//p' "$ENV_FILE" | tail -n 1)"
    env_fees_enabled="$(sed -n 's/^CHAIN_FEES_ENABLED=//p' "$ENV_FILE" | tail -n 1)"
    env_evm_enabled="$(sed -n 's/^CHAIN_EVM_RPC_ENABLED=//p' "$ENV_FILE" | tail -n 1)"
    env_evm_port="$(sed -n 's/^CHAIN_EVM_RPC_PORT=//p' "$ENV_FILE" | tail -n 1)"
    env_evm_chain="$(sed -n 's/^CHAIN_EVM_CHAIN_ID=//p' "$ENV_FILE" | tail -n 1)"
    if [[ -n "$env_config" && "$env_config" != "$PROFILE_CONFIG_PATH" && "$env_config" != "${PROFILE_INSTALL_DIR}/${PROFILE_CONFIG_FILE}" ]]; then
      fail "${ENV_FILE} sets CHAIN_CONFIG=${env_config}, expected ${PROFILE_INSTALL_DIR}/${PROFILE_CONFIG_FILE}"
    fi
    if [[ -n "$env_data" && "$env_data" != "$PROFILE_DATA_DIR" ]]; then
      fail "${ENV_FILE} sets CHAIN_DATA_DIR=${env_data}, expected ${PROFILE_DATA_DIR}"
    fi
    if [[ -n "$env_p2p" && "$env_p2p" != "$PROFILE_P2P_PORT" ]]; then
      fail "${ENV_FILE} sets CHAIN_P2P_PORT=${env_p2p}, expected ${PROFILE_P2P_PORT}"
    fi
    if [[ -n "$env_rpc" && "$env_rpc" != "$PROFILE_RPC_PORT" ]]; then
      fail "${ENV_FILE} sets CHAIN_RPC_PORT=${env_rpc}, expected ${PROFILE_RPC_PORT}"
    fi
    if [[ "$PROFILE" == "ember" || "$PROFILE" == "tide" ]]; then
      [[ -n "$env_config" ]] || fail "${ENV_FILE} does not set CHAIN_CONFIG"
      [[ -n "$env_data" ]] || fail "${ENV_FILE} does not set CHAIN_DATA_DIR"
      [[ -n "$env_p2p" ]] || fail "${ENV_FILE} does not set CHAIN_P2P_PORT"
      [[ -n "$env_rpc" ]] || fail "${ENV_FILE} does not set CHAIN_RPC_PORT"
      [[ "$env_rpc_host" == "127.0.0.1" ]] || fail "${ENV_FILE} sets CHAIN_RPC_HOST=${env_rpc_host:-unset}, expected 127.0.0.1"
      [[ "$env_rpc_mine" == "0" || -z "$env_rpc_mine" ]] || fail "${ENV_FILE} enables CHAIN_RPC_MINE; it must stay 0"
      [[ "$env_mine" == "0" || "$env_mine" == "1" ]] || fail "${ENV_FILE} must set CHAIN_MINE to 0 or 1"
      [[ -n "$env_miner_key" && "$env_miner_key" == "$MINER_KEY" ]] || fail "${ENV_FILE} sets CHAIN_MINER_KEY=${env_miner_key:-unset}, expected ${MINER_KEY}"
      [[ -n "$env_fees_dir" && "$env_fees_dir" == "$FEE_DIR" ]] || fail "${ENV_FILE} sets CHAIN_FEES_DIR=${env_fees_dir:-unset}, expected ${FEE_DIR}"
      if [[ "$env_fees_enabled" == "0" || "$env_fees_enabled" == "false" ]]; then
        fail "${ENV_FILE} disables CHAIN_FEES_ENABLED; ${PROFILE_DISPLAY_NAME} fees must stay on"
      fi
      [[ "$env_evm_enabled" == "0" || "$env_evm_enabled" == "false" ]] || fail "${ENV_FILE} sets CHAIN_EVM_RPC_ENABLED=${env_evm_enabled:-unset}; EVM must stay off for ${PROFILE_DISPLAY_NAME}"
      [[ "$env_evm_port" == "$PROFILE_EVM_PORT" ]] || fail "${ENV_FILE} sets CHAIN_EVM_RPC_PORT=${env_evm_port:-unset}, expected ${PROFILE_EVM_PORT}"
      [[ "$env_evm_chain" == "$PROFILE_EVM_CHAIN_ID" ]] || fail "${ENV_FILE} sets CHAIN_EVM_CHAIN_ID=${env_evm_chain:-unset}, expected ${PROFILE_EVM_CHAIN_ID}"
      pass "${ENV_FILE} matches the ${PROFILE_DISPLAY_NAME} config, keys, paths, ports and EVM-off settings"
    elif [[ -z "$env_data" || -z "$env_p2p" || -z "$env_rpc" ]]; then
      warn "${ENV_FILE} does not set every profile path and port"
    else
      pass "${ENV_FILE} matches profile data path and ports"
    fi
  fi
else
  warn "${ENV_FILE} is not installed yet; profile defaults are in use"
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
import { Chain } from "./src/chain.ts";
import { resolveChainProfile } from "./src/chain-profiles.ts";
const config = loadConfig(process.env.PREFLIGHT_CONFIG, {});
const profile = resolveChainProfile(config);
const native = config.nativeCoin ?? profile.nativeCoin;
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
    nativeName: native.name,
    nativeSymbol: native.symbol,
    decimals: native.decimals,
    timestamp: config.genesis.timestamp,
    difficulty: config.genesis.difficulty,
    hash: chain.genesisHash,
    maxSupply: config.genesis.maxSupply ?? null,
    blockReward: config.genesis.blockReward,
    blockTimeMs: config.genesis.blockTimeMs,
    retargetInterval: config.genesis.retargetInterval,
    minDifficulty: config.genesis.minDifficulty,
    halvingInterval: config.genesis.halvingInterval,
    allocations: config.genesis.allocations,
    allocationTotal: config.genesis.allocations
      .reduce((sum, entry) => sum + BigInt(entry.amount), 0n)
      .toString(),
    extraCoins: (config.genesis.coins ?? []).map((coin) => coin.symbol),
    p2pH: config.p2p.host,
    rpcHost: config.rpc.host,
    rpcMine: config.rpc.mineEnabled,
    evmEnabled: config.evm.enabled,
    evmHost: config.evm.host,
    evmPort: config.evm.port,
    evmChainId: config.evm.chainId,
    miningEnabled: config.mining.enabled,
    miningMinerKeySet: config.mining.minerKey !== null && config.mining.minerKey !== "",
    faucetKeySet: config.rpc.faucetPrivateKey !== null && config.rpc.faucetPrivateKey !== "",
    feesEnabled: config.fees.enabled,
    feeWallets: config.fees.wallets,
    burnAddresses: config.fees.burnAddresses,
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
    timestamp_text="$(node -e 'process.stdout.write(new Date(Number(process.argv[1])).toISOString())' "$EXPECTED_TIMESTAMP")"
    [[ "$timestamp" == "$EXPECTED_TIMESTAMP" ]] && pass "genesis time is ${timestamp_text}" || fail "genesis timestamp is ${timestamp}, expected ${EXPECTED_TIMESTAMP} (${timestamp_text})"
  elif [[ "$PROFILE" == "ember" ]]; then
    if [[ "$timestamp" =~ ^[0-9]+$ ]] && (( timestamp > 0 )); then
      timestamp_text="$(node -e 'process.stdout.write(new Date(Number(process.argv[1])).toISOString())' "$timestamp")"
      pass "genesis timestamp is fixed at ${timestamp} (${timestamp_text})"
    else
      fail "genesis timestamp is not fixed: ${timestamp}"
    fi
  else
    pass "genesis timestamp is ${timestamp}"
  fi
  if [[ -n "$EXPECTED_DIFFICULTY" ]]; then
    [[ "$difficulty" == "$EXPECTED_DIFFICULTY" ]] && pass "genesis difficulty is ${EXPECTED_DIFFICULTY}" || fail "genesis difficulty is ${difficulty}, expected ${EXPECTED_DIFFICULTY}"
  elif [[ "$PROFILE" == "ember" ]]; then
    if [[ "$difficulty" =~ ^[0-9]+$ ]] && (( difficulty >= 1000 )); then
      pass "genesis difficulty is ${difficulty} (at least 1000)"
    else
      fail "genesis difficulty is ${difficulty}, expected at least 1000"
    fi
  else
    pass "genesis difficulty is ${difficulty}"
  fi
  if [[ -n "$EXPECTED_GENESIS" ]]; then
    [[ "$hash" == "$EXPECTED_GENESIS" ]] && pass "genesis hash is ${EXPECTED_GENESIS:0:8}…" || fail "genesis hash is ${hash}, expected ${EXPECTED_GENESIS}"
  elif [[ "$hash" =~ ^[0-9a-f]{64}$ ]]; then
    pass "genesis hash is ${hash:0:8}…"
  else
    fail "genesis hash is ${hash}"
  fi

  if [[ "$PROFILE" == "ember" || "$PROFILE" == "tide" ]]; then
    json_value() {
      node -e '
        const data = JSON.parse(process.argv[1]);
        const value = process.argv[2].split(".").reduce((current, key) => current?.[key], data);
        if (value === undefined || value === null) process.stdout.write("");
        else if (typeof value === "object") process.stdout.write(JSON.stringify(value));
        else process.stdout.write(String(value));
      ' "$GENESIS_JSON" "$1"
    }
    native_name="$(json_value nativeName)"
    decimals="$(json_value decimals)"
    max_supply="$(json_value maxSupply)"
    allocation_total="$(json_value allocationTotal)"
    allocation_amounts="$(node -e 'const v = JSON.parse(process.argv[1]); process.stdout.write(JSON.stringify(v.allocations.map((a) => a.amount).sort()))' "$GENESIS_JSON")"
    extra_coins="$(node -e 'const v = JSON.parse(process.argv[1]); process.stdout.write(String(v.extraCoins.length))' "$GENESIS_JSON")"
    local_p2p_host="$(json_value p2pH)"
    local_rpc_host="$(json_value rpcHost)"
    rpc_mine="$(json_value rpcMine)"
    evm_enabled="$(json_value evmEnabled)"
    evm_host="$(json_value evmHost)"
    evm_port="$(json_value evmPort)"
    evm_chain="$(json_value evmChainId)"
    mining_enabled="$(json_value miningEnabled)"
    mining_miner_key_set="$(json_value miningMinerKeySet)"
    faucet_key_set="$(json_value faucetKeySet)"
    fees_enabled="$(json_value feesEnabled)"
    fee_wallet_address="$(node -e 'const v = JSON.parse(process.argv[1]); const k = process.argv[2]; process.stdout.write(v.feeWallets?.[k] ?? v.feeWallets?.[k.toUpperCase()] ?? "")' "$GENESIS_JSON" "$PROFILE_NATIVE_KEY")"
    burn_address="$(node -e 'const v = JSON.parse(process.argv[1]); const k = process.argv[2]; process.stdout.write(v.burnAddresses?.[k] ?? v.burnAddresses?.[k.toUpperCase()] ?? "")' "$GENESIS_JSON" "$PROFILE_NATIVE_KEY")"

    [[ "$native_name" == "$PROFILE_DISPLAY_NAME" ]] && pass "native coin name is ${PROFILE_DISPLAY_NAME}" || fail "native coin name is ${native_name}, expected ${PROFILE_DISPLAY_NAME}"
    [[ "$decimals" == "8" ]] && pass "native coin decimals are 8" || fail "native coin decimals are ${decimals}, expected 8"
    [[ "$max_supply" == "2100000000000000" ]] && pass "max supply is 21,000,000 ${PROFILE_NATIVE_SYMBOL}" || fail "max supply is ${max_supply}, expected 2100000000000000"
    [[ "$allocation_total" == "100000000000000" ]] && pass "genesis allocations total 1,000,000 ${PROFILE_NATIVE_SYMBOL}" || fail "genesis allocations total ${allocation_total}, expected 100000000000000"
    [[ "$allocation_amounts" == '["5000000000000","95000000000000"]' ]] && pass "genesis allocations are 950,000 and 50,000 ${PROFILE_NATIVE_SYMBOL}" || fail "genesis allocation amounts are ${allocation_amounts}, expected 95000000000000 and 5000000000000"
    [[ "$extra_coins" == "0" ]] && pass "no extra genesis coins" || fail "${PROFILE_DISPLAY_NAME} must have no extra genesis coins, found ${extra_coins}"
    [[ "$(json_value blockReward)" == "100000000" ]] && pass "block reward is 1 ${PROFILE_NATIVE_SYMBOL}" || fail "block reward is $(json_value blockReward), expected 100000000"
    [[ "$(json_value blockTimeMs)" == "15000" ]] && pass "block time target is 15 seconds" || fail "block time is $(json_value blockTimeMs), expected 15000 ms"
    [[ "$(json_value retargetInterval)" == "20" ]] && pass "difficulty retarget interval is 20 blocks" || fail "retarget interval is $(json_value retargetInterval), expected 20"
    [[ "$(json_value minDifficulty)" == "1000" ]] && pass "minimum difficulty is 1000" || fail "minimum difficulty is $(json_value minDifficulty), expected 1000"
    [[ "$(json_value halvingInterval)" == "10000000" ]] && pass "halving interval is 10,000,000 blocks" || fail "halving interval is $(json_value halvingInterval), expected 10000000"
    [[ "$local_p2p_host" == "0.0.0.0" ]] && pass "config p2p host is 0.0.0.0" || fail "config p2p host is ${local_p2p_host}, expected 0.0.0.0"
    [[ "$local_rpc_host" == "127.0.0.1" ]] && pass "config API host is loopback 127.0.0.1" || fail "config API host is ${local_rpc_host}, expected 127.0.0.1"
    [[ "$rpc_mine" == "false" ]] && pass "config RPC mining is off" || fail "config rpc.mineEnabled is ${rpc_mine}, expected false"
    [[ "$evm_enabled" == "false" ]] && pass "config EVM endpoint is off" || fail "config EVM endpoint is enabled; it must stay off for ${PROFILE_DISPLAY_NAME}"
    [[ "$evm_host" == "127.0.0.1" ]] && pass "config EVM host is loopback 127.0.0.1" || fail "config EVM host is ${evm_host}, expected 127.0.0.1"
    [[ "$evm_port" == "$PROFILE_EVM_PORT" ]] && pass "config EVM port is reserved at ${PROFILE_EVM_PORT}" || fail "config EVM port is ${evm_port}, expected ${PROFILE_EVM_PORT}"
    [[ "$evm_chain" == "$PROFILE_EVM_CHAIN_ID" ]] && pass "config EVM chain id is reserved at ${PROFILE_EVM_CHAIN_ID}" || fail "config EVM chain id is ${evm_chain}, expected ${PROFILE_EVM_CHAIN_ID}"
    [[ "$mining_enabled" == "false" ]] && pass "config mining is off until the env enables it" || fail "config mining.enabled is ${mining_enabled}, expected false"
    [[ "$mining_miner_key_set" == "false" ]] && pass "config holds no miner private key" || fail "config mining.minerKey must be empty; the key belongs in ${MINER_KEY}"
    [[ "$faucet_key_set" == "false" ]] && pass "config holds no faucet private key" || fail "config rpc.faucetPrivateKey must be empty"
    [[ "$fees_enabled" == "true" ]] && pass "fees are enabled from block 1" || fail "config fees.enabled is ${fees_enabled}, expected true"
    if [[ "$fee_wallet_address" =~ ^fl[1-9A-HJ-NP-Za-km-z]{28,40}$ ]]; then
      pass "${PROFILE_DISPLAY_NAME} fee wallet address is ${fee_wallet_address}"
    else
      fail "${PROFILE_DISPLAY_NAME} fee wallet address is missing or invalid: ${fee_wallet_address:-unset}"
    fi
    if [[ "$burn_address" =~ ^fl[1-9A-HJ-NP-Za-km-z]{28,40}$ ]]; then
      pass "${PROFILE_DISPLAY_NAME} burn address is ${burn_address}"
    else
      fail "${PROFILE_DISPLAY_NAME} burn address is missing or invalid: ${burn_address:-unset}"
    fi
    if [[ -n "$fee_wallet_address" && "$fee_wallet_address" == "$burn_address" ]]; then
      fail "${PROFILE_DISPLAY_NAME} fee wallet and burn address must be different"
    fi
    if node -e 'const [v, a] = [JSON.parse(process.argv[1]), process.argv[2]]; process.exit(v.allocations.some((x) => x.address === a) ? 1 : 0)' "$GENESIS_JSON" "$fee_wallet_address"; then
      pass "${PROFILE_DISPLAY_NAME} fee wallet is separate from the genesis allocations"
    else
      fail "${PROFILE_DISPLAY_NAME} fee wallet must not be a genesis allocation address"
    fi
    if node -e 'const [v, a] = [JSON.parse(process.argv[1]), process.argv[2]]; process.exit(v.allocations.some((x) => x.address === a) ? 1 : 0)' "$GENESIS_JSON" "$burn_address"; then
      pass "${PROFILE_DISPLAY_NAME} burn address is separate from the genesis allocations"
    else
      fail "${PROFILE_DISPLAY_NAME} burn address must not be a genesis allocation address"
    fi
    FEE_WALLET_ADDRESS="$fee_wallet_address"
    BURN_ADDRESS="$burn_address"
  fi
fi

if [[ "$MODE" == "preflight" ]]; then
  section "listeners"
  LISTEN_PORTS="${PROFILE_P2P_PORT}, ${PROFILE_RPC_PORT}"
  LISTEN_PATTERN="${PROFILE_P2P_PORT}|${PROFILE_RPC_PORT}"
  if [[ "$PROFILE" != "entangle" ]]; then
    LISTEN_PORTS="${PROFILE_P2P_PORT}, ${PROFILE_RPC_PORT} and reserved EVM ${PROFILE_EVM_PORT}"
    LISTEN_PATTERN="${LISTEN_PATTERN}|${PROFILE_EVM_PORT}"
  fi
  if ! command -v ss >/dev/null 2>&1; then
    fail "ss is required to prove that TCP ${PROFILE_P2P_PORT}, ${PROFILE_RPC_PORT} and ${PROFILE_EVM_PORT} are free"
  elif ss -ltn 2>/dev/null | awk '{print $4}' | grep -Eq ":(${LISTEN_PATTERN})$"; then
    if ss -ltnp 2>/dev/null | grep -Eq "0\\.0\\.0\\.0:${PROFILE_RPC_PORT}|\\[::\\]:${PROFILE_RPC_PORT}"; then
      fail "API port ${PROFILE_RPC_PORT} is bound beyond loopback"
    fi
    if curl -fsS --max-time 2 "$RPC_URL/api/status" >/dev/null 2>&1; then
      fail "a running node already answers on ${RPC_URL}; its chain ID may collide with ${EXPECTED_CHAIN_ID}. The default preflight does not verify a running node"
    else
      fail "a process is already listening on ${LISTEN_PORTS}; stop the old node before launch. The default preflight does not verify a running node"
    fi
  else
    pass "ports ${LISTEN_PORTS} are free"
  fi
fi

section "miner"
if [[ ! -f "$MINER_KEY" ]]; then
  fail "miner key not found at ${MINER_KEY}; create it with: node src/cli.ts wallet new --out ${MINER_KEY} --label seed"
else
  mode="$(stat -c '%a' "$MINER_KEY" 2>/dev/null || echo unknown)"
  case "$mode" in
    400|600) pass "miner key permissions are ${mode}" ;;
    640) warn "miner key permissions are 640; prefer 600" ;;
    *) warn "miner key permissions are ${mode}; use chmod 600" ;;
  esac
  address="$(cd "$CHAIN_DIR" && node src/cli.ts wallet show --key "$MINER_KEY" 2>/dev/null | awk '/^address/{print $2}')"
  if [[ "$address" =~ ^fl[1-9A-HJ-NP-Za-km-z]{28,40}$ ]]; then
    pass "miner address is ${address}"
    MINER_ADDRESS="$address"
  else
    fail "miner key could not be read at ${MINER_KEY}"
  fi
fi

if [[ "$PROFILE" == "ember" || "$PROFILE" == "tide" ]]; then
  section "${PROFILE_DISPLAY_NAME} fee wallet key"
  if [[ -z "$FEE_WALLET_ADDRESS" ]]; then
    fail "cannot check the ${PROFILE_DISPLAY_NAME} fee wallet key because the config fee wallet address is invalid"
  else
    fee_key=""
    fee_asset_key="${PROFILE_NATIVE_SYMBOL,,}.json"
    for candidate in "${FEE_DIR}/${fee_asset_key}" "${FEE_DIR}/${PROFILE}.json"; do
      if [[ -f "$candidate" ]]; then
        candidate_address="$(cd "$CHAIN_DIR" && node src/cli.ts wallet show --key "$candidate" 2>/dev/null | awk '/^address/{print $2}')"
        if [[ "$candidate_address" == "$FEE_WALLET_ADDRESS" ]]; then
          fee_key="$candidate"
          FEE_KEY="$candidate"
          break
        fi
        [[ -n "$fee_key" ]] || fee_key="$candidate"
      fi
    done
    if [[ -z "$fee_key" ]]; then
      fail "fee wallet key not found at ${FEE_DIR}/${fee_asset_key} or ${FEE_DIR}/${PROFILE}.json; put the key for ${FEE_WALLET_ADDRESS} there with mode 0600"
    else
      mode="$(stat -c '%a' "$fee_key" 2>/dev/null || echo unknown)"
      case "$mode" in
        400|600) pass "fee wallet key permissions are ${mode}" ;;
        640) warn "fee wallet key permissions are 640; prefer 600" ;;
        *) warn "fee wallet key permissions are ${mode}; use chmod 600" ;;
      esac
      fee_address="$(cd "$CHAIN_DIR" && node src/cli.ts wallet show --key "$fee_key" 2>/dev/null | awk '/^address/{print $2}')"
      if [[ "$fee_address" == "$FEE_WALLET_ADDRESS" ]]; then
        pass "fee wallet key at ${fee_key} matches the configured address ${FEE_WALLET_ADDRESS}"
      elif [[ "$fee_address" =~ ^fl[1-9A-HJ-NP-Za-km-z]{28,40}$ ]]; then
        fail "fee wallet key at ${fee_key} has address ${fee_address}, expected configured fee wallet ${FEE_WALLET_ADDRESS}"
      else
        fail "fee wallet key could not be read at ${fee_key}"
      fi
    fi
    if [[ -n "$MINER_ADDRESS" ]]; then
      if [[ "$MINER_ADDRESS" != "$FEE_WALLET_ADDRESS" && "$MINER_ADDRESS" != "$BURN_ADDRESS" ]]; then
        pass "miner address is separate from the fee wallet and burn address"
      else
        fail "miner key must be separate from the ${PROFILE_DISPLAY_NAME} fee wallet and burn address"
      fi
    fi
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
      [[ "$api_genesis" == "$EXPECTED_GENESIS" ]] && pass "API genesis hash is ${EXPECTED_GENESIS:0:8}…" || fail "API genesis hash is ${api_genesis}"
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
