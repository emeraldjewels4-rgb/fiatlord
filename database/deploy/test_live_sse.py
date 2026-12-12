#!/usr/bin/env python3
"""Local SSE harness for live.php, with a fake same-origin upstream.

The production feed is a PHP relay, so these checks run the real PHP file rather
than a Python copy of its loop. A fake upstream counts requests; the app server
serves live.php and is told (through the Host header) to fetch that upstream.
The stream cap is tested by holding the same slot locks live.php uses, avoiding
dependence on how the PHP development server schedules long-lived connections.

live.php is not in this repository: it is fiatlord's web build artifact, written
under `build/web/` on the operator's machine and gitignored there. This copy
lives here so the mirror to fiatlord cannot delete it -- fiatlord's
`.github/workflows/dashboard.yml` runs it as `database.deploy.test_live_sse`
from the mirrored `database/` directory, and that call keeps working because the
module path is unchanged. Nothing in this repository's CI runs it.

From this repository (the module is `deploy.test_live_sse`):

    PHP_BIN=/path/to/php python3 -m unittest deploy.test_live_sse -v

From a tree that has `build/web/live.php` (fiatlord, or this repository once that
artifact exists), the file is found by walking up from here, and `LIVE_PHP`
overrides the search:

    LIVE_PHP=/path/to/live.php python3 -m unittest deploy.test_live_sse -v

The suite skips with a clear reason when the PHP CLI or live.php is missing. The
15-second rotation test deliberately takes about 15 seconds. Two tests pin the
readiness tolerance: the short-pool test asks PHP for one worker fewer than the
pool and needs no signals, so the rule stays guarded where suspending a worker
is impossible; the suspended-worker test, which skips where a PHP worker cannot
be suspended (no SIGSTOP/SIGCONT, process groups or pgrep) or where PHP forks
fewer than APP_WORKERS workers, reproduces a worker that never answers.
"""

from __future__ import annotations

import contextlib
import http.client
import json
import os
import shutil
import signal
import socket
import subprocess
import tempfile
import threading
import time
import unittest
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

try:
    import fcntl
except ImportError:  # pragma: no cover - Windows has no fcntl
    fcntl = None  # type: ignore[assignment]

def _locate_live_php() -> tuple[Path, Path] | None:
    """Return (tree root, live.php) for the first build/web/live.php found.

    Searched upwards from this file rather than assuming a depth, so the same
    file works from `deploy/` here and from `database/deploy/` in fiatlord. The
    root is what live.php's own includes expect as the working directory.
    """
    override = os.environ.get("LIVE_PHP")
    if override:
        live = Path(override).expanduser().resolve()
        if live.is_file():
            return (live.parents[2] if len(live.parents) >= 3 else live.parent), live
    for parent in Path(__file__).resolve().parents:
        candidate = parent / "build" / "web" / "live.php"
        if candidate.is_file():
            return parent, candidate
    return None


def _owning_tree() -> Path:
    """The tree whose build/web/live.php this file belongs to.

    Two levels up from the file, or one more when that lands in a `database/`
    checkout -- fiatlord keeps this file at `database/deploy/`, so its root is
    the directory above `database/`. Used for the skip message when the search
    found nothing; live.php is fiatlord's artifact, not part of the deposit.
    """
    root = Path(__file__).resolve().parents[1]
    return root.parent if root.name == "database" else root


_LOCATED = _locate_live_php()
ROOT = _LOCATED[0] if _LOCATED else _owning_tree()
LIVE_PHP = _LOCATED[1] if _LOCATED else ROOT / "build" / "web" / "live.php"
LIVE_PHP_FOUND = _LOCATED is not None
# PHP's development server forks this many workers. live.php's eight slots are
# only meaningful once enough workers can accept a connection, so readiness
# waits for the pool rather than the first worker to answer /__ready.
APP_WORKERS = 12
# One worker can still be forking or busy while the rest serve /__ready, and CI
# has seen that straggler fail an otherwise healthy pool. Readiness therefore
# asks for one worker fewer than the pool, and the barrier below holds one probe
# per required worker so the straggler is excluded rather than assumed idle.
REQUIRED_WORKERS = APP_WORKERS - 1


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


class _UpstreamState:
    def __init__(self) -> None:
        self.count = 0
        self.lock = threading.Lock()
        self.delay = 0.5


class _FakeUpstream(ThreadingHTTPServer):
    daemon_threads = True

    def __init__(self, state: _UpstreamState) -> None:
        super().__init__(("127.0.0.1", 0), _UpstreamHandler)
        self.state = state
        self.port = int(self.server_address[1])


class _UpstreamHandler(BaseHTTPRequestHandler):
    server: _FakeUpstream

    def do_GET(self) -> None:  # noqa: N802 - BaseHTTPRequestHandler API
        path = self.path.split("?", 1)[0]
        if path != "/api/web9999/coins":
            self.send_error(404)
            return

        with self.server.state.lock:
            self.server.state.count += 1
            request_number = self.server.state.count

        # Keep the first request in flight long enough for the other readers to
        # arrive while the cache lock is held; they must not start their own.
        time.sleep(self.server.state.delay)
        body = json.dumps(
            {
                "ok": True,
                "source": "fake-upstream",
                "request": request_number,
                "coins": [{"chain": "bitcoin", "blocks": 1}],
            }
        ).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, format: str, *args: object) -> None:
        pass


class _PhpPoolHarness(unittest.TestCase):
    """Start a real PHP worker pool serving live.php, then check readiness."""

    ready_workers: frozenset[int] = frozenset()

    def setUp(self) -> None:
        self.php = os.environ.get("PHP_BIN") or shutil.which("php")
        if not self.php:
            self.skipTest(
                "php CLI is not installed; set PHP_BIN to run the live.php SSE harness"
            )
        if not LIVE_PHP_FOUND:
            self.skipTest(
                f"{LIVE_PHP} is not in this checkout: live.php is fiatlord's built web "
                "artifact, not part of the database deposit; set LIVE_PHP to run this "
                "harness against one"
            )

        # Registered before any resource exists so it also runs when setUp
        # fails partway through: unittest skips tearDown in that case, which
        # would otherwise leave the PHP pool running.
        self.addCleanup(self._shutdown)

        self.temp = tempfile.TemporaryDirectory(prefix="live-sse-")
        self.temp_path = Path(self.temp.name)
        self.upstream_state = _UpstreamState()
        self.upstream = _FakeUpstream(self.upstream_state)
        self.upstream_thread = threading.Thread(
            target=self.upstream.serve_forever, daemon=True
        )
        self.upstream_thread.start()

        router = self.temp_path / "router.php"
        router.write_text(
            "<?php\n"
            "$path = parse_url($_SERVER['REQUEST_URI'] ?? '/', PHP_URL_PATH);\n"
            "if ($path === '/__ready') { $hold = (int) ($_GET['hold'] ?? 0); if ($hold > 0) { usleep(min($hold, 2_000_000)); } header('Content-Type: application/json'); echo json_encode(['pid' => getmypid()]); return true; }\n"
            "if ($path === '/live.php') { require "
            + json.dumps(str(LIVE_PHP))
            + "; return true; }\n"
            "http_response_code(404);\n"
            "echo 'not found';\n"
            "return true;\n",
            encoding="utf-8",
        )

        self.app_port = _free_port()
        env = os.environ.copy()
        env["PHP_CLI_SERVER_WORKERS"] = str(self._pool_size())
        # Cache and slot lock files live under sys_get_temp_dir(). Isolate them
        # from other runs so a previous harness cannot leave a slot held.
        env["TMPDIR"] = str(self.temp_path)
        env["TMP"] = str(self.temp_path)
        env["TEMP"] = str(self.temp_path)
        self.app_log = self.temp_path / "app.log"
        self.app_log_handle = self.app_log.open("wb")
        self.app = subprocess.Popen(
            [
                self.php,
                "-d",
                "display_errors=1",
                "-d",
                "log_errors=1",
                "-S",
                f"127.0.0.1:{self.app_port}",
                str(router),
            ],
            cwd=str(ROOT),
            env=env,
            stdout=self.app_log_handle,
            stderr=subprocess.STDOUT,
            start_new_session=True,
        )
        self._wait_for_app()
        self._before_readiness()
        self._wait_for_workers()

    def _before_readiness(self) -> None:
        """Hook for tests that degrade the pool before readiness is checked."""

    def _pool_size(self) -> int:
        """How many workers PHP is told to fork; APP_WORKERS unless overridden.

        The short-pool test asks for one fewer so it can build the tolerated
        state without stopping a worker or inspecting processes.
        """
        return APP_WORKERS

    def _shutdown(self) -> None:
        """Stop whatever setUp started, including a partly built fixture."""
        app = getattr(self, "app", None)
        if app is not None and app.poll() is None:
            try:
                os.killpg(app.pid, signal.SIGTERM)
            except ProcessLookupError:
                pass
            try:
                app.wait(timeout=5)
            except subprocess.TimeoutExpired:
                try:
                    os.killpg(app.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                app.wait(timeout=5)
        log_handle = getattr(self, "app_log_handle", None)
        if log_handle is not None:
            log_handle.close()
        if getattr(self, "upstream", None) is not None:
            thread = getattr(self, "upstream_thread", None)
            if thread is not None and thread.is_alive():
                self.upstream.shutdown()
            self.upstream.server_close()
        if getattr(self, "temp", None) is not None:
            self.temp.cleanup()

    def _wait_for_app(self) -> None:
        deadline = time.monotonic() + 5
        ready = f"http://127.0.0.1:{self.app_port}/__ready"
        while time.monotonic() < deadline:
            if self.app.poll() is not None:
                break
            try:
                request = urllib.request.Request(ready, headers={"Connection": "close"})
                with urllib.request.urlopen(request, timeout=0.25) as response:
                    if response.status == 200:
                        return
            except OSError:
                time.sleep(0.05)
        self.fail(f"PHP app server did not start; log:\n{self._app_debug()}")

    def _wait_for_workers(self) -> None:
        """Wait for a genuinely idle pool, not merely one answer per worker.

        First prove enough forked workers exist by collecting REQUIRED_WORKERS
        distinct PIDs. One of the APP_WORKERS may be a straggler that has not
        accepted a connection yet; excluding it keeps a single slow worker from
        failing the job. Then send REQUIRED_WORKERS held probes at the same time
        and wait for every one to finish. The holds drain any worker still
        unwinding a readiness response; after the last probe closes, the probed
        workers are idle and the first long-lived stream cannot land on a busy
        one. The probe PIDs need not all be distinct: PHP may hand a queued probe
        to a worker that has already finished its hold. The PIDs that answered
        are kept in `ready_workers` for tests that degrade the pool deliberately.
        """
        deadline = time.monotonic() + 15
        ready = f"http://127.0.0.1:{self.app_port}/__ready"
        seen: set[int] = set()
        while time.monotonic() < deadline:
            if self.app.poll() is not None:
                break
            try:
                request = urllib.request.Request(ready, headers={"Connection": "close"})
                with urllib.request.urlopen(request, timeout=1) as response:
                    payload = json.load(response) if response.status == 200 else None
                pid = payload.get("pid") if isinstance(payload, dict) else None
                if isinstance(pid, int) and pid != self.app.pid:
                    seen.add(pid)
            except (OSError, ValueError, json.JSONDecodeError):
                pass
            if len(seen) >= REQUIRED_WORKERS:
                break
            time.sleep(0.05)
        if len(seen) < REQUIRED_WORKERS:
            self.fail(
                f"only {len(seen)}/{REQUIRED_WORKERS} PHP workers accepted readiness "
                f"(pool of {APP_WORKERS}); log:\n{self._app_debug()}"
            )
        self.ready_workers = frozenset(seen)

        # Let the final sequential probe finish closing before the barrier.
        time.sleep(0.2)
        idle_deadline = time.monotonic() + 15
        last = "no simultaneous probe completed"
        while time.monotonic() < idle_deadline:
            if self.app.poll() is not None:
                break

            results: list[tuple[int | None, str]] = []
            results_lock = threading.Lock()
            barrier = threading.Barrier(REQUIRED_WORKERS)

            def probe() -> None:
                pid: int | None = None
                error = ""
                connection = None
                try:
                    barrier.wait(timeout=5)
                    connection = http.client.HTTPConnection(
                        "127.0.0.1", self.app_port, timeout=5
                    )
                    connection.request(
                        "GET",
                        "/__ready?hold=1000000",
                        headers={"Connection": "close"},
                    )
                    response = connection.getresponse()
                    raw = response.read()
                    if response.status != 200:
                        error = f"HTTP {response.status}"
                    else:
                        payload = json.loads(raw)
                        candidate = payload.get("pid") if isinstance(payload, dict) else None
                        if isinstance(candidate, int):
                            pid = candidate
                        else:
                            error = "readiness response had no pid"
                except Exception as exc:  # noqa: BLE001 - reported by the caller
                    error = f"{type(exc).__name__}: {exc}"
                finally:
                    if connection is not None:
                        connection.close()
                    with results_lock:
                        results.append((pid, error))

            threads = [
                threading.Thread(target=probe, daemon=True)
                for _ in range(REQUIRED_WORKERS)
            ]
            for thread in threads:
                thread.start()
            for thread in threads:
                thread.join(timeout=7)
            if any(thread.is_alive() for thread in threads):
                self.fail(f"readiness probes did not finish; log:\n{self._app_debug()}")

            pids = [pid for pid, _ in results if pid is not None and pid != self.app.pid]
            errors = [error for _, error in results if error]
            if len(results) == REQUIRED_WORKERS and not errors:
                return
            last = (
                f"{len(results)}/{REQUIRED_WORKERS} probes completed, "
                f"{len(set(pids))} distinct workers; errors={errors[:3]!r}"
            )
            time.sleep(0.1)

        self.fail(
            f"PHP worker pool never became idle ({last}); log:\n{self._app_debug()}"
        )

    def _app_debug(self) -> str:
        self.app_log_handle.flush()
        try:
            return self.app_log.read_text(encoding="utf-8", errors="replace")
        except OSError as error:
            return f"could not read app log: {error}"

    def _connect(self) -> tuple[http.client.HTTPConnection, http.client.HTTPResponse]:
        connection = http.client.HTTPConnection(
            "127.0.0.1", self.app_port, timeout=25
        )
        connection.request(
            "GET",
            "/live.php?topics=coins",
            headers={
                "Host": f"127.0.0.1:{self.upstream.port}",
                "Accept": "text/event-stream",
            },
        )
        response = connection.getresponse()
        self.assertEqual(response.status, 200)
        return connection, response

    def _event_lines(self, response: http.client.HTTPResponse):
        while True:
            raw = response.readline()
            if not raw:
                return
            line = raw.decode("utf-8", errors="replace").rstrip("\r\n")
            if line:
                yield line

class LiveSseHarness(_PhpPoolHarness):
    """live.php's stream behaviour: rotation, stream cap and shared cache."""

    def test_stream_rotates_after_fifteen_seconds(self) -> None:
        started = time.monotonic()
        connection, response = self._connect()
        try:
            events = list(self._event_lines(response))
        finally:
            connection.close()
        elapsed = time.monotonic() - started

        self.assertIn("event: snapshot", events)
        self.assertIn("event: bye", events)
        self.assertIn('"reason":"rotate"', "\n".join(events))
        self.assertGreaterEqual(elapsed, 14.5, f"stream ended too early: {elapsed:.2f}s")
        self.assertLess(elapsed, 20.5, f"stream outlived its 20s hard cap: {elapsed:.2f}s")

    @contextlib.contextmanager
    def _held_stream_slots(self):
        """Hold all eight slot locks exactly as eight active readers would."""
        if fcntl is None:
            self.skipTest("fcntl is unavailable; the stream-slot cap needs file locks")
        handles = []
        try:
            for index in range(8):
                path = self.temp_path / f"loveriver-entangle-live-slot-{index}.lock"
                handle = path.open("a+")
                fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
                handles.append(handle)
            yield
        finally:
            for handle in handles:
                fcntl.flock(handle.fileno(), fcntl.LOCK_UN)
                handle.close()

    def test_eight_stream_cap_busy_retry_and_shared_upstream_read(self) -> None:
        with self._held_stream_slots():
            # All eight slots are held. The next reader must be refused at once
            # with the retry hint, not queued behind the held readers.
            started = time.monotonic()
            connection, response = self._connect()
            busy_elapsed = time.monotonic() - started
            try:
                self.assertEqual(response.getheader("Retry-After"), "10")
                busy = "\n".join(self._event_lines(response))
            finally:
                connection.close()

        self.assertLess(busy_elapsed, 2.0, "busy stream was queued instead of refused")
        self.assertIn("retry: 10000", busy)
        self.assertIn("event: bye", busy)
        self.assertIn('"reason":"busy"', busy)
        self.assertIn('"retryMs":10000', busy)

        # Three real readers exercise the shared cache. The first fetches the
        # fake upstream once; the other two wait for its cache write and must
        # not make their own requests.
        ready = [threading.Event() for _ in range(3)]
        stage = ["not started"] * 3
        stop = threading.Event()
        errors: list[str] = []
        connections: list[http.client.HTTPConnection] = []
        connections_lock = threading.Lock()

        def hold_stream(index: int) -> None:
            connection = None
            try:
                stage[index] = "connecting"
                connection, response = self._connect()
                stage[index] = "waiting for first event"
                with connections_lock:
                    connections.append(connection)
                for line in self._event_lines(response):
                    if line.startswith("event: "):
                        event = line.removeprefix("event: ").strip()
                        if event != "snapshot":
                            errors.append(
                                f"stream {index}: first event was {event!r}, not snapshot"
                            )
                        ready[index].set()
                        break
                stop.wait(timeout=20)
            except Exception as error:  # noqa: BLE001 - surfaced in the test thread
                errors.append(f"stream {index}: {type(error).__name__}: {error}")
                stage[index] = f"error: {type(error).__name__}: {error}"
                ready[index].set()

        workers = [
            threading.Thread(target=hold_stream, args=(index,), daemon=True)
            for index in range(3)
        ]
        for worker in workers:
            worker.start()
            # Keep the readers inside the 0.5 s upstream window, but do not let
            # the kernel hand two fresh connections to one PHP worker at once.
            time.sleep(0.05)

        try:
            for index, event in enumerate(ready):
                self.assertTrue(
                    event.wait(timeout=10),
                    f"stream {index} never started (stage: {stage[index]!r}, "
                    f"all stages: {stage!r}); app log:\n{self._app_debug()}",
                )
            self.assertEqual(errors, [])

            with self.upstream_state.lock:
                requests = self.upstream_state.count
            self.assertEqual(
                requests,
                1,
                f"expected one shared upstream read, got {requests}",
            )
        finally:
            stop.set()
            for worker in workers:
                worker.join(timeout=5)
            with connections_lock:
                for connection in connections:
                    connection.close()


class ShortPoolHarness(_PhpPoolHarness):
    """Readiness must still succeed when PHP forks one worker fewer.

    CI's straggler is a worker that never serves. This reproduces its effect
    without SIGSTOP, SIGCONT, process groups or pgrep: PHP is asked for
    APP_WORKERS - 1 workers, so exactly REQUIRED_WORKERS can answer, and setup
    succeeds only because readiness asks for one fewer than the pool. With the
    full count restored it times out and fails, which is the regression this
    guards. A PHP build that forked more workers than it was asked for would
    weaken it; the suspended-worker test remains the check on a real straggler.
    """

    def _pool_size(self) -> int:
        return APP_WORKERS - 1

    def test_setup_succeeds_with_one_fewer_worker(self) -> None:
        self.assertEqual(
            len(self.ready_workers),
            REQUIRED_WORKERS,
            f"readiness recorded {len(self.ready_workers)} of the "
            f"{APP_WORKERS - 1} workers PHP forked: {sorted(self.ready_workers)}",
        )


class ReadinessToleranceHarness(_PhpPoolHarness):
    """Readiness must still succeed when the pool is one worker short.

    This is CI's straggler at its worst: a forked worker that never serves,
    here stopped with SIGSTOP so it cannot answer /__ready at all. The pool is
    degraded to exactly REQUIRED_WORKERS answering workers, so setup succeeds
    only because readiness tolerates the missing worker; a harness that waited
    for the whole pool would fail here instead. Where PHP forks fewer than
    APP_WORKERS workers the state cannot be built, so the test skips rather
    than failing; a readiness regression still fails it.
    """

    def setUp(self) -> None:
        if (
            not hasattr(signal, "SIGSTOP")
            or not hasattr(signal, "SIGCONT")
            or not hasattr(os, "killpg")
        ):
            self.skipTest(
                "this platform cannot suspend a PHP worker (no SIGSTOP/SIGCONT or "
                "process groups), so the readiness tolerance cannot be exercised"
            )
        if shutil.which("pgrep") is None:
            self.skipTest(
                "pgrep is not installed, so the PHP worker processes cannot be found "
                "to suspend one"
            )
        self.suspended: list[int] = []
        super().setUp()

    def _resume_suspended(self) -> None:
        # A stopped worker holds SIGTERM until it runs again; resume them so the
        # pool shuts down normally with the rest of its process group.
        for pid in getattr(self, "suspended", []):
            try:
                os.kill(pid, signal.SIGCONT)
            except ProcessLookupError:
                pass
        self.suspended = []

    def _before_readiness(self) -> None:
        """Stop the workers that leave only REQUIRED_WORKERS able to answer."""
        # Registered after the pool shutdown cleanup, so it runs first even if
        # readiness fails with a worker still stopped.
        self.addCleanup(self._resume_suspended)
        deadline = time.monotonic() + 10
        workers: list[int] = []
        while time.monotonic() < deadline:
            if self.app.poll() is not None:
                break
            workers = self._pool_workers()
            if len(workers) >= APP_WORKERS:
                break
            time.sleep(0.05)
        if len(workers) < APP_WORKERS:
            # Without the whole pool there is no straggler to reproduce: every
            # worker could answer and readiness would prove nothing.
            self.skipTest(
                f"PHP forked {len(workers)} of {APP_WORKERS} workers, so the "
                f"{REQUIRED_WORKERS}-of-{APP_WORKERS} pool state cannot be built"
            )

        # PHP can fork an extra worker above PHP_CLI_SERVER_WORKERS, so stop
        # whatever leaves exactly the tolerated count answering: one worker on
        # a pool of APP_WORKERS.
        for pid in workers[REQUIRED_WORKERS:]:
            self.suspended.append(pid)
            os.kill(pid, signal.SIGSTOP)

    def _pool_workers(self) -> list[int]:
        """The PHP development server's forked worker PIDs."""
        result = subprocess.run(
            ["pgrep", "-P", str(self.app.pid)],
            capture_output=True,
            text=True,
            check=False,
        )
        if result.returncode not in (0, 1):  # 1 is an empty pool, still forking
            self.fail(
                f"pgrep -P {self.app.pid} failed: {result.stderr.strip()}; "
                f"log:\n{self._app_debug()}"
            )
        return [int(line) for line in result.stdout.split() if line.isdigit()]

    def test_setup_succeeds_with_a_suspended_worker(self) -> None:
        self.assertNotEqual(self.suspended, [], "no worker was suspended")
        self.assertEqual(
            len(self.ready_workers),
            REQUIRED_WORKERS,
            f"readiness accepted {len(self.ready_workers)} of {APP_WORKERS} workers "
            f"with {len(self.suspended)} suspended: {sorted(self.ready_workers)}",
        )
        for pid in self.suspended:
            self.assertNotIn(
                pid,
                self.ready_workers,
                "a suspended worker answered readiness, so nothing was reproduced",
            )


if __name__ == "__main__":
    unittest.main()
