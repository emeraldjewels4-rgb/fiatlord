#!/usr/bin/env python3.12
"""Prove deploy/vps/migrate.sh moves an old-name install to the new names.

A host installed before the rename keeps its database, its backups and its env
file under paths that the new installer never looks at. `migrate.sh` is the one
step that moves them, and a mistake there loses the only copy of the data, so it
is checked the same way the installer is: with a prefixed `ROOT`, no service and
no service user.

    python build/check_vps_migrate.py

The check builds an old-name tree under a temporary `ROOT`:

    opt/fiatlord/releases/<id>/     two releases, current and previous links
    opt/fiatlord/backups/*.db       a backup taken before the rename
    var/lib/fiatlord/prices.sqlite  the live database, with its WAL file
    var/lib/fiatlord/FAILED         the failure trace
    etc/fiatlord.env                HOST, PORT, PUBLIC_DIR, DATA_DIR, BACKUP_COPY_DIR
    etc/systemd/system/fiatlord*.service

then runs `migrate.sh` with `ROOT` set and asserts the bytes arrive under the new
names, the old paths are gone, the env file is rewritten, the old units are
removed and a second run changes nothing. It also asserts the refusal when a
new-name install is already present.
"""

from __future__ import annotations

import os
import pathlib
import shutil
import subprocess
import sys
import tempfile

ROOT = pathlib.Path(__file__).resolve().parents[1]
MIGRATE = ROOT / "deploy" / "vps" / "migrate.sh"

failures = 0


def ok(message: str) -> None:
    print(f"ok   {message}", flush=True)


def fail(message: str) -> None:
    global failures
    failures += 1
    print(f"FAIL {message}", flush=True)


def tail(text: str, lines: int = 12) -> str:
    return "\n".join(text.strip().splitlines()[-lines:])


def migrate(root: pathlib.Path) -> subprocess.CompletedProcess[str]:
    env = dict(os.environ)
    env["ROOT"] = str(root)
    return subprocess.run(
        ["bash", str(MIGRATE)],
        cwd=str(MIGRATE.parent),
        env=env,
        capture_output=True,
        text=True,
        timeout=120,
    )


ENV_FILE = b"""# /etc/fiatlord.env
HOST=127.0.0.1
PORT=8790
PUBLIC_DIR=/opt/fiatlord/current/public
DATA_DIR=/var/lib/fiatlord
BACKUP_COPY_DIR=/mnt/offbox/fiatlord
"""


def build_old_root(root: pathlib.Path) -> dict[str, bytes]:
    """Write the old-name tree and return the bytes each piece must keep."""
    opt = root / "opt" / "fiatlord"
    data = root / "var" / "lib" / "fiatlord"
    units = root / "etc" / "systemd" / "system"
    for path in (opt / "releases" / "old-a", opt / "releases" / "old-b", data, units):
        path.mkdir(parents=True, exist_ok=True)

    payload = {
        "database": b"SQLite format 3\x00 old database bytes\n",
        "wal": b"old wal bytes\n",
        "backup": b"old backup bytes\n",
        "failure": b"2026-01-01T00:00:00Z the fiatlord unit stopped or failed\n",
        "log": b"2026-01-01T00:00:00Z the fiatlord unit stopped or failed\n",
        "worker": b"// old release worker\n",
        "service": b"[Unit]\nDescription=FiatLord dashboard\n",
        "alert": b"[Unit]\nDescription=FiatLord failure alert\n",
    }

    (data / "prices.sqlite").write_bytes(payload["database"])
    (data / "prices.sqlite-wal").write_bytes(payload["wal"])
    (data / "FAILED").write_bytes(payload["failure"])
    (data / "failures.log").write_bytes(payload["log"])
    (opt / "backups").mkdir(exist_ok=True)
    (opt / "backups" / "fiatlord-20260101T000000.db").write_bytes(payload["backup"])
    (opt / "releases" / "old-a" / "worker.js").write_bytes(payload["worker"])
    (opt / "releases" / "old-b" / "worker.js").write_bytes(payload["worker"])
    os.symlink("releases/old-a", opt / "current")
    os.symlink("releases/old-b", opt / "previous")
    (root / "etc").mkdir(exist_ok=True)
    (root / "etc" / "fiatlord.env").write_bytes(ENV_FILE)
    (units / "fiatlord.service").write_bytes(payload["service"])
    (units / "fiatlord-alert.service").write_bytes(payload["alert"])
    return payload


def env_values(path: pathlib.Path) -> dict[str, str]:
    values: dict[str, str] = {}
    for line in path.read_text().splitlines():
        if "=" in line and not line.lstrip().startswith("#"):
            key, _, value = line.partition("=")
            values[key.strip()] = value.strip()
    return values


def migration_phase(workdir: pathlib.Path) -> None:
    root = workdir / "root"
    (root / "opt").mkdir(parents=True)
    (root / "var" / "lib").mkdir(parents=True)
    (root / "etc").mkdir(parents=True)
    payload = build_old_root(root)

    done = migrate(root)
    combined = done.stdout + done.stderr
    if done.returncode != 0:
        fail(f"migrate: migrate.sh exited {done.returncode}")
        print(tail(combined))
        return
    ok("migrate: migrate.sh exited 0")

    data = root / "var" / "lib" / "loveriver-entangle"
    for name, key in (("prices.sqlite", "database"), ("prices.sqlite-wal", "wal"),
                      ("FAILED", "failure"), ("failures.log", "log")):
        path = data / name
        if path.is_file() and path.read_bytes() == payload[key]:
            ok(f"migrate: {name} arrived under the new data directory")
        else:
            fail(f"migrate: {name} is missing or changed under {data}")

    if (root / "var" / "lib" / "fiatlord").exists():
        fail("migrate: the old data directory is still there")
    else:
        ok("migrate: the old data directory is gone")

    opt = root / "opt" / "loveriver-entangle"
    backup = opt / "backups" / "fiatlord-20260101T000000.db"
    if backup.is_file() and backup.read_bytes() == payload["backup"]:
        ok("migrate: the backup arrived under the new install directory")
    else:
        fail("migrate: the backup is missing or changed")
    if (root / "opt" / "fiatlord").exists():
        fail("migrate: the old install directory is still there")
    else:
        ok("migrate: the old install directory is gone")
    if any((opt / link).is_symlink() or (opt / link).exists() for link in ("current", "previous")):
        fail("migrate: the old current/previous links were left behind")
    else:
        ok("migrate: the old current/previous links are gone")

    env_file = root / "etc" / "loveriver-entangle.env"
    if not env_file.is_file():
        fail("migrate: no /etc/loveriver-entangle.env")
    else:
        ok("migrate: wrote /etc/loveriver-entangle.env")
        values = env_values(env_file)
        if values.get("DATA_DIR") == "/var/lib/loveriver-entangle":
            ok("migrate: DATA_DIR names the new data directory")
        else:
            fail(f"migrate: DATA_DIR is {values.get('DATA_DIR')!r}")
        if values.get("PUBLIC_DIR") == "/opt/loveriver-entangle/current/public":
            ok("migrate: PUBLIC_DIR names the new install directory")
        else:
            fail(f"migrate: PUBLIC_DIR is {values.get('PUBLIC_DIR')!r}")
        for key, want in (("HOST", "127.0.0.1"), ("PORT", "8790"),
                          ("BACKUP_COPY_DIR", "/mnt/offbox/fiatlord")):
            if values.get(key) == want:
                ok(f"migrate: {key} kept its value")
            else:
                fail(f"migrate: {key} is {values.get(key)!r}, expected {want!r}")
        if oct(env_file.stat().st_mode & 0o777) == "0o640":
            ok("migrate: the env file is 0640")
        else:
            fail(f"migrate: the env file is {oct(env_file.stat().st_mode & 0o777)}")

    if (root / "etc" / "fiatlord.env").exists():
        fail("migrate: the old env file is still there")
    else:
        ok("migrate: the old env file is gone")

    units = root / "etc" / "systemd" / "system"
    if (units / "fiatlord.service").exists() or (units / "fiatlord-alert.service").exists():
        fail("migrate: an old unit is still installed")
    else:
        ok("migrate: the old units are gone")

    # A second run must not touch anything.
    before = {p: p.read_bytes() for p in sorted(root.rglob("*")) if p.is_file()}
    again = migrate(root)
    combined = again.stdout + again.stderr
    if again.returncode != 0:
        fail(f"migrate: the second run exited {again.returncode}")
        print(tail(combined))
    elif "nothing to migrate" not in combined:
        fail("migrate: the second run did not say there is nothing to migrate")
        print(tail(combined))
    else:
        ok("migrate: a second run is a no-op")
    after = {p: p.read_bytes() for p in sorted(root.rglob("*")) if p.is_file()}
    if before == after:
        ok("migrate: the second run changed no file")
    else:
        fail("migrate: the second run changed files")


def refusal_phase(workdir: pathlib.Path) -> None:
    """A new-name install must not be merged with an old one."""
    root = workdir / "root-refusal"
    (root / "opt").mkdir(parents=True)
    (root / "var" / "lib").mkdir(parents=True)
    (root / "etc").mkdir(parents=True)
    build_old_root(root)
    (root / "etc" / "loveriver-entangle.env").write_text("HOST=127.0.0.1\n")

    done = migrate(root)
    combined = done.stdout + done.stderr
    if done.returncode == 0:
        fail("migrate refusal: migrate.sh merged two installs")
        print(tail(combined))
    elif "refusing to merge two installs" not in combined:
        fail("migrate refusal: the refusal does not say why it stopped")
        print(tail(combined))
    else:
        ok("migrate refusal: migrate.sh refused a host that already has the new names")
    if (root / "var" / "lib" / "fiatlord" / "prices.sqlite").is_file():
        ok("migrate refusal: it moved nothing")
    else:
        fail("migrate refusal: it moved the database anyway")


def main() -> int:
    print(f"python {sys.version.split()[0]}", flush=True)
    if sys.version_info[:2] != (3, 12):
        print(
            f"FAIL requires Python 3.12, got "
            f"{sys.version_info.major}.{sys.version_info.minor}"
        )
        return 1
    if not MIGRATE.is_file():
        fail(f"{MIGRATE.relative_to(ROOT)} is missing")
        return 1

    workdir = pathlib.Path(tempfile.mkdtemp(prefix="loveriver-entangle-migrate-check-"))
    try:
        migration_phase(workdir)
        refusal_phase(workdir)
    finally:
        shutil.rmtree(workdir, ignore_errors=True)

    if failures:
        print(f"\n{failures} check(s) failed")
        return 1
    print("\nall migrate.sh checks passed")
    return 0


if __name__ == "__main__":
    sys.exit(main())
