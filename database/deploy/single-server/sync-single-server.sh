#!/usr/bin/env bash
# Sync tracked files under database/deploy/single-server to the Debian server.
#
# Every remote command and upload uses one SSH master connection, so this script
# opens one TCP connection only. It compares SHA-256 checksums first, uploads
# only missing or differing tracked files, then verifies every tracked file.
#
# Usage:
#   ./sync-single-server.sh
#
# Optional environment variables:
#   SSH_HOST   (default administrator@93.127.143.110)
#   SSH_PORT   (default 22)
#   SSH_KEY    (default $HOME/.ssh/loveriver_server)
#   REMOTE_DIR (default /home/administrator/fiatlord/database/deploy/single-server)
set -euo pipefail

script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
SSH_HOST=${SSH_HOST:-administrator@93.127.143.110}
SSH_PORT=${SSH_PORT:-22}
SSH_KEY=${SSH_KEY:-$HOME/.ssh/loveriver_server}
REMOTE_DIR=${REMOTE_DIR:-/home/administrator/fiatlord/database/deploy/single-server}

if [ ! -f "$SSH_KEY" ]; then
  echo "sync-single-server: SSH key not found: $SSH_KEY" >&2
  exit 1
fi
if ! git -C "$script_dir" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  echo "sync-single-server: $script_dir is not inside a git work tree" >&2
  exit 1
fi

mapfile -t tracked < <(git -C "$script_dir" ls-files -- .)
if [ "${#tracked[@]}" -eq 0 ]; then
  echo "sync-single-server: no tracked files found in $script_dir" >&2
  exit 1
fi
for rel in "${tracked[@]}"; do
  if [ "$rel" = "secrets.env" ]; then
    echo "sync-single-server: refusing to sync secrets.env" >&2
    exit 1
  fi
done

shq() {
  printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"
}

TMPD=$(mktemp -d)
SOCK="$TMPD/ssh.sock"
cleanup() {
  ssh -S "$SOCK" -O exit "$SSH_HOST" >/dev/null 2>&1 || true
  rm -rf "$TMPD"
}
trap cleanup EXIT

# Open the only TCP connection. Do not retry: a failed attempt exits cleanly.
if ! ssh -M -S "$SOCK" -o ControlMaster=yes -o ControlPersist=60 \
    -o BatchMode=yes -o ConnectTimeout=15 -o ConnectionAttempts=1 \
    -p "$SSH_PORT" -i "$SSH_KEY" -fN "$SSH_HOST" 2>"$TMPD/ssh.err"; then
  echo "sync-single-server: cannot open SSH connection to $SSH_HOST: $(tr '\n' ' ' < "$TMPD/ssh.err")" >&2
  exit 2
fi

ssh_s() {
  # -n keeps remote commands from reading the upload list on stdin.
  ssh -S "$SOCK" -n -o BatchMode=yes -p "$SSH_PORT" -i "$SSH_KEY" "$SSH_HOST" "$@"
}
scp_s() {
  scp -q -o ControlPath="$SOCK" -o BatchMode=yes -P "$SSH_PORT" -i "$SSH_KEY" "$@"
}

if ! ssh_s "test -d $(shq "$REMOTE_DIR")"; then
  echo "sync-single-server: remote directory does not exist: $REMOTE_DIR" >&2
  exit 1
fi

remote_sums() {
  local quoted=()
  local rel
  for rel in "${tracked[@]}"; do
    quoted+=("$(shq "$rel")")
  done
  ssh_s "cd $(shq "$REMOTE_DIR") && sha256sum ${quoted[*]} 2>/dev/null || true" | sort -k2
}

local_sums() {
  (cd "$script_dir" && sha256sum -- "${tracked[@]}") | sort -k2
}

local_sums > "$TMPD/local.sums"
remote_sums > "$TMPD/remote.sums"

python3 - "$TMPD/local.sums" "$TMPD/remote.sums" > "$TMPD/differing.txt" <<'PY'
import sys

def read(path):
    result = {}
    with open(path, encoding="utf-8") as handle:
        for line in handle:
            parts = line.rstrip("\n").split(None, 1)
            if len(parts) == 2:
                result[parts[1].strip()] = parts[0]
    return result

local = read(sys.argv[1])
remote = read(sys.argv[2])
for name, digest in local.items():
    if remote.get(name) != digest:
        print(name)
PY

uploaded=0
if [ -s "$TMPD/differing.txt" ]; then
  while IFS= read -r rel; do
    [ -z "$rel" ] && continue
    dir=$(dirname -- "$rel")
    if [ "$dir" != "." ]; then
      ssh_s "mkdir -p $(shq "$REMOTE_DIR/$dir")"
    fi
    if ! scp_s "$script_dir/$rel" "$SSH_HOST:$REMOTE_DIR/$rel" < /dev/null; then
      echo "sync-single-server: upload failed for $rel (check file ownership on the server)" >&2
      exit 1
    fi
    echo "uploaded $rel"
    uploaded=$((uploaded + 1))
  done < "$TMPD/differing.txt"
else
  echo "all tracked files already match"
fi

remote_sums > "$TMPD/remote-after.sums"
if diff -u "$TMPD/local.sums" "$TMPD/remote-after.sums"; then
  echo "PASS: ${#tracked[@]} tracked files match on $SSH_HOST:$REMOTE_DIR (uploaded=$uploaded)"
else
  echo "sync-single-server: checksum mismatch after upload" >&2
  exit 1
fi
