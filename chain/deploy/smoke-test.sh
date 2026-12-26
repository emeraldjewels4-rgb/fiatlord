#!/usr/bin/env bash
#
# End-to-end smoke test, run from the chain directory:
#
#   bash deploy/smoke-test.sh
#   bash deploy/smoke-test.sh --profile ember
#
# Reads the selected profile's chain ID, native coin, ports, data path and unit
# names from deploy/profile-render.mjs. Starts a real node with a generated
# profile config and an isolated temporary data directory, mines blocks, sends
# a transfer with the wallet CLI, waits for confirmation, checks the recipient's
# balance, then stops the node. Exits non-zero on any mismatch.

set -euo pipefail

PROFILE="${PROFILE:-entangle}"
usage() {
  printf 'Usage: %s [--profile entangle|ember|tide]\n' "$0"
  printf 'Starts an isolated node with the selected profile and runs an end-to-end transfer.\n'
}
while (($#)); do
  case "$1" in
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

cd "$(dirname "$0")/.."

if ! PROFILE_JSON="$(node deploy/profile-render.mjs --profile "$PROFILE" --json)"; then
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

CHAIN_ID="$(profile_value profile.chainId)"
NATIVE_SYMBOL="$(profile_value profile.nativeSymbol)"
PROFILE_P2P_PORT="$(profile_value profile.p2pPort)"
PROFILE_RPC_PORT="$(profile_value profile.rpcPort)"
PROFILE_DATA_DIR="$(profile_value profile.dataDir)"
NODE_UNIT="$(profile_value profile.nodeUnit)"
FEE_UNIT="$(profile_value profile.feeUnit)"
FEE_TIMER="$(profile_value profile.feeTimer)"

WORK="$(mktemp -d)"
export CHAIN_DATA_DIR="$WORK/data"
export CHAIN_CONFIG="$WORK/chain.config.json"
export CHAIN_RPC_HOST=127.0.0.1
export CHAIN_RPC_PORT="${CHAIN_RPC_PORT:-$PROFILE_RPC_PORT}"
export CHAIN_P2P_HOST=127.0.0.1
export CHAIN_P2P_PORT="${CHAIN_P2P_PORT:-$PROFILE_P2P_PORT}"
export CHAIN_MINE=1
export CHAIN_LOG_LEVEL=info

RPC="http://127.0.0.1:${CHAIN_RPC_PORT}"
PID=""
cleanup() {
  if [[ -n "$PID" ]] && kill -0 "$PID" 2>/dev/null; then
    kill "$PID" 2>/dev/null || true
    wait "$PID" 2>/dev/null || true
  fi
  rm -rf "$WORK"
}
trap cleanup EXIT

say() { printf '\n== %s\n' "$*"; }
check() {
  if [[ "$1" == "true" ]]; then
    printf 'PASS  %s\n' "$2"
  else
    printf 'FAIL  %s\n' "$2" >&2
    exit 1
  fi
}

say "profile ${PROFILE}"
echo "chain      ${CHAIN_ID} (${NATIVE_SYMBOL})"
echo "ports      p2p ${CHAIN_P2P_PORT}, api ${CHAIN_RPC_PORT}"
echo "data       ${PROFILE_DATA_DIR} (isolated run uses ${CHAIN_DATA_DIR})"
echo "units      ${NODE_UNIT}, ${FEE_UNIT}, ${FEE_TIMER}"

SMOKE_PROFILE_JSON="$PROFILE_JSON" node --input-type=module <<'NODE'
import { writeFileSync } from "node:fs";
import { defaultConfig, DEFAULT_NIGHTOWL_FEE_WALLET } from "./src/config.ts";
import { chainProfile } from "./src/chain-profiles.ts";

const rendered = JSON.parse(process.env.SMOKE_PROFILE_JSON);
const profile = chainProfile(rendered.profile.chainId);
if (!profile) throw new Error(`unknown profile chain ${rendered.profile.chainId}`);
const config = defaultConfig();
config.chainId = profile.chainId;
config.nativeCoin = { ...profile.nativeCoin };
config.dataDir = process.env.CHAIN_DATA_DIR;
config.genesis = {
  ...config.genesis,
  timestamp: Date.now() - 3_600_000,
  difficulty: 2,
  minDifficulty: 1,
  blockTimeMs: 1000,
  retargetInterval: 1_000_000,
  blockReward: "100000000",
  halvingInterval: 0,
  allocations: [],
};
delete config.genesis.maxSupply;
config.p2p = {
  ...config.p2p,
  host: "127.0.0.1",
  port: Number(process.env.CHAIN_P2P_PORT),
  peers: [],
};
config.rpc = {
  ...config.rpc,
  host: "127.0.0.1",
  port: Number(process.env.CHAIN_RPC_PORT),
  mineEnabled: false,
};
config.evm = { ...config.evm, enabled: false, chainId: profile.evmChainId };
config.mining = { ...config.mining, enabled: false, minerKey: null };
config.fees = {
  ...config.fees,
  enabled: false,
  wallets: { [profile.nativeCoin.symbol.toLowerCase()]: DEFAULT_NIGHTOWL_FEE_WALLET },
  burnAddresses: {},
};
delete config.fees.activationHeight;
delete config.fees.perAsset;
delete config.fees.evm;
writeFileSync(process.env.CHAIN_CONFIG, JSON.stringify(config, null, 2));
NODE

say "creating wallets"
node src/cli.ts wallet new --out "$WORK/miner.json"
node src/cli.ts wallet new --out "$WORK/recipient.json"
RECIPIENT="$(node -e 'process.stdout.write(JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).address)' "$WORK/recipient.json")"
echo "recipient $RECIPIENT"

say "starting node"
node src/cli.ts mine --key "$WORK/miner.json" > "$WORK/node.log" 2>&1 &
PID=$!

for _ in $(seq 1 120); do
  curl -sf "$RPC/health" >/dev/null 2>&1 && break
  sleep 0.25
done
curl -sf "$RPC/health" >/dev/null || { cat "$WORK/node.log"; exit 1; }

say "checking status and profile chain"
STATUS="$(curl -fsS "$RPC/api/status")"
API_CHAIN="$(node -e 'const v=JSON.parse(process.argv[1]); process.stdout.write(v.chainId)' "$STATUS")"
GENESIS_HASH="$(node -e 'const v=JSON.parse(process.argv[1]); process.stdout.write(v.genesisHash || "")' "$STATUS")"
check "$([[ "$API_CHAIN" == "$CHAIN_ID" ]] && echo true || echo false)" "status chain id is ${CHAIN_ID}"
check "$([[ "$GENESIS_HASH" =~ ^[0-9a-f]{64}$ ]] && echo true || echo false)" "status genesis hash is ${GENESIS_HASH:0:8}…"

say "mining two blocks"
for _ in $(seq 1 240); do
  HEIGHT="$(curl -s "$RPC/api/status" | sed -n 's/.*"height":\([0-9]*\).*/\1/p')"
  [[ "${HEIGHT:-0}" -ge 2 ]] && break
  sleep 0.25
done
[[ "${HEIGHT:-0}" -ge 2 ]] || { echo "height stayed at ${HEIGHT:-0}"; cat "$WORK/node.log"; exit 1; }
FIRST_HEIGHT="$HEIGHT"
echo "height $HEIGHT"

for _ in $(seq 1 240); do
  HEIGHT="$(curl -s "$RPC/api/status" | sed -n 's/.*"height":\([0-9]*\).*/\1/p')"
  [[ "${HEIGHT:-0}" -gt "$FIRST_HEIGHT" ]] && break
  sleep 0.25
done
check "$([[ "${HEIGHT:-0}" -gt "$FIRST_HEIGHT" ]] && echo true || echo false)" "height gained from ${FIRST_HEIGHT} to ${HEIGHT:-0}"

PEERS="$(curl -fsS "$RPC/api/peers")"
PEER_COUNT="$(node -e 'const v=JSON.parse(process.argv[1]); process.stdout.write(String(Array.isArray(v.peers) ? v.peers.length : "invalid"))' "$PEERS")"
check "$([[ "$PEER_COUNT" =~ ^[0-9]+$ ]] && echo true || echo false)" "peer count is ${PEER_COUNT}"

if [[ "$PROFILE" == "entangle" ]]; then
  SEND_FEE="0.001"
else
  SEND_FEE="0.66"
fi

say "sending 1.5 ${NATIVE_SYMBOL}"
node src/cli.ts wallet send --key "$WORK/miner.json" --to "$RECIPIENT" --amount 1.5 --fee "$SEND_FEE" --rpc "$RPC"

say "waiting for confirmation"
BALANCE=""
for _ in $(seq 1 240); do
  BALANCE="$(curl -s "$RPC/api/account/$RECIPIENT" | sed -n 's/.*"balance":"\([0-9]*\)".*/\1/p')"
  [[ "$BALANCE" == "150000000" ]] && break
  sleep 0.25
done

if [[ "$BALANCE" != "150000000" ]]; then
  echo "recipient balance is ${BALANCE:-unknown}, expected 150000000"
  cat "$WORK/node.log"
  exit 1
fi

say "balances"
curl -s "$RPC/api/account/$RECIPIENT"; echo
node src/cli.ts wallet balance --key "$WORK/recipient.json" --rpc "$RPC"

say "status"
curl -s "$RPC/api/status"; echo
curl -s "$RPC/api/blocks?limit=1" | head -c 300; echo

say "smoke test passed for profile ${PROFILE} (${CHAIN_ID})"
