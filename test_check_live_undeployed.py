#!/usr/bin/env python3
"""Regression tests for the live check's warnings.

    python test_check_live_undeployed.py
    python -m pytest -q test_check_live_undeployed.py

A worker id names a commit, but that is only a harmless "the host is behind"
when the rest of the answer is healthy. A host running an ancestor build *and*
reporting no database binding is a broken deployment, not an undeployed commit,
and it must stay red: exit 3 there would teach everyone to ignore the warning.

The documented 30 November production hub build is the one unknown id that is
accepted, and only with its exact asset id. It skips only the build-identity
assertion: the binding, prices and cold read still run, and any failure there
keeps the run red.

The host is a local HTTP server and the check is the real script, so this covers
the branch itself rather than a copy of its logic. Nothing talks to production
and no GitHub call is made. A shallow clone cannot find an ancestor build, so
the test skips instead of pretending to have run.

The version step retries for about 9 s per case, which is where the run time
goes; that retry window is the subject under test, not an accident.
"""
from __future__ import annotations

import http.server
import json
import pathlib
import re
import subprocess
import sys
import threading
import time
from unittest import SkipTest

ROOT = pathlib.Path(__file__).resolve().parent
WORKER_SOURCE = "build/site-loveriver-entangle.worker.js"
STAMP = re.compile(r'const WORKER_ID = "([0-9a-f]{12})"')
PAGE_ID = "112233445566"
KNOWN_WORKER = "19ca0fd6378c"
KNOWN_ASSETS = "42bd57698900"


def git(*args: str) -> str:
    done = subprocess.run(["git", *args], cwd=str(ROOT), capture_output=True, text=True)
    assert done.returncode == 0, "git %s failed: %s" % (" ".join(args), done.stderr.strip())
    return done.stdout


def ancestor_builds() -> list[tuple[str, str]]:
    """(short sha, worker id) for commits before HEAD that stamped another id."""
    head = STAMP.search((ROOT / WORKER_SOURCE).read_text(encoding="utf-8"))
    assert head, "the worker source carries no stamp"
    found = []
    for sha in git("log", "--format=%H", "--", WORKER_SOURCE).split():
        stamp = STAMP.search(git("show", "%s:%s" % (sha, WORKER_SOURCE)))
        if stamp and stamp.group(1) != head.group(1):
            found.append((sha[:7], stamp.group(1)))
    if not found:
        raise SkipTest("no ancestor build with a different worker id in this history")
    return found


class Host(http.server.BaseHTTPRequestHandler):
    """Answers as the deployed host would; the per-case state is set by run_check."""

    version: dict = {}
    prices_ok = True
    cold_ok = True
    cold_carried_age_ms = 20_000

    def log_message(self, *args) -> None:
        pass

    def send_json(self, status: int, payload: dict) -> None:
        body = json.dumps(payload).encode()
        self.send_response(status)
        self.send_header("content-type", "application/json; charset=utf-8")
        self.send_header("cache-control", "no-store")
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self) -> None:
        path = self.path.split("?")[0]
        now = int(time.time() * 1000)
        if path == "/api/version":
            return self.send_json(200, self.version)
        if path == "/api/coinspot/prices" and "diag=cold" in self.path:
            if not self.cold_ok:
                return self.send_json(502, {
                    "ok": False, "diag": "cold", "source": "none",
                    "error": "price feed unavailable",
                })
            carried_at = now - self.cold_carried_age_ms
            prices = {"btc": {"last": 1.0, "source": "carried", "carriedAt": carried_at}}
            return self.send_json(200, {
                "ok": True, "prices": prices, "diag": "cold", "source": "stored",
                "cleared": True, "ageMs": 20_000, "carriedAt": carried_at,
                "stored": {"present": True, "ageMs": 20_000}, "snapshot": {"state": "idle"},
            })
        if path == "/api/coinspot/prices":
            if not self.prices_ok:
                return self.send_json(502, {"ok": False, "error": "price feed unavailable"})
            return self.send_json(200, {
                "ok": True, "prices": {"btc": {"last": 1.0}}, "missing": [],
                "fetchedAt": now, "snapshot": {"state": "written"},
            })
        return self.send_json(404, {"ok": False, "error": "not in this test host"})


def known_hub_version(**overrides) -> dict:
    """The documented production answer, with any field overridden per case."""
    version = {"ok": True, "worker": KNOWN_WORKER, "assets": KNOWN_ASSETS, "db": "bound"}
    version.update(overrides)
    return version


def run_check(version: dict, *, prices_ok: bool = True, cold_ok: bool = True,
              carried_age_ms: int = 20_000) -> tuple[int, str]:
    """Run the real check against a local host that reports `version`.

    `carried_age_ms` is how old the cold read's quote `carriedAt` is. The row's
    own ageMs stays at 20 s, so a large value is a fresh row over frozen quotes.
    """
    Host.version = version
    Host.prices_ok = prices_ok
    Host.cold_ok = cold_ok
    Host.cold_carried_age_ms = carried_age_ms
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Host)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        url = "http://127.0.0.1:%d" % server.server_address[1]
        done = subprocess.run(
            [sys.executable, str(ROOT / "build" / "check_live.py"), "--url", url],
            cwd=str(ROOT), capture_output=True, text=True, timeout=180,
        )
        return done.returncode, done.stdout + done.stderr
    finally:
        server.shutdown()
        server.server_close()


def run_local_check(data: pathlib.Path, backups: pathlib.Path,
                    timer: tuple[str, str] | None = None,
                    mirror: pathlib.Path | None = None) -> tuple[int, str]:
    """Run the real check against the local host, with the host's own disk checks.

    `timer` is (UnitFileState, ActiveState) for a fake `systemctl` that answers the
    one question the check asks, so the timer check runs without systemd. None
    leaves the timer out of the run, as a CI runner does.
    """
    import os

    Host.version = {"ok": True, "worker": KNOWN_WORKER, "assets": KNOWN_ASSETS, "db": "bound"}
    Host.prices_ok = True
    Host.cold_ok = True
    Host.cold_carried_age_ms = 20_000
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Host)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        url = "http://127.0.0.1:%d" % server.server_address[1]
        command = [sys.executable, str(ROOT / "build" / "check_live.py"), "--url", url,
                   "--data-dir", str(data), "--backup-dir", str(backups),
                   "--min-free-mb", "1"]
        if mirror is not None:
            command += ["--mirror-dir", str(mirror)]
        env = None
        if timer is not None:
            state, active = timer
            fake_bin = pathlib.Path(data).parent / "bin"
            fake_bin.mkdir(exist_ok=True)
            systemctl = fake_bin / "systemctl"
            systemctl.write_text(
                f"#!/bin/sh\nprintf 'UnitFileState=%s\\nActiveState=%s\\n' '{state}' '{active}'\n")
            systemctl.chmod(0o755)
            command += ["--timer-unit", "loveriver-entangle-live-check.timer"]
            env = dict(os.environ)
            env["PATH"] = str(fake_bin) + os.pathsep + env["PATH"]
        done = subprocess.run(command, cwd=str(ROOT), capture_output=True, text=True,
                              timeout=180, env=env)
        return done.returncode, done.stdout + done.stderr
    finally:
        server.shutdown()
        server.server_close()


def write_backup(path: pathlib.Path, prices: str | None = None,
                 fetched_at=None) -> None:
    """A backup with the shape install.sh writes: one price_snapshot row.

    `fetched_at` defaults to now, because the check now requires the prices inside
    the row to be recent as well as the file.
    """
    import sqlite3
    import time

    connection = sqlite3.connect(path)
    connection.execute(
        "CREATE TABLE price_snapshot (id integer primary key, fetched_at text, prices text)")
    if prices is not None:
        stamp = fetched_at or time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        connection.execute(
            "INSERT INTO price_snapshot (id, fetched_at, prices) VALUES (1, ?, ?)",
            (stamp, prices))
    connection.commit()
    connection.close()


def test_a_backup_that_restores_passes_the_local_checks():
    """The newest backup is copied and its price row reads back."""
    import tempfile

    with tempfile.TemporaryDirectory() as tmp:
        data = pathlib.Path(tmp) / "data"
        backups = pathlib.Path(tmp) / "backups"
        data.mkdir()
        backups.mkdir()
        write_backup(backups / "loveriver-entangle-20261212T060000.db",
                     '{"btc": {"last": 100000.0}}')
        rc, out = run_local_check(data, backups)
        # The fake host reports the documented production build, so a clean run of
        # this harness ends as the exception (4) rather than 0; nothing failed.
        assert rc == 4, "expected the exception exit, got %d:\n%s" % (rc, out)
        assert "check(s) failed" not in out, out
        assert "its price row reads back" in out, out
        # A setting that is absent is skipped by name, not silently ignored.
        assert "BACKUP_COPY_DIR is not set" in out, out
        assert "LIVE_CHECK_TIMER_UNIT is empty or unset" in out, out
        assert ("restore loveriver-entangle-20261212T060000.db (0.0 MB) -> 1 quote(s)"
                in out), out
        # The backup is read where it lies, so nothing is written beside it.
        assert [p.name for p in data.iterdir()] == [], list(data.iterdir())


def test_a_backup_that_cannot_restore_fails_the_local_checks():
    """A file that is not a database is caught, not counted as a backup."""
    import tempfile

    with tempfile.TemporaryDirectory() as tmp:
        data = pathlib.Path(tmp) / "data"
        backups = pathlib.Path(tmp) / "backups"
        data.mkdir()
        backups.mkdir()
        write_backup(backups / "loveriver-entangle-20261212T060000.db", '{"btc": 1}')
        broken = backups / "loveriver-entangle-20261212T060100.db"
        broken.write_bytes(b"not a database")
        rc, out = run_local_check(data, backups)
        assert rc == 1, "expected a failure, got exit %d:\n%s" % (rc, out)
        assert "restores and its price row reads back" in out, out


def run_live_check_with_git(root: pathlib.Path, git_script: str,
                           git_timeout: str = "120") -> tuple[int, str, pathlib.Path, float]:
    """Run the real live-check.sh with a fake git, and report what it did.

    The fake git stands in for the network: one that sleeps is a dead network, and
    one that exits with git's own status is a failure that never reached the limit.
    Returns (exit code, output, data directory, seconds taken); the caller owns
    `root` and removes it.
    """
    import os
    import stat
    import time

    data = root / "data"
    data.mkdir()
    fake_bin = root / "bin"
    fake_bin.mkdir()
    git = fake_bin / "git"
    git.write_text(git_script)
    git.chmod(git.stat().st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)

    env = dict(os.environ)
    env.update({
        "PATH": str(fake_bin) + os.pathsep + env["PATH"],
        # No .git, so the script takes the clone path; the fake git answers it.
        "LIVE_CHECK_SRC": str(root / "check-src"),
        "LIVE_CHECK_REPO": "https://example.invalid/fiatlord.git",
        "LIVE_CHECK_GIT_TIMEOUT": git_timeout,
        "LOVERIVER_ENTANGLE_DATA_DIR": str(data),
        "LIVE_CHECK_SLACK_WEBHOOK": "",
        "LIVE_CHECK_DISPATCH_TOKEN": "",
    })
    started = time.monotonic()
    done = subprocess.run(["/bin/sh", str(ROOT / "deploy" / "vps" / "live-check.sh")],
                          cwd=str(ROOT), capture_output=True, text=True,
                          timeout=90, env=env)
    return done.returncode, done.stdout + done.stderr, data, time.monotonic() - started


def test_a_hung_git_call_ends_one_run_instead_of_stopping_them_all():
    """A network that hangs costs one run, not every run after it."""
    import tempfile

    with tempfile.TemporaryDirectory() as tmp:
        rc, out, data, elapsed = run_live_check_with_git(
            pathlib.Path(tmp), "#!/bin/sh\nexec sleep 60\n", git_timeout="1")
        assert rc == 2, "expected a problem exit, got %d:\n%s" % (rc, out)
        assert "did not answer within 1 s" in out, out
        assert elapsed < 20, "the run waited %.0f s on a hung git" % elapsed
        # A hung network is not a host failure: it goes to the problem marker.
        assert (data / "LIVE-CHECK-PROBLEM").is_file(), out
        assert not (data / "FAILED").exists(), out


def test_a_git_failure_that_did_not_hit_the_limit_keeps_its_own_reason():
    """A DNS or key failure is not a time limit, and the message must not say it was."""
    import tempfile

    with tempfile.TemporaryDirectory() as tmp:
        # 128 is git's own status for a fetch that cannot resolve or authenticate.
        rc, out, _, _ = run_live_check_with_git(pathlib.Path(tmp), "#!/bin/sh\nexit 128\n")
        assert rc == 2, "expected a problem exit, got %d:\n%s" % (rc, out)
        assert "git exited 128" in out, out
        assert "within" not in out, out


def test_a_backup_written_under_a_temporary_name_is_never_read_half_made():
    """install.sh's write-then-rename leaves nothing half-made under the backup name.

    sqlite3 writes a large database to the `.part` name install.sh uses, and the real
    check runs while that file is still short of its source. The check restores the
    previous backup and stays green, because the name it looks for is not there yet.
    After the rename into place, the next run restores the new backup.
    """
    import sqlite3
    import tempfile
    import threading
    import time

    with tempfile.TemporaryDirectory() as tmp:
        data = pathlib.Path(tmp) / "data"
        backups = pathlib.Path(tmp) / "backups"
        data.mkdir()
        backups.mkdir()
        write_backup(backups / "loveriver-entangle-20261212T060000.db",
                     '{"btc": {"last": 100000.0}}')

        source = pathlib.Path(tmp) / "prices.sqlite"
        connection = sqlite3.connect(source)
        connection.execute(
            "CREATE TABLE price_snapshot (id integer primary key, fetched_at text, prices text)")
        fetched_stamp = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        connection.execute(
            "INSERT INTO price_snapshot (id, fetched_at, prices) VALUES "
            "(1, '%s', '{\"btc\": {\"last\": 100000.0}}')" % fetched_stamp)
        connection.execute("CREATE TABLE padding (value blob)")
        connection.executemany("INSERT INTO padding (value) VALUES (?)",
                               [(b"\0" * (1 << 20),) for _ in range(700)])
        connection.commit()
        connection.close()

        target = backups / "loveriver-entangle-20261212T090000.db"
        partial = pathlib.Path(str(target) + ".part")
        started = threading.Event()

        def write_it_the_way_install_sh_does() -> None:
            started.set()
            writer = sqlite3.connect(source)
            writer.execute("VACUUM INTO ?", (str(partial),))
            writer.close()

        writer = threading.Thread(target=write_it_the_way_install_sh_does)
        writer.start()
        started.wait(10)
        deadline = time.time() + 30
        while time.time() < deadline:
            if partial.exists() and 0 < partial.stat().st_size < source.stat().st_size:
                break
            time.sleep(0.02)
        print("\nvacuum in flight: %s is %d MB of %d MB"
              % (partial.name,
                 partial.stat().st_size // (1 << 20) if partial.exists() else -1,
                 source.stat().st_size // (1 << 20)))
        assert partial.exists() and partial.stat().st_size < source.stat().st_size, (
            "the vacuum finished before the check could run against it")
        assert not target.exists(), "the backup name appeared before the file was whole"

        rc, out = run_local_check(data, backups)
        print(out)
        assert rc == 4, "expected the exception exit, got %d:\n%s" % (rc, out)
        assert "check(s) failed" not in out, out
        # The half-made file is invisible: not named, not globbed, not restored.
        assert ".part" not in out, out
        assert ("restore loveriver-entangle-20261212T060000.db (0.0 MB) -> 1 quote(s)"
                in out), out

        # install.sh now renames the finished file into place, and the check uses it.
        writer.join(60)
        assert partial.stat().st_size == source.stat().st_size
        partial.rename(target)
        rc, out = run_local_check(data, backups)
        print(out)
        assert rc == 4, "expected the exception exit, got %d:\n%s" % (rc, out)
        assert "check(s) failed" not in out, out
        assert ("\nrestore loveriver-entangle-20261212T090000.db (" in out
                and "-> 1 quote(s)" in out), out


def test_a_backup_with_week_old_prices_fails_the_local_checks():
    """A file taken an hour ago that carries week-old prices is a stopped writer.

    The backup age proves the installer ran; this proves the prices inside it are
    still from a host that was working. The row is written the way the host writes
    it, in epoch milliseconds: read as seconds, that number would look like a clock
    far in the future and pass, so this is also the test that the format is right.
    """
    import tempfile
    import time

    with tempfile.TemporaryDirectory() as tmp:
        data = pathlib.Path(tmp) / "data"
        backups = pathlib.Path(tmp) / "backups"
        data.mkdir()
        backups.mkdir()
        week_ago = int((time.time() - 7 * 24 * 3600) * 1000)
        write_backup(backups / "loveriver-entangle-20261212T060000.db",
                     '{"btc": {"last": 100000.0}}', fetched_at=week_ago)
        rc, out = run_local_check(data, backups)
        assert rc == 1, "expected a failure, got exit %d:\n%s" % (rc, out)
        assert "the prices in that backup are at most 48 h old" in out, out
        assert "above 48 h" in out, out


def test_a_backup_without_its_price_row_fails_the_local_checks():
    """An empty table is a restore that proves nothing."""
    import tempfile

    with tempfile.TemporaryDirectory() as tmp:
        data = pathlib.Path(tmp) / "data"
        backups = pathlib.Path(tmp) / "backups"
        data.mkdir()
        backups.mkdir()
        write_backup(backups / "loveriver-entangle-20261212T060000.db")
        rc, out = run_local_check(data, backups)
        assert rc == 1, "expected a failure, got exit %d:\n%s" % (rc, out)
        assert "no row with id = 1" in out, out


def test_a_mirror_that_stopped_updating_fails_the_local_checks():
    """A local backup that keeps being taken says nothing about the off-box copy.

    install.sh copies with `cp -p`, so a mirror file keeps the backup's own time. A
    share that stopped taking copies shows an old newest file while the local
    directory stays fresh, and that is the failure the age check must name.
    """
    import os
    import tempfile
    import time

    with tempfile.TemporaryDirectory() as tmp:
        data = pathlib.Path(tmp) / "data"
        backups = pathlib.Path(tmp) / "backups"
        mirror = pathlib.Path(tmp) / "mirror"
        for path in (data, backups, mirror):
            path.mkdir()
        quote = '{"btc": {"last": 100000.0}}'
        write_backup(backups / "loveriver-entangle-20261212T120000.db", quote)
        stale = mirror / "loveriver-entangle-20261205T060000.db"
        write_backup(stale, quote)
        week_ago = time.time() - 7 * 24 * 3600
        os.utime(stale, (week_ago, week_ago))

        rc, out = run_local_check(data, backups, mirror=mirror)
        assert rc == 1, "expected a failure, got exit %d:\n%s" % (rc, out)
        assert "mirror loveriver-entangle-20261205T060000.db, 168.0 h old" in out, out
        assert "the newest file in the mirror is at most 48 h old" in out, out
        # One failure only: the local backup taken now is still good.
        assert "1 check(s) failed" in out, out
        assert "ok   the newest database backup is at most 48 h old" in out, out


def test_a_missing_mirror_directory_fails_the_local_checks():
    """An unmounted share is a failure, the same way install.sh treats it."""
    import tempfile

    with tempfile.TemporaryDirectory() as tmp:
        data = pathlib.Path(tmp) / "data"
        backups = pathlib.Path(tmp) / "backups"
        data.mkdir()
        backups.mkdir()
        write_backup(backups / "loveriver-entangle-20261212T120000.db",
                     '{"btc": {"last": 100000.0}}')

        rc, out = run_local_check(data, backups, mirror=pathlib.Path(tmp) / "mirror")
        assert rc == 1, "expected a failure, got exit %d:\n%s" % (rc, out)
        assert "the off-box copy directory is there" in out, out
        assert "BACKUP_COPY_DIR names" in out, out


def test_a_current_mirror_keeps_the_local_checks_green():
    """The mirror is checked, not assumed broken: a fresh copy passes as well."""
    import tempfile

    with tempfile.TemporaryDirectory() as tmp:
        data = pathlib.Path(tmp) / "data"
        backups = pathlib.Path(tmp) / "backups"
        mirror = pathlib.Path(tmp) / "mirror"
        for path in (data, backups, mirror):
            path.mkdir()
        quote = '{"btc": {"last": 100000.0}}'
        write_backup(backups / "loveriver-entangle-20261212T120000.db", quote)
        write_backup(mirror / "loveriver-entangle-20261212T120000.db", quote)

        rc, out = run_local_check(data, backups, mirror=mirror)
        assert rc == 4, "expected the exception exit, got %d:\n%s" % (rc, out)
        assert "check(s) failed" not in out, out
        assert out.count("restore loveriver-entangle-") == 2, (
            "both the local backup and the mirror should be restored:\n" + out)


def test_a_disabled_timer_fails_the_local_checks():
    """A timer that starts nothing is a failure, not the silence it looks like.

    Disabling the timer stops every run, so the box would go quiet and only the
    outside heartbeat would notice. The one run that does happen - by hand, or after
    the schedule is restored - must not print a green pass.
    """
    import tempfile

    with tempfile.TemporaryDirectory() as tmp:
        data = pathlib.Path(tmp) / "data"
        backups = pathlib.Path(tmp) / "backups"
        data.mkdir()
        backups.mkdir()
        write_backup(backups / "loveriver-entangle-20261212T060000.db",
                     '{"btc": {"last": 100000.0}}')
        rc, out = run_local_check(data, backups, timer=("disabled", "inactive"))
        assert rc == 1, "expected a failure, got exit %d:\n%s" % (rc, out)
        assert "is disabled and inactive" in out, out
        assert "the timer that starts this check is enabled and waiting" in out, out


def test_a_removed_timer_fails_the_local_checks():
    """A deleted unit file has no enabled state at all, and that is a failure too."""
    import tempfile

    with tempfile.TemporaryDirectory() as tmp:
        data = pathlib.Path(tmp) / "data"
        backups = pathlib.Path(tmp) / "backups"
        data.mkdir()
        backups.mkdir()
        write_backup(backups / "loveriver-entangle-20261212T060000.db",
                     '{"btc": {"last": 100000.0}}')
        rc, out = run_local_check(data, backups, timer=("", "inactive"))
        assert rc == 1, "expected a failure, got exit %d:\n%s" % (rc, out)
        assert "is no unit file and inactive" in out, out


def test_an_enabled_timer_keeps_the_local_checks_green():
    """The check does not invent a failure: enabled and waiting passes."""
    import tempfile

    with tempfile.TemporaryDirectory() as tmp:
        data = pathlib.Path(tmp) / "data"
        backups = pathlib.Path(tmp) / "backups"
        data.mkdir()
        backups.mkdir()
        write_backup(backups / "loveriver-entangle-20261212T060000.db",
                     '{"btc": {"last": 100000.0}}')
        rc, out = run_local_check(data, backups, timer=("enabled", "active"))
        assert rc == 4, "expected the exception exit, got %d:\n%s" % (rc, out)
        assert "is enabled and active" in out, out
        assert "check(s) failed" not in out, out


def test_the_host_run_passes_the_timer_unit_to_the_check():
    """The check above only runs on the box when live-check.sh names the unit."""
    script = (ROOT / "deploy" / "vps" / "live-check.sh").read_text(encoding="utf-8")
    assert '--timer-unit "$timer_unit"' in script, script[:200]
    assert "LIVE_CHECK_TIMER_UNIT-loveriver-entangle-live-check.timer" in script


def test_older_build_without_its_binding_stays_a_failure():
    """An ancestor worker id does not excuse a missing database binding."""
    sha, worker = ancestor_builds()[0]
    rc, out = run_check({"ok": True, "worker": worker, "assets": PAGE_ID, "db": "unbound"})
    assert rc == 1, "expected a failure, got exit %d:\n%s" % (rc, out)
    assert "has the database bound" in out, out
    assert "the host is not broken" not in out, "the warning path was taken:\n" + out


def test_older_build_without_a_page_id_stays_a_failure():
    """A healthy-looking older build with no page id is not "behind" either."""
    sha, worker = ancestor_builds()[0]
    rc, out = run_check({"ok": True, "worker": worker, "assets": None, "db": "bound"})
    assert rc == 1, "expected a failure, got exit %d:\n%s" % (rc, out)
    assert "reports a page id" in out, out
    assert "the host is not broken" not in out, "the warning path was taken:\n" + out


def test_older_build_that_is_healthy_is_a_warning_naming_it():
    """The branch still does its job: a healthy older host names its commit."""
    sha, worker = ancestor_builds()[0]
    rc, out = run_check({"ok": True, "worker": worker, "assets": PAGE_ID, "db": "bound"})
    assert rc == 3, "expected the warning exit, got %d:\n%s" % (rc, out)
    assert "the host is not broken" in out, out
    assert sha in out, "the running commit is not named:\n" + out


def test_known_hub_build_is_a_warning_after_the_other_checks():
    """The documented build has its own exit code, 4, after storage still works."""
    rc, out = run_check(known_hub_version())
    assert rc == 4, "expected the exception exit, got %d:\n%s" % (rc, out)
    assert "known production exception" in out, out
    assert "has the database bound" in out, out
    assert "prices answers 200" in out, out
    assert "cold read answers 200" in out, out
    assert "cold read came from storage" in out, out


def test_known_hub_build_without_its_binding_stays_a_failure():
    """The exception does not excuse a missing DB binding."""
    rc, out = run_check(known_hub_version(db="unbound"))
    assert rc == 1, "expected a failure, got exit %d:\n%s" % (rc, out)
    assert "has the database bound" in out, out
    assert "known production exception" not in out, "the warning path was taken:\n" + out
    assert "prices answers 200" in out, "the remaining checks did not run:\n" + out
    assert "cold read answers 200" in out, "the remaining checks did not run:\n" + out


def test_known_hub_build_still_fails_when_prices_do_not_answer():
    """The exception does not skip the live prices check."""
    rc, out = run_check(known_hub_version(), prices_ok=False)
    assert rc == 1, "expected a failure, got exit %d:\n%s" % (rc, out)
    assert "prices answers 200" in out, out


def test_known_hub_build_still_fails_when_the_cold_read_does_not_answer():
    """The exception does not skip the cold read."""
    rc, out = run_check(known_hub_version(), cold_ok=False)
    assert rc == 1, "expected a failure, got exit %d:\n%s" % (rc, out)
    assert "cold read answers 200" in out, out


def test_a_fresh_row_with_frozen_prices_fails_the_cold_read():
    """A dead upstream can keep fetched_at fresh while the quotes stop moving."""
    rc, out = run_check(known_hub_version(), carried_age_ms=20 * 60_000)
    assert rc == 1, "expected a failure, got exit %d:\n%s" % (rc, out)
    assert "cold read quotes are inside the five-minute window" in out, out
    assert "oldest carriedAt" in out, out


def test_known_worker_with_a_different_page_is_not_exempt():
    """The documented pair is exact; a different page stays an unknown build."""
    rc, out = run_check(known_hub_version(assets=PAGE_ID))
    assert rc == 1, "expected a failure, got exit %d:\n%s" % (rc, out)
    assert "known production exception" not in out, "the warning path was taken:\n" + out
    assert "host runs this checkout's worker twice in a row" in out, out


if __name__ == "__main__":
    try:
        test_older_build_without_its_binding_stays_a_failure()
        test_older_build_without_a_page_id_stays_a_failure()
        test_older_build_that_is_healthy_is_a_warning_naming_it()
        test_known_hub_build_is_a_warning_after_the_other_checks()
        test_known_hub_build_without_its_binding_stays_a_failure()
        test_known_hub_build_still_fails_when_prices_do_not_answer()
        test_known_hub_build_still_fails_when_the_cold_read_does_not_answer()
        test_a_fresh_row_with_frozen_prices_fails_the_cold_read()
        test_known_worker_with_a_different_page_is_not_exempt()
        test_a_backup_that_restores_passes_the_local_checks()
        test_a_backup_that_cannot_restore_fails_the_local_checks()
        test_a_backup_without_its_price_row_fails_the_local_checks()
        test_a_mirror_that_stopped_updating_fails_the_local_checks()
        test_a_missing_mirror_directory_fails_the_local_checks()
        test_a_current_mirror_keeps_the_local_checks_green()
        test_a_disabled_timer_fails_the_local_checks()
        test_a_removed_timer_fails_the_local_checks()
        test_an_enabled_timer_keeps_the_local_checks_green()
        test_the_host_run_passes_the_timer_unit_to_the_check()
    except SkipTest as skipped:
        print("skipped: " + str(skipped))
    else:
        print("ok: live-check warnings are only for healthy, recognised builds")
