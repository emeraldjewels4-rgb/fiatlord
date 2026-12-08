#!/usr/bin/env python3
"""Install the shipped bundle, then upgrade it, and assert what survives.

`check_vps_host.py` boots `build/vps-stage/server.mjs` directly, so it proves the
host runs but never executes the one file a human actually runs on the VPS:
`deploy/vps/install.sh`. That script is the break-glass path. It runs under
`set -euo pipefail`, and its upgrade path deletes and replaces `public/`, so a
mistake there is the difference between a working host and a dark one.

This check uses the artefact that ships, not the stage directory:

    python build/check_vps_install.py

It rebuilds `build/fiatlord-vps.tar.gz`, extracts that tarball to a temporary
directory, and then runs the extracted `install.sh` twice with a prefixed `ROOT`
(no service user, no systemd):

  1. fresh install, then seed `var/lib/fiatlord/prices.sqlite` with a sentinel
     row and a marker in `etc/fiatlord.env`;
  2. upgrade: change the extracted worker, page and `BUILD.json`, install again.

It passes only when the second run replaces `worker.js`, `public/` and
`BUILD.json` and leaves the SQLite row and `etc/fiatlord.env` byte-for-byte
untouched. Exit 0 means the installer is safe to run over an existing host.
"""

from __future__ import annotations

import json
import os
import pathlib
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
TARBALL = BUILD / "fiatlord-vps.tar.gz"

SENTINEL_FETCHED_AT = 1_700_000_000_000
SENTINEL_PRICES = '{"sentinel":"upgrade-drill"}'
ENV_MARKER = b"\n# upgrade-drill: written by check_vps_install.py\n"

failures: list[str] = []


def fail(message: str) -> None:
    failures.append(message)
    print(f"FAIL {message}")


def ok(message: str) -> None:
    print(f"ok   {message}")


def tail(text: str, lines: int = 30) -> str:
    kept = [line for line in text.strip().splitlines() if line.strip()][-lines:]
    return "\n".join("     " + line for line in kept)


def build_bundle() -> bool:
    """Build the tarball from the checkout so the extraction is current."""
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


def expected_worker_id() -> str | None:
    done = subprocess.run(
        ["node", str(BUILD / "worker-id.mjs")],
        cwd=ROOT,
        capture_output=True,
        text=True,
    )
    if done.returncode != 0:
        fail("could not read the checkout's worker id")
        print(tail(done.stdout + done.stderr))
        return None
    return done.stdout.strip()


def extract(tarball: pathlib.Path, destination: pathlib.Path) -> bool:
    try:
        with tarfile.open(tarball, "r:gz") as tar:
            tar.extractall(destination, filter="data")
    except (tarfile.TarError, OSError) as exc:
        fail(f"could not extract {tarball.relative_to(ROOT)}: {exc}")
        return False
    ok(f"extracted {tarball.relative_to(ROOT)} to a temporary directory")
    return True


def install(bundle: pathlib.Path, root: pathlib.Path, node_bin: str) -> subprocess.CompletedProcess[str]:
    env = dict(os.environ)
    env["ROOT"] = str(root)
    env["NODE_BIN"] = node_bin
    return subprocess.run(
        ["bash", str(bundle / "install.sh")],
        cwd=str(bundle),
        env=env,
        capture_output=True,
        text=True,
        timeout=180,
    )


def check_install(done: subprocess.CompletedProcess[str], label: str) -> bool:
    if done.returncode != 0:
        fail(f"{label}: install.sh exited {done.returncode}")
        print(tail(done.stdout + done.stderr))
        return False
    ok(f"{label}: install.sh exited 0")
    return True


def same(path: pathlib.Path, expected: bytes, label: str) -> bool:
    if not path.is_file():
        fail(f"{label}: {path} is missing")
        return False
    if path.read_bytes() != expected:
        fail(f"{label}: {path.name} is not the bundle's bytes")
        return False
    ok(f"{label}: {path.name} is the bundle's bytes")
    return True


def differs(path: pathlib.Path, old: bytes, label: str) -> bool:
    if not path.is_file():
        fail(f"{label}: {path} is missing")
        return False
    if path.read_bytes() == old:
        fail(f"{label}: {path.name} was not replaced")
        return False
    ok(f"{label}: {path.name} was replaced")
    return True


def node_db(node_bin: str, db: pathlib.Path, code: str) -> subprocess.CompletedProcess[str]:
    script = (
        "import { DatabaseSync } from \"node:sqlite\";\n"
        f"const db = new DatabaseSync({json.dumps(str(db))});\n"
        f"{code}\n"
        "db.close();\n"
    )
    return subprocess.run(
        [node_bin, "--input-type=module", "-e", script],
        capture_output=True,
        text=True,
        timeout=60,
    )


def seed_row(node_bin: str, db: pathlib.Path) -> bool:
    done = node_db(
        node_bin,
        db,
        "db.exec(\"CREATE TABLE IF NOT EXISTS price_snapshot (id INTEGER PRIMARY KEY "
        "CHECK (id = 1), fetched_at INTEGER NOT NULL, prices TEXT NOT NULL);\");\n"
        "db.prepare(\"INSERT OR REPLACE INTO price_snapshot (id, fetched_at, prices) "
        f"VALUES (1, ?, ?)\").run({SENTINEL_FETCHED_AT}, {json.dumps(SENTINEL_PRICES)});",
    )
    if done.returncode != 0:
        fail("could not seed the snapshot row")
        print(tail(done.stdout + done.stderr))
        return False
    ok("seeded the snapshot row")
    return True


def read_row(node_bin: str, db: pathlib.Path) -> dict[str, object] | None:
    done = node_db(
        node_bin,
        db,
        "const row = db.prepare(\"SELECT fetched_at, prices FROM price_snapshot "
        "WHERE id = 1\").get();\n"
        "console.log(JSON.stringify(row ?? null));",
    )
    if done.returncode != 0:
        fail("could not read the snapshot row back")
        print(tail(done.stdout + done.stderr))
        return None
    try:
        return json.loads(done.stdout.strip())
    except json.JSONDecodeError as exc:
        fail(f"snapshot read did not return JSON: {exc}")
        return None


def free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def http_get(url: str) -> tuple[int | None, bytes]:
    try:
        with urllib.request.urlopen(url, timeout=5) as response:
            return response.status, response.read()
    except urllib.error.HTTPError as exc:
        return exc.code, exc.read()
    except (urllib.error.URLError, OSError):
        return None, b""


def assert_serves(installed: pathlib.Path, data_dir: pathlib.Path, expected: bytes) -> None:
    """Boot the installed host and read /: the previous tree must still serve."""
    port = free_port()
    base = f"http://127.0.0.1:{port}"
    env = dict(os.environ)
    env.update(
        {
            "HOST": "127.0.0.1",
            "PORT": str(port),
            "DATA_DIR": str(data_dir),
            "PUBLIC_DIR": str(installed / "public"),
        }
    )
    proc = subprocess.Popen(
        ["node", str(installed / "server.mjs")],
        cwd=str(installed),
        env=env,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    try:
        deadline = time.monotonic() + 20.0
        while time.monotonic() < deadline:
            if proc.poll() is not None:
                fail(
                    "failed copy: the installed host exited with "
                    f"{proc.returncode} instead of serving"
                )
                return
            status, body = http_get(base + "/")
            if status == 200:
                if body == expected:
                    ok("failed copy: the installed host still serves the previous page")
                else:
                    fail("failed copy: the host serves different bytes than the previous tree")
                return
            time.sleep(0.2)
        fail("failed copy: the installed host did not answer within 20s")
    finally:
        if proc.poll() is None:
            proc.terminate()
        try:
            proc.wait(timeout=10)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait(timeout=5)


def main() -> int:
    node_bin = shutil.which("node")
    if node_bin is None:
        fail("node is not on PATH; the bundle cannot be installed")
        return 1

    if not build_bundle() or not TARBALL.is_file():
        return 1

    expected_worker = expected_worker_id()
    if expected_worker is None:
        return 1

    workdir = pathlib.Path(tempfile.mkdtemp(prefix="fiatlord-install-check-"))
    bundle = workdir / "bundle"
    root = workdir / "root"
    bundle.mkdir()
    try:
        if not extract(TARBALL, bundle):
            return 1

        build_stamp = bundle / "BUILD.json"
        if not build_stamp.is_file():
            fail("the tarball has no BUILD.json")
            return 1
        try:
            recorded = json.loads(build_stamp.read_text())
        except json.JSONDecodeError as exc:
            fail(f"the tarball's BUILD.json is not JSON: {exc}")
            return 1
        if recorded.get("worker") != expected_worker:
            fail(
                f"the tarball's worker is {recorded.get('worker')!r}, the checkout is "
                f"{expected_worker!r}: the shipped artefact is not this checkout"
            )
            return 1
        ok(f"tarball worker matches the checkout ({expected_worker})")

        installed = root / "opt" / "fiatlord"
        public = installed / "public"
        env_file = root / "etc" / "fiatlord.env"
        unit = root / "etc" / "systemd" / "system" / "fiatlord.service"
        data_db = root / "var" / "lib" / "fiatlord" / "prices.sqlite"

        original_worker = (bundle / "worker.js").read_bytes()
        original_index = (bundle / "public" / "index.html").read_bytes()
        original_stamp = build_stamp.read_bytes()

        # --- fresh install -------------------------------------------------
        first = install(bundle, root, node_bin)
        if not check_install(first, "fresh install"):
            return 1

        if not env_file.is_file():
            fail("fresh install wrote no /etc/fiatlord.env")
            return 1
        if b"HOST=127.0.0.1" not in env_file.read_bytes():
            fail("fresh install's env file does not hold env.example's HOST")
        else:
            ok("fresh install wrote the env file")

        for path, label in (
            (installed / "server.mjs", "server"),
            (installed / "assets.mjs", "assets shim"),
            (installed / "sqlite-store.mjs", "sqlite shim"),
            (installed / "BUILD.json", "build stamp"),
            (unit, "systemd unit"),
        ):
            if path.is_file():
                ok(f"fresh install wrote {label}")
            else:
                fail(f"fresh install did not write {label}: {path}")

        same(installed / "worker.js", original_worker, "fresh install")
        same(public / "index.html", original_index, "fresh install")
        same(installed / "BUILD.json", original_stamp, "fresh install")

        if not seed_row(node_bin, data_db):
            return 1
        with env_file.open("ab") as handle:
            handle.write(ENV_MARKER)
        env_after_marker = env_file.read_bytes()
        ok("marked the env file and seeded the data directory")

        # --- upgrade -------------------------------------------------------
        # The second run installs a different bundle over the first. Mutating the
        # extracted tree is what a new tarball would do: install.sh copies from
        # $here, so these bytes are the "new build".
        with (bundle / "worker.js").open("ab") as handle:
            handle.write(b"\n// upgrade-drill: replaced worker\n")
        with (bundle / "public" / "index.html").open("ab") as handle:
            handle.write(b"\n<!-- upgrade-drill: replaced shell -->\n")
        stamp = json.loads(original_stamp)
        stamp["upgradeDrill"] = True
        build_stamp.write_text(json.dumps(stamp, indent=2) + "\n")
        upgraded_stamp = build_stamp.read_bytes()
        upgraded_worker = (bundle / "worker.js").read_bytes()
        upgraded_index = (bundle / "public" / "index.html").read_bytes()

        second = install(bundle, root, node_bin)
        if not check_install(second, "upgrade install"):
            return 1

        differs(installed / "worker.js", original_worker, "upgrade")
        same(installed / "worker.js", upgraded_worker, "upgrade")
        differs(public / "index.html", original_index, "upgrade")
        same(public / "index.html", upgraded_index, "upgrade")
        differs(installed / "BUILD.json", original_stamp, "upgrade")
        same(installed / "BUILD.json", upgraded_stamp, "upgrade")

        old_tree = installed / "public.old"
        if not (old_tree / "index.html").is_file():
            fail("upgrade did not keep the previous page tree at public.old")
        elif (old_tree / "index.html").read_bytes() != original_index:
            fail("public.old is not the tree the upgrade replaced")
        else:
            ok("upgrade kept the previous page tree at public.old")
        if (installed / "public.new").exists():
            fail("upgrade left a staged public.new behind")
        else:
            ok("upgrade left no public.new behind")

        if not env_file.is_file():
            fail("upgrade removed /etc/fiatlord.env")
        elif env_file.read_bytes() != env_after_marker:
            fail("upgrade rewrote /etc/fiatlord.env instead of leaving it alone")
        else:
            ok("upgrade left /etc/fiatlord.env byte-for-byte unchanged")

        row = read_row(node_bin, data_db)
        if row is None:
            return 1
        if row.get("fetched_at") != SENTINEL_FETCHED_AT or row.get("prices") != SENTINEL_PRICES:
            fail(f"upgrade did not preserve the snapshot row: {row!r}")
        else:
            ok("upgrade preserved the price_snapshot row")

        # --- failed copy ---------------------------------------------------
        # A copy that dies halfway must leave the previous tree serving. The
        # installer stages beside the live tree and swaps only after cp exits 0,
        # so a failure here must leave both the tree and the worker untouched.
        index_source = bundle / "public" / "index.html"
        index_source.chmod(0o000)
        try:
            if os.access(index_source, os.R_OK):
                print(
                    "note failed-copy case: skipped because this user (root) can read a "
                    "0000 file"
                )
            else:
                third = install(bundle, root, node_bin)
                if third.returncode == 0:
                    fail("failed copy: install.sh exited 0 with an unreadable page")
                else:
                    ok(f"failed copy: install.sh exited {third.returncode}")
                combined = third.stdout + third.stderr
                if "index.html" not in combined:
                    fail("failed copy: the error does not name the page it could not copy")
                else:
                    ok("failed copy: the error names the page file")
                if (public / "index.html").read_bytes() != upgraded_index:
                    fail("failed copy: the live tree changed even though the copy failed")
                else:
                    ok("failed copy: the live page is still the upgraded tree")
                if (installed / "worker.js").read_bytes() != upgraded_worker:
                    fail("failed copy: the worker changed even though the copy failed")
                else:
                    ok("failed copy: the worker was not touched")
                assert_serves(installed, root / "var" / "lib" / "fiatlord", upgraded_index)
        finally:
            index_source.chmod(0o644)

        if failures:
            return 1
        print("\nall VPS installer checks passed")
        return 0
    finally:
        shutil.rmtree(workdir, ignore_errors=True)


if __name__ == "__main__":
    sys.exit(main())
