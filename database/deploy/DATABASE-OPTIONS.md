# DATABASE-OPTIONS.md

Commands for creating the database, applying the schema and registering the
Kafka Connect connectors. Run these on each node with the real hostnames and
credentials from the untracked `deploy/secrets.env`.

## Create database, user and grants

```sql
CREATE DATABASE IF NOT EXISTS fiatgodx_scan;

CREATE USER IF NOT EXISTS 'scan'@'%' IDENTIFIED BY 'replace-with-a-secret';
GRANT SELECT, INSERT, UPDATE ON fiatgodx_scan.* TO 'scan'@'%';
GRANT REPLICATION SLAVE, REPLICATION CLIENT ON *.* TO 'scan'@'%';
FLUSH PRIVILEGES;
```

Debezium needs the replication grants. The sink only needs SELECT/INSERT/UPDATE
on `fiatgodx_scan`.

## Apply the schema

From the repository root:

```bash
mysql --protocol=TCP -h "$MYSQL_HOST" -P "${MYSQL_PORT:-3306}" \
  -u "$MYSQL_USER" -p fiatgodx_scan < sql/schema.sql
```

Or let the bootstrap use the values in `deploy/secrets.env`:

```bash
./deploy/bootstrap-deploy.sh install
```

`schema.sql` is additive and idempotent. It creates `ledger_entries` and
`cached_balance`, and replaces the `balance_after_insert` trigger.

## Verify

Read-only drift check:

```bash
python3 scripts/recon_check.py
python3 scripts/recon_check.py --json
```

Expected result after a clean install: exit `0` and no drift rows. A missing
`cached_balance` row for an origin with ledger entries is drift, not a pass.

## Register connectors

The source connector filters other nodes with the `Filter` SMT and
`OriginNodePredicate`; the predicate config key is `origin.node`.

```bash
NODE=windows KAFKA_CONNECT_URL=http://127.0.0.1:8083 \
  ./deploy/bootstrap-deploy.sh --config-only
```

Or register one config manually:

```bash
curl --fail --silent --show-error \
  --request PUT \
  --header 'content-type: application/json' \
  --data "$(jq -c '.config' deploy/connectors/source-mariadb-windows.json)" \
  http://127.0.0.1:8083/connectors/source-mariadb-windows/config
```

Repeat with the two sink files for the node. Connector names are unique per
node (`source-mariadb-<node>`, `sink-<node>-mutable`, `sink-<node>-ledger`).

## Exit-code convention

| Code | Meaning |
| --- | --- |
| `0` | PASS |
| `1` | FAIL |
| `2` | HARNESS ERROR |
| `3` | BLOCKED |
| `4` | NOT RUN |
| `64` | usage |

Severity order: `0 < 4 < 1 < 3 < 64 < 2`. The gate returns the highest-severity
child code unchanged.

## Coins check

```bash
python3 scripts/coins_check.py --coins-check
python3 scripts/coins_check.py --coins-check --json
```

`--coins-check` exits `0` fresh, `1` stale, `2` unreadable timestamp, `3`
refresh not configured, `4` unreachable, `64` invalid usage. Staleness is
strictly `age > max_age` (default 86400 seconds).
