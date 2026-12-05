# Deployment targets: Linux, Windows, x10hosting

This is the operator checklist for the three selected targets. It records commands and
checks, not credentials. Nothing here uploads anything by itself.

Status: **live deployment is not run**. Static checks are runnable now; every live step
is **BLOCKED** until the target hostnames, remote paths, accounts and authorization are
supplied on the machine. Do not put a password or token in this file.

## Run the checks

Run from the repository root on the machine doing the deploy. Python 3 is the only
required tool; `bash`, `git` and `node` are used when present and reported as
`NOT RUN` when they are not.

```bash
python3 database/deploy/check_targets.py all
python3 database/deploy/check_targets.py linux
python3 database/deploy/check_targets.py windows
python3 database/deploy/check_targets.py x10
python3 database/deploy/check_targets.py web
```

The checker prints one line per assertion. Its exit codes are the shared vocabulary:

- `0` PASS
- `1` FAIL
- `2` HARNESS ERROR
- `3` BLOCKED
- `4` NOT RUN

A `NOT RUN` is not a pass. `all` currently ends in `BLOCKED` because the live half has
no host to talk to; that is the intended state until the operator supplies one.

The checker never reads `database/deploy/secrets.env` or `.env`, never opens a database
or Connect listener, and never calls cPanel. Its only executed commands are local
read-only checks: `bash -n`, Makefile target inspection, one
`bootstrap-deploy.sh install <node>` that must stop at preflight, and one
`x10_deploy.py status` that must stop before making a request. It removes `X10_*`,
`MYSQL_*`, `KAFKA_*`, `CONNECT_*` and `RECON_*` from the environment for those
subprocesses.

## Shared preflight

`check_targets.py all` performs these before any target-specific checks:

- required deployment, page and SQL files exist;
- no `secrets.env`, `.env` or `chain/.env` is tracked by Git;
- deployment shell, SQL, PHP, JSON and Markdown files use LF, not CRLF;
- every Python file parses;
- every connector and worker JSON file parses and connector names are unique;
- `ledger_entries`, `cached_balance`, the insert trigger, the no-delete trigger and
  the `accounts`/`settings` soft-delete columns and indexes are present, and there is
  no executable `DROP TABLE`;
- the pages consume the SSE endpoint and `loveriver scan` source parses.

## 1. Linux VPS

Offline check:

```bash
python3 database/deploy/check_targets.py linux
```

It additionally checks the Linux host, `bash -n` on the deployment shell scripts,
executable bits on the operator entry points, the five `make` targets, and that a
run without `database/deploy/secrets.env` stops at preflight instead of reaching a
database.

Live checks remain **BLOCKED** until a host is supplied:

```bash
# BLOCKED: requires host, paths, account and authorization. Do not run yet.
cd database/deploy
cp secrets.env.example secrets.env   # fill on the host; never commit
make verify NODE=linux
sudo ./bootstrap-deploy.sh install linux   # fresh node
# existing node:
sudo make upgrade NODE=linux
```

Checks after that live run:

- `make verify` returns `0` and the reconciliation step is not skipped.
- MariaDB has `ledger_entries`, `cached_balance`, `accounts`, `settings`, and the
  soft-delete columns/index.
- The Kafka Connect worker answers on its configured listener and the three connectors
  are registered under their stable names.
- Re-running `make upgrade` applies only additive statements and does not drop a table.
- `systemctl status` for the Connect worker is active, with the service name recorded in
  `docs/runbook.md`.

## 2. Windows host

The repository ships a Linux/Bash bundle, so the supported path is WSL or Git Bash on the
Windows host. Use the same `database/deploy` commands as Linux; do not create a second
schema path.

Offline check:

```bash
# In WSL/Git Bash, from the repository root
python3 database/deploy/check_targets.py windows
```

It reports the shell host, checks LF endings and `bash -n` for the scripts, and marks
native PowerShell as `NOT RUN` because that path is not implemented. A native Windows
host with no WSL/Git Bash is `BLOCKED` with that reason.

Live checks remain **BLOCKED**:

```bash
# BLOCKED: requires host, paths, account and authorization. Do not run yet.
cd database/deploy
cp secrets.env.example secrets.env
./deploy gate
bash bootstrap-deploy.sh install windows
```

Before running, confirm:

- The checkout uses LF line endings for `*.sh`, `Makefile` and `deploy` (no CRLF).
- Paths in `secrets.env` use the form the MariaDB client on that host accepts.
- The Kafka Connect service is installed as a Windows service or under WSL; record which
  in `docs/runbook.md`.
- The Windows firewall allows the configured Connect listener and database port only from
  the intended peers.

Native PowerShell/MariaDB deployment is not implemented. Treat it as a separate task; do
not claim this checklist covers it.

## 3. x10hosting

Offline check:

```bash
python3 database/deploy/check_targets.py x10
```

It checks the managed pages (`/` from `web9999/index.html`, `/mining/` from
`mining/index.html`), `live.php`, the shared `live.js`, the `PAGES`/`ASSETS`/`local_files`
wiring and the deployment guard. It also confirms that `python3 x10_deploy.py status` refuses without
`X10_REMOTE_DIR`/`X10_SITE_DB` instead of guessing. If `build/web/api/web9999` is
absent, the API-tree check is `NOT RUN`, not a pass: a push would skip that tree and the
API health endpoint could not be verified from this checkout.

`x10_deploy.py` reads `X10_CPANEL_HOST`, `X10_CPANEL_PORT`, `X10_CPANEL_USER`,
`X10_CPANEL_TOKEN`, `X10_REMOTE_DIR`, `X10_SITE_DB`, `X10_API_SOURCE` and
`X10_API_REMOTE` from `.env` on the machine. Do not paste their values into chat.

Live uploads remain **BLOCKED** until those values and explicit authorization are
supplied:

```bash
# BLOCKED: no upload, pull or live verify until hosts/paths/account are supplied.
python x10_deploy.py status
python x10_deploy.py push
python x10_deploy.py verify
```

After an authorized push, `verify` must fetch both pages and the API health endpoint
successfully. A `status` row that says `differs` is a failed deploy for that file, not a
warning.

## 4. Web and scan checks on every target

`python3 database/deploy/check_targets.py web` covers the offline half:

- both pages load `/live.js` and reference `/live.php`;
- `live.js` owns the `EventSource` connection and reconnect logic;
- `live.php` declares `text/event-stream`, emits `snapshot`/`ping` events, and
declares the worker/stream/time bounds;
- `chain/src/loveriver-scan.ts` exists and `cli.ts` advertises `loveriver scan`; with
  Node installed, both files pass `node --check`.

The live HTTP checks are **BLOCKED** until a deployed origin is supplied:

- `GET /` (web9999) returns HTML and the chains table is not stuck on `reading…`.
- `GET /mining/` returns HTML; open it once with the browser console available and confirm
  no script errors.
- `GET /api/web9999/` and `GET /api/markets` return JSON, not the host's HTML 404 page.
- `node src/cli.ts loveriver scan` returns `"scan": "loveriver-entangle"` and keeps a
  failed Ordiscan subject inside `ordinals` instead of failing the whole scan.
- No secret is written into a page, a log, a database row or this repository.
