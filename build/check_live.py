#!/usr/bin/env python3
"""Check the deployed dashboard: this clone's worker, and a stored row that reads.

Nothing in the repo looks at production. `make_site_loveriver_entangle.py --check` compares
the checkout with a tree built from that same checkout, so a deploy that never
landed, a host that lost its `DB` binding and a stored row that stopped being
readable all pass it. The page hides all three the same way: it keeps serving
prices while the upstream answers, and only shows the simulated feed once the
upstream dies - by which point the carry that was supposed to cover the outage
is the thing that is broken.

So this asks the host instead, in the order that makes each answer mean
something:

1. `GET /api/version` must name the worker that `build/worker-id.mjs` computes
   from this checkout, report a page id, and say the database is bound.
2. An ordinary `GET /api/coinspot/prices` refreshes the stored snapshot.
3. `GET /api/coinspot/prices?diag=cold` must read that row back and carry it,
   with an age inside the five-minute window. Each quote's `carriedAt` must be
   inside that window too: a dead upstream can be re-mirrored with a fresh
   `fetched_at` while the numbers stay frozen, so the row's age alone is not
   proof that anything moved.

Every step is retried, and for two different reasons. A deploy is not atomic:
for a few seconds old and new isolates answer the same URL, so the first
`/api/version` can report the previous worker id (or, on an older build, no `db`
field) and an old isolate refuses `?diag=cold` as an unknown flag. Separately,
the mirror write runs after the prices answer, so the first cold probe can reach
the host before the row arrives. `/api/version` must match twice in a row, since
a single lucky probe also comes out of a host that is flapping between the two
builds. A rollout therefore ends as a pass with a note saying how long it took;
a deploy that never landed, or one whose answers never settle, still fails after
about 15 s of retries, and the failure says how long it waited.

A host that simply runs an older build is not broken, so it is not reported as
a failure: when the reported worker id is the one stamped by an ancestor commit,
the check names that commit and the worker commits after it that are not
deployed, and exits 3 so the workflow can turn it into a warning. A worker id
that is not in this history at all stays a failure - that is a deployment from
something other than this checkout, not a commit waiting to be shipped.

The documented exception has its own exit code, 4, so a caller never has to read
the output to tell the two warnings apart.

The one exception is the documented 30 November 2026 production hub build,
whose source is not in this history. That exact worker and asset pair is a known
production exception: the build-identity assertion is reported as a warning and
the check exits 4 only after the database binding, prices and cold read have
still been checked. Its worker id alone is not enough - a different page served
under that worker is not the documented build and stays a failure.

Over HTTP a host cannot show how much room it has left, and a full disk is how a
working host stops working: SQLite cannot write the snapshot, so the prices stop
moving while every route still answers 200. With `--data-dir` the check runs on the
host itself and also asserts:

4. the filesystem under the data directory has at least `--min-free-mb` free;
5. `prices.sqlite` plus its write-ahead log stay under `--max-db-mb`, so a growing
   WAL - checkpoints that stopped completing - is caught before writes fail;
6. the newest `loveriver-entangle-*.db` in `--backup-dir` is at most
   `--max-backup-hours` old, so backups that quietly stopped being taken surface;
7. the newest backup restores: it is opened read only, in place, and the price row
   must read back with prices inside it. An age proves a file exists; only a restore
   proves the file is worth having. The prices must also be recent - fetched_at
   inside `--max-backup-hours` - because a fresh file can carry stale prices. No settling rule is needed: `install.sh` writes
   each backup to a temporary `.part` name and renames it into place, so a name this
   check looks for only appears once the file is whole.

The restore reads the backup where it lies, on purpose. A copy would cost seconds
and, worse, as much free space as the backup needs - on a nearly full disk that is
the failure the check is watching for. A read-only open touches a handful of pages:
0.6-1.0 ms for backups of 99 MB, 500 MB and 1.5 GB on this machine, against 0.05 s,
0.15 s and 1.7 s just to copy the same three files. `--restore-timeout` (20 s) still
bounds the run, so a pathologically slow backup is reported instead of held.

Those are the timer's job, not CI's: CI has no data directory, passes no
`--data-dir`, and skips them with a line saying so. A missing backup file or an
empty data directory is a skip, not a failure - a fresh install has neither yet.

This file is one of the two push paths in .github/workflows/live-check.yaml, so an edit here starts a run.

    python build/check_live.py                      # the production host
    python build/check_live.py --url http://127.0.0.1:8787
    sudo python3 build/check_live.py --data-dir /var/lib/loveriver-entangle \
        --backup-dir /opt/loveriver-entangle/backups   # on the host, adds the disk checks

Exit codes: 0 every check answered as expected, 1 a check failed, 2 usage,
            3 the host is healthy and runs an older commit of this checkout,
            4 the host runs the documented production exception, after its
            binding, prices and cold-read checks passed.
"""
from __future__ import annotations

import argparse
import datetime
import json
import os
import pathlib
import re
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request

ROOT = pathlib.Path(__file__).resolve().parents[1]
LIVE_HOST_FILE = ROOT / "build" / "live-host.json"


def live_host_url() -> str:
    """The live site's URL, from the one file that holds its name and URL."""
    try:
        data = json.loads(LIVE_HOST_FILE.read_text("utf-8"))
    except OSError as exc:
        raise SystemExit("FAIL cannot read %s: %s" % (LIVE_HOST_FILE, exc))
    except ValueError as exc:
        raise SystemExit("FAIL %s is not JSON: %s" % (LIVE_HOST_FILE, exc))
    url = data.get("url")
    if not isinstance(url, str) or not url.startswith("https://"):
        raise SystemExit("FAIL %s has no https url" % LIVE_HOST_FILE)
    return url


DEFAULT_URL = live_host_url()
# Python's own user agent is refused at the edge, so say what this actually is.
USER_AGENT = "curl/8.0 (loveriver-entangle live check)"
TIMEOUT = 20
WINDOW_MS = 5 * 60 * 1000
HEX12 = "0123456789abcdef"
WORKER_SOURCE = "build/site-loveriver-entangle.worker.js"
STAMP = re.compile(r'const WORKER_ID = "([0-9a-f]{12})"')

# Production is a separately built hub whose source is not in this history. The
# pair is deliberate: the hub's /api/networks route lives in that page tree, so
# a worker id with different assets is not the documented build. This exception
# skips only the build-identity assertion; the binding, prices and cold read are
# still checked, and any of those failing keeps the run red.
KNOWN_PRODUCTION_WORKER = "19ca0fd6378c"
KNOWN_PRODUCTION_ASSETS = "42bd57698900"
KNOWN_PRODUCTION_LABEL = "the documented 30 November 2026 hub build"

# A deploy is not atomic. For a few seconds the old and the new isolate both
# answer the same URL, and the old one reports the previous worker id (and,
# before the `db` field existed, no binding at all) - or refuses `?diag=cold` as
# an unknown flag. Every step is therefore retried until an isolate gives the
# expected answer, so shipping does not turn the scheduled run red.
#
# The tolerance is deliberately short, about 15 s in total: a rollout is measured
# in seconds, and every second of grace here is a second a genuine drift keeps
# answering ok. Longer than this has only been seen on a handful of deploys, and
# the failure names how long it waited so that case is visible rather than
# guessed at.
#
# The version answer must match twice in a row: a host that is flapping between
# old and new isolates answers correctly on any single probe, and one lucky probe
# is not a landed deploy. Two consecutive matches cannot both come from the old
# build, so a flapping host fails instead of passing.
VERSION_TRIES = 4
VERSION_MATCHES = 2
VERSION_WAIT = 3.0
PRICES_TRIES = 2
PRICES_WAIT = 1.0
COLD_TRIES = 4
COLD_WAIT = 1.5

failures: list[str] = []


def check(name: str, ok: bool, detail: str = "") -> None:
    """Record one assertion, printing a line either way."""
    if ok:
        print("ok   " + name)
        return
    failures.append(name if not detail else name + ": " + detail)
    print("FAIL " + name + (": " + detail if detail else ""))


def get(url: str) -> tuple[int, str]:
    """One GET, with a user agent the edge accepts; a transport error is not fatal."""
    request = urllib.request.Request(url, headers={"user-agent": USER_AGENT})
    try:
        with urllib.request.urlopen(request, timeout=TIMEOUT) as response:
            return int(response.status), response.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as error:
        return int(error.code), error.read().decode("utf-8", "replace")
    except OSError as error:
        return 0, "unreachable: " + str(error)


def parsed(text: str) -> dict | None:
    try:
        value = json.loads(text)
    except json.JSONDecodeError:
        return None
    return value if isinstance(value, dict) else None


def rollout_note(workers: list, wanted: str, waited: float) -> str:
    """Say whether the misses looked like a deploy in progress or a stale host."""
    seen = ", ".join(dict.fromkeys(workers))
    if workers and workers[-1] == wanted:
        return ("matched only on the last try after %.1fs, never twice in a row: "
                "the host is alternating between %s" % (waited, seen))
    return ("host answered %s after %.1fs of retries, so the deployment is old or "
            "missing" % (seen, waited))


def git(*args: str) -> str:
    """One git command at the repository root; empty output means it failed."""
    try:
        done = subprocess.run(["git", *args], cwd=str(ROOT), capture_output=True,
                              text=True, errors="replace")
    except OSError:
        return ""
    return done.stdout if done.returncode == 0 else ""


def deployed_commit(host_id: str) -> tuple[str, list[str]] | None:
    """The commit whose stamped worker id the host runs, and what came after it.

    Returns (that commit, worker commits after it that are not deployed), or None
    when the host's id is not in this history - which means the deployment is not
    from this checkout, a different thing from a commit waiting to be shipped.
    Walks back over the commits that touched the worker source, so it costs one
    `git show` per change rather than per commit. A shallow clone simply finds
    nothing, and the caller keeps its plain failure.
    """
    if len(host_id) != 12 or any(c not in HEX12 for c in host_id):
        return None
    for sha in git("log", "--format=%H", "--", WORKER_SOURCE).split():
        stamp = STAMP.search(git("show", "%s:%s" % (sha, WORKER_SOURCE)))
        if not stamp or stamp.group(1) != host_id:
            continue
        waiting = [line for line in
                   git("log", "--format=%h %s", "%s..HEAD" % sha, "--", WORKER_SOURCE)
                   .splitlines() if line.strip()]
        return git("log", "-1", "--format=%h %s", sha).strip(), waiting
    return None


def local_worker_id() -> str:
    """The id this checkout's worker stamps, by the same tool the staging check uses."""
    result = subprocess.run(
        ["node", str(ROOT / "build" / "worker-id.mjs")],
        cwd=str(ROOT), capture_output=True, text=True,
    )
    printed = result.stdout.strip().splitlines()
    value = printed[-1].strip() if printed else ""
    if result.returncode != 0:
        raise SystemExit("FAIL build/worker-id.mjs did not run: "
                         + (result.stderr.strip() or "no output"))
    if len(value) != 12 or any(c not in HEX12 for c in value):
        raise SystemExit("FAIL build/worker-id.mjs printed %r, not a 12-hex id" % value)
    return value


MB = 1024 * 1024
PRICE_ROW = "select fetched_at, prices from price_snapshot where id = 1"


def price_age_hours(fetched_at) -> float | None:
    """How long ago the prices were fetched, or None when the value is not a time.

    The store writes `fetched_at` as epoch milliseconds, and older backups carry an
    ISO string, so both are read here. A value in the future is a clock that moved,
    not old prices, and comes back as a negative age.
    """
    seconds = None
    if isinstance(fetched_at, (int, float)):
        seconds = float(fetched_at)
    else:
        text = str(fetched_at or "").strip()
        if re.fullmatch(r"-?\d+(\.\d+)?", text):
            seconds = float(text)
        else:
            try:
                stamp = datetime.datetime.fromisoformat(text.replace("Z", "+00:00"))
            except ValueError:
                return None
            if stamp.tzinfo is None:
                stamp = stamp.replace(tzinfo=datetime.timezone.utc)
            seconds = stamp.timestamp()
    if seconds is None:
        return None
    # Milliseconds are a common way to store an epoch, and are 1000x too large.
    if abs(seconds) > 1e11:
        seconds = seconds / 1000.0
    return (time.time() - seconds) / 3600.0


def restore_price_row(database: pathlib.Path, timeout: float = 20.0) -> tuple[bool, str, float, object]:
    """Read the stored price row out of the backup, the way the host would on a restore.

    The file is opened read only and in place: no copy, so a restore check costs no
    disk and only the pages the row lives on. The work runs on a thread with a
    deadline, so even a pathological file cannot hold a 30-minute timer run open.
    The fetched_at value comes back too, so the caller can say how old the prices are
    rather than only that a row is there.
    """
    outcome: list[tuple[bool, str, object]] = []
    started = time.monotonic()

    worker = threading.Thread(target=lambda: outcome.append(read_price_row(database)),
                              daemon=True)
    worker.start()
    worker.join(timeout)
    elapsed = time.monotonic() - started
    if worker.is_alive():
        return False, "did not answer within %g s" % timeout, elapsed, None
    if not outcome:
        return False, "no answer", elapsed, None
    ok, detail, fetched_at = outcome[0]
    return ok, detail, elapsed, fetched_at


def read_price_row(database: pathlib.Path) -> tuple[bool, str, object]:
    """One read-only look at price_snapshot, by module or by the sqlite3 binary."""
    row = None
    try:
        import sqlite3
    except ImportError:
        sqlite3 = None
    if sqlite3 is not None:
        try:
            connection = sqlite3.connect("file:%s?mode=ro" % database, uri=True)
        except sqlite3.Error as error:
            return False, "cannot open the copy: %s" % error, None
        try:
            row = connection.execute(PRICE_ROW).fetchone()
        except sqlite3.Error as error:
            return False, "cannot read price_snapshot: %s" % error, None
        finally:
            connection.close()
    else:
        try:
            done = subprocess.run(["sqlite3", "-readonly", str(database), PRICE_ROW],
                                  capture_output=True, text=True, timeout=60)
        except (OSError, subprocess.SubprocessError) as error:
            return False, "cannot run sqlite3: %s" % error, None
        if done.returncode != 0:
            return False, "sqlite3 failed: " + (done.stderr.strip() or "no output"), None
        fetched, _, prices = done.stdout.strip().partition("|")
        row = (fetched, prices)

    if not row:
        return False, "no row with id = 1", None
    fetched_at, prices = row
    try:
        carried = json.loads(prices)
    except (TypeError, ValueError):
        return False, "prices is not JSON: %r" % (str(prices)[:80]), fetched_at
    if not isinstance(carried, dict) or not carried:
        return False, "prices carries no quote: %r" % (str(prices)[:80]), fetched_at
    return True, "%d quote(s) at %s" % (len(carried), fetched_at), fetched_at


def timer_state(unit: str) -> tuple[bool, str]:
    """Is the timer that starts this check enabled and waiting?

    A disabled, masked or removed timer starts nothing, so a run that would report
    it never starts. This run can: it happened while the schedule was off, and a
    green pass would say the box is watched when it is not. One query asks for both
    facts, so a missing unit and a stopped one are read the same way.
    """
    try:
        done = subprocess.run(
            ["systemctl", "show", "-p", "UnitFileState", "-p", "ActiveState", unit],
            capture_output=True, text=True, timeout=10)
    except (OSError, subprocess.SubprocessError) as error:
        return False, "cannot ask systemctl about %s (%s)" % (unit, error)
    fields = dict(line.split("=", 1) for line in done.stdout.splitlines() if "=" in line)
    state = (fields.get("UnitFileState") or "").strip() or "no unit file"
    active = (fields.get("ActiveState") or "").strip() or "unknown"
    return (state == "enabled" and active == "active",
            "%s is %s and %s" % (unit, state, active))


def check_backup_set(directory: pathlib.Path, subject: str, restore_subject: str,
                     that: str, label: str, args) -> None:
    """Age, restore and price age for the newest file in one backup directory.

    The local backups and the off-box copy get the same three checks, because a copy
    that stopped updating is exactly as useless as a local backup that did: both are
    whole files that say nothing about the last hour. `label` starts the printed
    line; the other three phrases name the checks and what they are about.
    """
    files = sorted(directory.glob("loveriver-entangle-*.db")) if directory.is_dir() else []
    if not files:
        print("skip   no database backup in %s yet" % directory)
        return
    newest = max(files, key=lambda path: path.stat().st_mtime)
    age_hours = (time.time() - newest.stat().st_mtime) / 3600
    print("%s %s, %.1f h old" % (label, newest.name, age_hours))
    check("%s is at most %d h old" % (subject, args.max_backup_hours),
          age_hours <= args.max_backup_hours,
          "%.1f h old, above %d h" % (age_hours, args.max_backup_hours))

    # Restore it, because an age only says a file is there. It is read where it lies,
    # so a nearly full disk is not asked for room it does not have. install.sh renames
    # a finished backup into this name, so the file is whole when it is opened.
    restored_ok, detail, elapsed, fetched_at = restore_price_row(newest, args.restore_timeout)
    print("restore %s (%.1f MB) -> %s, %.0f ms" % (
        newest.name, newest.stat().st_size / MB,
        detail if restored_ok else "failed", elapsed * 1000))
    check("%s restores and its price row reads back" % restore_subject, restored_ok, detail)
    if not restored_ok:
        return

    # A row is not enough: the prices inside it must be recent. A backup that is a
    # day old but carries week-old prices would otherwise pass, and that is the
    # shape of a host whose price writes stopped while its files kept changing.
    price_age = price_age_hours(fetched_at)
    if price_age is None:
        check("the prices in %s are at most %d h old" % (that, args.max_backup_hours),
              False, "fetched_at is %r, which is not a time" % (str(fetched_at)[:40],))
        return
    print("prices %.1f h old (fetched_at %s)" % (price_age, fetched_at))
    check("the prices in %s are at most %d h old" % (that, args.max_backup_hours),
          price_age <= args.max_backup_hours,
          "the prices are %.1f h old, above %d h" % (price_age, args.max_backup_hours))


def check_local(args) -> None:
    """The facts only the host can answer: the timer, room, database size, backups.

    Skipped by CI, which passes no --data-dir. Each number is printed even when it
    passes, so the journal of a scheduled run says how close the host is to the
    edge instead of only saying that today it was fine.
    """
    data = pathlib.Path(args.data_dir)
    print()
    print("local  " + str(data))

    # The timer first: it is what makes every other number below repeat, and a
    # schedule that was switched off is the one fact a single run can still see.
    if args.timer_unit:
        timer_ok, timer_detail = timer_state(args.timer_unit)
        print("timer  " + timer_detail)
        check("the timer that starts this check is enabled and waiting",
              timer_ok, timer_detail)
    else:
        print("skip   no --timer-unit (LIVE_CHECK_TIMER_UNIT is empty or unset), "
              "so the timer was not checked")

    probe = data
    while not probe.exists() and probe != probe.parent:
        probe = probe.parent
    try:
        stats = os.statvfs(str(probe))
    except OSError as error:
        check("the data filesystem can be measured", False, str(error))
    else:
        free_mb = stats.f_bavail * stats.f_frsize / MB
        total_mb = stats.f_blocks * stats.f_frsize / MB
        print("disk   %.0f MB free of %.0f MB (%s)" % (free_mb, total_mb, probe))
        check("the data filesystem has at least %d MB free" % args.min_free_mb,
              free_mb >= args.min_free_mb,
              "%.0f MB free, below %d MB" % (free_mb, args.min_free_mb))

    database = data / "prices.sqlite"
    if not database.is_file():
        print("skip   no prices.sqlite in %s yet" % data)
    else:
        wal = data / "prices.sqlite-wal"
        db_mb = database.stat().st_size / MB
        wal_mb = wal.stat().st_size / MB if wal.is_file() else 0.0
        print("db     prices.sqlite %.1f MB, wal %.1f MB" % (db_mb, wal_mb))
        check("prices.sqlite and its WAL are at most %d MB" % args.max_db_mb,
              db_mb + wal_mb <= args.max_db_mb,
              "%.1f MB, above %d MB" % (db_mb + wal_mb, args.max_db_mb))

    if args.backup_dir:
        check_backup_set(pathlib.Path(args.backup_dir),
                         "the newest database backup", "the newest backup",
                         "that backup", "backup", args)
    else:
        print("skip   no --backup-dir, so the backup age was not checked")

    # The off-box copy, when one is configured. install.sh refuses to switch while
    # the directory is missing, so a run that finds it gone is looking at a share that
    # was unmounted after the last install: a failure, not a skip.
    if not args.mirror_dir:
        print("skip   no --mirror-dir (BACKUP_COPY_DIR is not set), "
              "so the off-box copy was not checked")
        return
    mirror = pathlib.Path(args.mirror_dir)
    if not mirror.is_dir():
        check("the off-box copy directory is there", False,
              "BACKUP_COPY_DIR names %s, but that is not a directory" % mirror)
        return
    check_backup_set(mirror, "the newest file in the mirror",
                     "the newest file in the mirror", "that mirror file", "mirror", args)



def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(
        description="Check the deployed dashboard against this checkout.",
    )
    parser.add_argument("--url", default=DEFAULT_URL,
                        help="host to check (default: the production site)")
    parser.add_argument("--data-dir", default=None,
                        help="the host's data directory; passing it also checks free "
                             "disk, database size and backup age (default: skip those)")
    parser.add_argument("--backup-dir", default=None,
                        help="where install.sh keeps the database backups")
    parser.add_argument("--min-free-mb", type=int, default=512,
                        help="free space the data filesystem must have (default 512)")
    parser.add_argument("--max-db-mb", type=int, default=2048,
                        help="largest allowed prices.sqlite plus its WAL (default 2048)")
    parser.add_argument("--max-backup-hours", type=int, default=48,
                        help="oldest allowed backup age in hours (default 48)")
    parser.add_argument("--restore-timeout", type=float, default=20.0,
                        help="seconds the backup restore may take before it is "
                             "reported as a failure (default 20)")
    parser.add_argument("--mirror-dir", default=None,
                        help="BACKUP_COPY_DIR, the off-box copy; its newest file is "
                             "checked for age, restore and price age (default: not checked)")
    parser.add_argument("--timer-unit", default=None,
                        help="systemd timer that starts this check; it must be "
                             "enabled and active (default: not checked)")
    args = parser.parse_args(argv)
    base = args.url.rstrip("/")

    wanted = local_worker_id()
    print("host   " + base)
    print("clone  worker " + wanted)

    # 1. Which code is deployed, and does it have a database at all. Retried for
    #    the rollout window: the previous isolate answers first and is not a
    #    stale deploy.
    status, text, version, workers = 0, "", {}, []
    assets = None
    matches = 0
    known_exception = False
    started = time.monotonic()
    for attempt in range(1, VERSION_TRIES + 1):
        status, text = get(base + "/api/version")
        version = parsed(text) or {}
        workers.append(str(version.get("worker")))
        assets = version.get("assets")
        known_exception = (status == 200
                           and version.get("worker") == KNOWN_PRODUCTION_WORKER
                           and assets == KNOWN_PRODUCTION_ASSETS
                           and version.get("db") == "bound")
        if known_exception:
            break
        matched = (status == 200 and version.get("worker") == wanted
                   and isinstance(assets, str) and len(assets) == 12
                   and version.get("db") == "bound")
        matches = matches + 1 if matched else 0
        if matches >= VERSION_MATCHES:
            break
        if attempt < VERSION_TRIES:
            time.sleep(VERSION_WAIT)
    waited = time.monotonic() - started
    if matches >= VERSION_MATCHES and attempt > matches:
        print("note   version matched twice in a row after %.1fs (try %d); a deploy "
              "was propagating" % (waited, attempt))

    check("version answers 200", status == 200, "status %d" % status)
    check("version is JSON", bool(version), text[:120])
    landed = matches >= VERSION_MATCHES
    shown = version.get("worker")
    if known_exception:
        print()
        print("warning  known production exception: the host runs " + KNOWN_PRODUCTION_LABEL)
        print("warning    worker %s, assets %s" % (KNOWN_PRODUCTION_WORKER,
                                                     KNOWN_PRODUCTION_ASSETS))
        print("warning  that build is not in this history; only the build-identity")
        print("warning  assertion is skipped, and the remaining checks still run")
    # "Behind" is only the harmless case when the answer is otherwise healthy.
    # An older build that also lost its binding, or reports no page id, is a
    # broken deployment whether or not its commit can be named, so it must fall
    # through to the failures below rather than become a warning on a green run.
    healthy = (status == 200 and isinstance(assets, str) and len(assets) == 12
               and version.get("db") == "bound")
    if not known_exception and not landed and shown != wanted and healthy:
        older = deployed_commit(str(shown))
        if older is not None:
            deployed, waiting = older
            print()
            print("warning  the host is not broken, it is behind: it runs the worker from")
            print("warning    " + deployed)
            if waiting:
                print("warning  %d worker commit(s) after it are not deployed:" % len(waiting))
                for line in waiting:
                    print("warning    " + line)
            else:
                print("warning  no later worker commit is waiting, so the host runs a "
                      "rebuild of that commit")
            print("warning  deploy this checkout to clear this; nothing failed")
            return 3
    if not known_exception:
        which = ("host and clone are both %r" % wanted if shown == wanted
                 else "host %r, clone %r" % (shown, wanted))
        check("host runs this checkout's worker twice in a row", landed,
              "%s (%s)" % (which, rollout_note(workers, wanted, waited)))
    check("host reports a page id", isinstance(assets, str) and len(assets) == 12,
          repr(assets))
    check("host has the database bound", version.get("db") == "bound",
          repr(version.get("db")))

    # 2. A live answer writes the row the next cold start would carry. Also
    #    retried: during a rollout the first prices answer can come from an old
    #    isolate while the new one is still starting.
    status, text, prices = 0, "", {}
    started = time.monotonic()
    for attempt in range(1, PRICES_TRIES + 1):
        status, text = get(base + "/api/coinspot/prices")
        prices = parsed(text) or {}
        if (status == 200 and prices.get("ok") is True
                and isinstance(prices.get("prices"), dict) and prices.get("prices")):
            break
        if attempt < PRICES_TRIES:
            time.sleep(PRICES_WAIT)
    check("prices answers 200", status == 200,
          "status %d after %.1fs" % (status, time.monotonic() - started))
    check("prices carries quotes",
          prices.get("ok") is True and isinstance(prices.get("prices"), dict)
          and len(prices.get("prices") or {}) > 0, text[:120])

    # 3. The cold read, retried for two reasons at once: its write is scheduled
    #    after the prices answer, and an isolate that still runs the old worker
    #    refuses `?diag=cold` as an unknown flag.
    status, text, cold = 0, "", {}
    started = time.monotonic()
    for attempt in range(1, COLD_TRIES + 1):
        status, text = get(base + "/api/coinspot/prices?diag=cold")
        cold = parsed(text) or {}
        if status == 200 and cold.get("source") == "stored" and cold.get("prices"):
            break
        if attempt < COLD_TRIES:
            time.sleep(COLD_WAIT)
    waited = time.monotonic() - started
    if attempt > 1 and status == 200:
        print("note   cold read answered after %.1fs (try %d); a deploy or a write was "
              "settling" % (waited, attempt))

    check("cold read answers 200", status == 200,
          "status %d after %.1fs of retries: %s" % (status, waited, text[:160]))
    check("cold read is marked cold", cold.get("diag") == "cold" and cold.get("cleared") is True,
          "diag %r, cleared %r" % (cold.get("diag"), cold.get("cleared")))
    check("cold read came from storage", cold.get("source") == "stored",
          "source %r, error %r" % (cold.get("source"), cold.get("error")))
    age = cold.get("ageMs")
    check("cold read is inside the five-minute window",
          isinstance(age, int) and 0 <= age <= WINDOW_MS, repr(age))
    check("cold read carries the stored prices",
          isinstance(cold.get("prices"), dict) and len(cold.get("prices") or {}) > 0,
          repr(cold.get("prices"))[:120])
    check("cold read found a row", (cold.get("stored") or {}).get("present") is True,
          repr(cold.get("stored")))

    # The row's age is the write time, not the time of the numbers. A dead
    # upstream can be mirrored again and again with a fresh fetched_at while
    # every quote still carries the moment of the last real fetch. Read each
    # quote's carriedAt and fail once the oldest stops moving and falls behind
    # the same five-minute window the row has.
    quotes = cold.get("prices") if isinstance(cold.get("prices"), dict) else {}
    carried_at = [quote.get("carriedAt") for quote in quotes.values()
                  if isinstance(quote, dict)]
    times = [value for value in carried_at
             if isinstance(value, (int, float)) and not isinstance(value, bool)]
    oldest_ms = max((time.time() * 1000 - value for value in times), default=None)
    check("cold read quotes carry carriedAt",
          bool(quotes) and len(times) == len(quotes),
          "%d of %d quote(s) have a numeric carriedAt" % (len(times), len(quotes)))
    check("cold read quotes are inside the five-minute window",
          oldest_ms is not None and oldest_ms <= WINDOW_MS,
          "the oldest carriedAt is " + ("missing" if oldest_ms is None else
                                        "%.0f s old, above %d s" % (oldest_ms / 1000,
                                                                   WINDOW_MS // 1000)))

    # 4. The host's own disk, only when this runs on the host that holds it.
    if args.data_dir:
        check_local(args)

    print()
    if failures:
        print("%d check(s) failed" % len(failures))
        for name in failures:
            print("  " + name)
        return 1
    if known_exception:
        print("all applicable live checks passed; the host runs a known production exception")
        return 4
    print("all live checks passed")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
