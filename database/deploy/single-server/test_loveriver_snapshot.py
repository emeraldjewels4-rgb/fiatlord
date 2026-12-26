import json
import os
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from unittest import mock

import loveriver_snapshot as snapshot


class StubHealth(BaseHTTPRequestHandler):
    statuses = []
    default_status = 503
    requests = 0

    def do_GET(self):
        type(self).requests += 1
        status = type(self).statuses.pop(0) if type(self).statuses else type(self).default_status
        self.send_response(status)
        self.send_header("content-type", "application/json")
        self.end_headers()
        self.wfile.write(json.dumps({"status": "ok" if status == 200 else "starting"}).encode())

    def log_message(self, *args):
        pass


class LoveriverSnapshotTests(unittest.TestCase):
    def serve(self):
        server = HTTPServer(("127.0.0.1", 0), StubHealth)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        return f"http://127.0.0.1:{server.server_port}/health"

    def test_health_url(self):
        self.assertEqual(
            snapshot.health_url("http://127.0.0.1:8545/api/status"),
            "http://127.0.0.1:8545/health",
        )
        self.assertEqual(
            snapshot.health_url("http://example.test/status"),
            "http://example.test/health",
        )
        self.assertEqual(
            snapshot.health_url("https://example.test/node/api/status"),
            "https://example.test/node/health",
        )

    def test_startup_wait_seconds(self):
        with mock.patch.dict(os.environ, {"STARTUP_WAIT_SECONDS": "300"}):
            self.assertEqual(snapshot.startup_wait_seconds(), 300.0)
        with mock.patch.dict(os.environ, {"STARTUP_WAIT_SECONDS": "bad"}):
            self.assertEqual(snapshot.startup_wait_seconds(), 0.0)
        with mock.patch.dict(os.environ, {}, clear=True):
            self.assertEqual(snapshot.startup_wait_seconds(), 0.0)

    def test_wait_for_chain_recovers(self):
        health = self.serve()
        StubHealth.statuses = [503, 200]
        StubHealth.requests = 0
        with mock.patch.object(snapshot, "HEALTH", health):
            started = time.monotonic()
            ready = snapshot.wait_for_chain(2, poll_seconds=0.02)
            elapsed = time.monotonic() - started
        self.assertTrue(ready)
        self.assertGreaterEqual(StubHealth.requests, 2)
        self.assertLess(elapsed, 1.5)

    def test_wait_for_chain_times_out(self):
        health = self.serve()
        StubHealth.statuses = []
        StubHealth.default_status = 503
        StubHealth.requests = 0
        with mock.patch.object(snapshot, "HEALTH", health):
            started = time.monotonic()
            ready = snapshot.wait_for_chain(0.15, poll_seconds=0.02)
            elapsed = time.monotonic() - started
        self.assertFalse(ready)
        self.assertGreaterEqual(StubHealth.requests, 2)
        self.assertGreaterEqual(elapsed, 0.12)

    def test_wait_disabled_does_not_probe(self):
        StubHealth.requests = 0
        started = time.monotonic()
        self.assertFalse(snapshot.wait_for_chain(0))
        self.assertLess(time.monotonic() - started, 0.05)
        self.assertEqual(StubHealth.requests, 0)


if __name__ == "__main__":
    unittest.main()
