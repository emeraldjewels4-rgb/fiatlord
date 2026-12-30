#!/usr/bin/env bash
# Report differences between the local repository's single-server files and the
# files on the VPS. Read-only: this script changes nothing on either side.
#
# Usage:
#   ./check-live-drift.sh                  # missing or differing tracked files count as drift
#   ./check-live-drift.sh --modified-only  # only differing existing files count (deploy guard)
#   ./check-live-drift.sh --diff           # also print unified diffs for differing files
#   ./check-live-drift.sh --pending-ok <ref>  # a live file that matches <ref> is a pending update, not drift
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

modified_only=0
show_diff=0
baseline_ref=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --modified-only) modified_only=1 ;;
    --diff) show_diff=1 ;;
    --pending-ok) shift; baseline_ref=${1:-} ;;
    -h|--help) sed -n '2,16p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "check-live-drift: unknown argument: $1" >&2; exit 2 ;;
  esac
  shift
done

baseline_hash() {
  local prefix
  prefix=$(git -C "$script_dir" rev-parse --show-prefix)
  git -C "$script_dir" show "$baseline_ref:${prefix}$1" 2>/dev/null | sha256sum | awk '{ print $1 }'
}

if [ ! -f "$SSH_KEY" ]; then
  echo "check-live-drift: SSH key not found: $SSH_KEY" >&2
  exit 2
fi
if ! git -C "$script_dir" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  echo "check-live-drift: $script_dir is not inside a git work tree" >&2
  exit 2
fi

mapfile -t tracked < <(git -C "$script_dir" ls-files -- .)
if [ "${#tracked[@]}" -eq 0 ]; then
  echo "check-live-drift: no tracked files found in $script_dir" >&2
  exit 2
fi

shq() {
  printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"
}

ssh_cmd() {
  ssh -i "$SSH_KEY" -p "$SSH_PORT" -o BatchMode=yes -o ConnectTimeout=15 \
    -o ServerAliveInterval=15 "$SSH_HOST" "$@"
}

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

local_sums() {
  (cd "$script_dir" && sha256sum -- "${tracked[@]}") | sort -k2
}
local_sums > "$tmp/local.sums"

quoted=()
for rel in "${tracked[@]}"; do
  quoted+=("$(shq "$rel")")
done

if ! ssh_cmd "test -d $(shq "$REMOTE_DIR")"; then
  echo "check-live-drift: remote directory does not exist: $REMOTE_DIR" >&2
  exit 2
fi

ssh_cmd "cd $(shq "$REMOTE_DIR") && sha256sum ${quoted[*]} 2>/dev/null || true" \
  | sort -k2 > "$tmp/remote.sums"

declare -A local_hash=() remote_hash=()
while read -r hash name; do
  [ -n "${name:-}" ] && local_hash["$name"]=$hash
done < "$tmp/local.sums"
while read -r hash name; do
  [ -n "${name:-}" ] && remote_hash["$name"]=$hash
done < "$tmp/remote.sums"

drift=0
for rel in "${tracked[@]}"; do
  lh=${local_hash[$rel]:-}
  rh=${remote_hash[$rel]:-}
  if [ -z "$rh" ]; then
    if [ "$modified_only" -eq 1 ]; then
      continue
    fi
    echo "MISSING $rel"
    drift=1
  elif [ "$lh" != "$rh" ]; then
    if [ -n "$baseline_ref" ] && [ "$rh" = "$(baseline_hash "$rel")" ]; then
      continue
    fi
    echo "DIFFERS $rel"
    drift=1
    if [ "$show_diff" -eq 1 ]; then
      ssh_cmd "cat $(shq "$REMOTE_DIR/$rel")" > "$tmp/remote.file" 2>/dev/null || true
      diff -u "$script_dir/$rel" "$tmp/remote.file" || true
    fi
  fi
done

if [ "$modified_only" -eq 0 ]; then
  head=$(git -C "$script_dir" rev-parse --short HEAD)
  pin=$(ssh_cmd "cat $(shq "$REMOTE_DIR/.deploy-commit") 2>/dev/null || true")
  if [ -n "$pin" ]; then
    echo "live deploy commit: $pin"
    if [ "$pin" != "$head" ]; then
      echo "NOTE local HEAD is $head"
    fi
  else
    echo "live deploy commit: not pinned (run deploy-single-server.sh)"
  fi
fi

if [ "$drift" -ne 0 ]; then
  echo "DRIFT: live files differ from this commit"
  exit 1
fi
echo "OK: ${#tracked[@]} tracked files match on $SSH_HOST:$REMOTE_DIR"
