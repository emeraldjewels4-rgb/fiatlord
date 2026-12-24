#!/usr/bin/env python3
"""Tests for the daily backup timer and deploy/vps/backup.sh.

    python -m pytest -q test_backup_timer.py

The backup script is the real deploy/vps/backup.sh. It runs with a prefixed ROOT
against a seeded prices.sqlite. A small sqlite3 wrapper answers with Python's
sqlite3 module, so the script runs the same VACUUM INTO and proof queries the
real CLI would, also on a host that has no sqlite3 CLI.
"""
from __future__ import annotations

import os
import pathlib
import re
import sqlite3
import subprocess

ROOT = pathlib.Path(__file__).resolve().parent
DEPLOY = ROOT / "deploy" / "vps"
BACKUP = DEPLOY / "backup.sh"
SERVICE = DEPLOY / "loveriver-entangle-backup.service"
TIMER = DEPLOY / "loveriver-entangle-backup.timer"

SQLITE3_WRAPPER = """#!/usr/bin/env python3
import sqlite3
import sys

con = sqlite3.connect(sys.argv[1], isolation_level=None)
sql = " ".join(sys.argv[2:])
if "VACUUM" in sql.upper():
    start = sql.find("'")
    end = sql.rfind("'")
    target = sql[start + 1:end]
    con.execute("VACUUM INTO '" + target.replace("'", "''") + "'")
else:
    for row in con.execute(sql).fetchall():
        print("|".join(str(value) for value in row))
con.close()
"""


def make_root(tmp_path: pathlib.Path) -> tuple[pathlib.Path, pathlib.Path]:
    root = tmp_path / "root"
    (root / "opt" / "loveriver-entangle").mkdir(parents=True)
    (root / "etc").mkdir()
    (root / "var" / "lib" / "loveriver-entangle").mkdir(parents=True)
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    wrapper = bin_dir / "sqlite3"
    wrapper.write_text(SQLITE3_WRAPPER, encoding="utf-8")
    wrapper.chmod(0o755)
    return root, bin_dir


def write_env(root: pathlib.Path, **values: str) -> None:
    lines = "".join("%s=%s\n" % (key, value) for key, value in values.items())
    (root / "etc" / "loveriver-entangle.env").write_text(lines, encoding="utf-8")


def seed_db(root: pathlib.Path, row: bool = True) -> pathlib.Path:
    db = root / "var" / "lib" / "loveriver-entangle" / "prices.sqlite"
    con = sqlite3.connect(db)
    con.execute(
        "CREATE TABLE price_snapshot (id INTEGER PRIMARY KEY CHECK (id = 1), "
        "fetched_at INTEGER NOT NULL, prices TEXT NOT NULL)"
    )
    if row:
        con.execute(
            "INSERT INTO price_snapshot (id, fetched_at, prices) VALUES (1, 1700000000000, ?)",
            ('{"quotes": []}',),
        )
    con.commit()
    con.close()
    return db


def run_backup(
    root: pathlib.Path, bin_dir: pathlib.Path
) -> subprocess.CompletedProcess[str]:
    env = dict(os.environ)
    env["ROOT"] = str(root)
    env["PATH"] = str(bin_dir) + os.pathsep + env.get("PATH", "")
    return subprocess.run(
        ["bash", str(BACKUP)], env=env, capture_output=True, text=True, timeout=120
    )


def backup_dir(root: pathlib.Path) -> pathlib.Path:
    return root / "opt" / "loveriver-entangle" / "backups"


def backup_files(root: pathlib.Path) -> list[pathlib.Path]:
    directory = backup_dir(root)
    if not directory.is_dir():
        return []
    return sorted(directory.glob("loveriver-entangle-*.db"))


def test_the_bundle_ships_the_backup_script_and_units() -> None:
    """The installer and the bundle must carry the script and both units."""
    for path in (BACKUP, SERVICE, TIMER):
        assert path.is_file(), path
    assert os.access(BACKUP, os.X_OK), "backup.sh is not executable"

    bundle = (ROOT / "build" / "make_vps_bundle.py").read_text(encoding="utf-8")
    for name in (BACKUP.name, SERVICE.name, TIMER.name):
        assert '"%s"' % name in bundle, name

    installer = (DEPLOY / "install.sh").read_text(encoding="utf-8")
    assert '"$opt_dir/backup.sh"' in installer
    assert 'bash "$here/backup.sh"' in installer
    for name in (SERVICE.name, TIMER.name):
        assert name in installer, name
    assert "systemctl enable --now loveriver-entangle-backup.timer" in installer


def test_the_units_run_it_daily_and_alert_on_failure() -> None:
    """A daily timer, a missed run caught at boot, and a failed run reported."""
    timer = TIMER.read_text(encoding="utf-8")
    assert "OnCalendar=daily" in timer
    assert "Persistent=true" in timer
    assert "Unit=loveriver-entangle-backup.service" in timer
    assert "WantedBy=timers.target" in timer

    service = SERVICE.read_text(encoding="utf-8")
    assert "Type=oneshot" in service
    assert "EnvironmentFile=-/etc/loveriver-entangle.env" in service
    assert "ExecStart=/opt/loveriver-entangle/backup.sh" in service
    assert "OnFailure=loveriver-entangle-alert.service" in service


def test_a_daily_backup_is_made_proved_and_copied(tmp_path: pathlib.Path) -> None:
    root, bin_dir = make_root(tmp_path)
    mirror = root / "mnt" / "offbox"
    mirror.mkdir(parents=True)
    write_env(root, BACKUP_COPY_DIR=str(mirror))
    seed_db(root)

    done = run_backup(root, bin_dir)
    out = done.stdout + done.stderr
    assert done.returncode == 0, out

    files = backup_files(root)
    assert len(files) == 1, files
    backup = files[0]
    assert re.fullmatch(r"loveriver-entangle-\d{8}T\d{6}\.db", backup.name), backup.name
    assert "checked the backup: quick_check ok, the price row is there" in out
    assert ("copied the backup to %s/%s" % (mirror, backup.name)) in out
    assert "backed up " in out and str(backup) in out
    assert not list(backup_dir(root).glob("*.part")), "a .part file was left behind"

    copied = mirror / backup.name
    assert copied.is_file(), "the mirror has no copy"
    assert copied.read_bytes() == backup.read_bytes(), "the copy differs from the backup"
    con = sqlite3.connect(backup)
    row = con.execute(
        "select count(*) from price_snapshot where id = 1 and length(prices) > 0"
    ).fetchone()
    con.close()
    assert row == (1,), "the backup does not hold the price row"


def test_the_backup_keeps_the_last_five(tmp_path: pathlib.Path) -> None:
    root, bin_dir = make_root(tmp_path)
    seed_db(root)
    directory = backup_dir(root)
    directory.mkdir(parents=True)
    old = []
    for day in range(1, 6):
        path = directory / ("loveriver-entangle-2026010%dT000000.db" % day)
        path.write_bytes(b"old")
        old.append(path)

    done = run_backup(root, bin_dir)
    assert done.returncode == 0, done.stdout + done.stderr
    names = sorted(p.name for p in backup_files(root))
    assert len(names) == 5, names
    assert old[0].name not in names, "the oldest backup was kept"
    fresh = [name for name in names if name not in {p.name for p in old}]
    assert len(fresh) == 1, names


def test_the_mirror_keeps_the_last_five_and_other_files(tmp_path: pathlib.Path) -> None:
    root, bin_dir = make_root(tmp_path)
    mirror = root / "mnt" / "offbox"
    mirror.mkdir(parents=True)
    write_env(root, BACKUP_COPY_DIR=str(mirror))
    seed_db(root)
    old = []
    for day in range(1, 6):
        path = mirror / ("loveriver-entangle-2026010%dT000000.db" % day)
        path.write_bytes(b"old")
        old.append(path)
    unrelated = mirror / "notes.txt"
    unrelated.write_text("keep me", encoding="utf-8")

    done = run_backup(root, bin_dir)
    out = done.stdout + done.stderr
    assert done.returncode == 0, out
    names = sorted(p.name for p in mirror.glob("loveriver-entangle-*.db"))
    assert len(names) == 5, names
    assert old[0].name not in names, "the oldest mirror copy was kept"
    fresh = [name for name in names if name not in {p.name for p in old}]
    assert len(fresh) == 1, names
    assert (mirror / fresh[0]).read_bytes() == (backup_dir(root) / fresh[0]).read_bytes()
    assert unrelated.read_text(encoding="utf-8") == "keep me"


def test_a_backup_without_a_price_row_fails_and_leaves_no_file(
    tmp_path: pathlib.Path,
) -> None:
    root, bin_dir = make_root(tmp_path)
    seed_db(root, row=False)

    done = run_backup(root, bin_dir)
    out = done.stdout + done.stderr
    assert done.returncode == 1, out
    assert "is not proven" in out, out
    assert "price row(s) with prices" in out, out
    assert backup_files(root) == [], backup_files(root)
    assert not list(backup_dir(root).glob("loveriver-entangle-*")), "a file was left behind"


def test_a_missing_mirror_fails_the_backup(tmp_path: pathlib.Path) -> None:
    root, bin_dir = make_root(tmp_path)
    absent = root / "mnt" / "offbox-not-mounted"
    write_env(root, BACKUP_COPY_DIR=str(absent))
    seed_db(root)

    done = run_backup(root, bin_dir)
    out = done.stdout + done.stderr
    assert done.returncode == 1, out
    assert "BACKUP_COPY_DIR" in out and str(absent) in out, out
    assert not list(backup_dir(root).glob("*.part")), "a .part file was left behind"


def test_an_empty_or_relative_backup_copy_dir_fails(tmp_path: pathlib.Path) -> None:
    root, bin_dir = make_root(tmp_path)
    seed_db(root)
    write_env(root, BACKUP_COPY_DIR="")
    done = run_backup(root, bin_dir)
    out = done.stdout + done.stderr
    assert done.returncode == 1, out
    assert "BACKUP_COPY_DIR is empty" in out, out

    write_env(root, BACKUP_COPY_DIR="mnt/offbox")
    done = run_backup(root, bin_dir)
    out = done.stdout + done.stderr
    assert done.returncode == 1, out
    assert "BACKUP_COPY_DIR is not an absolute path" in out, out
    assert backup_files(root) == [], backup_files(root)


def test_no_database_yet_is_not_a_failure(tmp_path: pathlib.Path) -> None:
    root, bin_dir = make_root(tmp_path)

    done = run_backup(root, bin_dir)
    out = done.stdout + done.stderr
    assert done.returncode == 0, out
    assert "no database at" in out and "no backup was made" in out, out
    assert backup_files(root) == [], backup_files(root)
