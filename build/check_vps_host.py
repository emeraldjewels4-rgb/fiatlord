#!/usr/bin/env python3.12
"""Build the VPS bundle, boot it, and assert what the host actually serves.

`check_vps_shims.py` proves the Worker's binding calls are implemented by the
shims. That is a static reading of the source: it cannot tell whether the Node
host starts, whether `node:sqlite` opens the store, or whether the cache headers
the dashboard depends on come back at runtime. This check answers those by
running it:

    python build/check_vps_host.py

It first reads the stamp inside the tarball already on disk
(`build/loveriver-entangle-vps.tar.gz` -> `BUILD.json`) and fails if that bundle predates
the checkout, then rebuilds `build/vps-stage` from the checkout (never from a
bundle lying around), starts `build/vps-stage/server.mjs` on loopback with a
throwaway `DATA_DIR`, and asserts the contract production serves:

  /api/version             worker stamp, asset id, DB bound
  /                        the shell, 200 text/html, no-cache
  /assets/<pinned>.js      200 immutable, exact published bytes, 304 on the ETag
  /api/coinspot/sell|buy   501 JSON, not the shell

A stale bundle is a failure here, not a note. The rebuild below would silently
correct an out-of-date tarball, so the recorded worker stamp and shell digest
are compared with the current checkout *before* it runs; a bundle that was
never rebuilt fails instead of being replaced. After the rebuild the staged
Worker and shell are compared with their sources again. Exit 0 only when every
assertion held and the process stayed up.
"""

from __future__ import annotations

import hashlib
import json
import os
import pathlib
import re
import shutil
import socket
import subprocess
import sys
import tarfile
import tempfile
import time
import urllib.error
import urllib.request

ROOT = pathlib.Path(__file__).resolve().parents[1]
BUILD = ROOT / "build"
STAGE = BUILD / "vps-stage"
WORKER = BUILD / "site-loveriver-entangle.worker.js"
# make_vps_bundle ships the esbuild bundle when it exists (the Worker imports
# @supabase/supabase-js), so the staged copy is compared with that file.
BUNDLE = BUILD / "site-loveriver-entangle.worker.bundle.js"
SHIPPED = BUNDLE if BUNDLE.is_file() else WORKER
WEB = BUILD / "web"
SERVER = STAGE / "server.mjs"
TARBALL = BUILD / "loveriver-entangle-vps.tar.gz"

# The lifetimes the Worker sets and the dashboard is built around. Spelled out
# rather than imported: the point is to catch the Worker or a shim changing
# them, which a shared constant would hide.
IMMUTABLE = "public, max-age=31536000, immutable"
SHELL_CACHE = "no-cache"

BOOT_TIMEOUT = 30.0
REQUEST_TIMEOUT = 15.0

failures: list[str] = []


def fail(message: str) -> None:
    failures.append(message)
    print(f"FAIL {message}")


def ok(message: str) -> None:
    print(f"ok   {message}")


def sha256(path: pathlib.Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def tail(text: str, lines: int = 25) -> str:
    kept = [line for line in text.strip().splitlines() if line.strip()][-lines:]
    return "\n".join("     " + line for line in kept)


def check_tarball_stamp(expected_worker: str) -> bool:
    """The tarball on disk must be this checkout's build, not an earlier one.

    `build_bundle()` below would overwrite a stale tarball without complaint,
    which hides the case this exists for: the Worker or the shell was edited,
    the host check was run, and the bundle from before the edit is what gets
    copied to the VPS. The stamp is read out of the tarball itself, so an
    out-of-date artefact fails here rather than being quietly rebuilt.
    """
    if not TARBALL.is_file():
        ok("no bundle on disk yet; the build below creates one")
        return True

    try:
        with tarfile.open(TARBALL, "r:gz") as tar:
            recorded = json.loads(tar.extractfile("BUILD.json").read())
    except (tarfile.TarError, KeyError, TypeError, json.JSONDecodeError, OSError) as exc:
        fail(f"{TARBALL.relative_to(ROOT)} has no readable BUILD.json: {exc}")
        return False

    index = WEB / "index.html"
    fresh = True
    if recorded.get("worker") != expected_worker:
        fail(
            f"bundle worker is {recorded.get('worker')!r}, checkout is "
            f"{expected_worker!r}: the bundle was never rebuilt"
        )
        fresh = False
    if not index.is_file():
        fail(f"{index.relative_to(ROOT)} is missing, so the bundle cannot be checked")
        return False
    if recorded.get("indexSha256") != sha256(index):
        fail(
            f"bundle shell indexSha256 is {recorded.get('indexSha256')!r}, "
            f"{index.relative_to(ROOT)} is {sha256(index)!r}: the bundle is stale"
        )
        fresh = False
    if fresh:
        ok(
            f"bundle stamp matches the checkout (worker {expected_worker}, "
            f"built {recorded.get('builtAt')})"
        )
    else:
        print("     rebuild: python build/make_vps_bundle.py")
    return fresh


def build_bundle() -> bool:
    """Rebuild the ignored stage from the checkout so nothing stale is booted."""
    done = subprocess.run(
        [sys.executable, str(BUILD / "make_vps_bundle.py")],
        cwd=ROOT,
        capture_output=True,
        text=True,
    )
    if done.returncode != 0:
        fail("bundle build failed")
        print(tail(done.stdout + done.stderr))
        return False
    ok("bundle built from the checkout")
    return True


def check_fresh() -> bool:
    """The built tree must be this checkout's Worker and shell, byte for byte."""
    fresh = True
    pairs = [
        (SHIPPED, STAGE / "worker.js", "worker"),
        (WEB / "index.html", STAGE / "public" / "index.html", "shell"),
    ]
    for source, staged, label in pairs:
        if not staged.is_file():
            fail(f"staged {label} missing: {staged.relative_to(ROOT)}")
            fresh = False
        elif staged.read_bytes() != source.read_bytes():
            fail(
                f"staged {label} differs from {source.relative_to(ROOT)}: "
                "the bundle is stale"
            )
            fresh = False
        else:
            ok(f"staged {label} matches {source.relative_to(ROOT)}")
    return fresh


def request(url: str, headers: dict[str, str] | None = None) -> tuple[int, dict[str, str], bytes]:
    """Return (status, lower-cased headers, body) for 4xx/5xx instead of raising."""
    req = urllib.request.Request(url, headers=headers or {})
    try:
        with urllib.request.urlopen(req, timeout=REQUEST_TIMEOUT) as res:
            return res.status, {k.lower(): v for k, v in res.headers.items()}, res.read()
    except urllib.error.HTTPError as exc:
        return exc.code, {k.lower(): v for k, v in exc.headers.items()}, exc.read()


def free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def worker_id() -> str | None:
    done = subprocess.run(
        ["node", str(BUILD / "worker-id.mjs")], cwd=ROOT, capture_output=True, text=True
    )
    if done.returncode != 0:
        fail("could not read the worker id")
        print(tail(done.stdout + done.stderr))
        return None
    return done.stdout.strip()


def assert_version(payload: bytes, assets_id: str, expected_worker: str | None) -> None:
    try:
        version = json.loads(payload)
    except json.JSONDecodeError as exc:
        fail(f"/api/version is not JSON: {exc}")
        return

    if version.get("ok") is not True:
        fail(f"/api/version ok is {version.get('ok')!r}, not true")
    if expected_worker and version.get("worker") != expected_worker:
        fail(f"/api/version worker is {version.get('worker')!r}, expected {expected_worker!r}")
    else:
        ok(f"/api/version worker {version.get('worker')}")
    if version.get("assets") != assets_id:
        fail(f"/api/version assets is {version.get('assets')!r}, expected {assets_id!r}")
    else:
        ok(f"/api/version assets {assets_id}")
    if version.get("db") != "bound":
        fail(f"/api/version db is {version.get('db')!r}, expected 'bound' (SQLite not opened)")
    else:
        ok("/api/version db bound")


def assert_shell(base: str, index_bytes: bytes, index_name: str) -> None:
    status, headers, body = request(base + "/")
    if status != 200:
        fail(f"/ answered {status}, expected 200")
        return
    content_type = headers.get("content-type", "")
    if "text/html" not in content_type:
        fail(f"/ content-type is {content_type!r}, expected the shell's text/html")
    else:
        ok(f"/ is text/html ({len(body):,} bytes)")
    if headers.get("cache-control") != SHELL_CACHE:
        fail(f"/ cache-control is {headers.get('cache-control')!r}, expected {SHELL_CACHE!r}")
    else:
        ok(f"/ cache-control {SHELL_CACHE}")
    if body != index_bytes:
        fail(f"/ body differs from {index_name}")
    else:
        ok(f"/ body is {index_name}")


def asset_path() -> str | None:
    """The bundle the shell names, read from the shell rather than hard-coded."""
    found = re.findall(r"assets/[A-Za-z0-9][A-Za-z0-9._-]*\.js", (WEB / "index.html").read_text())
    unique = sorted(set(found))
    if len(unique) != 1:
        fail(f"shell names {len(unique)} JS bundles, expected 1: {unique}")
        return None
    return "/" + unique[0]


def assert_asset(base: str, path: str) -> None:
    source = WEB / path.lstrip("/")
    if not source.is_file():
        fail(f"shell names {path}, which is not in build/web")
        return

    status, headers, body = request(base + path)
    if status != 200:
        fail(f"{path} answered {status}, expected 200")
        return
    if headers.get("cache-control") != IMMUTABLE:
        fail(f"{path} cache-control is {headers.get('cache-control')!r}, expected {IMMUTABLE!r}")
    else:
        ok(f"{path} cache-control immutable")
    if "javascript" not in headers.get("content-type", ""):
        fail(f"{path} content-type is {headers.get('content-type')!r}, expected javascript")
    if body != source.read_bytes():
        fail(f"{path} body differs from {source.relative_to(ROOT)}")
    else:
        ok(f"{path} body is {source.relative_to(ROOT)}")

    etag = headers.get("etag")
    if not etag:
        fail(f"{path} has no eTag, so a reload re-downloads the bundle")
        return
    status, headers, body = request(base + path, {"If-None-Match": etag})
    if status != 304:
        fail(f"{path} revalidation answered {status}, expected 304")
    elif headers.get("cache-control") != IMMUTABLE:
        fail(
            f"{path} 304 cache-control is {headers.get('cache-control')!r}, "
            f"expected {IMMUTABLE!r}"
        )
    elif body:
        fail(f"{path} 304 carried {len(body)} bytes of body")
    else:
        ok(f"{path} revalidates to 304 with immutable")


def assert_signing_routes(base: str, shell: bytes) -> None:
    for path in ("/api/coinspot/sell", "/api/coinspot/buy"):
        status, headers, body = request(base + path)
        if status != 501:
            fail(f"{path} answered {status}, expected 501")
            continue
        if "application/json" not in headers.get("content-type", ""):
            fail(f"{path} content-type is {headers.get('content-type')!r}, expected JSON")
        if body == shell:
            fail(f"{path} answered with the SPA shell instead of JSON")
            continue
        try:
            payload = json.loads(body)
        except json.JSONDecodeError:
            fail(f"{path} body is not JSON: {body[:80]!r}")
            continue
        if payload.get("ok") is not False or not payload.get("error"):
            fail(f"{path} JSON is {payload!r}, expected ok:false with an error")
        else:
            ok(f"{path} answers 501 JSON ({payload['error']!r})")


def main() -> int:
    print(f"python {sys.version.split()[0]}", flush=True)
    if sys.version_info[:2] != (3, 12):
        print(
            f"FAIL requires Python 3.12, got "
            f"{sys.version_info.major}.{sys.version_info.minor}"
        )
        return 1
    for tool in ("node",):
        if shutil.which(tool) is None:
            fail(f"{tool} is not on PATH; the VPS host cannot be booted")
            return 1

    expected_worker = worker_id()
    if expected_worker is None:
        return 1
    if not check_tarball_stamp(expected_worker):
        return 1
    if not build_bundle():
        return 1
    if not check_fresh():
        return 1
    if not SERVER.is_file():
        fail(f"{SERVER.relative_to(ROOT)} missing after the build")
        return 1

    index_bytes = (WEB / "index.html").read_bytes()
    assets_id = hashlib.sha256(index_bytes).hexdigest()[:12]
    port = free_port()
    base = f"http://127.0.0.1:{port}"

    workdir = pathlib.Path(tempfile.mkdtemp(prefix="loveriver-entangle-vps-check-"))
    data_dir = workdir / "data"
    data_dir.mkdir()
    log_path = workdir / "host.log"
    env = dict(os.environ)
    env.update(
        {
            "HOST": "127.0.0.1",
            "PORT": str(port),
            "DATA_DIR": str(data_dir),
            "PUBLIC_DIR": str(STAGE / "public"),
        }
    )

    with log_path.open("wb") as log:
        proc = subprocess.Popen(
            ["node", str(SERVER)],
            cwd=str(STAGE),
            env=env,
            stdin=subprocess.DEVNULL,
            stdout=log,
            stderr=subprocess.STDOUT,
        )
        try:
            version = None
            deadline = time.monotonic() + BOOT_TIMEOUT
            while time.monotonic() < deadline:
                if proc.poll() is not None:
                    fail(f"host exited with code {proc.returncode} before answering")
                    break
                try:
                    status, _, body = request(base + "/api/version")
                except (urllib.error.URLError, OSError):
                    time.sleep(0.25)
                    continue
                if status == 200:
                    version = body
                    break
                time.sleep(0.25)

            if version is None:
                if proc.poll() is None:
                    fail(f"host did not answer {base}/api/version within {BOOT_TIMEOUT:.0f}s")
            else:
                ok(f"host answering on {base}")
                assert_version(version, assets_id, expected_worker)
                assert_shell(base, index_bytes, "build/web/index.html")
                bundle = asset_path()
                if bundle:
                    assert_asset(base, bundle)
                assert_signing_routes(base, index_bytes)
                if proc.poll() is not None:
                    fail(f"host exited during the check with code {proc.returncode}")
                else:
                    ok("host stayed up for the whole check")
        finally:
            if proc.poll() is None:
                proc.terminate()
            try:
                proc.wait(timeout=10)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait(timeout=5)

    if failures:
        print("\n--- host log ---")
        print(tail(log_path.read_text(errors="replace")))
        print(f"\n{len(failures)} check(s) failed: the VPS bundle does not serve the contract.")
        shutil.rmtree(workdir, ignore_errors=True)
        return 1

    store = data_dir / "prices.sqlite"
    if not store.is_file():
        fail("the host never opened DATA_DIR/prices.sqlite")
    else:
        ok(f"snapshot store opened at {data_dir.name}/prices.sqlite")
    shutil.rmtree(workdir, ignore_errors=True)
    if failures:
        return 1
    print("\nall VPS host checks passed")
    return 0


if __name__ == "__main__":
    sys.exit(main())
