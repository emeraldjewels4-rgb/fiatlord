#!/usr/bin/env bash
# Back up one Ember or Tide node: verified chain snapshot plus that chain's keys.
#
# Usage:
#   chain/scripts/chain-backup.sh --chain ember|tide [options]
#
# Options:
#   --chain NAME            ember or tide (required)
#   --data-dir DIR          chain data dir (default /var/lib/loveriver-<chain>)
#   --keys-dir DIR          chain key dir (default /etc/loveriver-<chain>)
#   --fee-wallet-file FILE  native fee-wallet key file (default per chain)
#   --backup-dir DIR        archive dir (default /var/backups/loveriver-<chain>)
#   --config FILE           chain config for genesis verification
#                           (default /opt/loveriver-<chain>/chain/<chain>.config.json)
#   --offsite-dir DIR       directory or mount for an encrypted offsite copy
#                           (env CHAIN_OFFSITE_BACKUP_DIR)
#   --keep N                newest archives kept (default 7, BACKUP_KEEP overrides)
#
# Offsite copies are encrypted with backup.mjs using the passphrase in
# CHAIN_BACKUP_PASSPHRASE. The passphrase is never printed or put in argv.
#
# The archive holds:
#   chain/                              verified snapshot (blocks.jsonl, meta/, manifest.json)
#   etc/loveriver-<chain>/*.json        treasury, deployment and miner keys
#   var/lib/loveriver-<chain>/fee-wallets/<asset>.json
#   backup-info.json                    public metadata only
#
# The script fails closed when a key file or blocks.jsonl is missing. It copies
# only the selected chain's four key files and checks that no path from the
# other chain (or any extra key file) is inside the archive. Archives and their
# checksums are mode 0600 inside a mode 0700 directory. No private key value is
# printed.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
NODE_BIN="${NODE_BIN:-node}"
CHAIN=""
DATA_DIR=""
KEYS_DIR=""
FEE_WALLET_FILE=""
BACKUP_DIR=""
CONFIG=""
OFFSITE_DIR="${CHAIN_OFFSITE_BACKUP_DIR:-}"
PASSPHRASE="${CHAIN_BACKUP_PASSPHRASE:-}"
KEEP="${BACKUP_KEEP:-7}"

usage() {
  sed -n '2,25p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --chain) CHAIN="${2:?--chain needs a value}"; shift 2 ;;
    --data-dir) DATA_DIR="${2:?--data-dir needs a value}"; shift 2 ;;
    --keys-dir) KEYS_DIR="${2:?--keys-dir needs a value}"; shift 2 ;;
    --fee-wallet-file) FEE_WALLET_FILE="${2:?--fee-wallet-file needs a value}"; shift 2 ;;
    --backup-dir) BACKUP_DIR="${2:?--backup-dir needs a value}"; shift 2 ;;
    --config) CONFIG="${2:?--config needs a value}"; shift 2 ;;
    --offsite-dir) OFFSITE_DIR="${2:?--offsite-dir needs a value}"; shift 2 ;;
    --keep) KEEP="${2:?--keep needs a value}"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "error: unknown argument $1" >&2; exit 2 ;;
  esac
done

case "$CHAIN" in
  ember) ASSET="embr"; CHAIN_ID="loveriver-ember-1"; OTHER_CHAIN="tide" ;;
  tide) ASSET="tide"; CHAIN_ID="loveriver-tide-1"; OTHER_CHAIN="ember" ;;
  *) echo "error: --chain must be ember or tide" >&2; exit 2 ;;
esac

DATA_DIR="${DATA_DIR:-/var/lib/loveriver-${CHAIN}}"
KEYS_DIR="${KEYS_DIR:-/etc/loveriver-${CHAIN}}"
FEE_WALLET_FILE="${FEE_WALLET_FILE:-/var/lib/loveriver-${CHAIN}/fee-wallets/${ASSET}.json}"
BACKUP_DIR="${BACKUP_DIR:-/var/backups/loveriver-${CHAIN}}"
CONFIG="${CONFIG:-/opt/loveriver-${CHAIN}/chain/${CHAIN}.config.json}"

if ! [[ "$KEEP" =~ ^[1-9][0-9]*$ ]]; then
  echo "error: --keep must be a positive integer" >&2
  exit 2
fi
if [[ ! -f "$CONFIG" ]]; then
  echo "error: chain config not found: ${CONFIG} (pass --config to verify genesis)" >&2
  exit 1
fi
if [[ -n "$OFFSITE_DIR" && -z "$PASSPHRASE" ]]; then
  echo "error: --offsite-dir requires CHAIN_BACKUP_PASSPHRASE for encryption" >&2
  exit 1
fi
if [[ ! -f "${DATA_DIR}/blocks.jsonl" ]]; then
  echo "error: no blocks.jsonl in ${DATA_DIR}" >&2
  exit 1
fi
if ! command -v "$NODE_BIN" >/dev/null 2>&1; then
  echo "error: node is required to create and verify the chain snapshot" >&2
  exit 1
fi
for required in "${KEYS_DIR}/treasury.json" "${KEYS_DIR}/deployment.json" "${KEYS_DIR}/miner.json" "$FEE_WALLET_FILE"; do
  if [[ ! -s "$required" ]]; then
    echo "error: missing or empty key file ${required}" >&2
    exit 1
  fi
done

STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
STAGE="$(mktemp -d "${TMPDIR:-/tmp}/loveriver-${CHAIN}-backup.XXXXXX")"
OFF_STAGE=""
cleanup() { rm -rf "$STAGE"; [[ -z "$OFF_STAGE" ]] || rm -rf "$OFF_STAGE"; }
trap cleanup EXIT

mkdir -p "$BACKUP_DIR"
chmod 700 "$BACKUP_DIR"
exec 9>"${BACKUP_DIR}/.backup.lock"
flock 9

# Verified chain snapshot. snapshot.mjs drops an unfinished trailing block line
# from a live node, so this is safe while the node runs.
"$NODE_BIN" "${SCRIPT_DIR}/snapshot.mjs" create "$DATA_DIR" "$STAGE/chain" >/dev/null
"$NODE_BIN" "${SCRIPT_DIR}/snapshot.mjs" verify "$STAGE/chain" --config "$CONFIG" >/dev/null

# Faucet state and audit log, when present.
for name in faucet-state.json faucet-audit.log; do
  if [[ -f "${DATA_DIR}/${name}" ]]; then
    cp -p "${DATA_DIR}/${name}" "$STAGE/chain/${name}"
  fi
done

# Only this chain's four key files go into the archive. The archive layout
# mirrors the live paths so a restore is unambiguous.
install -d -m 0700 "$STAGE/etc/loveriver-${CHAIN}"
install -m 0600 "${KEYS_DIR}/treasury.json" "$STAGE/etc/loveriver-${CHAIN}/treasury.json"
install -m 0600 "${KEYS_DIR}/deployment.json" "$STAGE/etc/loveriver-${CHAIN}/deployment.json"
install -m 0600 "${KEYS_DIR}/miner.json" "$STAGE/etc/loveriver-${CHAIN}/miner.json"
install -d -m 0700 "$STAGE/var/lib/loveriver-${CHAIN}/fee-wallets"
install -m 0600 "$FEE_WALLET_FILE" "$STAGE/var/lib/loveriver-${CHAIN}/fee-wallets/${ASSET}.json"

# Public metadata only.
"$NODE_BIN" - "$STAGE/backup-info.json" "$STAGE/chain/manifest.json" "$CHAIN" "$CHAIN_ID" "$ASSET" "$STAMP" "$KEEP" <<'NODE'
const fs = require("fs");
const [out, manifestPath, chain, chainId, asset, createdAt, keep] = process.argv.slice(2);
const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
const info = {
  schema: "fiatlord.chain-backup.v1",
  chain,
  chainId,
  asset,
  createdAt,
  snapshotHeight: manifest.height,
  snapshotHead: manifest.head,
  snapshotBlocks: manifest.blockCount,
  keyFiles: [
    `etc/loveriver-${chain}/treasury.json`,
    `etc/loveriver-${chain}/deployment.json`,
    `etc/loveriver-${chain}/miner.json`,
    `var/lib/loveriver-${chain}/fee-wallets/${asset}.json`,
  ],
  keep: Number(keep),
};
fs.writeFileSync(out, `${JSON.stringify(info, null, 2)}\n`, { mode: 0o600 });
NODE

ARCHIVE="${BACKUP_DIR}/loveriver-${CHAIN}-backup-${STAMP}.tar.gz"
tar -czf "$ARCHIVE" -C "$STAGE" chain etc var backup-info.json
chmod 600 "$ARCHIVE"

# Isolation guard: the archive must hold exactly the four expected key paths
# and no path belonging to the other chain.
mapfile -t KEY_ENTRIES < <(tar -tzf "$ARCHIVE" | grep -E '^(etc|var/lib)/' | grep -v '/$')
EXPECTED_KEY_ENTRIES=(
  "etc/loveriver-${CHAIN}/treasury.json"
  "etc/loveriver-${CHAIN}/deployment.json"
  "etc/loveriver-${CHAIN}/miner.json"
  "var/lib/loveriver-${CHAIN}/fee-wallets/${ASSET}.json"
)
if (( ${#KEY_ENTRIES[@]} != ${#EXPECTED_KEY_ENTRIES[@]} )); then
  rm -f -- "$ARCHIVE"
  echo "error: archive key file count mismatch (expected ${#EXPECTED_KEY_ENTRIES[@]}, got ${#KEY_ENTRIES[@]})" >&2
  exit 1
fi
for expected in "${EXPECTED_KEY_ENTRIES[@]}"; do
  if ! printf '%s\n' "${KEY_ENTRIES[@]}" | grep -Fxq "$expected"; then
    rm -f -- "$ARCHIVE"
    echo "error: archive is missing expected key path ${expected}" >&2
    exit 1
  fi
done
if tar -tzf "$ARCHIVE" | grep -Eq "(^|/)loveriver-${OTHER_CHAIN}(/|$)"; then
  rm -f -- "$ARCHIVE"
  echo "error: archive contains a path for the other chain (${OTHER_CHAIN})" >&2
  exit 1
fi

sha256sum "$ARCHIVE" > "${ARCHIVE}.sha256"
chmod 600 "${ARCHIVE}.sha256"

if [[ -n "$OFFSITE_DIR" ]]; then
  install -d -m 0700 "$OFFSITE_DIR"
  OFF_STAGE="$(mktemp -d "${TMPDIR:-/tmp}/loveriver-${CHAIN}-offsite.XXXXXX")"
  ARCHIVE_NAME="$(basename "$ARCHIVE")"
  install -m 0600 "$ARCHIVE" "${OFF_STAGE}/${ARCHIVE_NAME}"
  ( cd "$OFF_STAGE" && sha256sum "$ARCHIVE_NAME" > "${ARCHIVE_NAME}.sha256" )
  chmod 600 "${OFF_STAGE}/${ARCHIVE_NAME}.sha256"
  ENC_NAME="${ARCHIVE_NAME}.bak"
  ENC_TARGET="${OFFSITE_DIR}/${ENC_NAME}"
  ENC_TMP="${ENC_TARGET}.tmp"
  rm -f -- "$ENC_TMP"
  if ! printf '%s\n' "$PASSPHRASE" | "$NODE_BIN" "${SCRIPT_DIR}/backup.mjs" create \
    --source "$OFF_STAGE" --out "$ENC_TMP" --passphrase-stdin >/dev/null; then
    rm -f -- "$ENC_TMP"
    echo "error: could not encrypt the offsite backup copy (check CHAIN_BACKUP_PASSPHRASE)" >&2
    exit 1
  fi
  chmod 600 "$ENC_TMP"
  mv -f -- "$ENC_TMP" "$ENC_TARGET"
  ( cd "$OFFSITE_DIR" && sha256sum "$ENC_NAME" > "${ENC_NAME}.sha256" )
  chmod 600 "${ENC_TARGET}.sha256"
  ( cd "$OFFSITE_DIR" && sha256sum -c "${ENC_NAME}.sha256" >/dev/null )
fi

HEIGHT="$("$NODE_BIN" -e 'const fs=require("fs");const m=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));process.stdout.write(String(m.height));' "$STAGE/chain/manifest.json")"
echo "backup written ${ARCHIVE}"
echo "chain ${CHAIN_ID} height ${HEIGHT} keys 4 (own chain only)"
echo "size $(wc -c < "$ARCHIVE") bytes (mode 0600)"
if [[ -n "$OFFSITE_DIR" ]]; then
  echo "offsite encrypted backup written ${OFFSITE_DIR}/$(basename "$ARCHIVE").bak"
fi

mapfile -t ARCHIVES < <(find "$BACKUP_DIR" -maxdepth 1 -type f -name "loveriver-${CHAIN}-backup-*.tar.gz" -printf '%f\n' | sort -r)
if (( ${#ARCHIVES[@]} > KEEP )); then
  for old in "${ARCHIVES[@]:KEEP}"; do
    rm -f -- "${BACKUP_DIR}/${old}" "${BACKUP_DIR}/${old}.sha256"
    echo "removed old backup ${old}"
  done
fi

if [[ -n "$OFFSITE_DIR" ]]; then
  mapfile -t OFF_ARCHIVES < <(find "$OFFSITE_DIR" -maxdepth 1 -type f -name "loveriver-${CHAIN}-backup-*.tar.gz.bak" -printf '%f\n' | sort -r)
  if (( ${#OFF_ARCHIVES[@]} > KEEP )); then
    for old in "${OFF_ARCHIVES[@]:KEEP}"; do
      rm -f -- "${OFFSITE_DIR}/${old}" "${OFFSITE_DIR}/${old}.sha256"
      echo "removed old offsite backup ${old}"
    done
  fi
fi
