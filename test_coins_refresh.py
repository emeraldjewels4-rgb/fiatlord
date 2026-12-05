#!/usr/bin/env python3
"""Local mock test for coins_refresh.py; no production endpoint is contacted."""

from __future__ import annotations

import io
import json
import threading
import unittest
from contextlib import redirect_stderr, redirect_stdout
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import coins_refresh


class _RefreshHandler(BaseHTTPRequestHandler):
    def do_POST(self) -> None:  # noqa: N802 - BaseHTTPRequestHandler API
        length = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(length)
        self.server.requests.append(  # type: ignore[attr-defined]
            {
                "method": "POST",
                "path": self.path,
                "refresh_token": self.headers.get("X-Web9999-Token"),
                "authorization": self.headers.get("Authorization"),
                "content_type": self.headers.get("Content-Type"),
                "body": body,
            }
        )
        response = json.dumps(
            {"ok": True, "refreshed": 17, "refused": 0, "count": 17}
        ).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(response)))
        self.end_headers()
        self.wfile.write(response)

    def log_message(self, format: str, *args: object) -> None:
        pass


class _MockServer(ThreadingHTTPServer):
    daemon_threads = True

    def __init__(self) -> None:
        super().__init__(("127.0.0.1", 0), _RefreshHandler)
        self.requests: list[dict[str, object]] = []


class CoinsRefreshTest(unittest.TestCase):
    def setUp(self) -> None:
        self.server = _MockServer()
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}/api/web9999/coins.php"

    def tearDown(self) -> None:
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=5)

    def run_main(
        self, environ: dict[str, str], *extra_args: str
    ) -> tuple[int, str, str]:
        out = io.StringIO()
        err = io.StringIO()
        with redirect_stdout(out), redirect_stderr(err):
            code = coins_refresh.main(
                ["--url", self.url, "--timeout", "2", *extra_args], environ
            )
        return code, out.getvalue(), err.getvalue()

    def test_missing_token_fails_before_any_request(self) -> None:
        code, out, err = self.run_main({})

        self.assertEqual(code, 2)
        self.assertEqual(out, "")
        self.assertIn(coins_refresh.TOKEN_ENV, err)
        self.assertIn("refusing to POST", err)
        self.assertEqual(self.server.requests, [], "no request may be made without a token")

    def test_posts_token_to_the_mock_endpoint(self) -> None:
        code, out, err = self.run_main({coins_refresh.TOKEN_ENV: "test-token"})

        self.assertEqual(code, 0, err)
        self.assertIn("coin refresh accepted: HTTP 200 (17 refreshed, 0 refused, 17 rows)", out)
        self.assertEqual(len(self.server.requests), 1)
        request = self.server.requests[0]
        self.assertEqual(request["method"], "POST")
        self.assertEqual(request["path"], "/api/web9999/coins.php")
        self.assertEqual(request["refresh_token"], "test-token")
        self.assertIsNone(request["authorization"])
        self.assertIsNone(request["content_type"])
        self.assertEqual(request["body"], b"")

    def test_chain_option_appends_query_to_the_endpoint(self) -> None:
        code, out, err = self.run_main(
            {coins_refresh.TOKEN_ENV: "test-token"}, "--chain=bitcoin"
        )

        self.assertEqual(code, 0, err)
        self.assertIn("coin refresh accepted: HTTP 200", out)
        self.assertEqual(len(self.server.requests), 1)
        request = self.server.requests[0]
        self.assertEqual(request["path"], "/api/web9999/coins.php?chain=bitcoin")
        self.assertEqual(request["refresh_token"], "test-token")
        self.assertEqual(request["body"], b"")


if __name__ == "__main__":
    unittest.main()
