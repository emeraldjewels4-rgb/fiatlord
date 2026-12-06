# database

Deploy-ready bundle for the fiatgod multi-node sync stack: MariaDB on Windows, Linux and x10,
Kafka Connect (Debezium source, JDBC sink), a Python apply consumer, a PHP push endpoint,
and a read-only reconciliation job.

This repository is the distribution home for that stack. It is source-only: no credentials,
no runtime state and no database dumps are stored here.

## Status

| Item | State |
| --- | --- |
| Repository created | done (private) |
| Script and config deposit | partly landed: the working-project files are on `main` at their own paths (`deploy/connectors/*.json` without node suffixes, `deploy/cron.d/`, `deploy/logrotate.d/`, `docs/DATABASE-OPTIONS.md`); `deploy/DEPOSIT.md` describes the intended layout and the two do not agree yet |
| Install / upgrade paths | skeleton published (`deploy/bootstrap-deploy.sh`, `deploy/deploy`, `deploy/Makefile`); steps and checks report NOT RUN until the deposit matches the layout below |
| Deployment to the nodes | not run |

## Intended layout

```
/deploy
  bootstrap-deploy.sh          one-shot installer for a fresh node
  Makefile                     make install | upgrade | verify | recon | gate
  deploy                       same four targets as make, exits with the real code
  check_targets.py             credential-free Linux/Windows/WSL/x10 checks
  test_check_targets.py        regression that live steps stay blocked offline
  test_live_origin.py          Host/forwarded-proto cases for live.php's self-URL
  DEPOSIT.md                   ordered checklist for the working-project deposit
  connect-distributed.properties
  connectors/
    source-mariadb.json        Debezium source (one set for the project)
    sink-mutable.json          JDBC sink, mutable tables
    sink-ledger.json           JDBC sink, insert-only ledger
    # password fields are placeholders; the operator substitutes the
    # CONNECT_*_DB_PASSWORD values from deploy/secrets.env at registration
    source-mariadb-<node>.json and sink-<node>-{mutable,ledger}.json also accepted
  secrets.env.example          copy to deploy/secrets.env (untracked)
  cron.d/recon-wrapper         machine-side cron entry
  logrotate.d/recon-wrapper    rotation for /var/log/recon.log
/sql
  schema.sql                   insert-only ledger_entries + trigger-maintained cached_balance + idempotent hub tables
  soft-delete.sql              deleted_at + index for accounts/settings, applied after schema.sql
  verify-keys.sql              read-only primary-key probe for the captured tables
/scripts
  apply_consumer.py            sink-side applier (mutable vs insert-only tables)
  recon_check.py               read-only drift report for recon (DEPOSIT step 7)
  recon-wrapper.sh             validates config, passes the checker's code through
  x10_push.php                 batched push from x10, prepared statements, no id column
/kafka-connect
  OriginNodePredicate.java     fails closed on null/unknown origin_node
  pom.xml
/docs
  runbook.md                   one-page operator checklist
  DATABASE-OPTIONS.md          create/user/grant/ingest/refresh/verify commands
```

### Key Design Elements
- **Three hosts**: Windows VPS `108.181.154.182:10006`, Linux `93.127.143.98:10063`, x10
- **MariaDB per node**: `ledger_entries` (insert-only rows; the ledger sink drops delete events and `sql/schema.sql` refuses a DELETE of a row it matches), `cached_balance` (trigger-maintained on insert only), `origin_node` includes `x10`; the additive `hub_snapshots`, `hub_source_status`, `bisq_markets` and `hub_events` tables store read-only hub data with UTC ISO-8601 text timestamps
- **Kafka Connect**: Debezium source (strips `origin_node` via `RemoveField$SPECIFIED`; it does not drop other nodes' events), JDBC sinks (upsert + soft delete via `deleted_at` for mutable; insert-only for `ledger_entries`, whose deletes are filtered out and refused by a trigger); `OriginNodePredicate.java` exists but is not wired into any connector or properties file
- **Exit-code convention**: `0` PASS, `1` FAIL, `2` HARNESS ERROR, `3` BLOCKED, `4` NOT RUN, `64` EX_USAGE; severity `0 < 4 < 1 < 3 < 64 < 2`
- **--coins-check**: exit `0` fresh, `1` stale, `2` unreadable timestamp, `3` refresh not configured, `64` usage (this script never emits `4`; that is a gate-level code); stale iff `age > max` (default 86400); durations `Hh Mm Ss`; millis floor to whole seconds; `0` after flooring is valid (fresh)
- **Pre-deploy gate**: selftests → explorer → coins, sequential, no short-circuit by default, aggregates by max severity; returns highest-severity child code unmodified; skips force `4`
- **Debezium source**: strips `origin_node` from every event via `RemoveField$SPECIFIED`; dropping other nodes' events is not implemented, and `OriginNodePredicate` is not referenced anywhere
- **JDBC sinks**: `unwrap` (`ExtractNewRecordState`, `delete.handling.mode: drop`) then prefix-stripping `RegexRouter`; upsert for mutable tables, insert-only for `ledger_entries`; the mutable sink additionally drops tombstones (`drop.tombstones: true`) and neither sink sets `delete.enabled` — an `accounts`/`settings` removal travels as a `deleted_at` update and a hard delete does not propagate, while the ledger sink stays insert-only and its DELETE is refused by a trigger, so a delete never reaches or overwrites a ledger row; no DLQ is configured (`errors.tolerance` / `errors.deadletterqueue.topic.name` are not set)
- **`apply_consumer.py`**: `INSERT IGNORE` for `ledger_entries`, upsert for `accounts`/`settings`; strips `origin_node` and `created_at`; one commit per record; keeps a per-row `(partition, offset)` watermark and skips a record at or below it, so a replayed or reordered update cannot overwrite a newer row — including clearing `deleted_at`. Not runnable as a service as committed: `main()` is a stub, and the consumer loop and retry path exist only as comments
- **`x10_push.php`**: prepared statements, omits `id`, wraps batches in a transaction with rollback on exception; reads `X10_HOST`/`X10_PORT`/`X10_USER`/`X10_PASSWORD` from the environment and exits `3` (BLOCKED) when one is missing or empty, before it connects; reads a JSON array of `{origin_node, amount, timestamp}` objects from stdin and exits `1` (FAIL), writing nothing, on malformed or invalid input
- **Tests**: `scripts/test_coins_check.py` (pytest) covers age-source parsing, the exit codes and statuses above, and the floor-to-zero case; `scripts/test_apply_consumer.py` (pytest) covers the stale-record guard, failed-apply behaviour and the unchanged ledger/immutable-column paths, against a fake connection rather than a database; there is no 80-row fixture table in this repository
- **Runbook**: one-page operator checklist; pointers to the database-options commands; this README has no cPanel section

## Install, upgrade, update

All three paths are the same entry point, so a node is never brought up by a different
procedure than the one used to patch it:

- **install**: fresh node, empty data directory. Run the pre-deploy gate first —
  `deploy/deploy gate`, no node: selftests, explorer, coins, worst severity wins, skipped
  checks named (a check that cannot run, or coins finding no timestamp provider, is
  `NOT RUN` rather than a failure) — then `deploy/bootstrap-deploy.sh` provisions the database, the Connect
  worker and the connectors and runs `make verify`. The gate is a separate target because its
  checks are about the machine (`pytest`, a probe script, a live coins endpoint), not
  prerequisites for provisioning a node; `install` names it and does not run it.
- **upgrade**: existing node, same command with schema-only mode; additive migrations only,
  no table drops, connectors re-registered with the same names.
- **update**: connector config or script change only; `make upgrade` re-applies config and
  restarts only the affected connector.

Secrets come from `deploy/secrets.env`, which is untracked. Nothing in this repository is a
credential, and nothing here should be edited to hold one.

## Exit codes

Every check in this bundle shares one vocabulary: `0` PASS, `1` FAIL, `2` HARNESS ERROR,
`3` BLOCKED, `4` NOT RUN, `64` usage. Where several checks run, the worst severity wins.

## What is not done yet

The install and upgrade run, and the connectors' registration on the three nodes, are still
outstanding. `scripts/recon_check.py` is written, but it is not installed on any machine yet: it
has to be copied to `/usr/local/bin` and given `RECON_HOST`/`RECON_TOKEN` in `/etc/recon/config`
before the hourly wrapper can read anything, so `recon` reports `2 HARNESS ERROR` (empty
`RECON_HOST`/`RECON_TOKEN`) with `verify` inheriting that code. Its contract is `deploy/DEPOSIT.md` step 7 — read-only, compares each node's
ledger against the others and reports divergence, and the live key sets of `accounts` and
`settings` once `sql/soft-delete.sql` is applied; it takes its inputs from the environment and
returns only `0` PASS (compared, no drift), `1` FAIL (drift),
`2` HARNESS ERROR (could not read or compare), `3` BLOCKED, `4` NOT RUN or `64` usage, never
reporting `0` for "could not read". `scripts/explorer_check.py` is missing too, so that gate
check cannot run: `scripts/gate.py` and the shell gate in `deploy/bootstrap-deploy.sh` both detect
the absent file and exit `2 HARNESS ERROR` naming it,
rather than letting the step count as `4 NOT RUN` — a `4` ranks below a failure and would let the
gate pass without the check. The full list — including the credential-shaped literals in the connector
configs and docs and the missing `origin_node` — is under "Gaps in the deposit as it stands" in
`deploy/DEPOSIT.md`. Nothing has been deployed to or executed on any node.
