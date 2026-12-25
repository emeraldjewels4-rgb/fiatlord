#!/usr/bin/env bash
# Preflight for the NIGHTOWL seed host. Run this script from a checkout of the
# current main branch; do not copy it into an older checkout.
#
# This script makes no firewall changes and does not start a node. The default
# preflight checks the checkout, genesis config, dependencies, miner key,
# listeners and firewall visibility. It never checks a running node.
#
# Usage:
#   MINER_KEY=/etc/loveriver-entangle/miner.json bash chain/deploy/seed-preflight.sh
#   MINER_KEY=/etc/loveriver-entangle/miner.json bash chain/deploy/seed-preflight.sh --post-start
#
# Run the default preflight before start. Run --post-start only after the node
# from this checkout is running. The API and mining checks run only in that mode.
#
# Run it with sudo when you want the local firewall rules checked.

set -euo pipefail

MODE="preflight"
case "${1:-}" in
  "") ;;
  --post-start) MODE="post-start" ;;
  -h|--help)
    printf 'Usage: %s [--post-start]\n' "$0"
    printf 'Default mode checks the host and requires TCP 20100 and 8545 to be free.\n'
    printf '--post-start checks the API and mining on an already-running node.\n'
    exit 0
    ;;
  *)
    printf 'Unknown option: %s\n' "$1" >&2
    printf 'Usage: %s [--post-start]\n' "$0" >&2
    exit 2
    ;;
esac

EXPECTED_CHAIN_ID="loveriver-entangle-1"
EXPECTED_GENESIS="0000011237b8472ff38448c6a3527f18f6aa2a2d16ccd005a1c274a109eed491"
CHAIN_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
REPO_ROOT="$(cd "$CHAIN_DIR/.." && pwd)"
MINER_KEY="${MINER_KEY:-/etc/loveriver-entangle/miner.json}"
RPC_URL="${RPC_URL:-http://127.0.0.1:8545}"
FAILED=0
WARNED=0

pass() { printf 'PASS  %s\n' "$*"; }
warn() { printf 'WARN  %s\n' "$*"; WARNED=1; }
fail() { printf 'FAIL  %s\n' "$*" >&2; FAILED=1; }

section() { printf '\n== %s ==\n' "$*"; }

section "checkout"
commit="$(git -C "$REPO_ROOT" rev-parse HEAD 2>/dev/null || true)"
branch="$(git -C "$REPO_ROOT" symbolic-ref --quiet --short HEAD 2>/dev/null || true)"
main_commit="$(git -C "$REPO_ROOT" rev-parse --verify refs/heads/main 2>/dev/null || git -C "$REPO_ROOT" rev-parse --verify refs/remotes/origin/main 2>/dev/null || true)"
if [[ -z "$commit" ]]; then
  fail "not a git checkout at ${REPO_ROOT}; run from a main checkout"
elif [[ "$branch" == "main" ]]; then
  pass "checkout is on main at ${commit:0:7}"
elif [[ -n "$main_commit" && "$commit" == "$main_commit" ]]; then
  pass "HEAD is main at ${commit:0:7}"
elif [[ -n "$main_commit" ]]; then
  mapfile -t launch_paths < <(git -C "$REPO_ROOT" ls-tree -r --name-only "$main_commit" -- chain | awk '$0 !~ /^chain\/deploy\//')
  if [[ ${#launch_paths[@]} -gt 0 ]] && git -C "$REPO_ROOT" diff --quiet "$main_commit" "$commit" -- "${launch_paths[@]}"; then
    pass "chain files match main at ${main_commit:0:7} (HEAD is ${commit:0:7})"
  else
    fail "chain files differ from main at ${main_commit:0:7}; HEAD is ${commit:0:7}"
  fi
else
  fail "checkout is ${branch:-detached} at ${commit:0:7}, and no main branch was found"
fi
if [[ -n "$(git -C "$REPO_ROOT" status --porcelain --untracked-files=no)" ]]; then
  warn "tracked files are modified; use a clean checkout for launch"
else
  pass "tracked files are clean"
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
GENESIS_JSON="$(
  cd "$CHAIN_DIR"
  PREFLIGHT_DATA="$TMP_DATA" node --input-type=module <<'NODE' | tail -n 1
import { loadConfig } from "./src/config.ts";
import { Chain } from "./src/chain.ts";
const config = loadConfig("chain.config.json", {});
config.dataDir = process.env.PREFLIGHT_DATA;
const chain = await Chain.open(config);
try {
  console.log(JSON.stringify({
    chainId: config.chainId,
    timestamp: config.genesis.timestamp,
    difficulty: config.genesis.difficulty,
    hash: chain.genesisHash,
  }));
} finally {
  await chain.close();
}
NODE
)"
chain_id="$(node -e 'const v=JSON.parse(process.argv[1]); process.stdout.write(v.chainId)' "$GENESIS_JSON")"
timestamp="$(node -e 'const v=JSON.parse(process.argv[1]); process.stdout.write(String(v.timestamp))' "$GENESIS_JSON")"
difficulty="$(node -e 'const v=JSON.parse(process.argv[1]); process.stdout.write(String(v.difficulty))' "$GENESIS_JSON")"
hash="$(node -e 'const v=JSON.parse(process.argv[1]); process.stdout.write(v.hash)' "$GENESIS_JSON")"
[[ "$chain_id" == "$EXPECTED_CHAIN_ID" ]] && pass "chain id is ${EXPECTED_CHAIN_ID}" || fail "chain id is ${chain_id}"
[[ "$timestamp" == "1797076800000" ]] && pass "genesis time is 2026-12-12 12:00:00 UTC" || fail "genesis timestamp is ${timestamp}"
[[ "$difficulty" == "4000000" ]] && pass "genesis difficulty is 4,000,000" || fail "genesis difficulty is ${difficulty}"
[[ "$hash" == "$EXPECTED_GENESIS" ]] && pass "genesis hash is 000002b0…" || fail "genesis hash is ${hash}"

if [[ "$MODE" == "preflight" ]]; then
  section "listeners"
  if ! command -v ss >/dev/null 2>&1; then
    fail "ss is required to prove that TCP 20100 and 8545 are free"
  elif ss -ltn 2>/dev/null | awk '{print $4}' | grep -Eq ':(20100|8545)$'; then
    if ss -ltnp 2>/dev/null | grep -Eq '0\.0\.0\.0:8545|\[::\]:8545'; then
      fail "API port 8545 is bound beyond loopback"
    fi
    fail "a process is already listening on 20100 or 8545; stop the old node before launch. The default preflight does not verify a running node"
  else
    pass "ports 20100 and 8545 are free"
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
    if grep -Eq '20100/tcp.*ALLOW|20100.*ALLOW' <<<"$ufw_status"; then
      pass "ufw allows TCP 20100"
    else
      fail "ufw does not allow TCP 20100; run: sudo ufw allow 20100/tcp"
    fi
    if grep -Eq '8545/tcp.*ALLOW|8545.*ALLOW' <<<"$ufw_status"; then
      fail "ufw allows TCP 8545; remove that rule and keep the API on loopback"
    else
      pass "ufw does not expose TCP 8545"
    fi
  fi
elif command -v nft >/dev/null 2>&1; then
  nft_rules="$(nft list ruleset 2>/dev/null || true)"
  if [[ -n "$nft_rules" ]]; then
    FIREWALL_VISIBLE=1
    if grep -Eq 'tcp dport 20100.*accept|20100.*accept' <<<"$nft_rules"; then
      pass "nftables has an accept rule for TCP 20100"
    else
      warn "nftables has no visible accept rule for TCP 20100"
    fi
  fi
elif command -v iptables >/dev/null 2>&1; then
  iptables_rules="$(iptables -S 2>/dev/null || true)"
  if [[ -n "$iptables_rules" ]]; then
    FIREWALL_VISIBLE=1
    if grep -Eq -- '--dport 20100.*-j ACCEPT' <<<"$iptables_rules"; then
      pass "iptables has an accept rule for TCP 20100"
    else
      warn "iptables has no visible accept rule for TCP 20100"
    fi
  fi
fi
if [[ "$FIREWALL_VISIBLE" -eq 0 ]]; then
  warn "local firewall rules cannot be read; run with sudo, or verify the host and cloud firewall"
fi
warn "open TCP 20100 in the VPS provider firewall; keep TCP 8545 closed"

if [[ "$MODE" == "post-start" ]]; then
  section "API and mining (post-start)"
  if ! status="$(curl -fsS --max-time 3 "$RPC_URL/api/status" 2>/dev/null)"; then
    fail "API is not running at ${RPC_URL}; start the node from this checkout, then rerun with --post-start"
  else
    api_chain="$(node -e 'const v=JSON.parse(process.argv[1]); process.stdout.write(v.chainId)' "$status")"
    api_genesis="$(node -e 'const v=JSON.parse(process.argv[1]); process.stdout.write(v.genesisHash)' "$status")"
    api_height="$(node -e 'const v=JSON.parse(process.argv[1]); process.stdout.write(String(v.height))' "$status")"
    [[ "$api_chain" == "$EXPECTED_CHAIN_ID" ]] && pass "API chain id is ${EXPECTED_CHAIN_ID}" || fail "API chain id is ${api_chain}"
    [[ "$api_genesis" == "$EXPECTED_GENESIS" ]] && pass "API genesis hash is 000002b0…" || fail "API genesis hash is ${api_genesis}"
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
