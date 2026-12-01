# database

Deploy scaffold for the fiatgod multi-node MariaDB/Kafka sync and
reconciliation stack across Windows, Linux and x10 nodes.

This directory is source-only: it contains no credentials, runtime state or
database dumps. `deploy/secrets.env` is ignored by Git. It is part of the
fiatlord repository, alongside the `chain/` node.

## Status

Scaffolded; static checks pass, but this has **not been deployed**. Node
provisioning, database creation, Kafka Connect registration and a rollback
rehearsal still need to be run against real hosts with real credentials.

This tree is a snapshot of the local work based on commit `b4fbcd7`; that
repository's history and its newer commits remain at
https://github.com/emeraldjewels4-rgb/database.

## Layout

```
README.md
LICENSE
.gitignore
deploy/
  bootstrap-deploy.sh              install/upgrade/verify entry point
  Makefile                         install | upgrade | update | verify | recon | coins
  DATABASE-OPTIONS.md              create/user/grant/verify/connector commands
  connect-distributed.properties   Kafka Connect worker template
  secrets.env.example              copy to deploy/secrets.env (untracked)
  connectors/
    source-mariadb-<node>.json     Debezium source, filtered to this node
    sink-<node>-mutable.json       JDBC upsert sink for mutable tables
    sink-<node>-ledger.json        JDBC insert-only sink for ledger_entries
sql/
  schema.sql                       tables and cached_balance trigger
scripts/
  apply_consumer.py                sink-side applier with retries
  coins_check.py                   --coins-check status command
  recon_check.py                   read-only ledger/cache drift report
  x10_push.php                     batched x10 push endpoint
  cron/recon-wrapper.sh            hourly read-only reconciliation wrapper
  logrotate/recon                  log rotation for /var/log/recon.log
kafka-connect/
  OriginNodePredicate.java         fail-closed origin filter predicate
  pom.xml
docs/
  runbook.md                       one-page operator checklist
```

`<node>` is one of `windows`, `linux`, or `x10`. The connector files use
placeholder hostnames and passwords; replace them from the untracked
`deploy/secrets.env` before registration.

## Design

- **MariaDB per node** with `ledger_entries` (insert-only) and
  `cached_balance` (trigger-maintained). `origin_node` is one of `windows`,
  `linux`, `x10`.
- **Debezium source per node** filters out events whose `origin_node` is not
  the local node. `OriginNodePredicate` fails closed on null or unknown values.
- **JDBC sinks per node** consume all node topics: upsert mutable tables and
  insert-only `ledger_entries`, with a prefix-stripping `RegexRouter`.
- **Reconciliation** is read-only: compare ledger sums with `cached_balance`
  and report drift without repairing it.
- **Exit codes** are shared across checks: `0` PASS, `1` FAIL, `2` HARNESS
  ERROR, `3` BLOCKED, `4` NOT RUN, `64` usage. Where several checks run, the
  worst severity wins.

## Install

Requirements: MariaDB 10.6+, mysql client, Python 3.9+ with
`mysql-connector-python`, Kafka Connect with Debezium and the Confluent JDBC
connector, PHP 8+ for the x10 pusher, and Java 11/Maven for the predicate.

```bash
cp deploy/secrets.env.example deploy/secrets.env
chmod 600 deploy/secrets.env
$EDITOR deploy/secrets.env

# Create the database/user first, then:
./deploy/bootstrap-deploy.sh install
```

`install` applies `sql/schema.sql`, registers the connector configs when
`KAFKA_CONNECT_URL` and `NODE` are set, and runs the read-only verification.
`upgrade` is the same path and is intended for additive changes. `update`
re-registers connector configs and restarts only the affected connectors:

```bash
./deploy/bootstrap-deploy.sh upgrade
./deploy/bootstrap-deploy.sh --config-only
```

Or through the Makefile:

```bash
make -C deploy install
make -C deploy upgrade
make -C deploy update
make -C deploy verify
make -C deploy recon
make -C deploy coins
```

`deploy/secrets.env` is sourced by the bootstrap script and is never printed.
Do not put credentials in connector JSON, SQL, or tracked files.

## Reconciliation

`scripts/recon_check.py` is read-only and exits `0` when every origin's
`cached_balance` matches the sum of its ledger entries, `1` on drift, `2` on a
harness/query error, and `3` when the database is unreachable.

```bash
python3 scripts/recon_check.py
python3 scripts/recon_check.py --json
```

Cron installs from `scripts/cron/recon-wrapper.sh` and log rotation from
`scripts/logrotate/recon`; see `docs/runbook.md`.

## Coins check

`scripts/coins_check.py --coins-check` uses the shared exit vocabulary and
reports fresh/stale/blocked/unreadable state. It accepts the server age,
database `updatedAt`, response `Date` header, or `COINS_LOCAL_AGE` as timestamp
sources.

## Not done yet

- Deploy to the three hosts and register the real connectors.
- Verify DNS/TLS/firewall paths and the Web9999 endpoint.
- Run a rollback rehearsal and a full reconciliation against production data.
