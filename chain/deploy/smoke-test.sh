#!/usr/bin/env bash
#
# End-to-end smoke test, run from the chain directory:
#
#   bash deploy/smoke-test.sh
#
# Starts a real node on temporary ports with a fresh data directory, mines
# blocks, sends a transfer with the wallet CLI, waits for confirmation, checks
# the recipient's balance, then stops the node. Exits non-zero on any mismatch.

set -euo pipefail

cd "$(dirname "$0")/.."

WORK="$(mktemp -d)"
export CHAIN_DATA_DIR="$WORK/data"
export CHAIN_RPC_HOST=127.0.0.1
export CHAIN_RPC_PORT="${CHAIN_RPC_PORT:-8701}"
export CHAIN_P2P_HOST=127.0.0.1
export CHAIN_P2P_PORT="${CHAIN_P2P_PORT:-22071}"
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

say "mining two blocks"
for _ in $(seq 1 240); do
  HEIGHT="$(curl -s "$RPC/api/status" | sed -n 's/.*"height":\([0-9]*\).*/\1/p')"
  [[ "${HEIGHT:-0}" -ge 2 ]] && break
  sleep 0.25
done
[[ "${HEIGHT:-0}" -ge 2 ]] || { echo "height stayed at ${HEIGHT:-0}"; cat "$WORK/node.log"; exit 1; }
echo "height $HEIGHT"

say "sending 1.5 NIGHTOWL"
node src/cli.ts wallet send --key "$WORK/miner.json" --to "$RECIPIENT" --amount 1.5 --fee 0.001 --rpc "$RPC"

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

say "smoke test passed"
