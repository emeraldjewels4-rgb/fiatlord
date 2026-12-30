# Database Mart single-server setup

Use the Debian VM hostname or IP and SSH port assigned in your Database Mart
account. From your computer connect with
`ssh -p PORT -i ~/.ssh/your_private_key USER@SERVER`. Verify the host key
fingerprint with your provider. Install Docker Engine with Compose v2 on the VM.

From the repository root on the server, create or edit
`database/deploy/secrets.env` with mode 600. Set PGUSER (for example
loveriver_app), PGPASSWORD (application password), and POSTGRES_PASSWORD
(a separate bootstrap administrator password). The names are case-sensitive.
The workspace has generated these values in its private ignored file.
If transferring database settings, copy **only those three entries** into a
private file over SSH/SFTP. Keep the SSH private key on your computer. Use
quoted, shell-compatible values if sourcing the file. PostgreSQL initializes
the roles on the first start with an empty postgres-data volume. Add
`LIFI_INTEGRATOR` later when the verified LI.FI integrator id is ready; see
[LI.FI integrator](#lifi-integrator).

From database/deploy/single-server run:

```sh
./start.sh
```

The script starts PostgreSQL 17, Kafka, Bitcoin Core and Loveriver, creates
the topic, and tests the PHP importer's database login and both nodes.
PostgreSQL listens on the host at 127.0.0.1:5432, database fiatgodx_scan.
Containers connect to db:5432. The old MariaDB volume stays separate.
Allow disk space for Bitcoin mainnet sync and leave each service's port free.

## LI.FI integrator

`./stack` passes `database/deploy/secrets.env` to Compose with `--env-file`.
Both `loveriver` and `loveriver-follower` read `LIFI_INTEGRATOR` from that
file. Leave `LIFI_INTEGRATOR` blank until the verified LI.FI integrator id is
ready. Fee-bearing LI.FI quotes fail closed while it is blank, before the
provider call.

To apply the value later, add it to `database/deploy/secrets.env` and recreate
both Loveriver containers:

```sh
LIFI_INTEGRATOR=<verified-integrator-id>
./stack up -d --force-recreate loveriver loveriver-follower
```

The integrator id is public, not a secret. Keep the file mode 600 because it
also holds the database passwords. `LIFI_API_KEY` is optional and only raises
LI.FI's rate limit; leave it blank unless you have a key.

To run the Bitcoin tip capture from this directory:

```sh
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt
set -a
. ../secrets.env
set +a
.venv/bin/python snapshot.py
```

## Snapshot timers

The server runs two systemd timers every 5 minutes:

- `loveriver-snapshot.timer` runs `run-snapshot.sh` (`snapshot.py`, Bitcoin tip).
- `loveriver-node-snapshot.timer` runs `run-loveriver-snapshot.sh`
  (`loveriver_snapshot.py`, Loveriver node tip).

The unit files are in `systemd/`. `loveriver-node-snapshot.service` sets
`STARTUP_WAIT_SECONDS=300` and waits up to five minutes for the Loveriver
`/health` endpoint before it reads the tip. This covers the roughly three-minute
chain replay window after a restart, so a timer run during startup does not
record a failed service. To reinstall the scripts and units from the
repository checkout on the server:

```sh
cd database/deploy/single-server
sudo ./install-systemd-units.sh
```

The installer copies the scripts to `/home/administrator/fiatlord/database/deploy/single-server`,
installs the four unit files to `/etc/systemd/system`, reloads systemd, enables
both timers, and starts both services once.

For ledger JSON batches use `./stack run --rm -T importer < records.json`.
This inserts new ledger entries on each run. To migrate historical data,
first inventory the source tables and obtain a consistent backup, including
keys, triggers, row counts and per-origin balances. A MariaDB SQL dump needs
conversion for PostgreSQL. Preserve original ledger IDs, reset the identity
sequence after import, and reconcile counts and balances before cutover.
Cached balances are calculated on ledger insert. The startup script
initializes a fresh ledger and does not import historical data.

## Sync single-server files to the server

`sync-single-server.sh` uploads only tracked files under this directory whose
SHA-256 checksum differs on the server, then verifies every tracked file. It
uses one shared SSH connection for all checks and uploads, so it does not open
many SSH sessions at once.

```sh
./sync-single-server.sh
```

Defaults: host `administrator@93.127.143.110`, port 22, key
`~/.ssh/loveriver_server`, remote directory
`/home/administrator/fiatlord/database/deploy/single-server`. Override these
with `SSH_HOST`, `SSH_PORT`, `SSH_KEY`, and `REMOTE_DIR`. The script does not
touch `secrets.env`.

## Migrate the old MariaDB ledger

`migrate_ledger.py` reads a MariaDB/phpMyAdmin SQL dump and loads
`ledger_entries` and `cached_balance` into PostgreSQL. It preserves the
original `ledger_entries.id` values, resets the identity sequence, and
checks row counts and per-origin balances before commit. A failed check
rolls back all writes.

Validate a dump without changing the database:

```sh
.venv/bin/python migrate_ledger.py --dump /path/to/old_x10.sql
```

Apply it to an empty PostgreSQL ledger:

```sh
set -a
. ../secrets.env
set +a
.venv/bin/python migrate_ledger.py --dump /path/to/old_x10.sql --apply
```

The script refuses a dump that lacks either ledger table and refuses a
non-empty target. Back up and clear any test rows first.

Run the self-test with a throwaway local PostgreSQL server:

```sh
.venv/bin/pip install pgserver
.venv/bin/python -m unittest test_migrate_ledger -v
```

### Run the self-test on another PostgreSQL server

By default, the test starts a local PostgreSQL server with `pgserver`. To use
a temporary database on another PostgreSQL server instead, create an empty
database, set `TEST_PG_DSN` to its connection string, and run the test:

```sh
psql -U postgres -c 'CREATE DATABASE fiatgodx_migrate_test;'

TEST_PG_DSN='host=127.0.0.1 port=5432 dbname=fiatgodx_migrate_test user=postgres password=YOUR_PASSWORD' \
  .venv/bin/python -m unittest test_migrate_ledger -v

psql -U postgres -c 'DROP DATABASE fiatgodx_migrate_test;'
```

Use a connection string that reaches the server. For a server that listens
only on localhost, open an SSH tunnel first and point `host` and `port` at the
tunnel.

The test resets the database before each case: it drops and recreates the
`public` schema. Use only a temporary database. The database name in
`TEST_PG_DSN` must end in `_test`. If it does not, the test raises an error
before any test runs. This protects the live `fiatgodx_scan` database and
other real databases from a wrong connection string.

## Deploy, drift checks, and disk limits

The repository is the source for live files. Do not hand edit `compose.yaml`
or the scripts on the VPS. Use `./deploy-single-server.sh` from a clean commit:
it takes a remote lock, refuses to overwrite a differing live file unless you
pass `--force` (which backs up the live files first), uploads the tracked files,
pins the commit in `.deploy-commit`, and checks the required env names.

```sh
./check-live-drift.sh            # compare live files with this commit
./check-live-drift.sh --diff     # show the differences
./deploy-single-server.sh        # deploy from a clean commit
./deploy-single-server.sh --force  # back up differing live files, then deploy
```

`env.example` lists the Compose variable names. `sh check-env.sh [file]` checks
that `PGUSER`, `PGPASSWORD`, and `POSTGRES_PASSWORD` are non-empty without
printing values.

VPS system configs are tracked under `vps-config/`. On the VPS as root:

```sh
sudo sh apply-vps-limits.sh   # back up and install MariaDB, journald, logrotate configs
sudo sh check-vps-limits.sh   # verify configs, MariaDB vars, journald, logrotate, Docker logging
sudo sh check-disk.sh         # check root disk, binlog, Docker log, journal, btmp sizes
sudo sh install-systemd-units.sh  # install units and enable the check timers
```

The timers `loveriver-limits-check.timer` (hourly) and
`loveriver-disk-check.timer` (every 15 minutes) run those checks as root.
`check-disk.sh` reads optional thresholds and `DISK_ALERT_WEBHOOK_URL` from
`/etc/default/loveriver-disk-check`. Both checks log to the journal and the
service fails on a failed check or threshold. Backups, rollback, and emergency
steps are in [ROLLBACK.md](ROLLBACK.md).
