#!/bin/sh
# Start or reconcile the loveriver-local Docker stack, then wait for health.
set -eu
cd "$(dirname "$0")"
./stack up -d --remove-orphans
exec /bin/sh ./wait-stack-healthy.sh
