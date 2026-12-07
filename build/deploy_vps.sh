#!/usr/bin/env bash
# Deploy the built bundle to a VPS over SSH.
#
# This is not run automatically and does nothing without credentials:
#
#     VPS_HOST=203.0.113.10 VPS_USER=root VPS_PORT=22 \
#     VPS_SSH_KEY=/path/to/key  ./build/deploy_vps.sh
#
# VPS_SSH_KEY may also be the key itself; it is written to a mode-0600 temp file
# and removed on exit. Without it, ssh uses its agent and default identities.
# The remote account must be able to run install.sh as root (root itself, or
# passwordless sudo).
#
# The bundle is built with ${PY:-python3}; the runbook exports $PY, but if it is
# set without export, invoke this as: PY="$PY" ./build/deploy_vps.sh
set -euo pipefail

cd "$(dirname "$0")/.."

: "${VPS_HOST:?set VPS_HOST to the VPS address}"
: "${VPS_USER:?set VPS_USER to the SSH account}"
VPS_PORT="${VPS_PORT:-22}"
KEY="${VPS_SSH_KEY:-}"

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

if [ -n "$KEY" ] && [ ! -f "$KEY" ]; then
  printf '%s\n' "$KEY" > "$tmp/key"
  chmod 600 "$tmp/key"
  KEY="$tmp/key"
fi

SSH=(ssh
  -p "$VPS_PORT"
  -o ConnectTimeout=15
  -o ServerAliveInterval=15
  -o StrictHostKeyChecking=accept-new
  -o UserKnownHostsFile="$tmp/known_hosts")
if [ -n "$KEY" ]; then
  SSH+=(-i "$KEY" -o IdentitiesOnly=yes)
fi

echo "== building bundle"
# $PY is the runbook's interpreter; python3 on PATH is a broken Windows stub.
"${PY:-python3}" build/make_vps_bundle.py

echo "== sending to $VPS_USER@$VPS_HOST:$VPS_PORT"
# One connection, one extraction, one install. The bundle is streamed so there
# is no second copy to clean up on the VPS.
tar -C build/vps-stage -czf - . \
  | "${SSH[@]}" "$VPS_USER@$VPS_HOST" \
      'sudo mkdir -p /tmp/fiatlord-bundle && sudo rm -rf /tmp/fiatlord-bundle/* \
       && sudo tar -xzf - -C /tmp/fiatlord-bundle \
       && sudo /tmp/fiatlord-bundle/install.sh'

echo
echo "deployed. still to do on the VPS:"
echo "  - point the hostname's DNS at $VPS_HOST"
echo "  - install the nginx site and certificate (deploy/vps/README.md)"
echo "  - verify: curl -s http://127.0.0.1:8787/api/version"
