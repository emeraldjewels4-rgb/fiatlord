#!/usr/bin/env bash
# One command to show seed and follower health for Ember or Tide.
#
# Usage:
#   bash chain/scripts/follower-status.sh --chain ember
#   bash chain/scripts/follower-status.sh --chain tide
#
# Extra options are passed to chain-monitor.mjs (for example --seed URL,
# --follower URL, --alert-webhook URL). Exit code is 0 only when every check
# passes. The command never prints private keys or secrets.
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
exec "${NODE_BIN:-node}" "${SCRIPT_DIR}/chain-monitor.mjs" --text "$@"
