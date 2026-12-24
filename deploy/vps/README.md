# Loveriver Entangle on a VPS

This directory is the self-hosted target for the same dashboard and Worker that
run on Freebuff Sites. The Node process runs `worker.js` **unchanged** — the
file is copied from `build/site-loveriver-entangle.worker.js` when the bundle is built — so
the prices route, its carry-over behaviour, the `?diag=stored` / `?diag=cold`
probes, `/api/version`, the `/api/networks` proxy and the `501` answers for
signing routes are the same code, not a reimplementation.

Two Worker bindings are supplied by this directory:

| Worker binding | On Sites | Here |
| --- | --- | --- |
| `env.ASSETS` | Sites asset store + SPA fallback | `assets.mjs`, reading `public/` with ETag/304 |
| `env.DB` | Cloudflare D1 | `sqlite-store.mjs`, SQLite at `DATA_DIR/prices.sqlite` |

No npm dependencies are needed. `node:sqlite` is built into Node 22.13+ (it is
behind `--experimental-sqlite` before that version).

The `live.php` server-sent events (SSE) endpoint and pages that depend on its
live stream are an **x10-host-only feature**. The Node VPS host does not execute
PHP: it serves `live.php` as a static file with `application/octet-stream`, not
as an SSE endpoint. Use the x10 host for those live streams; the VPS bundle is
not a PHP/SSE failover.

## Requirements

- Linux with systemd (Ubuntu 22.04/24.04 tested shape).
- **Node 22.13 or newer** at `/usr/bin/node` (NodeSource's `node_22.x` or `node_24.x`).
- **`sqlite3` on `PATH`** whenever `/var/lib/loveriver-entangle/prices.sqlite` exists. An
  upgrade or rollback takes a `VACUUM INTO` backup first, so the installer
  stops when the CLI is missing and the database file is there. The daily
  backup timer needs the same CLI: when it is missing, that run fails and the
  alert unit records it. A first install has no database yet and does not need
  it.
- Optional: nginx (or Caddy) for TLS. The Node process binds loopback only.
- Outbound HTTPS for `www.coinspot.com.au` and `fiatgod.x10.mx`.

## Layout after install

```
/opt/loveriver-entangle/
  current -> releases/<build-id>/   active release (symlink)
  previous -> releases/<build-id>/  release current came from (symlink)
  releases/
    <build-id>/
      server.mjs          Node entrypoint: HTTP -> worker.fetch()
      worker.js           copy of build/site-loveriver-entangle.worker.js
      assets.mjs          env.ASSETS shim
      sqlite-store.mjs    env.DB shim
      public/             copy of build/web (shell, bundles, web9999)
      BUILD.json          build stamp for this release
  report-failure.sh   records a failed deploy (run by the alert unit)
  live-check.sh       checks this host every 30 minutes (timer)
  backup.sh           backs up the database daily and before a switch
/etc/loveriver-entangle.env     HOST, PORT, PUBLIC_DIR, DATA_DIR
/var/lib/loveriver-entangle/    prices.sqlite (+ WAL); the only writable path
                      FAILED and failures.log after a failed deploy
/etc/systemd/system/loveriver-entangle.service
/etc/systemd/system/loveriver-entangle-alert.service   OnFailure= hook
/etc/systemd/system/loveriver-entangle-live-check.{service,timer}
/etc/systemd/system/loveriver-entangle-backup.{service,timer}
```

## Install

Build the bundle on the machine that has the checkout (the runbook's `$PY` is the
interpreter there; fall back to `python3.12` if it is unset). The build and the
checks require Python 3.12, the version CI pins: each script prints its
interpreter version and refuses to run on any other.

```bash
${PY:-python3.12} build/make_vps_bundle.py
# build/loveriver-entangle-vps.tar.gz
```

Pushes to `main` also publish that tarball as the `loveriver-entangle-vps-bundle` workflow
artifact, next to its `loveriver-entangle-vps.tar.gz.sha256` and `loveriver-entangle-vps.BUILD.json`
(90-day retention). During an outage, download the artifact and check it with
`sha256sum -c loveriver-entangle-vps.tar.gz.sha256` instead of rebuilding from a checkout.

On the VPS, run these from the directory holding the tarball and its `.sha256`
(`sha256sum -c` reads the filename recorded inside the `.sha256`):

```bash
sha256sum -c loveriver-entangle-vps.tar.gz.sha256 \
  && sudo mkdir -p /tmp/loveriver-entangle \
  && sudo tar -xzf loveriver-entangle-vps.tar.gz -C /tmp/loveriver-entangle \
  && sudo /tmp/loveriver-entangle/install.sh
```

The `&&` chain is the gate: if the checksum does not match, nothing is extracted,
and `install.sh` (which stops the running service) never starts. `install.sh`
cannot make this check itself, because it only sees the already-extracted tree.

`install.sh` creates the `loveriver-entangle` system user, installs the code, keeps
`/var/lib/loveriver-entangle`, writes `/etc/loveriver-entangle.env` only if it is missing, installs
the unit, and starts the service. Re-running it is the upgrade path. Re-running
it with the bundle that is already current prints `already installed`, copies
nothing, and exits 0, so the live release tree is never deleted and re-copied.

### Moving a host from the old names

An install made under the earlier names (`/opt/fiatlord`, `/var/lib/fiatlord`,
`/etc/fiatlord.env`, `fiatlord.service`) needs one migration before the new
installer runs. From the extracted bundle:

```bash
sudo ./migrate.sh
sudo ./install.sh
```

`migrate.sh` stops the old unit, renames the service user, moves the data
directory with its WAL files and the failure trace, moves `/opt/fiatlord` (so
`backups/` survives), writes `/etc/loveriver-entangle.env` with the new
`DATA_DIR` and `PUBLIC_DIR`, removes the old unit files, and deletes the old
`current` and `previous` links, which point at paths that no longer exist.
`install.sh` then writes one fresh release and starts `loveriver-entangle`.

It refuses to run when a new-name install is already present, so it cannot merge
two hosts. It is safe to re-run: when the old names are gone it changes nothing.

CI proves it: `python build/check_vps_migrate.py` builds an old-name tree
(database with its WAL, backups, failure trace, env file and both units), runs
`migrate.sh` with a prefixed `ROOT`, and requires every byte under the new
names, the rewritten env file, the removed old units, a no-op second run, and
the refusal when the new names already exist.

The service and user steps run on the host only, so the check drives them with
stub commands. `MIGRATE_SERVICE_CMDS` names a directory that `migrate.sh` puts
first on `PATH`; the steps then run against the stubs, which log every call, and
the check requires `systemctl stop fiatlord.service`, `systemctl disable
fiatlord.service`, `groupmod --new-name loveriver-entangle fiatlord`, `usermod
--login loveriver-entangle --home-dir <root>/opt/loveriver-entangle`, `chgrp
loveriver-entangle <root>/etc/loveriver-entangle.env` and `systemctl
daemon-reload` in that order. A stub directory short of a command stops the run
with exit 2 before anything moves.

What the check cannot reach, and therefore what a first real migration still
has to show:

- that systemd accepts `loveriver-entangle.service` and `loveriver-entangle-alert.service`
  (`systemd-analyze verify` on CI covers the unit files, not a running host);
- that the host answers `systemctl enable --now loveriver-entangle` after
  `install.sh`, which is where the service first starts;
- that the real `usermod` and `groupmod` keep the uid, the file ownership and
  the home directory, and that the node can still read `/var/lib/loveriver-entangle`;
- the root check itself (`migrate.sh must run as root`), since the stubs run
  unprivileged;
- `install.sh` after the migration, which is a separate check
  (`build/check_vps_install.py`).

To go back, stop the node, move the two directories and the env file back to the
old names, and run the previous bundle's `install.sh`.

To test the installer without touching a host, set `ROOT` to a writable directory;
no user is created and `systemctl` is skipped:

```bash
ROOT=/tmp/loveriver-entangle-test NODE_BIN=/usr/local/bin/node ./install.sh
```

CI runs exactly that against the shipped artefact:
`python build/check_vps_install.py` rebuilds `build/loveriver-entangle-vps.tar.gz`,
extracts it, installs the extracted `install.sh` with a prefixed `ROOT`, seeds a
snapshot row and an env-file marker, then installs a second (mutated) bundle over
the first. It passes only when the row and `/etc/loveriver-entangle.env` survive and
`worker.js`, `public/` and `BUILD.json` are replaced. The same check then runs
the installer with `FORCE_HEALTH=1` (a test-only override that runs the
post-restart check for a prefixed install) against a host booted on the port
from the env file, and requires a refusal when `/api/version` reports another
worker.

### Why `install.sh` takes no expected build flag

We considered an `install.sh --expect-build <worker-id>` flag that would stop
before the service restarts if the bundle's `BUILD.json` did not match an
identity the operator supplies. We did not add it:

- The checksum gate above already proves the tarball is the one the build
  published. A wrong or corrupted bundle fails there, before anything is
  extracted or the service stops.
- The flag only checks a value the operator types, from `BUILD.json` or the
  artifact. It cannot tell a wrong bundle from a right one unless the operator
  copies the right identity, so it adds a step during an outage without adding
  a guarantee.
- `install.sh` only sees the extracted tree, so it cannot check the tarball it
  came from.

The cost is that a correct checksum over the wrong release still installs. To
check which release is running after an install, compare `BUILD.json` with the
artifact's `loveriver-entangle-vps.BUILD.json` by hand.

`install.sh` does refuse a bundle whose `BUILD.json` does not match the shell it
ships: it compares `indexSha256` with the sha256 of `public/index.html` before
copying anything. CI goes further and compares the extracted `BUILD.json` with
the `.BUILD.json` sidecar published next to the tarball. Neither needs an
operator-supplied build id, so the no-flag decision above stands.

## TLS and the public hostname

The Node host speaks plain HTTP on `127.0.0.1:8787`. Terminate TLS in front of
it:

```bash
sudo cp /tmp/loveriver-entangle/nginx.conf /etc/nginx/sites-available/loveriver-entangle
sudoedit /etc/nginx/sites-available/loveriver-entangle        # server_name
sudo ln -s /etc/nginx/sites-available/loveriver-entangle /etc/nginx/sites-enabled/
sudo nginx -t && sudo systemctl reload nginx
sudo certbot --nginx -d your.hostname
```

Do not enable nginx caching for this site: the Worker sets `immutable` on
`/assets/` and `no-cache` on the shell, and a proxy cache in front would pin the
old shell.

Caddy equivalent, if preferred:

```
your.hostname {
    reverse_proxy 127.0.0.1:8787
}
```

## Verify

```bash
curl -s http://127.0.0.1:8787/api/version
# {"ok":true,"worker":"19ca0fd6378c","assets":"<12 hex>","db":"bound"}

curl -s http://127.0.0.1:8787/api/coinspot/prices | head -c 200
curl -s 'http://127.0.0.1:8787/api/coinspot/prices?diag=cold' | head -c 200
curl -s 'http://127.0.0.1:8787/api/networks?endpoint=https%3A%2F%2Ffiatgod.x10.mx%2Fapi%2Fmarkets' | head -c 120
curl -s http://127.0.0.1:8787/api/coinspot/sell    # JSON 501, unchanged
```

The repository's own live check works against it and asserts the same contract
as production:

```bash
${PY:-python3.12} build/check_live.py --url http://127.0.0.1:8787
```

`db` is reported as `"bound"` because `env.DB` exists; with SQLite there is no
separate binding to forget.

CI does this without a host: `python build/check_vps_host.py` rebuilds the
bundle, boots `server.mjs` on loopback with a temporary `DATA_DIR`, and asserts
`/api/version`, the shell's `no-cache`, an asset's `immutable` lifetime with its
304 revalidation, and the 501 signing answers. `build/check_vps_failfast.py`
boots the same host against a corrupt `prices.sqlite` and a read-only
`DATA_DIR`, and requires each to exit with status 1 and the fatal line naming
the store. Run both before changing the Worker or the shims.

## Data

`/var/lib/loveriver-entangle/prices.sqlite` holds one row: the last good price snapshot
and its timestamp. The Worker ignores a row older than five minutes and writes
at most once a minute, exactly as it does against D1.

Back up by stopping the service and copying the directory (WAL included):

```bash
sudo systemctl stop loveriver-entangle
sudo tar -czf loveriver-entangle-data.tar.gz -C /var/lib loveriver-entangle
sudo systemctl start loveriver-entangle
```

Automatic backups (daily and before a switch)
---------------------------------------------

`loveriver-entangle-backup.timer` runs `/opt/loveriver-entangle/backup.sh` once
a day at midnight. `Persistent=true` makes a run missed while the box was off
start again at the next boot. `install.sh` runs the same script before it
repoints `current` during an upgrade or a rollback. Before this timer a backup
only came with a deploy, so the live check's 48-hour backup age limit really
measured the days since the last deploy. `journalctl -u loveriver-entangle-backup`
keeps the output, and `systemctl list-timers loveriver-entangle-backup.timer
--no-pager` shows the next run.

The backup lands in `/opt/loveriver-entangle/backups/loveriver-entangle-YYYYMMDDTHHMMSS.db`, and the last 5 are
kept; older ones are removed. A fresh install skips it because there is no
database yet, and a timer run with no database yet prints a line and exits 0.
Two backups inside the same second get `-1`, `-2` and so on after the
timestamp, because `VACUUM INTO` will not write over a file that is already
there. A backup and a deploy that start together wait on
`/opt/loveriver-entangle/backup.lock`, so their copies and pruning do not
overlap.

The file is written to `<name>.db.part` and renamed into place when it is whole.
`VACUUM INTO` of a large database runs for seconds, and the live check restores the
newest backup, so a reader can never see half a file under the backup name. A
failed backup removes its `.part` file; when `install.sh` ran it, the install
stops before `current` moves, and when the timer ran it, the service fails and
starts the alert unit.

Before the rename, `backup.sh` proves the file: it runs `PRAGMA quick_check` on
the `.part` file and reads the price row back. If either fails, it prints why,
deletes the `.part` file, and stops: an install does not move `current`, and the
timer's run fails - a backup that is complete but unreadable never takes the
backup name.

The host needs `sqlite3` on `PATH` whenever `prices.sqlite` exists. If it is
missing while there is data, `install.sh` exits non-zero before it switches
`current`, so the release that is already live keeps running and is not
upgraded without a backup. The daily timer run also fails and the alert unit
records it. Install it with `sudo apt-get install -y sqlite3` and run
`install.sh` again, or `sudo /opt/loveriver-entangle/backup.sh` to take a backup
now. A first install has no database yet and skips the backup, so it does not
need `sqlite3`. For a one-off full copy (WAL included), stop the service and
tar the directory as above.

### Copy the backup off the host

A backup on the same disk does not survive a lost host. Set `BACKUP_COPY_DIR` in
`/etc/loveriver-entangle.env` to a directory on a mounted share or another disk, and each
backup is copied there right after it is taken:

```
BACKUP_COPY_DIR=/mnt/offbox/loveriver-entangle
```

```bash
sudo mkdir -p /mnt/offbox/loveriver-entangle     # the mount must exist first
sudo sed -i '/^BACKUP_COPY_DIR=/d' /etc/loveriver-entangle.env
printf 'BACKUP_COPY_DIR=/mnt/offbox/loveriver-entangle\n' | sudo tee -a /etc/loveriver-entangle.env
ls -l /mnt/offbox/loveriver-entangle
```

The copy has the same name as the local file (`loveriver-entangle-YYYYMMDDTHHMMSS.db`).
When the directory is missing or the copy fails, `install.sh` exits non-zero
before it switches `current`, so the live release keeps serving, and the daily
backup run fails with `BACKUP_COPY_DIR` named. The next run tries again. Clear
the key, or unmount, only when you accept local-only backups again.

Every live check reads the newest file in that mirror too: its age, that it
restores, and the age of the prices inside it. A share that stopped taking copies
is then a failure, not a healthy silence; a mirror that is not mounted is a failure
of its own. The check takes the directory from `BACKUP_COPY_DIR`, so nothing else
has to be set. Leave the line out to keep the backups local; the run then prints a
`skip` line naming `BACKUP_COPY_DIR`. An empty value or a misspelled key fails the
run instead, and the value must be an absolute path.

The mirror is pruned the same way: after the new copy lands, `backup.sh` keeps
the last 5 `loveriver-entangle-*.db` files there and removes older ones, so the
share cannot fill up and stop taking copies. Other files in that directory are
left alone.

A first install takes no backup, because there is no database yet, so a first
install does not need the mount.

Reset is deleting the file; the table is recreated by the next successful
fetch:

```bash
sudo systemctl stop loveriver-entangle && sudo rm -f /var/lib/loveriver-entangle/prices.sqlite*
sudo systemctl start loveriver-entangle
```

Inspect it with the same Node that runs the host:

```bash
sudo node --input-type=module -e '
  import { DatabaseSync } from "node:sqlite";
  const db = new DatabaseSync("/var/lib/loveriver-entangle/prices.sqlite");
  console.log(db.prepare("select fetched_at, length(prices) as bytes from price_snapshot").all());
'
```

## Update and rollback

Implemented: keep the last two releases under `/opt/loveriver-entangle/releases/<build-id>/`
and switch between them through the `/opt/loveriver-entangle/current` symlink. The page
 tree lives inside the release, so one switch covers code, worker and pages
together.

Update: build a new bundle, extract it, run `install.sh` again. The new
release is staged beside the others; `current` is switched with a single
rename; the service is restarted after the switch (restart-only, no stop
before swap). The release id hashes every file in the bundle, not only
`BUILD.json`, so a bundle whose code changed but whose stamp did not still
gets its own directory instead of replacing an existing release. `/var/lib/loveriver-entangle` and `/etc/loveriver-entangle.env` are shared across
releases and are not touched. Only the last two releases are kept; older ones
are pruned after a successful restart and health check.

After the restart, `install.sh` reads `PORT` from `/etc/loveriver-entangle.env` and asks
that port for `/api/version`. It passes only when the answer's `worker` stamp
is the one in the new release's `BUILD.json`, so a restart that did not happen
cannot read as success. The rollback uses the same check on the release it
returns to. The check polls with Node's own `fetch`, so the host needs no curl,
and a real install never skips it.

When that check does not pass, the upgrade does not stay live. `install.sh`
puts `current` back on the release that ran before it, restarts, and checks
that release; only then does it exit non-zero. A first install has nothing to
return to, and says so.

### A failed deploy leaves a file, not only journal text

`loveriver-entangle.service` carries `OnFailure=loveriver-entangle-alert.service`, and so
does the daily backup service `loveriver-entangle-backup.service`. That one-shot
unit runs `/opt/loveriver-entangle/report-failure.sh`, which writes:

- `/var/lib/loveriver-entangle/FAILED` — the last failure, one line: UTC timestamp and
  the reason.
- `/var/lib/loveriver-entangle/failures.log` — every failure, oldest first.

`install.sh` runs the same recorder when a restart or the post-restart health
check fails, for an upgrade and for a rollback. A successful install or
rollback removes `FAILED` and appends a recovery line to `failures.log`, so the
marker only names a failure that is still current.

A failed daily backup reaches the same unit through `OnFailure=`, so a full disk,
a missing mirror or a missing `sqlite3` CLI leaves the marker, the log line and
(via it) the Slack message. The recorder also leaves the box. When
`LIVE_CHECK_SLACK_WEBHOOK` is set in `/etc/loveriver-entangle.env`, it posts one
Slack message with the same reason, so a
deploy that breaks production reaches you without logging in. The alert unit reads
that file itself; `install.sh` passes the value from the same file. A message Slack
refuses is printed to the journal and never changes the exit status, and the file
trace is always written first. A live-check failure is the one reason the recorder
does not post: `live-check.sh` alerts on its own, once per spell, so the two do not
double up.

One failed restart is reported twice - once by the alert unit that `OnFailure=`
starts, once by `install.sh` - so the recorder sends one message for the pair: a
second restart report within `LIVE_CHECK_ALERT_DEDUPE_SECONDS` (120) is written to
`failures.log` and not posted. `test_report_failure_once.py` covers it.

The alert unit runs even when `/opt/loveriver-entangle/current` is broken, because the
recorder lives beside the releases instead of inside one.

```bash
cat /var/lib/loveriver-entangle/FAILED              # the last failure, if any
tail -n 20 /var/lib/loveriver-entangle/failures.log
systemctl status loveriver-entangle-alert.service   # what the alert unit did
```

Rollback (manual trigger only): run `install.sh --rollback` (or a separate
`rollback.sh`). It repoints `current` to the previous release directory,
restarts the service, and checks `/api/version`. Nothing is deleted, so it can
be run again to move forward. Rollback is refused when the release's
`BUILD.json` says the schema changed, because the shared SQLite row may not be
readable by the older code. The SQLite row is otherwise compatible across
builds.

Existing flat installs (the pre-release layout) are not migrated automatically:
release keeping starts with the first upgrade performed after this layout ships.

The previous manual procedure still works for the flat layout:

```bash
sudo mv /opt/loveriver-entangle/public /opt/loveriver-entangle/public.broken
sudo mv /opt/loveriver-entangle/public.old /opt/loveriver-entangle/public
```

The SQLite row is compatible across builds; the schema has not changed.

## Differences from the Sites deployment

- One Node process, no edge isolates and no CDN. `lastSnapshot` is process-wide;
  a restart is a cold start and falls back to the SQLite row, which is the same
  path a new isolate takes.
- `/api/version`'s `worker` id is the Worker file's stamp, not a VPS build id.
  The bundle also writes `BUILD.json` with the stamp, the shell hash and the
  build time for comparison.
- The `501` text for signing routes still says "this is a static host". It is
  copied verbatim from the Worker; the behaviour (JSON 501, not the SPA shell)
  is what matters.
- `?diag=cold` clears the process-wide snapshot and reads SQLite. Concurrent
  requests can therefore see the cleared moment; on Sites the same is true per
  isolate.

## Troubleshooting

- **`node:sqlite` not found / ERR_UNKNOWN_BUILTIN_MODULE** — Node is older than
  22.13. Install Node 22 LTS and re-run `install.sh`.
- **502 from `/api/coinspot/prices`** — both CoinSpot tickers failed and there
  is no recent row. Check outbound HTTPS, then `journalctl -u loveriver-entangle`.
- **Permission denied on `prices.sqlite`** — `/var/lib/loveriver-entangle` must be owned
  by `loveriver-entangle:loveriver-entangle`; `install.sh` sets this, a manual copy may not.
- **Unit failed with `start request repeated too quickly`** — the host could not
  open its store (corrupt `prices.sqlite`, wrong ownership, or a missing
  directory). `journalctl -u loveriver-entangle -n 50` shows
  `fatal: cannot open the snapshot store at …`. Fix the path or permissions, or
  reset the file as under Data. `StartLimitBurst=5` is what stops the loop and
  marks the unit failed instead of retrying forever.
- **An install or the host failed** — read `/var/lib/loveriver-entangle/FAILED`; it
  names the time and the reason, from a failed restart or a failed health
  check. `failures.log` has the whole history, and a later successful install
  removes `FAILED`. The same failure is in `journalctl -u loveriver-entangle`.
- **Old page after deploy** — the shell is `no-cache`; check nginx is not
  caching `/` and that `public/index.html` is the new file.
- **`sqlite3 is not on PATH`** — an upgrade or rollback stopped before
  switching `current`, or the daily backup failed, so the live release is still
  serving. Install the CLI (`sudo apt-get install -y sqlite3`), check
  `sqlite3 /var/lib/loveriver-entangle/prices.sqlite '.tables'` works as root, and run
  `install.sh` again (or `sudo /opt/loveriver-entangle/backup.sh` for the
  backup).
- **`BACKUP_COPY_DIR is …, but that directory is not there`** — the off-box
  copy is configured but the share is not mounted, so `install.sh` stopped
  before switching `current` or the daily backup failed. Mount it and run
  `install.sh` again, or remove `BACKUP_COPY_DIR` from
  `/etc/loveriver-entangle.env` to keep local backups only.
- **Address already in use** — change `PORT` in `/etc/loveriver-entangle.env` and restart,
  then update the proxy target.

## Not included

SSH access, DNS, firewall changes and certificate issuance are deliberately not
automated here. Nothing in the repository connects to the host: build the bundle with `${PY:-python3.12} build/make_vps_bundle.py`, copy
`build/loveriver-entangle-vps.tar.gz` to the host, extract it and run `sudo ./install.sh`
from the extracted tree. (`$PY` is the interpreter the runbook exports; on a
machine without it, `${PY:-python3.12}` falls back to `python3.12`.)
