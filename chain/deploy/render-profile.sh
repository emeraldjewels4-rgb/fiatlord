#!/usr/bin/env bash
# Read-only profile render/preflight. Prints what a profile would use and never
# writes files, installs units, starts nodes or reads keys.
#
#   bash chain/deploy/render-profile.sh --profile ember --dry-run
#   bash chain/deploy/render-profile.sh --profile tide --preflight
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
exec node "${SCRIPT_DIR}/profile-render.mjs" "$@"
