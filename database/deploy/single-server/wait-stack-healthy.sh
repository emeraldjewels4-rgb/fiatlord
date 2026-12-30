#!/bin/sh
# Wait until every long-running container in the loveriver-local stack is
# running and healthy. Used by loveriver-stack.service after compose up.
set -eu

timeout="${STACK_HEALTH_TIMEOUT:-600}"
start=$(date +%s)

while :; do
  bad=""
  for container in \
    loveriver-local-bitcoin-1 \
    loveriver-local-db-1 \
    loveriver-local-kafka-1 \
    loveriver-local-redis-1 \
    loveriver-local-loveriver-1 \
    loveriver-local-loveriver-follower-1
  do
    status=$(docker inspect --format \
      '{{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{else}}no-healthcheck{{end}}' \
      "$container" 2>/dev/null || true)
    if [ "$status" != "running healthy" ]; then
      bad="$container=${status:-missing}"
      break
    fi
  done
  if [ -z "$bad" ]; then
    echo "all Docker stack containers are healthy"
    exit 0
  fi
  now=$(date +%s)
  if [ $((now - start)) -ge "$timeout" ]; then
    echo "Docker stack not healthy after ${timeout}s: $bad" >&2
    exit 1
  fi
  sleep 2
done
