# Runbook — Operator Checklist

## Overview
One-page operator checklist for the pre-deploy gate, node provisioning, and reconciliation.
Every claim below is checked against the file it names; where that file does not exist
yet, the line says so instead of assuming it.

## Pointers (not duplicated commands)
- `docs/DATABASE-OPTIONS.md` — DB create/user/grant and verify SQL, plus the connector POST bodies.
  Its "Ingest / Refresh" section is a placeholder: `mv_balance` appears in no schema file, and
  MariaDB has no `REFRESH MATERIALIZED VIEW`.
- `README.md` — layout and the exit-code summary. It has **no** cPanel section; the cPanel
  host/user/token path is not written down anywhere in this repository.
- `sql/schema.sql` — the tables and trigger that actually exist.
- `deploy/DEPOSIT.md` — what is still missing, and how each gap is proved.

## Pre-Deploy Gate (sequential, no short-circuit by default)
Two implementations, the same two checks in the same order: `deploy/deploy gate` (node-less;
`deploy/bootstrap-deploy.sh` runs it) and `scripts/gate.py` (reference implementation).

1. **Selftests** — `python3 -m pytest scripts/test_coins_check.py -v`. The shell path skips this
   with `4` when `pytest` cannot be imported, and names the reason.
2. **Coins** — both implementations fetch the live endpoint named by `COINS_URL` (default
   `https://fiatgod.x10.mx/api/web9999/coins.php`) and hand its HTTP status and body to
   `scripts/coins_check.py --coins-check` with `--http-status` and `--response-body`. They also
   read the age from the body (`age_seconds`, or `read_at` against the body `ts`/Date header) and
   pass `--server-age` when present. Timeout: `COINS_TIMEOUT`, default 10 s. An endpoint that
   cannot be reached is `3 BLOCKED` in both. `COINS_HTTP_STATUS` and `COINS_RESPONSE_BODY` supply
   the same input without a network request for the offline decision-table test.

   The shell path still treats "unreadable-timestamp with no source" (no timestamp provider
   configured) as `4 NOT RUN` and uses any other code as-is; `gate.py` keeps `2` for that reading
   because its step ran but had no usable timestamp.

A step whose script is absent is not skipped: both implementations test for the file first and
report `2 HARNESS ERROR` naming the path, because `4` ranks below a failure and would let the
gate pass without the check.

The explorer probe is **not** a gate step. This repository carries no explorer endpoint, payload
shape or credential, so a probe written here could only be a stub that always passed — the gate
would report a verdict nothing produced. Both implementations therefore run selftests and coins,
and the gate's code no longer depends on a file this repository does not have. Restoring the step
is a deliberate change to `scripts/gate.py`, the shell gate, `deploy/test-gate-cases.sh` and this
list.

A step that was not run, or could not be run, is always named in the `== gate: <code> ==`
summary: `; harness error: <list>` for a check script that is missing, `; skipped: <list>` for one
that had nothing to work with.

## Aggregation
The two implementations rank severity differently. Do not read one ladder into the other:

- `scripts/gate.py`: `0 < 4 < 1 < 3 < 64 < 2`
- `deploy/deploy gate` (`rc_rank`): `0 < 4 < 3 < 2 < 1`, and any unrecognised code ranks with `2`

Both return one child's code unmodified, never a synthesized value. `4` is **not** sticky: it
outranks only `0`, so a skipped check forces `4` only when every other check passed.

## Coins Check (`--coins-check`)
Two modes — signed attestation (preferred) and legacy numeric age:

- **Attestation**: `--attestation` JSON, or the individual `--shard-id`, `--merkle-root`,
  `--valid-until`, `--signature`. HMAC-SHA256 over the canonical `{shard_id, merkle_root,
  valid_until}`; secret from `--attestation-secret`, `COINS_ATTESTATION_SECRET` or
  `ATTESTATION_SECRET`; allowed shards from `--allowed-shards` or `ALLOWED_SHARDS`.
  First failure wins: bad signature → `64`, expired `valid_until` → `1`, `merkle_root` not
  64 hex characters → `2`, shard not allowed → `3`.
- **Legacy**: age from `--server-age`, else `--db-updated-at` against `--response-date`, else
  `COINS_LOCAL_AGE`.
- The script never contacts a host. The pre-deploy gate fetches the live endpoint and hands it
  the HTTP status and body (`--http-status`, `--response-body`) plus the age it reads from the
  body (`--server-age`).

Exit codes:

- `0` FRESH — age ≤ max (default 86400 s = 24h)
- `1` STALE — age > max
- `2` UNREADABLE TIMESTAMP — no usable timestamp, or a malformed attestation field
- `3` BLOCKED — 503 whose body contains "refresh is not configured", or shard not in the allowed set
- `64` USAGE — bad arguments, invalid input, or a failed signature
- `4` is **never produced by this script**. It is a gate-level code for a check that could not
  run. There is no "unreachable" code: a caller that cannot reach a host must map that itself.

Stale iff `age > max`; durations always `Hh Mm Ss`; fractional seconds floor to whole seconds
and `0` is a valid age (fresh). JSON statuses emitted are exactly `fresh`, `stale`,
`unreadable-timestamp`, `blocked`, `invalid-usage`; a 503 with the refresh phrase is `blocked`
with `refresh_configured: false`, never plain `stale`.

## Node Provisioning
### Debian one-server path
`deploy/install-debian-one-file.sh` installs MariaDB, Kafka (single-node KRaft), Kafka Connect,
the Debezium and JDBC plugins, the schema, and the three `linux` connectors on one Debian server.
Run `sudo bash deploy/install-debian-one-file.sh --check` first to check the prerequisites
without changing the server, then run the same file without `--check`. If `MYSQL_USER`,
`MYSQL_PASSWORD` and `SSH_HOSTING_LINK` are exported, the installer uses those values and skips
the username, password and SSH link prompts. If `MYSQL_PASSWORD` is unset or empty, the
installer asks for the database password without echo and asks for it a second time to confirm.

Prerequisites: Debian 11 or later (64-bit), root login, running systemd, 2 CPU cores, 2 GB RAM
minimum (4 GB recommended), 4 GB free disk under `/opt` and `/var/lib`, and free ports `3306`,
`9072`, `9073` and `8083`. The installer stops before changing anything when a check fails.

### MariaDB per node
Source of truth: `sql/schema.sql`, with DB/user/grant SQL in `docs/DATABASE-OPTIONS.md`.
`bootstrap-deploy.sh` creates the database and applies the required grants for `MYSQL_USER`
before it applies the schema files, so install works on a fresh MariaDB server. The user
account itself must already exist.

- Apply `sql/soft-delete.sql` after `sql/schema.sql` on every node: it adds `deleted_at` and an
  index to `accounts` and `settings`, leaves their other columns and keys alone, and is guarded,
  so re-running it is a no-op. Readers then filter `deleted_at IS NULL` on every node — a filter
  on one side only turns a soft-deleted row into phantom drift. The `Schema Check (MariaDB)`
  workflow applies it twice against throwaway `accounts`/`settings` tables and asserts the
  column, both indexes, the no-op re-run, and that a soft-deleted row revives on upsert; it also
  applies it to a database with neither table, where the file must report `1146` and exit `0`
  without creating anything, and to one that has only `accounts`, where exactly one `1146` — for
  `settings` — must be reported and `accounts` must still receive its column. Each note count is
  then fed to the same assertion with the other run's expectation, so the count is known to fail
  the job, not merely to pass it. `SHOW CREATE TABLE` is read through a helper that refuses to
  answer for a table it cannot read, so a table whose definition goes missing fails the re-run
  comparison instead of comparing two empty strings.

- Database `fiatgodx_scan`, user `'scan'@'%'`.
- Grants: the documented sets are `SELECT, INSERT, UPDATE, LOCK TABLES ON fiatgodx_scan.*`
  **and** `RELOAD, REPLICATION SLAVE, REPLICATION CLIENT ON *.*`. The replication pair is what
  Debezium's binlog reader needs; `LOCK TABLES` and `RELOAD` let the source take its snapshot
  locks. A host granted only the first line leaves the source connector unable to read or
  snapshot.
- `ledger_entries` holds insert-only rows (the `ledger_entries_no_delete` trigger below
  enforces it): `BIGINT AUTO_INCREMENT` primary key,
  `origin_node ENUM('windows','linux','x10')`, indexes on origin and timestamp.
- `cached_balance` holds one row per `origin_node`, maintained by the single trigger
  `balance_after_insert` (`balance + NEW.amount`). It is an upsert: the first ledger entry for an
  origin creates that origin's row, later entries add to it. An `UPDATE … WHERE origin_node = …`
  matched no row on the first entry and dropped the amount silently, so nothing seeds the table
  and it starts empty by design — the first insert fills it.
- There is no trigger that compensates a removal, and no `balance_after_delete`: a ledger row
  records that money moved, so a delete must not move the balance. Instead `sql/schema.sql` adds
  a `BEFORE DELETE` trigger, `ledger_entries_no_delete`, that refuses the DELETE of every row it
  matches with SQLSTATE 45000 (`ledger_entries is insert-only: insert a reversal entry instead of
  deleting a row`).
  The balance moves only by inserting an entry, which is why a correction is a reversal row and
  not a delete. The trigger is row-level, so a DELETE that matches no row is still a no-op. Its
  rationale and the two limits it cannot close — a delete applied by row-based replication on a
  replica, and `TRUNCATE`/`DROP` — are stated once, beside the trigger in `sql/schema.sql`, and
  not repeated here. The `Schema Check (MariaDB)` workflow applies the schema to a throwaway
  MariaDB and asserts the refusal and the balance behaviour, after checking that exactly these
  two triggers exist (`balance_after_insert` `AFTER INSERT`, `ledger_entries_no_delete`
  `BEFORE DELETE`).
- Cross-node id collisions are **not** solved here: `sql/schema.sql` uses plain
  `AUTO_INCREMENT`, and no `auto_increment_offset`/`increment` is set anywhere. Two nodes can
  mint the same `id`.

### Kafka Connect
- `deploy/connect-distributed.properties` is a placeholder, not a 3-node worker config: a single
  `member.id=connect-1`, `bootstrap.servers=localhost:9072`, and keys no Connect worker reads
  (`file.list.class`, `route.*`, `dlq.topic.name`). Nothing in this repository has run it
  against a cluster.
- The connector files are per node for `windows`, `linux` and `x10`:
  `source-mariadb-<node>.json`, `sink-<node>-mutable.json`, `sink-<node>-ledger.json`.
- Each source keeps `origin_node`, sets a unique `database.server.id` (`10006`, `10063`,
  `10010`), uses its own `topic.prefix` (`fiatgodx.<node>`), and filters events with the `Filter`
  SMT plus `OriginNodePredicate` configured with `origin.node=<node>`. The predicate fails closed
  on null or unknown origins and reads the value from a Debezium `after`/`before` envelope or a
  flat record.
- Sinks: each `sink-<node>-ledger.json` uses `insert.mode: insert` on topics matching
  `fiatgodx\.(?!<node>\.).*\.ledger_entries`; `sink-<node>-mutable.json` uses `insert.mode: upsert`
  on topics matching `fiatgodx\.(?!<node>\.).*\.(accounts|settings)` with `pk.mode: record_key`
  and an empty `pk.fields` (every field of the record key), which `upsert` requires. Each sink
  excludes its own node prefix, so a local insert is not consumed back from its own topic.
  Both run `ExtractNewRecordState` first — the JDBC sink has no `before`/`after`/`op` columns, so
  the envelope has to come off. The ledger sink then runs `TimestampConverter` (`timestamp`,
  epoch milliseconds from Debezium, to `yyyy-MM-dd HH:mm:ss`) and both finish with a RegexRouter
  that names the target table. Each source sets `decimal.handling.mode: string`, so `DECIMAL`
  values such as `amount` travel as plain decimal strings and the JDBC sink writes them into
  `DECIMAL(19,4)` without loss.
- Tombstones are off at the source (`tombstones.on.delete: false`) and neither sink sets
  `delete.enabled`. Debezium still emits the delete event, and that event carries the deleted
  row's **before-image**; `transforms.unwrap.delete.handling.mode: drop` in both sinks discards
  it, so nothing is written and the target keeps rows the source no longer has.
- Removals of `accounts`/`settings` are **soft deletes**: the nullable `deleted_at` (added by
  `sql/soft-delete.sql`, since neither table is defined in `sql/schema.sql`) is set by
  `UPDATE … SET deleted_at = NOW()`, which replicates as an ordinary value record. What that buys,
  and what it costs:
  - A hard `DELETE` on an origin **no longer propagates**. Debezium emits the delete event, which
    carries the before-image, and `delete.handling.mode: drop` discards it; the mutable sink also
    sets `transforms.unwrap.drop.tombstones: true`, though the source emits no tombstone
    (`tombstones.on.delete: false`). The row stays live on every other node and nothing reports
    it, so a writer that hard-deletes instead of soft-deleting creates divergence that
    reconciliation sees as a row that should have gone.
  - A reader that does not filter `deleted_at IS NULL` sees the row. Every reader on every node
    needs that filter; filtering on one side only turns a soft delete into phantom drift.
  - `sink-<node>-mutable.json` keeps `insert.mode: upsert` with `pk.mode: record_key` and an empty
    `pk.fields`, which `upsert` requires. Re-creating a soft-deleted row **revives** it rather than
    failing: the row still holds its unique key, so the upsert clears `deleted_at`.
  - `ledger_entries` gets no `deleted_at`, and a ledger row cannot be deleted:
    `sql/schema.sql`'s `ledger_entries_no_delete` trigger refuses the DELETE of a row it matches
    with SQLSTATE 45000.
    A wrong entry is corrected by inserting a reversal row (`amount = -original_amount`), which
    `balance_after_insert` applies.
  - `sink-<node>-ledger.json` stays insert-only on purpose (`insert.mode: insert`, neither
    `delete.enabled` nor `pk.mode`), so a re-delivered value record fails as a duplicate-key error
    that stops the task (loud, with no DLQ configured) instead of silently overwriting an audit row
    the way an `upsert` would.
- Compaction: the tombstone is what would let a compacted topic drop the key, but whether a
  captured topic is compacted at all is decided outside this repository — nothing here sets
  `cleanup.policy` or `delete.retention.ms`. Any purge is therefore **conditional** on that
  configuration, and dropping tombstones at the sink does not change what the topic retains: with
  no tombstone, the before-image is the last record for that key, so a compacted topic would
  retain it.
- Both sinks run `unwrap` first: `io.debezium.transforms.ExtractNewRecordState` with
  `delete.handling.mode: drop`. Without it a sink receives the change-event envelope (`before`,
  `after`, `op`, `source`, …) instead of a row, and no column matches. After unwrapping:
  - insert and update (`op: c` / `op: u`) — value is the flat row; the key is untouched
    (`{"id": …}`), which is what `pk.mode: record_key` reads on the mutable sink.
  - delete (`op: d`) — **never reaches a sink**: `delete.handling.mode: drop` removes the record,
    so its before-image can never be written back as a row.
  - tombstone — value `null`, key unchanged. The source emits none (`tombstones.on.delete: false`),
    and the mutable sink would discard one (`drop.tombstones: true`); neither sink sets
    `delete.enabled`. An `accounts`/`settings` removal travels as the `deleted_at` update instead,
    and a hard delete reaches nothing. On Debezium 3.2+ the same setting is spelled
    `delete.tombstone.handling.mode: tombstone`.
  `ExtractNewRecordState` ships in `debezium-core`, already on the worker's classpath for the
  source connector, so the sinks need no extra plugin. `drop.tombstones` and
  `delete.handling.mode` are deprecated from Debezium 2.5 and **removed in 3.2**; on 3.2+ replace
  both with `delete.tombstone.handling.mode: tombstone`, which is the same behaviour in one
  property. None of this has run against a Connect worker.
- `pk.mode: record_key` needs a non-null record key, so a captured table without a primary key
  fails the sink. `accounts` and `settings` have no recorded definition anywhere — this repository
  has never held one, and neither does `lovewebconnection-cli` — so `sql/schema.sql` deliberately
  defines neither: a guessed three-column table would be wrong on a fresh node, and
  `CREATE TABLE IF NOT EXISTS` would silently leave it in place. The requirement stands on its
  own: each of the two must have a primary key, because the record key is derived from it.
  `sql/verify-keys.sql` prints every table's primary key and flags tables that have none — run it
  on a node to settle this, and add the real DDL to `sql/schema.sql` once the answer is known.
  `apply_consumer.py` suggests what the shape may look like (it names `origin_node` and
  `created_at` immutable and upserts on the record's first column), but that is a hint about the
  contract, not a definition.
- Still open, each stated once in the bullet that covers it: the `accounts`/`settings` primary
  keys (probe above), the absent DLQ, and the Connect worker none of this has run against.
- **No DLQ is configured.** `dlq.topic.name` is not a connector setting, and no connector sets
  `errors.tolerance` or `errors.deadletterqueue.topic.name` — so any record-level error still
  stops the task.
- None of the connector section above has run against a Connect worker.
- `kafka-connect/OriginNodePredicate.java` implements the Kafka Connect `Predicate` interface
  in package `org.fiatgodx.kafka.connect`; `pom.xml` supplies `connect-api` and
  `connect-transforms` so Maven can compile it. It is wired into every per-node source connector.
  The package has not been compiled in this workspace (no Java/Maven installed here).

### Scripts & Configs
- `scripts/apply_consumer.py` — per-record apply: `INSERT IGNORE` for `ledger_entries`,
  `INSERT … ON DUPLICATE KEY UPDATE` for the other whitelisted tables (`accounts`, `settings`,
  `ledger_entries`); `origin_node` and `created_at` are stripped before apply; one commit per
  record. A mutable upsert is refused when it carries no `(partition, offset)` and skipped when
  that position is at or below the one already applied to the same record key, so a replayed or
  reordered update cannot overwrite a newer row and clear `deleted_at`; the watermark is per
  process and starts empty on restart, where the consumer resumes from its committed offset
  rather than from an older one. Not runnable as a service as committed: `main()` is a stub — the
  Kafka consumer and the retry loop exist only as comments, so "retries failed applies" is a
  design note, not behaviour.
- `scripts/x10_push.php` — one prepared `INSERT` per record that omits `id`, all inside a single
  transaction that rolls back on exception. It reads `X10_HOST`, `X10_PORT`, `X10_USER` and
  `X10_PASSWORD` from the environment and exits `3` (BLOCKED) when one is missing or empty,
  before it opens a connection. Records arrive as a JSON array on stdin
  (`[{"origin_node":"x10","amount":"12.5000","timestamp":"2026-12-02 18:00:00"}]`);
  malformed JSON, a non-array, a missing or invalid field, or an `origin_node` outside
  `windows`/`linux`/`x10` exits `1` (FAIL) before the connection opens, so nothing is written.
- The "80-row table" is not a fixture in this repository — no file contains those rows. The
  executed specs are `scripts/test_coins_check.py` (pytest): age-source parsing, the exit codes
  and statuses above, and the floor-to-zero case; and `scripts/test_apply_consumer.py` (pytest):
  stale/replayed/reordered applies are dropped, a newer revival is written, a failed apply leaves
  the watermark untouched, and the ledger and immutable-column paths are unchanged. Neither suite
  runs in CI.

### Recon Checker (`scripts/recon_check.py`)

- In this repository. Copy it to `/usr/local/bin/recon_check.py` and `chmod +x`
  it before enabling the cron entry — the wrapper executes the installed file.
  Without `/etc/recon/config` supplying `RECON_HOST` and `RECON_TOKEN` it exits
  `2 HARNESS ERROR`; a node it cannot read (credential rejected, endpoint
  unreachable, table without `deleted_at`) is `3 BLOCKED`. The contract is
  `deploy/DEPOSIT.md` step 7; the inputs are documented at the top of the file.
- **Neither caller passes positional arguments.** Node and connection details
  reach the checker through the environment, so the two paths give it the same
  inputs:
  - `RECON_HOST`, `RECON_TOKEN` — required. `/etc/recon/config` supplies them
    (override the path with `RECON_CONFIG`); it is sourced with `set -a`, so both
    are exported to the checker. The hourly wrapper does that, and
    `deploy/deploy recon NODE=<node>` sources the same file and exports them the
    same way. Missing file, unreadable file, or either variable empty: exit `2`
    on both paths, because the check cannot reach a node and must not report
    PASS.
  - `RECON_NODE` — optional. `deploy/deploy recon NODE=<node>` sets it to the
    node being verified; the cron path has no node concept (one machine is one
    node), so the checker must not require it.
- Exit codes, one at a time: `0` PASS — read and compared, no drift; `1` FAIL —
  drift found; `2` HARNESS ERROR — could not read or compare; `3` BLOCKED — a
  prerequisite is missing; `4` NOT RUN — nothing to read yet; `64` usage. The
  wrapper maps any other code to `2`. The deploy path reports a missing checker
  as `3`, because there the gap is the deposit, not a broken install.
- Read-only: no writes, no DDL, no connector restarts.
- **`accounts` and `settings`** are compared once `sql/soft-delete.sql` is applied: each node's
  live key set (the primary key of every row where `deleted_at IS NULL`) plus a digest per key
  over the compared columns. A key live on one node and absent on the other is drift. The key
  columns come from `sql/verify-keys.sql` on the node — neither table's DDL is recorded here.
- The `deleted_at IS NULL` filter belongs in **each node's own read**, not in the diff. The row
  exists on every node and replicates as an ordinary `UPDATE`, so filtering one side turns a
  soft-deleted row into phantom drift, and filtering only in the comparison hides a delete that
  reached one node and not the other. `deleted_at` stays out of the digest, deleted keys are not
  compared, and `COUNT(*)` without the predicate is never a comparison.
- A node whose read fails with `1054 Unknown column 'deleted_at'` (no `sql/soft-delete.sql`
  there) is `3 BLOCKED`: it cannot be read as a live reader reads it, and a node that was not
  read must not reach `0`.
- How it is launched differs, its input does not: the deploy path runs
  `python3 scripts/recon_check.py`, the wrapper execs the installed file
  directly (`/usr/local/bin/recon_check.py`, which it requires to be executable).
  A `#!/usr/bin/env python3` shebang satisfies both, and neither passes
  arguments.

### Cron & Logrotate
- `deploy/cron.d/recon-wrapper` — install to `/etc/cron.d/recon-wrapper`
  (`chmod 0644`); hourly as root, runs `/usr/local/bin/recon-wrapper.sh` with no
  arguments and discards cron output. The wrapper logs `BEGIN`/`END rc=` to
  `/var/log/recon.log` and passes the checker's code through.
- `deploy/logrotate.d/recon-wrapper` — install to
  `/etc/logrotate.d/recon-wrapper`; daily rotation of `/var/log/recon.log`, 7
  kept, compressed, recreated `0640 root adm`.

## Web9999
- Nothing in this repository serves, models or tests web9999: there is no route, handler or
  fixture for `/api/web9999/coins`, so its behaviour cannot be checked from here.
- What this repository does define is the consumer side: the pre-deploy gate fetches the live
  `COINS_URL` endpoint and hands `scripts/coins_check.py` its HTTP status and body. The checker
  treats `503` whose body contains "refresh is not configured" as `blocked`. Whatever serves
  that endpoint is outside this repository.
- Earlier revisions of this checklist recorded a live response (`stale: true`, age ~92157 s).
  That was one host's observation, not a property of the code, and cannot be reproduced from
  this repository.

### Remaining Open Items
- Full local project mirror (pending computer reachable)
- Node provisioning on three hosts
- Install `deploy/cron.d/recon-wrapper` and `deploy/logrotate.d/recon-wrapper` on the hosts
- Install `scripts/recon_check.py` as `/usr/local/bin/recon_check.py` — the checker is written,
  the install and its `/etc/recon/config` entry are not
- An explorer probe — out of scope for the gate, which runs selftests and coins only: this
  repository has no endpoint or payload contract to test against, and a stub that always passes
  would be a verdict nothing produced
- Cross-node `id` allocation — the schema has no offset or UUID strategy
- Kafka Connect: a real 3-node worker config, DLQ/`errors.*` settings, and JDBC sink
  primary-key config
- Make `scripts/apply_consumer.py` and `scripts/x10_push.php` runnable
- Web9999 shard canvas
- .env CRLF normalization
- Rollback rehearsal
