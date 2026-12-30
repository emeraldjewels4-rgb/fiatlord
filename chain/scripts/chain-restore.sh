#!/usr/bin/env bash
# Restore or verify one Ember or Tide backup.
#
# Usage:
#   chain/scripts/chain-restore.sh --chain ember|tide --archive FILE --target DIR [--force]
#   chain/scripts/chain-restore.sh --chain ember|tide --latest --verify-only
#
# Options:
#   --chain NAME        ember or tide (required)
#   --archive FILE      backup archive to restore
#   --latest            use the newest archive in the chain backup directory
#   --backup-dir DIR    archive dir for --latest (default /var/backups/loveriver-<chain>)
#   --target DIR        empty directory for the restored data/ and keys/ copies
#   --verify-only       verify checksum, keys and snapshot in a temp dir, then remove it
#   --force             allow --target to be non-empty
#
# The script never writes to the live data or key directories. A full restore
# writes:
#   <target>/data/                                  restored chain snapshot
#   <target>/keys/etc/loveriver-<chain>/*.json      treasury, deployment, miner keys
#   <target>/keys/var/lib/loveriver-<chain>/fee-wallets/<asset>.json
#   <target>/backup-info.json
# Move files into place only after stopping the node and checking the target.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
NODE_BIN="${NODE_BIN:-node}"
CHAIN=""
ARCHIVE=""
BACKUP_DIR=""
TARGET=""
LATEST=0
VERIFY_ONLY=0
FORCE=0

usage() {
  sed -n '2,25p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --chain) CHAIN="${2:?--chain needs a value}"; shift 2 ;;
    --archive) ARCHIVE="${2:?--archive needs a value}"; shift 2 ;;
    --backup-dir) BACKUP_DIR="${2:?--backup-dir needs a value}"; shift 2 ;;
    --target) TARGET="${2:?--target needs a value}"; shift 2 ;;
    --latest) LATEST=1; shift ;;
    --verify-only) VERIFY_ONLY=1; shift ;;
    --force) FORCE=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "error: unknown argument $1" >&2; exit 2 ;;
  esac
done

case "$CHAIN" in
  ember) ASSET="embr"; CHAIN_ID="loveriver-ember-1"; OTHER_CHAIN="tide" ;;
  tide) ASSET="tide"; CHAIN_ID="loveriver-tide-1"; OTHER_CHAIN="ember" ;;
  *) echo "error: --chain must be ember or tide" >&2; exit 2 ;;
esac
BACKUP_DIR="${BACKUP_DIR:-/var/backups/loveriver-${CHAIN}}"

if ! command -v "$NODE_BIN" >/dev/null 2>&1; then
  echo "error: node is required to verify and restore the chain snapshot" >&2
  exit 1
fi

if (( LATEST == 1 )); then
  if [[ -n "$ARCHIVE" ]]; then
    echo "error: use --archive or --latest, not both" >&2
    exit 2
  fi
  if [[ ! -d "$BACKUP_DIR" ]]; then
    echo "error: backup directory not found: ${BACKUP_DIR}" >&2
    exit 1
  fi
  ARCHIVE="$(find "$BACKUP_DIR" -maxdepth 1 -type f -name "loveriver-${CHAIN}-backup-*.tar.gz" -printf '%T@ %p\n' | sort -nr | head -1 | cut -d' ' -f2-)"
  if [[ -z "$ARCHIVE" ]]; then
    echo "error: no ${CHAIN} backup archive in ${BACKUP_DIR}" >&2
    exit 1
  fi
fi
if [[ -z "$ARCHIVE" || ! -f "$ARCHIVE" ]]; then
  echo "error: backup archive not found: ${ARCHIVE:-<none>}" >&2
  exit 1
fi
if [[ ! -f "${ARCHIVE}.sha256" ]]; then
  echo "error: checksum file not found: ${ARCHIVE}.sha256" >&2
  exit 1
fi
if (( VERIFY_ONLY == 0 )); then
  if [[ -z "$TARGET" ]]; then
    echo "error: --target DIR is required unless --verify-only is used" >&2
    exit 2
  fi
  if [[ -e "$TARGET" ]]; then
    if [[ ! -d "$TARGET" ]]; then
      echo "error: target is not a directory: ${TARGET}" >&2
      exit 1
    fi
    if [[ -n "$(ls -A "$TARGET")" ]] && (( FORCE == 0 )); then
      echo "error: target directory is not empty: ${TARGET} (pass --force to overwrite)" >&2
      exit 1
    fi
  fi
fi

sha256sum -c "${ARCHIVE}.sha256" >/dev/null

STAGE="$(mktemp -d "${TMPDIR:-/tmp}/loveriver-${CHAIN}-restore.XXXXXX")"
cleanup() { rm -rf "$STAGE"; }
trap cleanup EXIT

tar -xzf "$ARCHIVE" -C "$STAGE"

if [[ ! -f "$STAGE/backup-info.json" || ! -d "$STAGE/chain" ]]; then
  echo "error: archive is not a chain backup" >&2
  exit 1
fi
INFO_CHAIN="$("$NODE_BIN" -e 'const fs=require("fs");const i=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));process.stdout.write(String(i.chain||""));' "$STAGE/backup-info.json")"
if [[ "$INFO_CHAIN" != "$CHAIN" ]]; then
  echo "error: archive chain ${INFO_CHAIN:-<none>} does not match --chain ${CHAIN}" >&2
  exit 1
fi

# Isolation guard: exactly the four expected key paths for this chain, and no
# path from the other chain.
mapfile -t KEY_ENTRIES < <(cd "$STAGE" && find etc var/lib -type f 2>/dev/null | sort)
EXPECTED_KEY_ENTRIES=(
  "etc/loveriver-${CHAIN}/treasury.json"
  "etc/loveriver-${CHAIN}/deployment.json"
  "etc/loveriver-${CHAIN}/miner.json"
  "var/lib/loveriver-${CHAIN}/fee-wallets/${ASSET}.json"
)
if (( ${#KEY_ENTRIES[@]} != ${#EXPECTED_KEY_ENTRIES[@]} )); then
  echo "error: backup key file count mismatch (expected ${#EXPECTED_KEY_ENTRIES[@]}, got ${#KEY_ENTRIES[@]})" >&2
  exit 1
fi
for expected in "${EXPECTED_KEY_ENTRIES[@]}"; do
  if [[ ! -s "${STAGE}/${expected}" ]]; then
    echo "error: backup is missing key file ${expected}" >&2
    exit 1
  fi
  if ! printf '%s\n' "${KEY_ENTRIES[@]}" | grep -Fxq "$expected"; then
    echo "error: unexpected key path set in backup (missing ${expected})" >&2
    exit 1
  fi
  "$NODE_BIN" -e 'const fs=require("fs");JSON.parse(fs.readFileSync(process.argv[1],"utf8"));' "${STAGE}/${expected}"
done
if (cd "$STAGE" && find . -path "*loveriver-${OTHER_CHAIN}*" -print -quit) | grep -q .; then
  echo "error: backup contains a path for the other chain (${OTHER_CHAIN})" >&2
  exit 1
fi

"$NODE_BIN" "${SCRIPT_DIR}/snapshot.mjs" verify "$STAGE/chain" >/dev/null
HEIGHT="$("$NODE_BIN" -e 'const fs=require("fs");const m=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));process.stdout.write(String(m.height));' "$STAGE/chain/manifest.json")"

if (( VERIFY_ONLY == 1 )); then
  echo "restore check passed chain=${CHAIN_ID} height=${HEIGHT} keys=4 archive=${ARCHIVE}"
  exit 0
fi

mkdir -p "$TARGET"
chmod 700 "$TARGET"
if [[ -n "$(ls -A "$TARGET")" ]] && (( FORCE == 1 )); then
  find "$TARGET" -mindepth 1 -maxdepth 1 -exec rm -rf -- {} +
fi
"$NODE_BIN" "${SCRIPT_DIR}/snapshot.mjs" restore "$STAGE/chain" "$TARGET/data" >/dev/null
install -d -m 0700 "$TARGET/keys"
( cd "$STAGE" && tar -cf - etc var ) | ( cd "$TARGET/keys" && tar -xf - )
find "$TARGET/keys" -type d -exec chmod 700 {} +
find "$TARGET/keys" -type f -exec chmod 600 {} +
install -m 0600 "$STAGE/backup-info.json" "$TARGET/backup-info.json"

echo "restore written ${TARGET}"
echo "chain ${CHAIN_ID} height ${HEIGHT} keys=4 archive=${ARCHIVE}"
