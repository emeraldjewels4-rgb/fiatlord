# Deposit checklist

Ordered, top-to-bottom checklist for mirroring the working project from the operator's
machine into this repository. Paths follow the README's "Intended layout" where that layout
covers them; "Where this repository stands" below lists what it does not, and the one naming
scheme that has not been deposited.

The deposit landed in several commits rather than the single one this checklist originally
asked for, and steps 2–12 are satisfied by the files on `main` today. Those steps therefore
record what to copy on a **re-deposit** and the check that still has to pass — they are not a
statement that the file is missing. Step 13's `docs/runbook.md` is written here rather than
copied, and step 14 applies to the next deposit.

Two rules, both from the README:

- **Copy, do not rewrite.** Each file is taken byte-for-byte from the working project so this
  repo and the project never diverge. If a file needs a change, change it upstream first. The
  files written in this repository rather than taken from the project are listed under "Where
  this repository stands".
- **No values in the repo.** Nothing mirrored may contain a credential. Hosts, ports, users and
  passwords live in the process environment, in `deploy/secrets.env` (untracked), or in the
  operator's own store. Exported variables with the same names override file values.
  This document records *where* each value goes, never *what* it is — the value column below
  stays empty until the operator fills it in on the machine.

## Where this repository stands

Every path the checklist names is on `main`. The differences from the layout it was written
against:

- **The connectors are node-suffixed here.** `deploy/connectors/` holds one triple per node for
  `windows`, `linux` and `x10`: `source-mariadb-<node>.json`, `sink-<node>-mutable.json`,
  `sink-<node>-ledger.json`. Each source keeps `origin_node`, filters other origins through
  `OriginNodePredicate`, and has a unique `database.server.id` and `topic.prefix`.
- **`kafka-connect/` sits at the repository root**, beside `deploy/`, `sql/`, `scripts/` and
  `docs/` — not under `deploy/`. `kafka-connect/OriginNodePredicate.java` is referenced by every
  per-node source connector; `kafka-connect/pom.xml` supplies its Kafka Connect dependencies.
- **Files written here, not deposited**, so "copy from the working project" does not apply to
  them: `sql/soft-delete.sql`, `sql/verify-keys.sql`, `scripts/recon_check.py`,
  `scripts/gate.py`, `scripts/coins_check.py`, `scripts/sql_reader_check.py`,
  `scripts/test_coins_check.py`, `scripts/test_apply_consumer.py`,
  `scripts/test_sql_reader_check.py`, `deploy/dry-run.sh`, `deploy/test-gate-cases.sh`,
  `docs/soft-delete-recon.md`, `deploy/DEPOSIT.md` itself, and everything under
  `.github/workflows/`.
- `docs/DATABASE-OPTIONS.md` is under `docs/`; preflight also accepts
  `deploy/DATABASE-OPTIONS.md` (`db_options_file()`), which is why step 2 names both.

## Before you start

1. Operator machine reachable, and you know which nodes exist. Do not infer node names from
   this repo: the README's layout only defines the file naming scheme `source-mariadb-<node>.json`
   and friends, no connector file carries one, and the names that do appear — the `origin_node`
   enum in `sql/schema.sql` (`windows`, `linux`, `x10`) and the README's host bullet — are the
   stack's defaults, not a per-deployment list. Take the real list from the operator.
2. Clean tree on a branch off `main`. A re-deposit lands as one commit; the deposit already
   here landed in several, so `git log` on the paths below shows more than one.
3. `deploy/bootstrap-deploy.sh`, `deploy/Makefile` and `deploy/deploy` already exist here.
   Never overwrite them from the operator's copy without reading the difference first — see
   the last section.

## Network details to capture first

Collect these before copying files, because several files have to agree with each other. Fill
the value column on the operator's machine only; do not write values into this file.

| Detail | Lands in | Agrees with | Value |
| --- | --- | --- | --- |
| Each node's name | the per-node `connectors/*-<node>.json` filenames for `windows`, `linux`, `x10` | `origin_node` inside each source connector; `OriginNodePredicate` allowlist | |
| Each node's suffix: the node name uppercased, with `-` folded to `_` | the `<KEY>__<SUFFIX>` names in `deploy/secrets.env` | the connector filenames; one suffix per node, no two nodes folding to the same one | |
| Connect worker listener / advertised host and port | `deploy/connect-distributed.properties` | `KAFKA_CONNECT_HOST` / `KAFKA_CONNECT_PORT` | |
| Connect worker REST credentials | `deploy/secrets.env` (`KAFKA_CONNECT_*`) | worker's REST auth | |
| Database endpoint used by bootstrap | `deploy/secrets.env` (`MYSQL_*`) | `docs/DATABASE-OPTIONS.md` commands | |
| Source DB endpoint per node | `deploy/secrets.env` (`CONNECT_SOURCE_DB_*`) | `connectors/source-mariadb-<node>.json` | |
| Sink DB endpoints | `deploy/secrets.env` (`CONNECT_SINK_DB_*`) | `connectors/sink-<node>-mutable.json`, `connectors/sink-<node>-ledger.json` | |
| x10 endpoint | `deploy/secrets.env` (`X10_*`) | `scripts/x10_push.php` | |
| Recon cadence in minutes | `deploy/secrets.env` (`RECON_SCHEDULE_MINS`) | `scripts/recon-wrapper.sh`; the cron entry (`deploy/cron.d/recon-wrapper`) is installed machine-side, not run from this deposit. The example file ships `15`; confirm that is the value in use | |
| Host/port matrix and which host may reach which | `docs/runbook.md` | everything above | |

Key names in the table are the ones already in `deploy/secrets.env.example`; if the working
project needs a key that is not there, the example file gains it in the same commit.

Every group above is written one of two ways in the single `deploy/secrets.env`. A bare
`MYSQL_HOST` is the fallback a single-node file uses. For a per-node value, the key carries
the node's suffix: `MYSQL_HOST__LINUX`, `CONNECT_SINK_DB_PASSWORD__X10`. The suffixed entry
wins for that node and nothing else; the bare entry then serves any node without one.
`X10_*` and `RECON_SCHEDULE_MINS` are not per-node and stay bare. A file that is qualified
for some nodes fails closed (`BLOCKED`, `3`) for a node it does not mention, and two node
names that fold to the same suffix are rejected, so a missing entry never borrows another
node's value.

## The checklist

Work down the list. Each step ends with a check you can actually perform.

### 1. `deploy/secrets.env` — local only, never committed (or the process environment)

One file, one checkout, one key set per node via the suffix scheme described above the
checklist. The same names can be exported in the process environment instead; exported values
override file values, and the file can be absent when the environment supplies every required
name.

- [x] On the machine that runs the deploys: `cp deploy/secrets.env.example deploy/secrets.env`
      (exits `0`).
- [x] Values are trimmed when read: surrounding whitespace and one layer of matching quotes are
      removed. `MYSQL_PASSWORD=""` and `MYSQL_PASSWORD='   '` are therefore blank and fail
      preflight as empty, not a two- or three-character secret; a quote that is not a wrapping
      pair, as in `abc"def`, is kept.
- [x] **One node, or values genuinely shared by every node:** fill the bare keys as the example
      lists them. No suffixes; this file is complete as-is.
- [x] **More than one node:** for each node, write its per-node groups as `<KEY>__<SUFFIX>`,
      the suffix being that node's name uppercased with `-` folded to `_` — `MYSQL_HOST__LINUX`,
      `KAFKA_CONNECT_PORT__X10`, and so on for the four per-node groups in the table.
- [x] Leave `X10_*` and `RECON_SCHEDULE_MINS` bare: they are not per-node.
- [x] Keep bare per-node keys only as a deliberate fallback for values shared across nodes;
      a suffixed entry always wins for its own node.
- [x] Check the suffix mapping by eye against the connector filenames: every node in
      `connectors/` needs its suffix spelled exactly the same way, and no two node names may
      differ only by `-` versus `_` (they fold to one suffix).
- [x] Confirm the ignore rule applies: `git check-ignore -v deploy/secrets.env` prints the
      `.gitignore` line that matches and exits `0`; `git status --porcelain -- deploy/secrets.env`
      then prints nothing, and exits `0`.
- [x] Do not `git add` it. It is already in `.gitignore`.

This step is not part of the commit. It is what makes the commit testable later.

Two outcomes are `BLOCKED (3)`, not silent fallbacks, and both name the key or the pair of
nodes in the message: a node with no suffixed entries in a file that is qualified for other
nodes ("unknown node"), and two node names folding to one suffix ("both fold to suffix").

### 2. `docs/DATABASE-OPTIONS.md`

The working project keeps this under `docs/`; preflight accepts `deploy/DATABASE-OPTIONS.md`
as well.

- [x] Copy from the working project.
- [x] Check: contains the create / user / grant / ingest / refresh / verify commands, and no
      password literals — commands read their credentials from `deploy/secrets.env`. The copy in
      this repository carries the placeholder `'strong_password'`, which the operator replaces;
      see "Gaps in the deposit as it stands". `deploy/dry-run.sh` replays this check: it passes
      only while every `IDENTIFIED BY` value is that named placeholder (`strong_password`, or
      `PASSWORD` as the runbook uses) and the page still carries the create/user/grant/ingest/
      refresh/verify commands; a different literal or a missing command fails the replay.

### 3. `sql/schema.sql`

- [x] Copy from the working project.
- [x] Check: defines the insert-only `ledger_entries` table and the trigger-maintained
      `cached_balance` (the two objects the README names), with `balance_after_insert` and
      `ledger_entries_no_delete` — the second refuses a DELETE of a row it matches — and no
      `balance_after_delete`.
      No `DROP TABLE`, no data values, and no definition for `accounts`/`settings` — their keys
      are unrecorded, so `sql/verify-keys.sql` reports them instead of a guessed schema.
- [x] Note whether this file is install-only or also carries the additive upgrade statements;
      `upgrade` runs schema-only, so the upgrade path must be additive.
- [x] Apply `sql/soft-delete.sql` immediately after it, in both `install` and `upgrade`. That file
      is **not** part of the deposit — it is written in this repository — and it adds only
      `deleted_at` plus one index to each of `accounts` and `settings`. Its statements are guarded
      (`ALTER TABLE IF EXISTS`, `ADD COLUMN IF NOT EXISTS`, `ADD KEY IF NOT EXISTS`), so a node
      that has neither table, or that already ran it, applies it cleanly and reports the repeat
      cases as warnings (`1060`, `1061`, `1146`) with `mysql` still exiting `0`.

### 4. `deploy/connect-distributed.properties`

- [x] Copy from the working project.
- [x] Check: bootstrap servers, worker listeners and advertised host/port match the Connect
      worker row in the table, and there is no inline secret (REST credentials come from
      `deploy/secrets.env` / the worker's own config).

### 5. `deploy/connectors/` — one triple, per node if there is more than one

This repository carries one triple per node for `windows`, `linux` and `x10`:

- [x] `deploy/connectors/source-mariadb-<node>.json` — Debezium source.
- [x] `deploy/connectors/sink-<node>-mutable.json` — JDBC sink, mutable tables.
- [x] `deploy/connectors/sink-<node>-ledger.json` — JDBC sink, insert-only
      ledger. It sets no `delete.enabled` and no `pk.mode`, and its unwrap drops delete events, so
      a delete never reaches a ledger row — and `sql/schema.sql`'s `ledger_entries_no_delete`
      trigger refuses a DELETE of a row it matches at the database as well.
- [x] Check: connector `name` fields are stable and identical to what a re-register on upgrade
      would use (upgrade re-registers under the same names).
- [x] Check: both sinks list `unwrap` first in `transforms`, with
      `transforms.unwrap.type=io.debezium.transforms.ExtractNewRecordState` and
      `delete.handling.mode=drop`. Without the unwrap a sink receives the change-event envelope,
      not a row. Then check that neither sink sets `delete.enabled`, that the mutable sink sets
      `drop.tombstones=true`, and that the source keeps `tombstones.on.delete=false`:
      `accounts`/`settings` removals travel as a `deleted_at` update from `sql/soft-delete.sql`,
      and a hard delete is dropped at the sink. The ledger sink also sets no `pk.mode`.
- [x] Check: each node's `origin_node` matches its file and connector name (`windows`, `linux`,
      `x10`). The source keeps the field in the event and filters other origins with the `Filter`
      SMT plus `OriginNodePredicate`; `database.server.id` and `topic.prefix` are unique per node.
- [x] Check: no real credential in any connector config. The committed files carry the named
      placeholders `PLACEHOLDER` (`database.password`) and `PASSWORD` (`connection.password`);
      the operator replaces them from `deploy/secrets.env` at registration, with the
      `CONNECT_SOURCE_DB_PASSWORD` / `CONNECT_SINK_DB_PASSWORD` keys. A literal there is a
      placeholder, never the value to use. See "Gaps in the deposit as it stands".

Count check before moving on: `ls deploy/connectors/*.json | wc -l` prints `9` today, three
per node. The number is the check, not the status — the pipeline's
exit code is `wc`'s, so it reads `0` even when the count is wrong.

### 6. `scripts/apply_consumer.py`

- [x] Copy from the working project.
- [x] Check: distinguishes mutable from insert-only tables (that is its whole job per README),
      reads connection details from the environment, no hardcoded credentials.

### 7. `scripts/recon_check.py`

It is written in this repository, against the contract below. Two copies are still involved:

- `scripts/recon_check.py` in this repository — what `deploy/deploy recon` (and therefore
  `verify`) runs.
- `/usr/local/bin/recon_check.py` on the machine — the wrapper's default `RECON_CHECK`, run
  hourly from cron, overridable with `RECON_CHECK`. Copy it there and `chmod +x` before enabling
  the cron entry; the wrapper requires the installed file to be executable.

`recon` reports `2 HARNESS ERROR`, and `verify` inherits it, when the check cannot start: no
`RECON_HOST`/`RECON_TOKEN`, no `mysql`/`mariadb` client on the machine. It reports `3 BLOCKED`
when a node cannot be read — a rejected credential, an unreachable endpoint, or a captured table
without `deleted_at` — and `4 NOT RUN` when there is one node only or the table is not there yet.
A reconciliation that never read anything is not a pass, and both `2` and `3` outrank `4` on the
ladder, so a deposit that never ran its checker cannot report the checklist's pass condition.

The inputs it reads — `RECON_HOST` as a comma-separated `host[:port]` list, `RECON_TOKEN`,
optional `RECON_NODE`, and the `RECON_USER`/`RECON_DATABASE`/`RECON_WINDOW_HOURS` defaults — are
stated at the top of the file.

What it must do — the contract, not an implementation:

- [x] Read-only: no writes, no DDL, no connector restarts. It compares and reports.
- [x] Compare what the stack guarantees (README, "Key Design Elements"; `sql/schema.sql`:
      insert-only `ledger_entries`, trigger-maintained `cached_balance`): each node's ledger
      entries against the others over the same window, reporting divergence with counts per node
      pair. The window, tables and join keys belong to the working project.
- [x] Compare `accounts` and `settings` as well, once `sql/soft-delete.sql` is applied: each
      node's **live key set** — the primary key of every row where `deleted_at IS NULL` — and a
      digest per key over the compared columns. A key live on one node and absent on the other is
      drift. Which columns are the key comes from `sql/verify-keys.sql` on the node, not from a
      list here: neither table's DDL is recorded in this repository.
- [x] Put the `deleted_at IS NULL` filter in **each node's own read**, in the query that snapshots
      that node — on every node, not only the one `RECON_NODE` names. A soft delete replicates as
      an ordinary `UPDATE` and the row still exists everywhere, so filtering one side reports it
      as missing for as long as it stays deleted, while filtering only in the comparison hides a
      delete that reached one node and not the other. Leave `deleted_at` out of the digest (it is
      `NULL` on both sides under the filter) and leave deleted keys out of the comparison; at most
      report them, and never as drift. `COUNT(*)` without the predicate is not a comparison — it
      counts deliberately hidden rows.
- [x] Report `3 BLOCKED` when a node's read fails with `1054 Unknown column 'deleted_at'` — that
      node never had `sql/soft-delete.sql` applied, so it cannot be read the way a live reader
      reads it. It is a missing prerequisite, not `1` drift and not `2`: a node that was not read
      must never reach `0`.
- [x] Take its inputs from the environment, with **no positional arguments** on either path.
      `/etc/recon/config` (override: `RECON_CONFIG`) supplies `RECON_HOST` and `RECON_TOKEN` and is
      sourced with `set -a`, so the child inherits them; `deploy/deploy recon NODE=<node>` sources
      the same file and exports them the same way, and additionally sets `RECON_NODE` to the node
      being verified, which the checker must treat as optional because cron has no node concept.
      Missing config, unreadable config, or either variable empty is `2` on both paths.
      `docs/runbook.md`, "Recon Checker", records the full contract.
- [x] Exit with the shared convention, one code only: `0` PASS — read and compared, no drift;
      `1` FAIL — drift found; `2` HARNESS ERROR — could not read or compare; `3` BLOCKED — a
      prerequisite is missing (config, credential, endpoint); `4` NOT RUN — nothing to read yet;
      `64` usage. The wrapper maps any other code to `2`.
- [x] Never report `0` for "could not read": fail closed, as the wrapper does.

### 8. `scripts/x10_push.php`

- [x] Copy from the working project.
- [x] Check: batched push using prepared statements, and no `id` column in the insert list
      (both are stated in the README layout), credentials from `X10_*`. The script reads the
      four `X10_*` names from the environment and exits `3` (BLOCKED) when one is missing or
      empty, so a blank entry in `deploy/secrets.env` fails before the connection opens.
- [ ] Check: records come from stdin as a JSON array (`origin_node`, `amount`, `timestamp`);
      malformed or invalid input exits `1` before the connection opens and writes nothing.

### 9. `scripts/recon-wrapper.sh`

- [x] Copy from the working project. `.github/workflows/byte-identity-check.yml` pins this
      file to `ops/recon-wrapper.sh` in `lovewebconnection-cli`, so it is copied
      byte-for-byte; an edit here also breaks that check.
- [x] `chmod +x` it; cron needs the execute bit. Check: `test -x scripts/recon-wrapper.sh`
      exits `0`.
- [x] Check: it fails closed without its config, and passes the checker's code through. Both
      are in the file: the `if [[ ! -f "$CONFIG" ]]` guard exits `2`, and the final `case`
      re-exits the child's `0|1|2|3|4|64` (anything else becomes `2`). Run the first half:

      ```sh
      RECON_CONFIG=/nonexistent RECON_LOG=/tmp/recon.log scripts/recon-wrapper.sh; echo $?
      ```

      Expect `2`.
- [ ] Check: it logs by redirection, or sets `pipefail` before any pipe. A plain `| tee` or
      `| cat` on the recon call returns the logger's `0`, never recon's code:

      ```sh
      grep -nE '\|[[:space:]]*(tee|cat)' scripts/recon-wrapper.sh
      ```

      Expect no match, or `set -o pipefail` (here `set -uo pipefail`) before it.
- [ ] cron discards the job's exit code, so preserving it matters for manual runs and for
      anything the operator wraps around the job — not for cron reacting to `1` or `3`.

### 10. `deploy/logrotate.d/recon-wrapper`

- [x] Copy from the working project; the same byte-identity check pins it.
- [x] Check: the config rotates the same path the wrapper writes. Read both and compare the
      strings:

      ```sh
      grep -nE '^[^#]*/.*\.log' deploy/logrotate.d/recon-wrapper
      sed -n 's/.*RECON_LOG:-\([^}]*\)}.*/\1/p' scripts/recon-wrapper.sh
      ```

      Both name the same file (`/var/log/recon.log`). Compare it here rather than waiting for
      rotation: a `missingok` line turns a typo into a rotation that silently never happens.
- [x] Check: the cron entry calls that wrapper and runs as the user the stanza can write for:

      ```sh
      grep -nE 'recon-wrapper\.sh' deploy/cron.d/recon-wrapper
      grep -nE 'create' deploy/logrotate.d/recon-wrapper
      ```

      The entry runs as `root` and the stanza uses `create 0640 root adm`. There is no `su`
      line, so logrotate runs as root and only the path has to agree.
- [ ] The cron entry is installed machine-side (`cp deploy/cron.d/recon-wrapper
      /etc/cron.d/`), not by this deposit's commit; whatever user it names is the user these
      two steps agree with.

### 11. `kafka-connect/OriginNodePredicate.java`

Present at the repository root in `kafka-connect/`, not under `deploy/`. Nothing compiles or
runs it — no connector, properties file or workflow refers to it — so this step is about what
the file must contain, not about it being absent.

- [x] Copy from the working project.
- [x] Check: fails closed on null/unknown `origin_node` (README), and its allowlist contains
      exactly the node names the deployment uses (the per-node files from step 5, or the node
      list in `docs/runbook.md`) — no more, no fewer.

### 12. `kafka-connect/pom.xml`

Present at the same path (`artifactId` `kafka-connect`); no workflow builds it.

- [x] Copy from the working project.
- [x] Check: builds the predicate above; pin versions as the working project has them.

### 13. `docs/runbook.md`

Present, and written here rather than copied: it names this repository's files and their exit
codes, and it holds the operator checklist the README points at — the host/port matrix, the
node list, and the install → verify → recon order. A re-deposit must not overwrite it with the
working project's copy without reading the difference first; machine-side values belong in
`deploy/secrets.env` and the operator's own config, not here.

- [x] Keep the matrix, node list and install → verify → recon order in whatever version lands.

### 14. Single commit (for the next deposit)

The deposit has already landed in several commits, so this step is what a re-deposit does.

- [x] `git add` the mirrored files and `docs/runbook.md`. Never `git add -A` on a tree that
      holds `deploy/secrets.env`.
- [x] Confirm the exclusion explicitly; it prints `ok`:
      `git diff --cached --name-only | grep -qx 'deploy/secrets.env' && echo STAGED-BAD || echo ok`
      `STAGED-BAD` means stop. The command exits `0` either way, so read the output.
- [x] Confirm nothing key-like slipped in; it prints `ok`:
      `git diff --cached --name-only | grep -Ei '\.(pem|key|p12|jks)$|secrets\.env$|id_rsa' || echo ok`
- [x] One commit describing the deposit. No follow-up "fix deposit" commits in this pass; if
      something is wrong, fix it upstream and amend.

### 15. Definition of done

From the repo root, with `deploy/secrets.env` in place. Deploy commands go through
`deploy/deploy`, which exits with the documented code; `make` does the same work but can only
exit `0` or `2`, so it is not what you judge the deposit by.

```sh
deploy/deploy gate                  # separate pre-flight; 4 NOT RUN when nothing on the machine can check
deploy/deploy install NODE=<node>   # real setup: database, Connect worker, connectors, then verify
deploy/deploy upgrade NODE=<node>   # real additive schema + connector re-register, then verify
deploy/deploy verify  NODE=<node>   # 2 without recon config; 4 with clean recon (apply-consumer is 4)
deploy/deploy recon   NODE=<node>   # 2 here (no RECON_HOST/RECON_TOKEN); 0 clean / 1 drift / 3 unreadable
```

The node goes in as `NODE=<node>`; a bare positional node is a usage error (`64`).

The install and upgrade steps are real:

- **`install`** runs preflight, then **MariaDB setup**: it creates `fiatgodx_scan` if missing,
  grants `MYSQL_USER` `SELECT, INSERT, UPDATE, LOCK TABLES` on that database plus `RELOAD,
  REPLICATION SLAVE, REPLICATION CLIENT` on `*.*`, and applies `sql/schema.sql` and
  `sql/soft-delete.sql` with `-D fiatgodx_scan`. `MYSQL_USER` must already exist and have
  permission to create the database and grant privileges. Next comes **Connect worker
  startup**: it probes the worker REST API; if the API already answers, startup is skipped;
  otherwise it installs an effective properties file with the listener host and port from
  `KAFKA_CONNECT_HOST`/`KAFKA_CONNECT_PORT`, starts the launcher from
  `KAFKA_CONNECT_LAUNCHER`, `KAFKA_HOME/bin/connect-distributed.sh` or `PATH` with `nohup`,
  writes the log to `KAFKA_CONNECT_LOG` (default `/var/log/kafka-connect.log`), and waits up to
  `KAFKA_CONNECT_WAIT_SECS` (default 30) for REST HTTP 200. Then **connector registration**
  renders the per-node source and two sink templates with `CONNECT_SOURCE_DB_*` and
  `CONNECT_SINK_DB_*`, reads each connector by name, creates missing ones with
  `POST /connectors`, and updates existing ones with `PUT /connectors/<name>/config` followed
  by a restart. A final `verify` checks the schema, Connect worker, connector `RUNNING` states,
  apply-consumer and recon.
- **`upgrade`** runs the same database setup in additive mode: `CREATE TABLE` becomes
  `CREATE TABLE IF NOT EXISTS` and `CREATE TRIGGER` becomes `CREATE OR REPLACE TRIGGER`, with
  no table drops. It skips Connect worker startup and re-registers the connectors under the
  same names, then runs `verify`.

What each code means here:

- `gate` is the pre-deploy gate `main` landed: selftests and the coins check, then the
  highest-severity child code. It is a **separate target** taking no node, because its checks
  are about the machine rather than the deposit or the node — `pytest`, a live coins endpoint.
  `install` and `upgrade` name it and do not run it. Run it before deploying.

  The explorer probe is not one of the gate's steps: this repository carries no explorer
  endpoint, payload shape or credential, so a probe here could only be a stub that always
  passes. Both implementations run selftests and coins, and neither reports `2` for a missing
  probe. Restoring the step means changing `scripts/gate.py`, the shell gate, the decision table
  in `deploy/test-gate-cases.sh` and the README together.

  Without `scripts/gate.py` in the checkout the gate falls back to the machine-side commands
  `${OPT_SCRIPTS:-/opt/scripts}/{selftest,coins-check}.sh`, same order, same aggregation, a
  missing one reported as `2 HARNESS ERROR` naming the path — not skipped as `4 NOT RUN`, which
  ranks below a failure and would let the gate pass without it.
  `OPT_SCRIPTS` exists so `deploy/dry-run.sh` can exercise that branch against a stand-in
  directory; a real machine leaves it unset.

  In the shell gate, `4 NOT RUN` has both readings: it skips the selftests
  step when `pytest` cannot be imported, and skips coins when the check finds **no timestamp
  provider at all** — its `unreadable-timestamp` with `source: null` and no `error` — because a
  machine with no provider has not produced a verdict about the node and must not read as a
  failure. `scripts/gate.py` has neither reading: it runs pytest through the interpreter, so a
  missing `pytest` is a failed step (`1`), and an unreadable coins timestamp stays `2` there.
  Both implementations fetch the live endpoint named by `COINS_URL` (default
  `https://fiatgod.x10.mx/api/web9999/coins.php`) and hand its HTTP status and body to
  `coins_check.py` with `--http-status` and `--response-body`, plus the age read from the body as
  `--server-age`; an endpoint that cannot be reached is `3 BLOCKED`. A missing check script is
  skipped in neither: `scripts/coins_check.py` absent is `2 HARNESS ERROR` naming the path, since
  a step that cannot exist yet is not a step that merely did not run. A check that **runs** keeps
  its own code: a malformed attestation still reports `2`, stale still `1`, an unconfigured
  refresh still `3`. The gate's `4` does not stop `install` or `upgrade`; the gate runs
  separately.
- `4 NOT RUN` in `verify`, and in the final verify phase of `install` and `upgrade`, comes from
  the remaining `apply-consumer` limit: `scripts/apply_consumer.py`'s `main()` is still a stub,
  so `verify` reports `apply-consumer: NOT RUN` (`4`). With recon configured and clean,
  `install` and `upgrade` end at `4`; without recon config, recon returns `2 HARNESS ERROR`,
  which outranks `4`, so they end at `2`.
- `verify` folds `recon`'s result into its own, and the ladder ranks `1` above `2` above `3`
  above `4`, so it returns `4` only while `recon` returns `0` or `4`. A recon result of `1`
  or `3` wins, and `verify` then reports that code instead — the same `1 FAIL` / `3 BLOCKED`
  reading below, not a pass. `install` and `upgrade` stop at the first provisioning step that
  returns a code other than `PASS`; their final verify phase runs all checks and returns the
  worst code.
- `3 BLOCKED` means preflight cannot see a file or resolve a key; the message names it, so the
  deposit is not finished. This is what a run looks like before step 1 is done, and after any
  step whose file is missing.
- `2 HARNESS ERROR` means the tooling failed, not the node: an unreadable makefile, a step that
  could not start because its input or client is missing, or recon with no usable config or
  client.
- `1 FAIL` means a provisioning step or check ran and failed. Read the step output; this is not
  a placeholder condition.
- `recon` reads the node, not the deposit: it skips preflight, so it never checks whether the
  files above are present. `2 HARNESS ERROR` means the check could not start: no
  `RECON_HOST`/`RECON_TOKEN` in its config, or no `python3`/`mysql`/`mariadb` on the machine.
  `3 BLOCKED` means it started and a node could not be read: a rejected credential, an unreachable
  endpoint, or a captured table without `deleted_at`. No report was read either way. `0` is a
  clean report, `1` is drift on the node, and `4` means one node or a table that is not there yet.
  That code is why `verify` reports recon's
  own result rather than `4`: with no `RECON_HOST`/`RECON_TOKEN` recon reports `2`, and both `2`
  and `3` outrank `4`, so a deposit whose read-only check never ran cannot show the pass
  condition.

Two remaining limits apply after the real install and upgrade steps:

- `scripts/apply_consumer.py` has the per-record apply and ordering logic, and
  `scripts/test_apply_consumer.py` covers it, but `main()` is still a stub. It has no Kafka
  consumer loop or retry service, so `verify` reports `4 NOT RUN` for `apply-consumer`.
- `scripts/recon_check.py` is written but is not installed or configured on any machine. Copy it
  to `/usr/local/bin`, make it executable, set `RECON_HOST`/`RECON_TOKEN` in
  `/etc/recon/config`, and install the cron and logrotate entries machine-side. Without config,
  `recon` returns `2 HARNESS ERROR` and `verify` inherits it; with one node or a captured table
  not present yet, `recon` returns `4 NOT RUN`.

Close with:

```sh
git log --oneline -3    # exits 0; the commits holding every path above
git status --short      # exits 0 and prints nothing (deploy/secrets.env is ignored)
```

`make -C deploy install NODE=<node>`, `make -C deploy upgrade`, `make -C deploy verify` and
`make -C deploy recon` remain available and run exactly the same work; the Makefile lives in
`deploy/`, so the `-C deploy` is what makes them work from the repo root. They exit `0` or `2`
and print the real code, so check `$?` only when the command was `deploy/deploy`.

## Gaps in the deposit as it stands

Nothing in this repository is expected to carry a real value. Hosts, ports, users, passwords and
each node's `origin_node` are supplied by the operator on the machine — from `deploy/secrets.env`,
or at connector registration — so the repository records where each value goes and never what it
is. The two password strings in the connector files are named placeholders (`PLACEHOLDER`,
`PASSWORD`), not credentials and not a leak; they are still wrong for a registration-ready
config, because a literal sitting in a config is one edit away from being used by mistake.

The rest are a checker that is not installed on any machine, the `apply-consumer` stub, a
placeholder 3-node worker configuration, and the placeholder passwords. They are
deliberately not patched here: this checklist's first rule is copy, do not rewrite, so each is a
change to make in the working project and then re-deposit — and each needs content only that
project has (node names, the explorer's endpoints, the recon queries), which inventing here would
be exactly what this document exists to prevent.

| Path | What is here | Who supplies it | Today |
| --- | --- | --- | --- |
| `scripts/explorer_check.py` | absent, and no longer a gate step: both gates run selftests and coins only | the working project, if it wants a probe on the machine | not part of the gate, so its absence cannot make the gate `2`; a stub here would be a verdict nothing produced |
| `scripts/recon_check.py` | present (step 7), but not installed on any machine | operator: copy to `/usr/local/bin` and `chmod +x`, then set `RECON_HOST`/`RECON_TOKEN` in `/etc/recon/config` | until the config exists, `recon` reports `2 HARNESS ERROR` (its vars are empty) and `verify` inherits `2` |
| `scripts/apply_consumer.py` | present (step 6), with apply logic and tests, but `main()` is a stub | working project or operator: implement the Kafka consumer loop and service setup | `verify` reports `apply-consumer: NOT RUN` (`4`) until then |
| `deploy/connectors/source-mariadb-<node>.json` | config key `"database.password": "PLACEHOLDER"` | operator, from `CONNECT_SOURCE_DB_PASSWORD` in `deploy/secrets.env`, at registration | a placeholder, so step 5 accepts it; a real value here would be the defect |
| `deploy/connectors/sink-<node>-mutable.json`, `deploy/connectors/sink-<node>-ledger.json` | config key `"connection.password": "PASSWORD"` | operator, from `CONNECT_SINK_DB_PASSWORD` | same |
| `docs/DATABASE-OPTIONS.md`, section "DB Create / User / Grant" | `CREATE USER … IDENTIFIED BY 'strong_password'` | operator, from the database user they create | `deploy/dry-run.sh` step 2 accepts only that named placeholder; any other `IDENTIFIED BY` literal fails the replay |
| `docs/DATABASE-OPTIONS.md`, section "Kafka Connect Commands" | the connector JSON embedded in the page carries `"PASSWORD"` | operator | same as the connector files |
| `docs/runbook.md`, "Node Provisioning" → "MariaDB per node" | `IDENTIFIED BY 'PASSWORD'` | operator | same, in the node-provisioning steps |

None of these is a defect in the deposit: preflight and the checklist report them as they are,
and `install` / `upgrade` do not run the machine's gate, so they are unaffected.

## Re-running these checks

`deploy/dry-run.sh` replays the steps that need no operator: it copies this checkout to a
temporary directory, writes `deploy/secrets.env` from the example, then runs the checks from
steps 1, 2, 5, 9 and 10 and the four commands from step 15 against the deposit as it stands here
— no invented connector names. Its stub `mysql` emulates a fresh server and its stub `curl`
checks that worker credentials go through a private config file. It exits `0`
when every check passes; `install` and `upgrade` run the real steps against those stubs, reach
`verify`, and return `2` because recon has no config (`verify` / `recon` also report `2`; a
clean recon would leave `4` from the `apply-consumer` stub). It exits `1` when a check does not
pass (leaving the scratch tree and its logs behind for reading), and `2` when the harness itself
could not run. `NODE=<name>` runs it for another node.

Run it after editing this document or `deploy/bootstrap-deploy.sh`: a claim that stops being
true fails here instead of on a node.

## Deliberately not in this deposit

| Path | Why |
| --- | --- |
| `deploy/bootstrap-deploy.sh` | authored here: real MariaDB setup, Connect worker startup, connector registration and verify; the operator's copy may differ |
| `deploy/Makefile` | same |
| `deploy/deploy` | authored here: same four target names, exits with the real code, which make itself cannot |
| `deploy/DEPOSIT.md` | this checklist |
| `deploy/secrets.env` | untracked by design; holds the only real values |
| `deploy/secrets.env.example` | already here; touched only if a new key is needed |
| `deploy/dry-run.sh` | authored here: replays this checklist in a throwaway copy |
| `deploy/test-gate-cases.sh` | authored here: pins the gate's decision table, run by `deploy/dry-run.sh` |
| `deploy/test_live_sse.py` | taken from fiatlord: the live.php SSE harness its `dashboard.yml` runs as `database.deploy.test_live_sse`. Carried here so a mirror run cannot delete it; it is not part of a node deposit |
| `deploy/test_live_origin.py` | taken from fiatlord: the live.php origin cases its `dashboard.yml` runs as `database.deploy.test_live_origin`. Carried here so a mirror run cannot delete it; it is not part of a node deposit |
| `scripts/gate.py`, `scripts/coins_check.py` | authored here; `gate.py` is also pinned byte-for-byte to `ops/gate.py` in `lovewebconnection-cli` by `.github/workflows/byte-identity-check.yml` |
| `scripts/sql_reader_check.py`, `scripts/test_*.py` | authored here: the reader guard and the Python tests it and `coins_check.py` / `apply_consumer.py` are covered by |
| `sql/verify-keys.sql`, `docs/soft-delete-recon.md` | authored here: the read-only key probe and the soft-delete design note |
| `.github/workflows/` | CI for this repository (schema, readers, connector configs, byte identity, the dry run, the mirror); it is not part of a node deposit, and the mirror excludes it |

## If the operator's bootstrap/Makefile differ from this repo's

Stop and read the difference before copying. This repo's `bootstrap-deploy.sh`, `deploy` and
`Makefile` run the real install and upgrade steps: MariaDB database and grant setup, schema
application, Connect worker startup when needed, connector registration, and verify; the
remaining limits are the `apply-consumer` stub and recon setup. If the working project's
versions differ, read the diff first and do not blind overwrite, because this repo's exit-code
handling, preflight and dry-run checks are tied to these files.
