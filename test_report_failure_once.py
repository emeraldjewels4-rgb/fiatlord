#!/usr/bin/env python3
"""One recorded failure sends one Slack message.

A restart that fails reaches `report-failure.sh` twice within a second: systemd
starts `loveriver-entangle-alert.service` through `OnFailure=`, and `install.sh`
calls the recorder itself for the same restart. Both calls wrote the same message,
so one failed deploy produced two Slack posts.

    python test_report_failure_once.py
    python -m pytest -q test_report_failure_once.py

The test starts a local HTTP server, points `LIVE_CHECK_SLACK_WEBHOOK` at it, and
runs the recorder the way the two callers do. It writes only inside a temporary
directory, so the real `/var/lib/loveriver-entangle` is not touched.
"""
from __future__ import annotations

import http.server
import os
import pathlib
import subprocess
import sys
import tempfile
import threading
import time

ROOT = pathlib.Path(__file__).resolve().parent
RECORDER = ROOT / "deploy" / "vps" / "report-failure.sh"

UNIT_REASON = "loveriver-entangle.service failed; see journalctl -u loveriver-entangle"
RESTART_REASON = ("loveriver-entangle did not restart after switching to "
                  "/opt/loveriver-entangle/releases/abc")


class _Posts:
    """Every body the fake Slack endpoint received."""

    def __init__(self) -> None:
        self.bodies: list[str] = []


class _Handler(http.server.BaseHTTPRequestHandler):
    posts: _Posts

    def do_POST(self) -> None:
        length = int(self.headers.get("content-length", 0))
        self.posts.bodies.append(self.rfile.read(length).decode("utf-8", "replace"))
        self.send_response(200)
        self.end_headers()
        self.wfile.write(b"ok")

    def log_message(self, *args) -> None:  # keep the test output readable
        pass


def _serve() -> tuple[http.server.ThreadingHTTPServer, _Posts]:
    posts = _Posts()
    handler = type("Bound", (_Handler,), {"posts": posts})
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server, posts


def _record(data: pathlib.Path, reason: str, webhook: str) -> subprocess.CompletedProcess:
    env = dict(os.environ)
    env["LOVERIVER_ENTANGLE_DATA_DIR"] = str(data)
    env["LIVE_CHECK_SLACK_WEBHOOK"] = webhook
    return subprocess.run(["sh", str(RECORDER), reason], env=env,
                          capture_output=True, text=True)


def test_one_failed_restart_sends_one_message():
    """systemd's alert unit and install.sh report the same restart; only one posts."""
    server, posts = _serve()
    try:
        webhook = "http://127.0.0.1:%d/slack" % server.server_address[1]
        with tempfile.TemporaryDirectory() as tmp:
            data = pathlib.Path(tmp) / "data"

            first = _record(data, UNIT_REASON, webhook)
            second = _record(data, RESTART_REASON, webhook)
            assert first.returncode == 0, first.stderr
            assert second.returncode == 0, second.stderr

            assert len(posts.bodies) == 1, ("one failed restart posted %d messages"
                                            % len(posts.bodies))
            assert "loveriver-entangle on" in posts.bodies[0], posts.bodies[0]

            # Both calls still leave their trace, so nothing is lost on the box.
            lines = (data / "failures.log").read_text().splitlines()
            assert len(lines) == 2, lines
            assert "service failed" in lines[0] and "did not restart" in lines[1], lines
            assert "did not restart" in (data / "FAILED").read_text(), "the marker is stale"
    finally:
        server.shutdown()


def test_a_later_incident_posts_again():
    """The window is per incident, not a silence for the rest of the day."""
    server, posts = _serve()
    try:
        webhook = "http://127.0.0.1:%d/slack" % server.server_address[1]
        with tempfile.TemporaryDirectory() as tmp:
            data = pathlib.Path(tmp) / "data"
            assert _record(data, RESTART_REASON, webhook).returncode == 0

            # Move the marker outside the window instead of sleeping two minutes.
            later = time.time() + 3600
            os.utime(data / "FAILED", (later, later))
            result = _record(data, "the new release did not answer its health check", webhook)

            assert result.returncode == 0, result.stderr
            assert len(posts.bodies) == 2, "a later incident did not post: %d" % len(posts.bodies)
            assert "health check" in posts.bodies[1], posts.bodies[1]
    finally:
        server.shutdown()


def test_unrelated_failures_in_the_window_each_speak():
    """The window is for one restart, not for any two failures close in time."""
    server, posts = _serve()
    try:
        webhook = "http://127.0.0.1:%d/slack" % server.server_address[1]
        with tempfile.TemporaryDirectory() as tmp:
            data = pathlib.Path(tmp) / "data"
            assert _record(data, UNIT_REASON, webhook).returncode == 0
            result = _record(data, "the new release did not answer its health check", webhook)

            assert result.returncode == 0, result.stderr
            assert len(posts.bodies) == 2, ("a health-check failure after a restart report "
                                            "was silenced: %d message(s)" % len(posts.bodies))
    finally:
        server.shutdown()


def test_a_live_check_failure_is_not_posted_here():
    """The timer alerts for its own failures, so the recorder stays quiet."""
    server, posts = _serve()
    try:
        webhook = "http://127.0.0.1:%d/slack" % server.server_address[1]
        with tempfile.TemporaryDirectory() as tmp:
            data = pathlib.Path(tmp) / "data"
            result = _record(data, "live check: build/check_live.py exited 1", webhook)

            assert result.returncode == 0, result.stderr
            assert posts.bodies == [], posts.bodies
            assert "live check" in (data / "FAILED").read_text()
    finally:
        server.shutdown()


if __name__ == "__main__":
    test_one_failed_restart_sends_one_message()
    test_a_later_incident_posts_again()
    test_unrelated_failures_in_the_window_each_speak()
    test_a_live_check_failure_is_not_posted_here()
    print("ok: one recorded failure sends one Slack message")
