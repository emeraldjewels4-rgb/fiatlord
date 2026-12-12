# database

Deploy-ready bundle for the fiatgod multi-node sync stack: MariaDB on Windows, Linux and x10,
Kafka Connect (Debezium source, JDBC sink), a Python apply consumer, a PHP push endpoint,
and a read-only reconciliation job.

This repository is the distribution home for that stack. It is source-only: no credentials,
no runtime state and no database dumps are stored here.

## Status

| Item | State |
| --- | --- |
| Repository created | done (public) |
| Script and config deposit | landed: every path this layout names is on `main`, with one unsuffixed connector triple (`source-mariadb.json`, `sink-mutable.json`, `sink-ledger.json`) and no `*-<node>.json` file; `kafka-connect/` is at the repository root and nothing wires it in. `deploy/DEPOSIT.md` records the provenance of each file, the per-node naming scheme that has not been deposited, and what is recomputed here rather than copied |
| Install / upgrade paths | skeleton published (`deploy/bootstrap-deploy.sh`, `deploy/deploy`, `deploy/Makefile`); the deposit is present, but the steps are placeholders, so they report `4 NOT RUN` rather than provisioning a node |
| Deployment to the nodes | not run |

## Intended layout

```
/deploy
  bootstrap-deploy.sh          one-shot installer for a fresh node
  Makefile                     make install | upgrade | verify | recon | gate
  deploy                       same targets as make, exits with the real code
  DEPOSIT.md                   ordered checklist for the working-project deposit, and the
                               record of which files were copied and which written here
  dry-run.sh                   replays DEPOSIT's machine-checkable steps in a throwaway copy
  test-gate-cases.sh           pins the gate's decision table (run by dry-run.sh)
  test_live_sse.py             fiatlord's live.php SSE harness, carried here so the mirror
                               cannot delete it; skips without PHP and build/web/live.php
  test_live_origin.py          fiatlord's live.php origin cases, carried the same way;
                               skips without PHP, and fails when build/web/live.php is absent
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
  schema.sql                   insert-only ledger_entries + trigger-maintained cached_balance
  soft-delete.sql              deleted_at + index for accounts/settings, applied after schema.sql
  verify-keys.sql              read-only primary-key probe for the captured tables
/scripts
  apply_consumer.py            sink-side applier (mutable vs insert-only tables)
  recon_check.py               read-only drift report for recon (DEPOSIT step 7)
  recon-wrapper.sh             validates config, passes the checker's code through
  x10_push.php                 batched push from x10, prepared statements, no id column
  gate.py                      pre-deploy gate: selftests then coins, worst severity wins
  coins_check.py               coins freshness check (attestation or legacy age), no network
  sql_reader_check.py          fails a reader that leaves out the deleted_at IS NULL filter
  test_coins_check.py, test_apply_consumer.py, test_sql_reader_check.py
                               pytest suites for the three checks above
/kafka-connect
  OriginNodePredicate.java     fails closed on null/unknown origin_node
  pom.xml
/docs
  runbook.md                   one-page operator checklist
  DATABASE-OPTIONS.md          create/user/grant/ingest/refresh/verify commands
  soft-delete-recon.md         why the recon comparison filters deleted_at per node
/.github/workflows            schema, readers, connector configs, byte identity,
                              the deposit dry run, the mirror to fiatlord and its
                              divergence guard, and the SSE readiness mutation job
```

**Mirror.** `emeraldjewels4-rgb/fiatlord` carries this repository under `database/`,
refreshed on every push to `main` by `.github/workflows/mirror-fiatlord.yml`. That job
replaces the whole directory, so anything fiatlord keeps there and this repository does
not have is deleted; `deploy/test_live_sse.py` and `deploy/test_live_origin.py` are
carried here for the two things fiatlord still runs out of the copy (`dashboard.yml`
imports them as `database.deploy.test_live_sse` and `database.deploy.test_live_origin`),
and the job refuses to run if the extraction loses either. The origin file keeps
fiatlord's behaviour exactly: it skips only when PHP is missing, so a vanished
`build/web/live.php` is a failure there, not a skip. `.github/` is excluded, by a
git pathspec and an assertion after extraction rather
than the `tar` pattern that matched nothing. Before deleting anything,
`.github/scripts/mirror_divergence.py` compares fiatlord's tracked files under
`database/` with the tree that would replace them and fails on a path fiatlord only
has (the replacement deletes it) or holds with different content (the replacement
reverts it), annotating each path that would be lost. The comparison is
against `main`, not against the commit fiatlord was last synced to, so a copy that is
merely behind fails it too; a manual run can set `allow_divergence` to proceed, and
the sync commit then records that the divergence was allowed. The job pushes with
the `FIATLORD_TOKEN` secret (a fine-grained token with `Contents: read and write` on
fiatlord) and skips with a warning until the secret exists.

**Readiness guard.** `.github/workflows/readiness-guard-check.yml` keeps the
readiness tests in `deploy/test_live_sse.py` load-bearing: it copies the harness,
restores `REQUIRED_WORKERS = APP_WORKERS`, and requires the suite to fail on the
readiness threshold (`only 11/12 PHP workers accepted readiness`). A green run means
the 11-of-12 tolerance test still fails when the full pool is required again, and a
suite that passes the mutated copy fails the job. It runs when the harness or that
workflow changes, clones fiatlord for `build/web/live.php`, installs a PHP CLI, and
runs the mutated copy only — the real harness is never mutated in place.

### Key Design Elements
- **Three hosts**: Windows VPS `108.181.154.182:10006`, Linux `93.127.143.98:10063`, x10
- **MariaDB per node**: `ledger_entries` (insert-only rows; the ledger sink drops delete events and `sql/schema.sql` refuses a DELETE of a row it matches), `cached_balance` (trigger-maintained on insert only), `origin_node` includes `x10`
- **Kafka Connect**: Debezium source (strips `origin_node` via `RemoveField$SPECIFIED`; it does not drop other nodes' events), JDBC sinks (upsert + soft delete via `deleted_at` for mutable; insert-only for `ledger_entries`, whose deletes are filtered out and refused by a trigger); `OriginNodePredicate.java` exists but is not wired into any connector or properties file
- **Exit-code convention**: `0` PASS, `1` FAIL, `2` HARNESS ERROR, `3` BLOCKED, `4` NOT RUN, `64` EX_USAGE; severity `0 < 4 < 1 < 3 < 64 < 2`
- **--coins-check**: exit `0` fresh, `1` stale, `2` unreadable timestamp, `3` refresh not configured, `64` usage (this script never emits `4`; that is a gate-level code); stale iff `age > max` (default 86400); durations `Hh Mm Ss`; millis floor to whole seconds; `0` after flooring is valid (fresh)
- **Pre-deploy gate**: selftests → coins, sequential, no short-circuit by default, aggregates by max severity; returns highest-severity child code unmodified; skips force `4`. The explorer probe is deliberately not a step: this repository carries no explorer endpoint or payload contract, so a probe here could only be a stub that always passes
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
  `deploy/deploy gate`, no node: selftests, coins, worst severity wins, skipped checks named
  (in the shell gate a check that cannot run — no `pytest`, or coins finding no timestamp
  provider — is `NOT RUN` rather than a failure) — then `deploy/bootstrap-deploy.sh` provisions
  the database, the Connect
  worker and the connectors and runs `make verify`. The gate is a separate target because its
  checks are about the machine (`pytest`, a live coins endpoint), not prerequisites for
  provisioning a node; `install` names it and does not run it.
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
reporting `0` for "could not read". There is no `scripts/explorer_check.py`, and it is not a gate
step: this repository carries no explorer endpoint, payload shape or credential, so a probe here
would be a stub that always passes — a verdict nothing produced. `scripts/gate.py` and the shell
gate in `deploy/bootstrap-deploy.sh` both run selftests and coins only, and a step whose script is
absent is still `2 HARNESS ERROR` naming the path rather than `4 NOT RUN`, because a `4` ranks
below a failure and would let the gate pass without it. The full list — including the credential-shaped literals in the connector
configs and docs and the missing `origin_node` — is under "Gaps in the deposit as it stands" in
`deploy/DEPOSIT.md`. Nothing has been deployed to or executed on any node.
