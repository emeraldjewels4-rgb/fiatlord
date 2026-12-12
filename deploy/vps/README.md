# FiatLord on a VPS

This directory is the self-hosted target for the same dashboard and Worker that
run on Freebuff Sites. The Node process runs `worker.js` **unchanged** — the
file is copied from `build/site-fiatlord.worker.js` when the bundle is built — so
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
- **`sqlite3` on `PATH`** whenever `/var/lib/fiatlord/prices.sqlite` exists. An
  upgrade or rollback takes a `VACUUM INTO` backup first, so the installer
  stops when the CLI is missing and the database file is there. A first
  install has no database yet and does not need it.
- Optional: nginx (or Caddy) for TLS. The Node process binds loopback only.
- Outbound HTTPS for `www.coinspot.com.au` and `fiatgod.x10.mx`.

## Layout after install

```
/opt/fiatlord/
  current -> releases/<build-id>/   active release (symlink)
  previous -> releases/<build-id>/  release current came from (symlink)
  releases/
    <build-id>/
      server.mjs          Node entrypoint: HTTP -> worker.fetch()
      worker.js           copy of build/site-fiatlord.worker.js
      assets.mjs          env.ASSETS shim
      sqlite-store.mjs    env.DB shim
      public/             copy of build/web (shell, bundles, web9999)
      BUILD.json          build stamp for this release
  report-failure.sh   records a failed deploy (run by the alert unit)
/etc/fiatlord.env     HOST, PORT, PUBLIC_DIR, DATA_DIR
/var/lib/fiatlord/    prices.sqlite (+ WAL); the only writable path
                      FAILED and failures.log after a failed deploy
/etc/systemd/system/fiatlord.service
/etc/systemd/system/fiatlord-alert.service   OnFailure= hook
```

## Install

Build the bundle on the machine that has the checkout (the runbook's `$PY` is the
interpreter there; fall back to `python3.12` if it is unset). The build and the
checks require Python 3.12, the version CI pins: each script prints its
interpreter version and refuses to run on any other.

```bash
${PY:-python3.12} build/make_vps_bundle.py
# build/fiatlord-vps.tar.gz
```

Pushes to `main` also publish that tarball as the `fiatlord-vps-bundle` workflow
artifact, next to its `fiatlord-vps.tar.gz.sha256` and `fiatlord-vps.BUILD.json`
(90-day retention). During an outage, download the artifact and check it with
`sha256sum -c fiatlord-vps.tar.gz.sha256` instead of rebuilding from a checkout.

On the VPS, run these from the directory holding the tarball and its `.sha256`
(`sha256sum -c` reads the filename recorded inside the `.sha256`):

```bash
sha256sum -c fiatlord-vps.tar.gz.sha256 \
  && sudo mkdir -p /tmp/fiatlord \
  && sudo tar -xzf fiatlord-vps.tar.gz -C /tmp/fiatlord \
  && sudo /tmp/fiatlord/install.sh
```

The `&&` chain is the gate: if the checksum does not match, nothing is extracted,
and `install.sh` (which stops the running service) never starts. `install.sh`
cannot make this check itself, because it only sees the already-extracted tree.

`install.sh` creates the `fiatlord` system user, installs the code, keeps
`/var/lib/fiatlord`, writes `/etc/fiatlord.env` only if it is missing, installs
the unit, and starts the service. Re-running it is the upgrade path. Re-running
it with the bundle that is already current prints `already installed`, copies
nothing, and exits 0, so the live release tree is never deleted and re-copied.

To test the installer without touching a host, set `ROOT` to a writable directory;
no user is created and `systemctl` is skipped:

```bash
ROOT=/tmp/fiatlord-test NODE_BIN=/usr/local/bin/node ./install.sh
```

CI runs exactly that against the shipped artefact:
`python build/check_vps_install.py` rebuilds `build/fiatlord-vps.tar.gz`,
extracts it, installs the extracted `install.sh` with a prefixed `ROOT`, seeds a
snapshot row and an env-file marker, then installs a second (mutated) bundle over
the first. It passes only when the row and `/etc/fiatlord.env` survive and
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
artifact's `fiatlord-vps.BUILD.json` by hand.

`install.sh` does refuse a bundle whose `BUILD.json` does not match the shell it
ships: it compares `indexSha256` with the sha256 of `public/index.html` before
copying anything. CI goes further and compares the extracted `BUILD.json` with
the `.BUILD.json` sidecar published next to the tarball. Neither needs an
operator-supplied build id, so the no-flag decision above stands.

## TLS and the public hostname

The Node host speaks plain HTTP on `127.0.0.1:8787`. Terminate TLS in front of
it:

```bash
sudo cp /tmp/fiatlord/nginx.conf /etc/nginx/sites-available/fiatlord
sudoedit /etc/nginx/sites-available/fiatlord        # server_name
sudo ln -s /etc/nginx/sites-available/fiatlord /etc/nginx/sites-enabled/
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

`/var/lib/fiatlord/prices.sqlite` holds one row: the last good price snapshot
and its timestamp. The Worker ignores a row older than five minutes and writes
at most once a minute, exactly as it does against D1.

Back up by stopping the service and copying the directory (WAL included):

```bash
sudo systemctl stop fiatlord
sudo tar -czf fiatlord-data.tar.gz -C /var/lib fiatlord
sudo systemctl start fiatlord
```

Automatic backup before a switch
---------------------------------

`install.sh` backs up the live `prices.sqlite` with `sqlite3 ... VACUUM INTO`
before it repoints `current` during an upgrade or a rollback. The backup lands
in `/opt/fiatlord/backups/fiatlord-YYYYMMDDTHHMMSS.db`, and the last 5 are
kept; older ones are removed. A fresh install skips it because there is no
database yet. Two switches inside the same second get `-1`, `-2` and so on
after the timestamp, because `VACUUM INTO` will not write over a file that is
already there.

The host needs `sqlite3` on `PATH` whenever `prices.sqlite` exists. If it is
missing while there is data, `install.sh` exits non-zero before it switches
`current`, so the release that is already live keeps running and is not
upgraded without a backup. Install it with `sudo apt-get install -y sqlite3`
and run `install.sh` again. A first install has no database yet and skips the
backup, so it does not need `sqlite3`. For a one-off full copy (WAL included),
stop the service and tar the directory as above.

### Copy the backup off the host

A backup on the same disk does not survive a lost host. Set `BACKUP_COPY_DIR` in
`/etc/fiatlord.env` to a directory on a mounted share or another disk, and each
backup is copied there right after it is taken:

```
BACKUP_COPY_DIR=/mnt/offbox/fiatlord
```

```bash
sudo mkdir -p /mnt/offbox/fiatlord     # the mount must exist first
sudo sed -i '/^BACKUP_COPY_DIR=/d' /etc/fiatlord.env
printf 'BACKUP_COPY_DIR=/mnt/offbox/fiatlord\n' | sudo tee -a /etc/fiatlord.env
ls -l /mnt/offbox/fiatlord
```

The copy has the same name as the local file (`fiatlord-YYYYMMDDTHHMMSS.db`).
When the directory is missing or the copy fails, `install.sh` exits non-zero
before it switches `current`, so the live release keeps serving and the next
run still tries to copy. Clear the key, or unmount, only when you accept
local-only backups again.

The mirror is not pruned: `install.sh` deletes old backups in
`/opt/fiatlord/backups` only. Remove old files on the mirror with your own
retention, or let the share's snapshot policy do it.

A first install takes no backup, because there is no database yet, so a first
install does not need the mount.

Reset is deleting the file; the table is recreated by the next successful
fetch:

```bash
sudo systemctl stop fiatlord && sudo rm -f /var/lib/fiatlord/prices.sqlite*
sudo systemctl start fiatlord
```

Inspect it with the same Node that runs the host:

```bash
sudo node --input-type=module -e '
  import { DatabaseSync } from "node:sqlite";
  const db = new DatabaseSync("/var/lib/fiatlord/prices.sqlite");
  console.log(db.prepare("select fetched_at, length(prices) as bytes from price_snapshot").all());
'
```

## Update and rollback

Implemented: keep the last two releases under `/opt/fiatlord/releases/<build-id>/`
and switch between them through the `/opt/fiatlord/current` symlink. The page
 tree lives inside the release, so one switch covers code, worker and pages
together.

Update: build a new bundle, extract it, run `install.sh` again. The new
release is staged beside the others; `current` is switched with a single
rename; the service is restarted after the switch (restart-only, no stop
before swap). `/var/lib/fiatlord` and `/etc/fiatlord.env` are shared across
releases and are not touched. Only the last two releases are kept; older ones
are pruned after a successful restart and health check.

After the restart, `install.sh` reads `PORT` from `/etc/fiatlord.env` and asks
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

`fiatlord.service` carries `OnFailure=fiatlord-alert.service`. That one-shot
unit runs `/opt/fiatlord/report-failure.sh`, which writes:

- `/var/lib/fiatlord/FAILED` — the last failure, one line: UTC timestamp and
  the reason.
- `/var/lib/fiatlord/failures.log` — every failure, oldest first.

`install.sh` runs the same recorder when a restart or the post-restart health
check fails, for an upgrade and for a rollback. A successful install or
rollback removes `FAILED` and appends a recovery line to `failures.log`, so the
marker only names a failure that is still current.

The alert unit runs even when `/opt/fiatlord/current` is broken, because the
recorder lives beside the releases instead of inside one.

```bash
cat /var/lib/fiatlord/FAILED              # the last failure, if any
tail -n 20 /var/lib/fiatlord/failures.log
systemctl status fiatlord-alert.service   # what the alert unit did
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
sudo mv /opt/fiatlord/public /opt/fiatlord/public.broken
sudo mv /opt/fiatlord/public.old /opt/fiatlord/public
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
  is no recent row. Check outbound HTTPS, then `journalctl -u fiatlord`.
- **Permission denied on `prices.sqlite`** — `/var/lib/fiatlord` must be owned
  by `fiatlord:fiatlord`; `install.sh` sets this, a manual copy may not.
- **Unit failed with `start request repeated too quickly`** — the host could not
  open its store (corrupt `prices.sqlite`, wrong ownership, or a missing
  directory). `journalctl -u fiatlord -n 50` shows
  `fatal: cannot open the snapshot store at …`. Fix the path or permissions, or
  reset the file as under Data. `StartLimitBurst=5` is what stops the loop and
  marks the unit failed instead of retrying forever.
- **An install or the host failed** — read `/var/lib/fiatlord/FAILED`; it
  names the time and the reason, from a failed restart or a failed health
  check. `failures.log` has the whole history, and a later successful install
  removes `FAILED`. The same failure is in `journalctl -u fiatlord`.
- **Old page after deploy** — the shell is `no-cache`; check nginx is not
  caching `/` and that `public/index.html` is the new file.
- **`prices.sqlite exists but sqlite3 is not on PATH`** — an upgrade or
  rollback stopped before switching `current`, so the live release is still
  serving. Install the CLI (`sudo apt-get install -y sqlite3`), check
  `sqlite3 /var/lib/fiatlord/prices.sqlite '.tables'` works as root, and run
  `install.sh` again.
- **`BACKUP_COPY_DIR is …, but that directory is not there`** — the off-box
  copy is configured but the share is not mounted, so `install.sh` stopped
  before switching `current`. Mount it and run `install.sh` again, or remove
  `BACKUP_COPY_DIR` from `/etc/fiatlord.env` to keep local backups only.
- **Address already in use** — change `PORT` in `/etc/fiatlord.env` and restart,
  then update the proxy target.

## Not included

SSH access, DNS, firewall changes and certificate issuance are deliberately not
automated here. Nothing in the repository connects to the host: build the bundle with `${PY:-python3.12} build/make_vps_bundle.py`, copy
`build/fiatlord-vps.tar.gz` to the host, extract it and run `sudo ./install.sh`
from the extracted tree. (`$PY` is the interpreter the runbook exports; on a
machine without it, `${PY:-python3.12}` falls back to `python3.12`.)
