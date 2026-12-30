#!/usr/bin/env bash
# One-command restore for an Ember or Tide follower node.
#
# Usage:
#   bash chain/scripts/follower-recover.sh --chain ember --latest
#   bash chain/scripts/follower-recover.sh --chain tide --offsite-dir /mnt/offsite --latest
#   bash chain/scripts/follower-recover.sh --chain ember --archive FILE
#
# Options:
#   --chain NAME            ember or tide (required)
#   --latest                use the newest backup archive
#   --archive FILE          explicit plain .tar.gz or encrypted .bak archive
#   --backup-dir DIR        local archive dir (default /var/backups/loveriver-<chain>)
#   --offsite-dir DIR       encrypted offsite archive dir for --latest or --archive
#   --config FILE           chain config (default /opt/loveriver-<chain>/chain/<chain>.config.json)
#   --data-dir DIR          follower data dir (default /var/lib/loveriver-<chain>/follower)
#   --unit NAME             follower unit (default loveriver-<chain>-follower.service)
#   --rpc-port PORT         follower API port (default 8557 for Ember, 8567 for Tide)
#   --health-timeout SEC    seconds to wait for the restored follower (default 300)
#   --no-restart            restore files only; do not stop or start the unit
#   --dry-run               verify the archive and print the restore plan; change nothing
#   --passphrase-stdin      read the offsite backup passphrase from one stdin line
#
# The command verifies the archive checksum, chain ID, genesis and snapshot before
# touching live data. It stops the follower, keeps the old data in a sibling
# .pre-restore-* directory, restores only chain data (live keys are untouched) and
# keeps the follower's existing meta/identity.json. If the new data does not start
# healthy on the expected chain and genesis, it restores the old data and restarts it.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CHAIN_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
NODE_BIN="${NODE_BIN:-node}"
SYSTEMCTL="${SYSTEMCTL_BIN:-systemctl}"
CURL_BIN="${CURL_BIN:-curl}"
CHAIN=""
ARCHIVE=""
BACKUP_DIR=""
OFFSITE_DIR=""
CONFIG=""
DATA_DIR=""
UNIT=""
RPC_PORT=""
HEALTH_TIMEOUT=300
NO_RESTART=0
DRY_RUN=0
LATEST=0
PASS_STDIN=0

die() { printf 'error: %s\n' "$*" >&2; exit 1; }

usage() {
  sed -n '2,30p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --chain) CHAIN="${2:?--chain needs a value}"; shift 2 ;;
    --archive) ARCHIVE="${2:?--archive needs a value}"; shift 2 ;;
    --latest) LATEST=1; shift ;;
    --backup-dir) BACKUP_DIR="${2:?--backup-dir needs a value}"; shift 2 ;;
    --offsite-dir) OFFSITE_DIR="${2:?--offsite-dir needs a value}"; shift 2 ;;
    --config) CONFIG="${2:?--config needs a value}"; shift 2 ;;
    --data-dir) DATA_DIR="${2:?--data-dir needs a value}"; shift 2 ;;
    --unit) UNIT="${2:?--unit needs a value}"; shift 2 ;;
    --rpc-port) RPC_PORT="${2:?--rpc-port needs a value}"; shift 2 ;;
    --health-timeout) HEALTH_TIMEOUT="${2:?--health-timeout needs a value}"; shift 2 ;;
    --no-restart) NO_RESTART=1; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    --passphrase-stdin) PASS_STDIN=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) die "unknown argument $1" ;;
  esac
done

case "$CHAIN" in
  ember) CHAIN_ID="loveriver-ember-1"; SERVICE_USER="loveriver-ember"; DEFAULT_RPC_PORT="8557" ;;
  tide) CHAIN_ID="loveriver-tide-1"; SERVICE_USER="loveriver-tide"; DEFAULT_RPC_PORT="8567" ;;
  *) die "--chain must be ember or tide" ;;
esac
CONFIG="${CONFIG:-/opt/loveriver-${CHAIN}/chain/${CHAIN}.config.json}"
DATA_DIR="${DATA_DIR:-/var/lib/loveriver-${CHAIN}/follower}"
UNIT="${UNIT:-loveriver-${CHAIN}-follower.service}"
RPC_PORT="${RPC_PORT:-${DEFAULT_RPC_PORT}}"
BACKUP_DIR="${BACKUP_DIR:-/var/backups/loveriver-${CHAIN}}"
if ! [[ "$HEALTH_TIMEOUT" =~ ^[0-9]+$ ]]; then die "--health-timeout must be a non-negative integer"; fi
if ! [[ "$RPC_PORT" =~ ^[0-9]+$ ]]; then die "--rpc-port must be a number"; fi
if [[ -z "$ARCHIVE" && "$LATEST" != "1" ]]; then die "pass --archive FILE or --latest"; fi
if [[ -n "$ARCHIVE" && "$LATEST" == "1" ]]; then die "use --archive or --latest, not both"; fi
[[ -f "$CONFIG" ]] || die "chain config not found: ${CONFIG}"

RESTORE_ARGS=(--chain "$CHAIN" --config "$CONFIG")
if [[ -n "$ARCHIVE" ]]; then
  RESTORE_ARGS+=(--archive "$ARCHIVE")
else
  RESTORE_ARGS+=(--backup-dir "$BACKUP_DIR" --latest)
fi
if [[ -n "$OFFSITE_DIR" ]]; then RESTORE_ARGS+=(--offsite-dir "$OFFSITE_DIR"); fi
if (( PASS_STDIN == 1 )); then RESTORE_ARGS+=(--passphrase-stdin); fi

if (( DRY_RUN == 1 )); then
  bash "${SCRIPT_DIR}/chain-restore.sh" "${RESTORE_ARGS[@]}" --verify-only
  printf 'dry-run: would stop %s, restore %s from %s into %s, keep old data as a .pre-restore-* copy and start %s\n' \
    "$UNIT" "$CHAIN_ID" "${ARCHIVE:-${OFFSITE_DIR:-$BACKUP_DIR}}" "$DATA_DIR" "$UNIT"
  printf 'dry-run: live key files are not changed\n'
  exit 0
fi

if (( NO_RESTART == 0 )); then
  command -v "$SYSTEMCTL" >/dev/null 2>&1 || die "systemctl is required unless --no-restart is used"
  command -v "$CURL_BIN" >/dev/null 2>&1 || die "curl is required unless --no-restart is used"
fi

STAGE="$(mktemp -d "${TMPDIR:-/tmp}/loveriver-${CHAIN}-follower-recover.XXXXXX")"
RESTORE_TMP=""
OLD_DIR=""
HAD_OLD=0
SWAPPED=0
cleanup() {
  rm -rf "$STAGE"
  [[ -z "$RESTORE_TMP" ]] || rm -rf "$RESTORE_TMP"
}
rollback() {
  printf '\n==> restore failed; putting the previous follower data back\n' >&2
  if (( SWAPPED == 1 )); then
    rm -rf -- "$DATA_DIR"
    if (( HAD_OLD == 1 )) && [[ -d "$OLD_DIR" ]]; then
      mv -- "$OLD_DIR" "$DATA_DIR"
    fi
  fi
  if (( NO_RESTART == 0 )); then
    "$SYSTEMCTL" start "$UNIT" >/dev/null 2>&1 || true
  fi
}
trap cleanup EXIT

bash "${SCRIPT_DIR}/chain-restore.sh" "${RESTORE_ARGS[@]}" --target "${STAGE}/restored" --force
RESTORED_DATA="${STAGE}/restored/data"
[[ -f "${RESTORED_DATA}/blocks.jsonl" ]] || die "restored archive has no blocks.jsonl"

# Keep the local node identity across a restore.
if [[ -f "${DATA_DIR}/meta/identity.json" ]]; then
  mkdir -p "${RESTORED_DATA}/meta"
  cp -p "${DATA_DIR}/meta/identity.json" "${RESTORED_DATA}/meta/identity.json"
fi

HEIGHT="$("$NODE_BIN" -e '
const fs = require("fs");
const lines = fs.readFileSync(process.argv[1], "utf8").trim().split("\n").filter(Boolean);
let height = "unknown";
try { height = String(JSON.parse(lines[lines.length - 1]).header.height); } catch {}
process.stdout.write(height);
' "${RESTORED_DATA}/blocks.jsonl")"

EXPECTED_JSON="$(cd "$CHAIN_DIR" && "$NODE_BIN" --input-type=module -e '
import { pathToFileURL } from "node:url";
const [configPath, chainDir] = process.argv.slice(1);
const base = pathToFileURL(chainDir + "/");
const { loadConfig } = await import(new URL("src/config.ts", base).href);
const { State } = await import(new URL("src/state.ts", base).href);
const { createGenesisBlock, blockHash } = await import(new URL("src/block.ts", base).href);
const config = loadConfig(configPath, {});
const state = State.fromAllocations(
  config.genesis.allocations,
  config.genesis.coins ?? [],
  config.genesis.bridgeAuthority ?? null,
);
const genesis = createGenesisBlock(config, state);
process.stdout.write(JSON.stringify({ chainId: config.chainId, genesisHash: blockHash(genesis.header) }));
' "$CONFIG" "$CHAIN_DIR")"
EXPECTED_CHAIN_ID="$(printf '%s' "$EXPECTED_JSON" | "$NODE_BIN" -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.parse(s).chainId))')"
EXPECTED_GENESIS="$(printf '%s' "$EXPECTED_JSON" | "$NODE_BIN" -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.parse(s).genesisHash))')"

OWNER="$(stat -c '%U:%G' "$DATA_DIR" 2>/dev/null || printf '%s:%s' "$SERVICE_USER" "$SERVICE_USER")"
PARENT="$(dirname "$DATA_DIR")"
mkdir -p "$PARENT"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
RESTORE_TMP="${DATA_DIR}.restore-${STAMP}.tmp"
rm -rf -- "$RESTORE_TMP"
mkdir -p "$RESTORE_TMP"
cp -a "${RESTORED_DATA}/." "${RESTORE_TMP}/"
if [[ -d "$DATA_DIR" && -n "$(ls -A "$DATA_DIR")" ]]; then
  OLD_DIR="${DATA_DIR}.pre-restore-${STAMP}"
  HAD_OLD=1
fi

if (( NO_RESTART == 0 )); then
  if "$SYSTEMCTL" is-active --quiet "$UNIT" 2>/dev/null; then
    "$SYSTEMCTL" stop "$UNIT" || die "could not stop ${UNIT}"
  fi
fi

if (( HAD_OLD == 1 )); then
  if ! mv -- "$DATA_DIR" "$OLD_DIR"; then
    rollback
    die "could not move old follower data aside"
  fi
elif [[ -d "$DATA_DIR" ]]; then
  rmdir "$DATA_DIR" 2>/dev/null || true
fi
if ! mv -- "$RESTORE_TMP" "$DATA_DIR"; then
  SWAPPED=1
  rollback
  die "could not move restored data into ${DATA_DIR}"
fi
RESTORE_TMP=""
SWAPPED=1
if [[ "$EUID" -eq 0 ]]; then
  chown -R "$OWNER" "$DATA_DIR" || true
fi
chmod 750 "$DATA_DIR" 2>/dev/null || true

if (( NO_RESTART == 0 )); then
  if ! "$SYSTEMCTL" start "$UNIT"; then
    rollback
    die "${UNIT} did not start with the restored data; previous data restored"
  fi
  deadline=$((SECONDS + HEALTH_TIMEOUT))
  healthy=0
  while (( SECONDS <= deadline )); do
    if "$CURL_BIN" -fsS --max-time 3 "http://127.0.0.1:${RPC_PORT}/health" >/dev/null 2>&1; then
      healthy=1
      break
    fi
    sleep 2
  done
  if (( healthy == 0 )); then
    rollback
    die "${UNIT} did not answer /health within ${HEALTH_TIMEOUT}s; previous data restored"
  fi
  STATUS_JSON="$("$CURL_BIN" -fsS --max-time 5 "http://127.0.0.1:${RPC_PORT}/api/status" 2>/dev/null || true)"
  if ! printf '%s' "$STATUS_JSON" | "$NODE_BIN" -e '
let s = "";
process.stdin.on("data", (d) => (s += d)).on("end", () => {
  try {
    const status = JSON.parse(s);
    const [chainId, genesisHash] = process.argv.slice(1);
    process.exit(status.chainId === chainId && status.genesisHash === genesisHash ? 0 : 1);
  } catch {
    process.exit(1);
  }
});
' "$EXPECTED_CHAIN_ID" "$EXPECTED_GENESIS"; then
    rollback
    die "${UNIT} answered on the wrong chain or genesis; previous data restored"
  fi
fi

echo "follower restored chain=${EXPECTED_CHAIN_ID} height=${HEIGHT} data=${DATA_DIR}"
if (( HAD_OLD == 1 )); then
  echo "previous data saved at ${OLD_DIR}"
fi
if (( NO_RESTART == 1 )); then
  echo "unit ${UNIT} was not restarted (--no-restart)"
else
  echo "unit ${UNIT} is running on genesis ${EXPECTED_GENESIS:0:8}…"
fi
