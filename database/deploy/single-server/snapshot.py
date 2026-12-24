"""Publish a local Bitcoin tip and persist pending tip events from Kafka."""
import json
import os
import subprocess

import psycopg
from kafka import KafkaConsumer, KafkaProducer

TOPIC = "bitcoin-tip"
BROKER = "127.0.0.1:9092"


def main():
    info = json.loads(subprocess.check_output(["./stack", "exec", "-T", "bitcoin", "bitcoin-cli", "-datadir=/home/bitcoin/.bitcoin", "getblockchaininfo"]))
    event = {field: info[field] for field in ("chain", "blocks", "bestblockhash")}
    producer = KafkaProducer(bootstrap_servers=BROKER, acks="all")
    try:
        producer.send(TOPIC, json.dumps(event).encode()).get(timeout=30)
    finally:
        producer.close()

    consumer = KafkaConsumer(
        TOPIC, bootstrap_servers=BROKER, group_id="local-postgresql-tips",
        auto_offset_reset="earliest", enable_auto_commit=False, consumer_timeout_ms=10000,
    )
    try:
        with psycopg.connect(host="127.0.0.1", dbname="fiatgodx_scan",
                             user=os.environ["PGUSER"], password=os.environ["PGPASSWORD"]) as db:
            with db.cursor() as cursor:
                cursor.execute("""CREATE TABLE IF NOT EXISTS bitcoin_tips (
                    chain_name VARCHAR(32) NOT NULL, block_height BIGINT NOT NULL,
                    block_hash CHAR(64) NOT NULL, PRIMARY KEY(chain_name, block_hash))""")
                for record in consumer:
                    tip = json.loads(record.value)
                    cursor.execute("""INSERT INTO bitcoin_tips VALUES (%s,%s,%s)
                        ON CONFLICT (chain_name, block_hash) DO NOTHING""",
                        (tip["chain"], tip["blocks"], tip["bestblockhash"]))
                    db.commit()
                # Commit Kafka positions only after all delivered rows are durable.
                consumer.commit()
                cursor.execute("SELECT block_height FROM bitcoin_tips WHERE chain_name=%s AND block_hash=%s",
                               (event["chain"], event["bestblockhash"]))
                if cursor.fetchone() != (event["blocks"],):
                    raise RuntimeError("Published Bitcoin tip has not reached PostgreSQL")
    finally:
        consumer.close()
    print(json.dumps(event))


if __name__ == "__main__":
    main()
