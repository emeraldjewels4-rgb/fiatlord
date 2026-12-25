#!/usr/bin/env bash
# Back up the Loveriver chain data and faucet state to a timestamped archive.
#
# The archive holds a verified chain snapshot (blocks.jsonl, meta/,
# manifest.json) plus faucet-audit.log and faucet-state.json when they exist in
# the data directory. Old archives beyond --keep are removed.
#
# Usage:
#   chain/scripts/backup.sh [--data-dir DIR] [--backup-dir DIR] [--keep N]
#
# Defaults:
#   data dir    ${CHAIN_DATA_DIR:-/var/lib/loveriver-entangle}
#   backup dir  ${BACKUP_DIR:-/var/backups/loveriver}
#   keep        7 archives (BACKUP_KEEP overrides)
#
# Safe to run while the node is live: the snapshot drops an unfinished trailing
# block line. Stop the node first if you want an exact cut. Exits non-zero when
# blocks.jsonl is missing or verification fails.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DATA_DIR="${CHAIN_DATA_DIR:-/var/lib/loveriver-entangle}"
BACKUP_DIR="${BACKUP_DIR:-/var/backups/loveriver}"
KEEP="${BACKUP_KEEP:-7}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --data-dir) DATA_DIR="${2:?--data-dir needs a value}"; shift 2 ;;
    --backup-dir) BACKUP_DIR="${2:?--backup-dir needs a value}"; shift 2 ;;
    --keep) KEEP="${2:?--keep needs a value}"; shift 2 ;;
    -h|--help)
      sed -n '2,18p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *) echo "error: unknown argument $1" >&2; exit 2 ;;
  esac
done

if ! [[ "$KEEP" =~ ^[1-9][0-9]*$ ]]; then
  echo "error: --keep must be a positive integer" >&2
  exit 2
fi
if [[ ! -f "${DATA_DIR}/blocks.jsonl" ]]; then
  echo "error: no blocks.jsonl in ${DATA_DIR}" >&2
  exit 1
fi
if ! command -v node >/dev/null 2>&1; then
  echo "error: node is required to create the chain snapshot" >&2
  exit 1
fi

STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
STAGE="$(mktemp -d "${TMPDIR:-/tmp}/loveriver-backup.XXXXXX")"
cleanup() { rm -rf "$STAGE"; }
trap cleanup EXIT

mkdir -p "$BACKUP_DIR"
chmod 700 "$BACKUP_DIR"

# Verified chain snapshot.
node "${SCRIPT_DIR}/snapshot.mjs" create "$DATA_DIR" "$STAGE/chain" >/dev/null
node "${SCRIPT_DIR}/snapshot.mjs" verify "$STAGE/chain" >/dev/null

# Faucet state and audit log, when present.
for name in faucet-audit.log faucet-state.json; do
  if [[ -f "${DATA_DIR}/${name}" ]]; then
    cp -p "${DATA_DIR}/${name}" "$STAGE/chain/${name}"
  fi
done

ARCHIVE="${BACKUP_DIR}/loveriver-backup-${STAMP}.tar.gz"
tar -czf "$ARCHIVE" -C "$STAGE" .
chmod 600 "$ARCHIVE"
sha256sum "$ARCHIVE" > "${ARCHIVE}.sha256"

echo "backup written ${ARCHIVE}"
echo "size $(wc -c < "$ARCHIVE") bytes (mode 0600)"
du -sh "$ARCHIVE" 2>/dev/null | awk '{print "disk "$1}' || true

# Retention: keep the newest $KEEP archives and their checksum files.
mapfile -t ARCHIVES < <(find "$BACKUP_DIR" -maxdepth 1 -type f -name 'loveriver-backup-*.tar.gz' -printf '%f\n' | sort -r)
if (( ${#ARCHIVES[@]} > KEEP )); then
  for old in "${ARCHIVES[@]:KEEP}"; do
    rm -f -- "${BACKUP_DIR}/${old}" "${BACKUP_DIR}/${old}.sha256"
    echo "removed old backup ${old}"
  done
fi
