#!/bin/sh
# Daily distribution of NIGHTOWL to operator/user wallets.
# Run via cron: 0 0 * * * /home/administrator/fiatlord/chain/scripts/distribute-daily.sh
set -eu
cd "$(dirname "$0")/.."
node scripts/fill-wallets.mjs --per-wallet 0.1 --batch 50 --users 999 --admins 9
echo "daily distribution complete: $(date -u +%FT%TZ)"
