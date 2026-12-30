#!/usr/bin/env bash
# Deploy the tracked single-server files from the current commit to the VPS.
#
# Safety rules:
# - Refuses uncommitted changes under this directory, so the live file set
#   always matches a commit.
# - Takes a remote lock so two deploys cannot run at the same time.
# - Refuses to overwrite live files that differ from the commit, unless
#   --force is given. --force backs up the differing live files first.
# - Never touches secrets.env or the local .venv.
#
# Usage:
#   ./deploy-single-server.sh [--force]
#
# Optional environment variables: SSH_HOST, SSH_PORT, SSH_KEY, REMOTE_DIR
# (same defaults as sync-single-server.sh).
set -euo pipefail

script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
SSH_HOST=${SSH_HOST:-administrator@93.127.143.110}
SSH_PORT=${SSH_PORT:-22}
SSH_KEY=${SSH_KEY:-$HOME/.ssh/loveriver_server}
REMOTE_DIR=${REMOTE_DIR:-/home/administrator/fiatlord/database/deploy/single-server}
REMOTE_HOME=${REMOTE_HOME:-/home/administrator}
LOCK_DIR="$REMOTE_HOME/.loveriver-deploy.lock"

force=0
for arg in "$@"; do
  case "$arg" in
    --force) force=1 ;;
    -h|--help) sed -n '2,18p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "deploy-single-server: unknown argument: $arg" >&2; exit 2 ;;
  esac
done

shq() {
  printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"
}

ssh_cmd() {
  ssh -i "$SSH_KEY" -p "$SSH_PORT" -o BatchMode=yes -o ConnectTimeout=15 "$SSH_HOST" "$@"
}

if [ -n "$(git -C "$script_dir" status --porcelain -- .)" ]; then
  echo "deploy-single-server: uncommitted changes under $script_dir; commit them first" >&2
  git -C "$script_dir" status --short -- . >&2
  exit 1
fi

if ! ssh_cmd "mkdir $(shq "$LOCK_DIR") 2>/dev/null"; then
  echo "deploy-single-server: deploy lock is held at $LOCK_DIR" >&2
  echo "If no deploy is running, remove that directory on the VPS." >&2
  exit 1
fi
release_lock() {
  ssh_cmd "rmdir $(shq "$LOCK_DIR")" >/dev/null 2>&1 || true
}
trap release_lock EXIT

pin=$(ssh_cmd "cat $(shq "$REMOTE_DIR/.deploy-commit") 2>/dev/null || true")
baseline=""
if [ -n "$pin" ] && git -C "$script_dir" cat-file -e "$pin^{commit}" 2>/dev/null; then
  baseline=$pin
else
  baseline=$(git -C "$script_dir" rev-parse HEAD^ 2>/dev/null || true)
fi

drift_out=""
drift_rc=0
drift_out=$("$script_dir/check-live-drift.sh" --modified-only --pending-ok "$baseline") || drift_rc=$?
if [ "$drift_rc" -ne 0 ]; then
  printf '%s\n' "$drift_out"
  if [ "$force" -ne 1 ]; then
    echo "deploy-single-server: live files differ from this commit." >&2
    echo "Run ./check-live-drift.sh --diff, reconcile, or pass --force to back up and overwrite." >&2
    exit 1
  fi
  files=()
  while read -r kind rel; do
    if [ "${kind:-}" = "DIFFERS" ] && [ -n "${rel:-}" ]; then
      files+=("$rel")
    fi
  done <<< "$drift_out"
  if [ "${#files[@]}" -gt 0 ]; then
    backup_root="$REMOTE_HOME/backups/deploy-$(date +%Y%m%d%H%M%S)"
    quoted=()
    for rel in "${files[@]}"; do
      quoted+=("$(shq "$rel")")
    done
    ssh_cmd "mkdir -p $(shq "$backup_root") && cd $(shq "$REMOTE_DIR") && tar czf $(shq "$backup_root/live-before-deploy.tar.gz") ${quoted[*]}"
    echo "backed up differing live files to $backup_root/live-before-deploy.tar.gz"
  fi
fi

SSH_HOST="$SSH_HOST" SSH_PORT="$SSH_PORT" SSH_KEY="$SSH_KEY" REMOTE_DIR="$REMOTE_DIR" \
  "$script_dir/sync-single-server.sh"

commit=$(git -C "$script_dir" rev-parse HEAD)
ssh_cmd "printf '%s\n' $(shq "$commit") > $(shq "$REMOTE_DIR/.deploy-commit")"
echo "pinned live deploy commit $commit"

if ! ssh_cmd "cd $(shq "$REMOTE_DIR") && sh ./check-env.sh"; then
  echo "deploy-single-server: required environment variables are missing on the VPS" >&2
  exit 1
fi

echo "deploy finished."
echo "If vps-config or systemd units changed, run on the VPS:"
echo "  sudo sh $REMOTE_DIR/apply-vps-limits.sh && sudo sh $REMOTE_DIR/install-systemd-units.sh"
