#!/bin/sh
set -eu
cd "$(dirname "$0")"
./stack build importer
./stack up -d --build --wait db kafka bitcoin loveriver redis loveriver-follower
./stack exec -T kafka /opt/kafka/bin/kafka-topics.sh --bootstrap-server kafka:29092 --create --if-not-exists --topic bitcoin-tip --partitions 1 --replication-factor 1
exec ./check-connections.sh
