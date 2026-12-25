"""Focused live-input tests for the pre-deploy gate.

A local HTTP server supplies the coins response for both scripts/gate.py and
the shell gate (deploy/bootstrap-deploy.sh). No test contacts the public host.
"""

import http.server
import json
import os
import shutil
import socket
import subprocess
import sys
import threading
from pathlib import Path

import pytest

DATABASE_ROOT = Path(__file__).resolve().parents[1]

ROUTES = {
    "/fresh": (200, {"ok": True, "age_seconds": 10, "marker": "BODY-ONLY-fresh"}),
    "/stale": (200, {"ok": True, "age_seconds": 90000, "marker": "BODY-ONLY-stale"}),
    "/blocked": (
        503,
        {"error": "refresh is not configured", "marker": "BODY-ONLY-blocked"},
    ),
    "/body-age": (
        200,
        {
            "ts": 1700000000,
            "marker": "BODY-ONLY-body-age",
            "coins": [
                {"symbol": "NIGHTOWL", "age_seconds": 5},
                {"symbol": "OTHER", "read_at": 1699900000},
            ],
        },
    ),
    "/stale-flag": (
        200,
        {"ok": True, "stale": False, "coins": [], "marker": "BODY-ONLY-flag"},
    ),
}

CASES = [
    ("fresh", "/fresh", 0),
    ("stale", "/stale", 1),
    ("503-blocked", "/blocked", 3),
    ("unreachable", None, 3),
    ("body-age-parsing", "/body-age", 1),
    ("stale-flag-is-not-an-age", "/stale-flag", None),
]

SEEN_PATHS = []


class CoinsHandler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        path = self.path.split("?", 1)[0]
        SEEN_PATHS.append(path)
        route = ROUTES.get(path)
        if route is None:
            self.send_error(404)
            return
        status, payload = route
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, format, *args):
        pass


@pytest.fixture(scope="module")
def coins_server():
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), CoinsHandler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{server.server_address[1]}"
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=2)


@pytest.fixture(scope="module")
def gate_tree(tmp_path_factory):
    """A small checkout with the real gates and a passing selftests stub."""
    root = tmp_path_factory.mktemp("gate-live")
    shutil.copytree(DATABASE_ROOT / "deploy", root / "deploy")
    (root / "scripts").mkdir()
    for name in ("gate.py", "coins_check.py"):
        shutil.copy2(DATABASE_ROOT / "scripts" / name, root / "scripts" / name)
    (root / "scripts" / "test_coins_check.py").write_text(
        "def test_placeholder():\n    assert True\n", encoding="utf-8"
    )
    # Keep the selftests step deterministic even when pytest is not installed.
    (root / "pytest.py").write_text("import sys\nsys.exit(0)\n", encoding="utf-8")
    return root


def gate_env(url):
    env = os.environ.copy()
    for key in (
        "COINS_URL",
        "COINS_TIMEOUT",
        "COINS_HTTP_STATUS",
        "COINS_RESPONSE_BODY",
        "COINS_LOCAL_AGE",
    ):
        env.pop(key, None)
    env["COINS_URL"] = url
    env["COINS_TIMEOUT"] = "2"
    return env


def closed_local_url():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    return f"http://127.0.0.1:{port}/coins.php"


def run_gate(backend, root, url):
    command = (
        [sys.executable, "scripts/gate.py"]
        if backend == "gate.py"
        else ["./deploy/deploy", "gate"]
    )
    return subprocess.run(
        command,
        cwd=root,
        env=gate_env(url),
        capture_output=True,
        text=True,
        timeout=20,
    )


@pytest.mark.parametrize("backend", ["gate.py", "shell gate"])
@pytest.mark.parametrize(
    "name,path,expected",
    CASES,
    ids=[case[0] for case in CASES],
)
def test_gate_live_coins_input(backend, gate_tree, coins_server, name, path, expected):
    if path is None:
        url = closed_local_url()
    else:
        url = coins_server + path
        SEEN_PATHS.clear()
    if path == "/stale-flag":
        # gate.py keeps 2 for unreadable-timestamp; the shell gate maps the
        # "no timestamp provider" reading to 4 NOT RUN.
        expected = 2 if backend == "gate.py" else 4

    result = run_gate(backend, gate_tree, url)

    assert result.returncode == expected, (
        f"{backend} {name}: exit {result.returncode}, want {expected}\n"
        f"stdout:\n{result.stdout}\nstderr:\n{result.stderr}"
    )
    if path is not None:
        assert path in SEEN_PATHS, f"{backend} {name}: local server did not receive {path}"
        assert "BODY-ONLY-" not in result.stdout + result.stderr, (
            f"{backend} {name}: response body was printed in the gate log"
        )
