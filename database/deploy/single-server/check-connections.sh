#!/bin/sh
set -eu
cd "$(dirname "$0")"
./stack run --rm -T --entrypoint php importer -r '$db = new PDO("pgsql:host=db;dbname=fiatgodx_scan", getenv("X10_USER"), getenv("X10_PASSWORD")); echo $db->query("SELECT 1")->fetchColumn(), PHP_EOL;'
echo "PostgreSQL login OK"
./stack exec -T kafka /opt/kafka/bin/kafka-topics.sh --bootstrap-server kafka:29092 --describe --topic bitcoin-tip
./stack exec -T bitcoin bitcoin-cli -datadir=/home/bitcoin/.bitcoin getblockcount
curl --fail --silent --show-error http://127.0.0.1:8545/api/status
echo
