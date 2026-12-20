#!/usr/bin/env python3
"""Regression tests for build/web/nightowl.php.

    python3 test_nightowl_relay.py

A local HTTP server stands in for the chain node, and the real relay runs under
the PHP built-in server with NIGHTOWL_NODE_URL pointing at it. The tests cover
the success shape, cache hits, stale fallback, method refusal, missing URL,
wrong chain id, bad JSON, an upstream error, a timeout and the rate limit.
Nothing talks to production.
"""
from __future__ import annotations

import http.server
import json
import os
import pathlib
import shutil
import socket
import subprocess
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request

ROOT = pathlib.Path(__file__).resolve().parent
DOCROOT = ROOT / "build" / "web"
GENESIS = "000002b0839f34a9bdbb522378d25bf7f257fd2b4d22a09d99e3f903880e4942"

GOOD_STATUS = {
    "chainId": "loveriver-entangle-1",
    "height": 42,
    "genesisHash": GENESIS,
    "supply": "9998999990001000000000",
    "accounts": 9999,
    "pendingReward": "100000000",
}


def php_binary() -> str:
    candidates = [os.environ.get("NIGHTOWL_TEST_PHP", ""), shutil.which("php") or ""]
    for candidate in candidates:
        if candidate and os.path.isfile(candidate) and os.access(candidate, os.X_OK):
            return candidate
    raise unittest.SkipTest("no PHP CLI binary found; set NIGHTOWL_TEST_PHP")


def free_port() -> int:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


class Upstream:
    """A mock chain node whose answer can be changed per test."""

    def __init__(self):
        self.mode = "ok"
        self.hits = 0
        self.lock = threading.Lock()
        upstream = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *_args):
                pass

            def do_GET(self):
                if self.path != "/api/status":
                    self.send_response(404)
                    self.end_headers()
                    return
                with upstream.lock:
                    upstream.hits += 1
                    mode = upstream.mode
                if mode == "timeout":
                    time.sleep(5)
                if mode == "error":
                    self.send_response(500)
                    self.end_headers()
                    self.wfile.write(b"no")
                    return
                if mode == "badjson":
                    body = b"<html>not json</html>"
                elif mode == "wrongchain":
                    body = json.dumps({**GOOD_STATUS, "chainId": "other-chain-1"}).encode()
                else:
                    body = json.dumps(GOOD_STATUS).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                try:
                    self.wfile.write(body)
                except BrokenPipeError:
                    pass

        self.port = free_port()
        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", self.port), Handler)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    @property
    def url(self) -> str:
        return f"http://127.0.0.1:{self.port}"

    def stop(self):
        self.server.shutdown()
        self.server.server_close()


class Relay:
    """The PHP built-in server running build/web/nightowl.php."""

    def __init__(self, node_url: str | None, temp_dir: str):
        self.port = free_port()
        env = os.environ.copy()
        env["TMPDIR"] = temp_dir
        env["TMP"] = temp_dir
        env["TEMP"] = temp_dir
        if node_url is None:
            env.pop("NIGHTOWL_NODE_URL", None)
        else:
            env["NIGHTOWL_NODE_URL"] = node_url
        self.process = subprocess.Popen(
            [php_binary(), "-S", f"127.0.0.1:{self.port}", "-t", str(DOCROOT)],
            env=env,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        deadline = time.time() + 10
        while time.time() < deadline:
            try:
                with socket.create_connection(("127.0.0.1", self.port), timeout=0.2):
                    return
            except OSError:
                if self.process.poll() is not None:
                    raise RuntimeError("PHP server stopped before it was ready")
                time.sleep(0.05)
        raise RuntimeError("PHP server did not start")

    def request(self, method: str = "GET"):
        req = urllib.request.Request(f"http://127.0.0.1:{self.port}/nightowl.php", method=method)
        if method == "POST":
            req.data = b""
        try:
            with urllib.request.urlopen(req, timeout=10) as response:
                return response.status, dict(response.headers), json.loads(response.read())
        except urllib.error.HTTPError as exc:
            raw = exc.read()
            try:
                body = json.loads(raw)
            except ValueError:
                body = {"raw": raw.decode("utf-8", "replace")}
            return exc.code, dict(exc.headers), body

    def stop(self):
        self.process.terminate()
        try:
            self.process.wait(timeout=5)
        except subprocess.TimeoutExpired:
            self.process.kill()


class RelayTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.mkdtemp(prefix="nightowl-relay-test-")
        self.upstream = Upstream()
        self.relay = Relay(self.upstream.url, self.temp)
        self.addCleanup(shutil.rmtree, self.temp, ignore_errors=True)
        self.addCleanup(self.relay.stop)
        self.addCleanup(self.upstream.stop)

    def test_success_shape_and_cache(self):
        status, headers, body = self.relay.request()
        self.assertEqual(status, 200)
        self.assertEqual(headers.get("X-Nightowl-Cache"), "miss")
        self.assertTrue(body["ok"])
        self.assertEqual(body["chain"]["id"], "loveriver-entangle-1")
        self.assertEqual(body["chain"]["name"], "Loveriver Entangle")
        self.assertEqual(body["chain"]["head"], 42)
        self.assertEqual(body["chain"]["genesisHash"], GENESIS)
        self.assertEqual(body["coin"]["symbol"], "NIGHTOWL")
        self.assertEqual(body["coin"]["decimals"], 8)
        self.assertEqual(body["coin"]["supply"], "9998999990001000000000")
        self.assertEqual(body["coin"]["blockReward"], "100000000")
        self.assertEqual(body["coin"]["accounts"], 9999)
        self.assertIsInstance(body["readAt"], int)
        self.assertEqual(self.upstream.hits, 1)

        status, headers, body2 = self.relay.request()
        self.assertEqual(status, 200)
        self.assertEqual(headers.get("X-Nightowl-Cache"), "hit")
        self.assertEqual(body2, body)
        self.assertEqual(self.upstream.hits, 1, "a cached answer must not call the node again")
        self.assertIn("max-age=10", headers.get("Cache-Control", ""))

    def test_post_is_refused(self):
        status, headers, body = self.relay.request("POST")
        self.assertEqual(status, 405)
        self.assertEqual(headers.get("Allow"), "GET")
        self.assertFalse(body["ok"])
        self.assertEqual(self.upstream.hits, 0)

    def test_wrong_chain_id(self):
        self.upstream.mode = "wrongchain"
        status, _, body = self.relay.request()
        self.assertEqual(status, 503)
        self.assertFalse(body["ok"])
        self.assertIn("not the Loveriver Entangle chain", body["error"])

    def test_bad_json(self):
        self.upstream.mode = "badjson"
        status, _, body = self.relay.request()
        self.assertEqual(status, 503)
        self.assertIn("did not return JSON", body["error"])

    def test_upstream_error(self):
        self.upstream.mode = "error"
        status, _, body = self.relay.request()
        self.assertEqual(status, 503)
        self.assertIn("HTTP 500", body["error"])

    def test_upstream_timeout(self):
        self.upstream.mode = "timeout"
        started = time.time()
        status, _, body = self.relay.request()
        elapsed = time.time() - started
        self.assertEqual(status, 503)
        self.assertFalse(body["ok"])
        self.assertLess(elapsed, 9)

    def test_stale_cache_is_served_when_node_fails(self):
        status, headers, _ = self.relay.request()
        self.assertEqual(status, 200)
        self.assertEqual(headers.get("X-Nightowl-Cache"), "miss")
        cache_files = list(pathlib.Path(self.temp).glob("nightowl-cache-*.json"))
        self.assertEqual(len(cache_files), 1)
        data = json.loads(cache_files[0].read_text(encoding="utf-8"))
        data["at"] = int(time.time()) - 30
        cache_files[0].write_text(json.dumps(data), encoding="utf-8")

        self.upstream.mode = "error"
        status, headers, body = self.relay.request()
        self.assertEqual(status, 200)
        self.assertEqual(headers.get("X-Nightowl-Cache"), "stale")
        self.assertTrue(body["ok"])
        self.assertEqual(body["chain"]["head"], 42)

    def test_stale_cache_expires(self):
        self.relay.request()
        cache_file = next(pathlib.Path(self.temp).glob("nightowl-cache-*.json"))
        data = json.loads(cache_file.read_text(encoding="utf-8"))
        data["at"] = int(time.time()) - 600
        cache_file.write_text(json.dumps(data), encoding="utf-8")
        self.upstream.mode = "error"
        status, _, body = self.relay.request()
        self.assertEqual(status, 503)
        self.assertIn("HTTP 500", body["error"])

    def test_rate_limit(self):
        codes = []
        for _ in range(61):
            status, headers, body = self.relay.request()
            codes.append(status)
            if status == 429:
                self.assertGreaterEqual(int(headers.get("Retry-After", "0")), 1)
                self.assertFalse(body["ok"])
                break
        self.assertIn(429, codes)
        self.assertEqual(len(codes), 61)


class UnconfiguredTests(unittest.TestCase):
    def test_missing_node_url(self):
        temp = tempfile.mkdtemp(prefix="nightowl-relay-test-")
        relay = Relay(None, temp)
        try:
            status, headers, body = relay.request()
            self.assertEqual(status, 503)
            self.assertIn("no-store", headers.get("Cache-Control", ""))
            self.assertIn("NIGHTOWL_NODE_URL", body["error"])
        finally:
            relay.stop()
            shutil.rmtree(temp, ignore_errors=True)


if __name__ == "__main__":
    unittest.main(verbosity=2)
