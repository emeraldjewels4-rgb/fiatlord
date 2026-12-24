#!/usr/bin/env python3
"""The dead-man switch: one report per finished run, one /fail per new failure.

Slack cannot report its own silence. A dead timer, a stopped host or a revoked
webhook all look the same from inside Slack - no message. When
`LIVE_CHECK_HEARTBEAT_URL` is set, `live-check.sh` reports every finished run to
an outside service, and a new failure reports to `<url>/fail`.

This test starts a local HTTP server, points `LIVE_CHECK_HEARTBEAT_URL` at it, and
runs the real `deploy/vps/live-check.sh`. A fake `git` and a fake
`build/check_live.py` stand in for the network and the check, so the test needs no
checkout and no network, and it writes only inside a temporary directory.

    python test_live_check_heartbeat.py
    python -m pytest -q test_live_check_heartbeat.py
"""
from __future__ import annotations

import http.server
import os
import pathlib
import stat
import subprocess
import tempfile
import threading

ROOT = pathlib.Path(__file__).resolve().parent
LIVE_CHECK = ROOT / "deploy" / "vps" / "live-check.sh"


class _Hits:
    """Every path the fake heartbeat service was asked for."""

    def __init__(self, status: int = 200) -> None:
        self.paths: list[str] = []
        self.status = status


class _Handler(http.server.BaseHTTPRequestHandler):
    hits: _Hits

    def do_GET(self) -> None:
        self.hits.paths.append(self.path)
        self.send_response(self.hits.status)
        self.end_headers()
        self.wfile.write(b"ok" if self.hits.status == 200 else b"no")

    def log_message(self, *args) -> None:  # keep the test output readable
        pass


def _serve(status: int = 200) -> tuple[http.server.ThreadingHTTPServer, _Hits]:
    hits = _Hits(status)
    handler = type("Bound", (_Handler,), {"hits": hits})
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server, hits


def _stage(tmp: str, check_exit: int = 0, git_ok: bool = True) -> tuple[pathlib.Path, dict]:
    """A fake checkout, a fake git and the environment live-check.sh needs."""
    root = pathlib.Path(tmp)
    src = root / "check-src"
    (src / "build").mkdir(parents=True)
    (src / ".git").mkdir()
    # The real check is not what this test is about, and it needs the network.
    (src / "build" / "check_live.py").write_text(
        "import sys\n"
        "print('fake check: nothing real here')\n"
        "sys.exit(%d)\n" % check_exit
    )
    fake_bin = root / "bin"
    fake_bin.mkdir()
    git = fake_bin / "git"
    git.write_text("#!/bin/sh\nexit %d\n" % (0 if git_ok else 1))
    git.chmod(git.stat().st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)

    data = root / "data"
    data.mkdir()
    env = dict(os.environ)
    env.update({
        "PATH": str(fake_bin) + os.pathsep + env["PATH"],
        "LIVE_CHECK_SRC": str(src),
        "LIVE_CHECK_REPO": "https://example.invalid/fiatlord.git",
        "LIVE_CHECK_GIT_TIMEOUT": "5",
        "LOVERIVER_ENTANGLE_DATA_DIR": str(data),
        "LIVE_CHECK_SLACK_WEBHOOK": "",
        "LIVE_CHECK_DISPATCH_TOKEN": "",
    })
    return data, env


def _run(env: dict, heartbeat: str) -> subprocess.CompletedProcess:
    env = dict(env)
    env["LIVE_CHECK_HEARTBEAT_URL"] = heartbeat
    return subprocess.run(["sh", str(LIVE_CHECK)], env=env,
                          capture_output=True, text=True, timeout=120)


def _run_env(env: dict) -> subprocess.CompletedProcess:
    return subprocess.run(["sh", str(LIVE_CHECK)], env=dict(env),
                          capture_output=True, text=True, timeout=120)


def test_a_new_failure_reports_fail_once():
    """Two runs during one failure send one /fail, not one every 30 minutes."""
    server, hits = _serve()
    try:
        heartbeat = "http://127.0.0.1:%d/hb" % server.server_address[1]
        with tempfile.TemporaryDirectory() as tmp:
            data, env = _stage(tmp, check_exit=1)

            first = _run(env, heartbeat)
            second = _run(env, heartbeat)

            assert first.returncode == 1, first.stdout + first.stderr
            assert second.returncode == 1, second.stdout + second.stderr
            assert hits.paths == ["/hb/fail"], hits.paths
            assert "live check" in (data / "FAILED").read_text()
            assert "already on the box" in second.stderr + second.stdout
    finally:
        server.shutdown()


def test_a_check_that_could_not_run_reports_nothing():
    """A run that did not check the host must not report either way: silence is truth."""
    server, hits = _serve()
    try:
        heartbeat = "http://127.0.0.1:%d/hb" % server.server_address[1]
        with tempfile.TemporaryDirectory() as tmp:
            data, env = _stage(tmp, check_exit=1, git_ok=False)

            done = _run(env, heartbeat)

            assert done.returncode == 2, done.stdout + done.stderr
            assert hits.paths == [], hits.paths
            assert (data / "LIVE-CHECK-PROBLEM").is_file()
            assert not (data / "FAILED").exists(), "a token or network problem is not a host failure"
    finally:
        server.shutdown()


def test_a_passing_run_reports_once():
    """A finished run that passes reports to the base URL, and never to /fail."""
    server, hits = _serve()
    try:
        heartbeat = "http://127.0.0.1:%d/hb" % server.server_address[1]
        with tempfile.TemporaryDirectory() as tmp:
            _, env = _stage(tmp, check_exit=0)

            done = _run(env, heartbeat)

            assert done.returncode == 0, done.stdout + done.stderr
            assert hits.paths == ["/hb"], hits.paths
    finally:
        server.shutdown()


def test_a_failed_heartbeat_is_a_problem_not_a_host_failure():
    """A wrong token sends no ping, so the run records a problem and is not green."""
    server, hits = _serve(status=404)
    try:
        heartbeat = "http://127.0.0.1:%d/hb" % server.server_address[1]
        with tempfile.TemporaryDirectory() as tmp:
            data, env = _stage(tmp, check_exit=0)
            passed = _run(env, heartbeat)
            out = passed.stdout + passed.stderr
            assert passed.returncode == 2, out
            assert "could not send the heartbeat" in out, out
            assert "HTTP 404" in out, out
            marker = (data / "LIVE-CHECK-PROBLEM").read_text()
            assert "LIVE_CHECK_HEARTBEAT_URL" in marker, marker
            assert "HTTP 404" in marker, marker
            assert "LIVE_CHECK_HEARTBEAT_URL" in (data / "live-check.log").read_text()
            assert not (data / "FAILED").exists(), (
                "a heartbeat problem must not mark the host broken")

            # A good report on the next run clears the problem marker.
            good, good_hits = _serve(status=200)
            try:
                good_heartbeat = "http://127.0.0.1:%d/hb" % good.server_address[1]
                again = _run(env, good_heartbeat)
                assert again.returncode == 0, again.stdout + again.stderr
                assert not (data / "LIVE-CHECK-PROBLEM").exists()
                assert good_hits.paths == ["/hb"], good_hits.paths
            finally:
                good.shutdown()

        # A failing check stays a host failure, even when the watcher refuses it too.
        with tempfile.TemporaryDirectory() as tmp:
            data, env = _stage(tmp, check_exit=1)
            failed = _run(env, heartbeat)
            assert failed.returncode == 1, failed.stdout + failed.stderr
            assert (data / "FAILED").is_file()
            assert not (data / "LIVE-CHECK-PROBLEM").exists()

        # One pass report and one /fail report were attempted, and both were refused.
        assert sorted(hits.paths) == ["/hb", "/hb/fail"], hits.paths
    finally:
        server.shutdown()


def test_an_empty_setting_fails_the_run():
    """An empty value is a mistake, not an off switch for its check."""
    for name, reason in (
        ("LIVE_CHECK_HEARTBEAT_URL", "turn the heartbeat off"),
        ("BACKUP_COPY_DIR", "keep backups local"),
        ("LIVE_CHECK_TIMER_UNIT", "use the default timer"),
    ):
        with tempfile.TemporaryDirectory() as tmp:
            data, env = _stage(tmp, check_exit=0)
            env[name] = ""
            done = _run_env(env)
            out = done.stdout + done.stderr
            assert done.returncode == 1, "%s empty: exit %d\n%s" % (name, done.returncode, out)
            assert name in out and "is empty" in out, out
            assert reason in out, out
            assert "fake check" not in out, "the check ran despite the bad setting:\n" + out
            assert (data / "FAILED").is_file(), out


def test_a_misspelled_setting_name_fails_the_run():
    """A near-miss key no code reads is named instead of silently ignored."""
    for name, value in (("LIVE_CHECK_HEARTBEAT_URLL", "https://hc-ping.com/x"),
                        ("BACKUP_COPY_DIRR", "/mnt/offbox/loveriver-entangle")):
        with tempfile.TemporaryDirectory() as tmp:
            _, env = _stage(tmp, check_exit=0)
            env[name] = value
            done = _run_env(env)
            out = done.stdout + done.stderr
            assert done.returncode == 1, "%s: exit %d\n%s" % (name, done.returncode, out)
            assert name in out, out
            assert "not a setting this check reads" in out, out
            assert "fake check" not in out, out


def test_a_setting_with_the_wrong_shape_fails_the_run():
    """A mistyped value is caught before it turns a check into a silent no."""
    with tempfile.TemporaryDirectory() as tmp:
        data, env = _stage(tmp, check_exit=0)
        env["LIVE_CHECK_HEARTBEAT_URL"] = "htps://hc-ping.com/secret-token"
        done = _run_env(env)
        out = done.stdout + done.stderr
        assert done.returncode == 1, out
        assert "LIVE_CHECK_HEARTBEAT_URL is not an http(s) URL" in out, out
        assert "secret-token" not in out, "the bad URL was printed:\n" + out

    with tempfile.TemporaryDirectory() as tmp:
        data, env = _stage(tmp, check_exit=0)
        env["BACKUP_COPY_DIR"] = "mnt/offbox/loveriver-entangle"
        done = _run_env(env)
        out = done.stdout + done.stderr
        assert done.returncode == 1, out
        assert "BACKUP_COPY_DIR is not an absolute path" in out, out


def test_an_unset_heartbeat_is_named_as_a_skip():
    """Absent is a real skip, and the run says so instead of staying quiet."""
    with tempfile.TemporaryDirectory() as tmp:
        _, env = _stage(tmp, check_exit=0)
        done = _run_env(env)
        out = done.stdout + done.stderr
        assert done.returncode == 0, out
        assert "LIVE_CHECK_HEARTBEAT_URL is not set, so no heartbeat is sent" in out, out


if __name__ == "__main__":
    test_a_new_failure_reports_fail_once()
    test_a_check_that_could_not_run_reports_nothing()
    test_a_passing_run_reports_once()
    test_a_failed_heartbeat_is_a_problem_not_a_host_failure()
    test_an_empty_setting_fails_the_run()
    test_a_misspelled_setting_name_fails_the_run()
    test_a_setting_with_the_wrong_shape_fails_the_run()
    test_an_unset_heartbeat_is_named_as_a_skip()
    print("ok: the heartbeat reports once per run and /fail once per new failure")
