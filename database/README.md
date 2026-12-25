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
| Script and config deposit | landed: every path this layout names is on `main`, with one connector triple per node (`source-mariadb-<node>.json`, `sink-<node>-{mutable,ledger}.json` for `windows`, `linux`, `x10`); `kafka-connect/` is at the repository root and the sources wire in `OriginNodePredicate`. `deploy/DEPOSIT.md` records the provenance of each file and what is recomputed here rather than copied |
| Install / upgrade paths | implemented in `deploy/bootstrap-deploy.sh`, `deploy/deploy` and `deploy/Makefile`: install creates the database and grants, applies the schema files, starts Kafka Connect when needed, registers the three per-node connectors and runs `verify`; upgrade applies the additive schema and re-registers the connectors. `deploy/install-debian-one-file.sh` adds a single-server Debian path that also installs MariaDB, Kafka and the connector plugins. Remaining limits are the `apply-consumer` stub and recon setup, described below |
| Deployment to the nodes | not run |

## Intended layout

```
/deploy
  bootstrap-deploy.sh          one-shot installer for a fresh node
  install-debian-one-file.sh   Debian one-server installer: prerequisites, MariaDB, Kafka,
                               Kafka Connect, plugins, linux connectors, bundled files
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
    source-mariadb-<node>.json Debezium source: keeps origin_node, drops other origins,
                               unique database.server.id and topic.prefix per node
    sink-<node>-mutable.json   JDBC sink, mutable tables
    sink-<node>-ledger.json    JDBC sink, insert-only ledger
    # node is windows, linux or x10; password fields are placeholders that the
    # operator substitutes from deploy/secrets.env at registration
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
  gate.py                      pre-deploy gate: selftests then live coins, worst severity wins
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
- **Kafka Connect**: per-node Debezium source keeps `origin_node`, drops other nodes' events with the `Filter` SMT and `OriginNodePredicate`, and uses a unique `database.server.id` and `topic.prefix`; JDBC sinks consume every other node's topics (each sink excludes its own `topic.prefix`) and upsert mutable tables plus soft delete via `deleted_at`, while the sources emit `amount` as a decimal string (`decimal.handling.mode: string`), the ledger sink stays insert-only, converts the Debezium epoch-millisecond `timestamp` to a datetime string, and filters deletes out; deletes are also refused by a trigger
- **Exit-code convention**: `0` PASS, `1` FAIL, `2` HARNESS ERROR, `3` BLOCKED, `4` NOT RUN, `64` EX_USAGE; severity `0 < 4 < 1 < 3 < 64 < 2`
- **--coins-check**: exit `0` fresh, `1` stale, `2` unreadable timestamp, `3` refresh not configured, `64` usage (this script never emits `4`; that is a gate-level code); stale iff `age > max` (default 86400); durations `Hh Mm Ss`; millis floor to whole seconds; `0` after flooring is valid (fresh)
- **Pre-deploy gate**: selftests → coins, sequential, no short-circuit by default, aggregates by max severity; returns highest-severity child code unmodified; skips force `4`. Both implementations fetch the live coins endpoint named by `COINS_URL` (default `https://fiatgod.x10.mx/api/web9999/coins.php`), pass its HTTP status and body to `coins_check.py`, and pass the age read from the body; an unreachable endpoint is `3 BLOCKED`. `COINS_HTTP_STATUS`/`COINS_RESPONSE_BODY` supply offline input for the decision-table test. The explorer probe is deliberately not a step: this repository carries no explorer endpoint or payload contract, so a probe here could only be a stub that always passes
- **Debezium source**: per-node files keep `origin_node`, drop other nodes' events with the `Filter` SMT and `OriginNodePredicate`, and carry unique `database.server.id` and `topic.prefix` values
- **JDBC sinks**: `unwrap` (`ExtractNewRecordState`, `delete.handling.mode: drop`), then `TimestampConverter` in the ledger sink (`timestamp` epoch milliseconds to `yyyy-MM-dd HH:mm:ss`), then prefix-stripping `RegexRouter`; each sink's `topics.regex` excludes its own node prefix so local inserts are not applied back to the same row; upsert for mutable tables, insert-only for `ledger_entries`; the mutable sink additionally drops tombstones (`drop.tombstones: true`) and neither sink sets `delete.enabled` — an `accounts`/`settings` removal travels as a `deleted_at` update and a hard delete does not propagate, while the ledger sink stays insert-only and its DELETE is refused by a trigger, so a delete never reaches or overwrites a ledger row; no DLQ is configured (`errors.tolerance` / `errors.deadletterqueue.topic.name` are not set)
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
  provider — is `NOT RUN` rather than a failure). The gate is a separate target because its
  checks are about the machine (`pytest`, a live coins endpoint), not prerequisites for
  provisioning a node; `install` names it and does not run it. Then `deploy/bootstrap-deploy.sh`
  runs these real steps before its final `verify`:
  - **MariaDB setup**: creates `fiatgodx_scan` if it is missing and grants `MYSQL_USER`
    `SELECT, INSERT, UPDATE, LOCK TABLES` on that database plus `RELOAD, REPLICATION SLAVE,
    REPLICATION CLIENT` on `*.*`, then applies `sql/schema.sql` and `sql/soft-delete.sql` with
    `-D fiatgodx_scan`.
    `MYSQL_USER` must already exist and have permission to create the database and grant
    privileges.
  - **Connect worker startup**: probes the worker REST API. If it already answers, install
    skips startup. If not, it installs an effective properties file with the listener host and
    port from `KAFKA_CONNECT_HOST`/`KAFKA_CONNECT_PORT`, starts the launcher from
    `KAFKA_CONNECT_LAUNCHER`, `KAFKA_HOME/bin/connect-distributed.sh` or `PATH` with `nohup`,
    logs to `KAFKA_CONNECT_LOG` (default `/var/log/kafka-connect.log`), and waits up to
    `KAFKA_CONNECT_WAIT_SECS` (default 30) for the REST API to answer.
  - **Connector registration**: renders the per-node source and two sink templates with the
    `CONNECT_SOURCE_DB_*` and `CONNECT_SINK_DB_*` values, reads each connector by name, then
    creates it with `POST /connectors` or updates it with `PUT /connectors/<name>/config` and
    restarts it. The final `verify` checks that each connector reports `RUNNING`.
- **upgrade**: existing node, same command in schema-only mode. It uses additive schema
  changes only: `CREATE TABLE` becomes `CREATE TABLE IF NOT EXISTS` and `CREATE TRIGGER`
  becomes `CREATE OR REPLACE TRIGGER`; no table drops. It skips Connect worker startup and
  re-registers the connectors under the same names.
- **update**: connector config or script change only; `make upgrade` re-applies connector
  configs and restarts the existing connectors.

Secrets come from the process environment or `deploy/secrets.env`, which is untracked.
Exported variables with the same names override file values, and the file can be omitted when
the environment supplies every required name. Nothing in this repository is a credential, and
nothing here should be edited to hold one.

### Debian one-server install

`deploy/install-debian-one-file.sh` is a self-contained install path for one Debian server. It
installs MariaDB, Kafka 3.5.1 in single-node KRaft mode, Kafka Connect, the Debezium MySQL and
JDBC sink plugins, `OriginNodePredicate`, the schema, and the three `linux` connectors. It
unpacks this repository under `/opt/fiatgodx/database`. Preflight checks the embedded bundle
for `OriginNodePredicate.java` and the `linux` connector files before making changes. Install
compiles the predicate against Kafka 3.5.1 and installs the jar in both Connect plugin
directories. The source connector configs use Debezium 2.5 keys only; removed keys such as
`plugin.name` are rejected by the dry run.

Copy the file to the Debian server and run it as root:

```bash
sudo bash install-debian-one-file.sh --check   # check prerequisites only, no changes
sudo bash install-debian-one-file.sh           # install the stack
```

Prerequisite checks fail before any change unless the server has: Debian 11 or later (64-bit),
root access, running systemd, at least 2 CPU cores, at least 2 GB RAM (4 GB recommended), at
least 4 GB free disk under `/opt` and `/var/lib`, and free ports `3306`, `9072`, `9073` and
`8083`. Ports owned by an already active `mariadb`, `fiatgodx-kafka` or `fiatgodx-connect`
service are allowed for a re-run.

The installer asks for one database username and password and an optional SSH hosting link. If
`MYSQL_USER`, `MYSQL_PASSWORD` and `SSH_HOSTING_LINK` are exported, it uses those values and
skips the username, password and SSH link prompts. If `MYSQL_PASSWORD` is unset or empty, the
installer asks for the database password without echo and asks for it a second time to confirm.
It writes `deploy/secrets.env` with mode `0600` for that account, starts
`fiatgodx-kafka.service` and `fiatgodx-connect.service`, and leaves the database account with
`SELECT, INSERT, UPDATE, LOCK TABLES` on `fiatgodx_scan` plus `RELOAD, REPLICATION SLAVE, REPLICATION CLIENT` on `*.*`. Logs go to
`journalctl -u fiatgodx-kafka -u fiatgodx-connect`.

## Exit codes

Every check in this bundle shares one vocabulary: `0` PASS, `1` FAIL, `2` HARNESS ERROR,
`3` BLOCKED, `4` NOT RUN, `64` usage. Where several checks run, the worst severity wins.

## Remaining limits

The install and upgrade steps are real, but two parts are still limited:

- **`apply-consumer`**: `scripts/apply_consumer.py` has the per-record apply and ordering
  logic, covered by `scripts/test_apply_consumer.py`, but its `main()` is still a stub. It does
  not connect to Kafka or run as a service yet. The final `verify` reports
  `apply-consumer: NOT RUN` (`4`), so with a clean recon, install ends at `4` until the consumer
  loop and retry path are implemented.
- **recon**: `scripts/recon_check.py` is written, but it is not installed or configured on any
  machine. Copy it to `/usr/local/bin`, make it executable, and set `RECON_HOST`/`RECON_TOKEN`
  in `/etc/recon/config` before the hourly cron wrapper can run it. Without that config, `recon`
  reports `2 HARNESS ERROR` (empty `RECON_HOST`/`RECON_TOKEN`), and `verify` inherits that code;
  with a clean recon, `verify` returns `4` because `apply-consumer` is still `NOT RUN`. Its
  contract is `deploy/DEPOSIT.md` step 7 — read-only, compares each node's ledger against the
  others and reports divergence, and the live key sets of `accounts` and `settings` once
  `sql/soft-delete.sql` is applied; it takes its inputs from the environment and returns only
  `0` PASS (compared, no drift), `1` FAIL (drift), `2` HARNESS ERROR (could not read or
  compare), `3` BLOCKED, `4` NOT RUN or `64` usage, never reporting `0` for "could not read".
  `4` also covers having only one node or a captured table that is not present yet.

The tracked `connect-distributed.properties` is still a single-worker template; the installer
adds effective listener settings to its copy, but it does not provide a full three-node worker
configuration. There is no `scripts/explorer_check.py`, and it is not a gate step: this
repository carries no explorer endpoint, payload shape or credential, so a probe here would be
a stub that always passes — a verdict nothing produced. `scripts/gate.py` and the shell gate in
`deploy/bootstrap-deploy.sh` both run selftests and coins only, and a step whose script is absent
is still `2 HARNESS ERROR` naming the path rather than `4 NOT RUN`, because a `4` ranks below a
failure and would let the gate pass without it. The full list — including the credential-shaped
literals in the connector configs and docs — is under "Gaps in the deposit as it stands" in
`deploy/DEPOSIT.md`. No real node has been deployed from this repository yet; the dry-run uses
stub commands.
