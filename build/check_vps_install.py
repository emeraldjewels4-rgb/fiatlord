#!/usr/bin/env python3.12
"""Install the shipped bundle, then upgrade it, and assert what survives.

`check_vps_host.py` boots `build/vps-stage/server.mjs` directly, so it proves the
host runs but never executes the one file a human actually runs on the VPS:
`deploy/vps/install.sh`. That script is the break-glass path. It runs under
`set -euo pipefail`, and its upgrade path deletes and replaces `public/`, so a
mistake there is the difference between a working host and a dark one.

This check uses the artefact that ships, not the stage directory:

    python build/check_vps_install.py

It rebuilds `build/loveriver-entangle-vps.tar.gz`, extracts that tarball to a temporary
directory, and then runs the extracted `install.sh` twice with a prefixed `ROOT`
(no service user, no systemd):

  1. fresh install, then seed `var/lib/loveriver-entangle/prices.sqlite` with a sentinel
     row and a marker in `etc/loveriver-entangle.env`;
  2. upgrade: change the extracted worker, page and `BUILD.json`, install again.

It passes only when the second run replaces `worker.js`, `public/` and
`BUILD.json` and leaves the SQLite row and `etc/loveriver-entangle.env` byte-for-byte
untouched. Exit 0 means the installer is safe to run over an existing host.

A prefixed install has no service to restart, so it skips the post-restart
health check. The last phase runs it anyway with `FORCE_HEALTH=1`, against a
host booted from the bundle on a port written into `etc/loveriver-entangle.env`. It
passes only when `install.sh` uses that port and refuses a release whose
`worker` stamp the answering process does not report. The refusal must also
put `current` back on the release that ran before the upgrade. Two later phases
hide the `sqlite3` CLI from `PATH`: an install over live data, and
`install.sh --rollback`, must both exit non-zero without moving `current` or
writing a backup. A final rollback phase makes a release report a schema change,
and then makes the two releases disagree on the schema version: both must be
refused before the backup and before either link moves. One more phase appends
a line to `public/index.html`, so `BUILD.json`'s `indexSha256` no longer matches
it: the install must be refused before anything is written, and the live
release must still serve its own page.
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
TARBALL = BUILD / "loveriver-entangle-vps.tar.gz"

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
    # Publish the sidecar the way the break-glass workflow does, so the install
    # check can prove the extracted BUILD.json matches it.
    stage_stamp = BUILD / "vps-stage" / "BUILD.json"
    sidecar = BUILD / "loveriver-entangle-vps.BUILD.json"
    if stage_stamp.is_file():
        sidecar.write_bytes(stage_stamp.read_bytes())
        ok("wrote the BUILD.json sidecar")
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


def install(
    bundle: pathlib.Path,
    root: pathlib.Path,
    node_bin: str,
    force_health: bool = False,
    sqlite3_dir: str | None = None,
    path_override: str | None = None,
    args: tuple[str, ...] = (),
) -> subprocess.CompletedProcess[str]:
    env = dict(os.environ)
    env["ROOT"] = str(root)
    env["NODE_BIN"] = node_bin
    env.pop("FORCE_HEALTH", None)
    if force_health:
        env["FORCE_HEALTH"] = "1"
    if path_override is not None:
        env["PATH"] = path_override
    elif sqlite3_dir:
        env["PATH"] = f"{sqlite3_dir}:{env.get('PATH', '')}"
    return subprocess.run(
        ["bash", str(bundle / "install.sh"), *args],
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


def _stage_sqlite3_bin(dest: pathlib.Path) -> bool:
    """Stage a sqlite3 CLI into *dest* when the check's host has none.

    The sandbox ships libsqlite3 without the CLI, so the installer's
    VACUUM INTO cannot run there. This helper builds a tiny wrapper that uses
    Node's node:sqlite to perform VACUUM INTO, which is what the real CLI would
    do, so the install check exercises the same code path.
    """
    try:
        probe = subprocess.run(
            ["node", "--input-type=module", "-e",
             "import { DatabaseSync } from 'node:sqlite';"
             "new DatabaseSync(':memory:').close();"],
            capture_output=True,
            text=True,
            timeout=30,
        )
        if probe.returncode != 0:
            return False
    except (subprocess.TimeoutExpired, FileNotFoundError):
        return False

    node_e_arg = (
        "import { DatabaseSync } from 'node:sqlite';\n"
        "const db = new DatabaseSync(\\\"" + "$DB" + "\\\");\n"
        "db.exec(\\\"" + "$sql" + "\\\");\n"
        "db.close();\n"
    )
    script_lines = [
        "#!/usr/bin/env bash",
        "set -euo pipefail",
        "",
        "DB=\"$1\"",
        "shift",
        "",
        "sql=\"$*\"",
        "",
        "case \"$sql\" in",
        "  *VACUUM*INTO*)",
        "    target=$(printf '%s' '$sql' | sed -n \"s/.*INTO '\\\\([^'\\\\\\\"]\\\\+\\\\)'.*/\\\\1/p\")",
        "    [ -z '$target' ] && { echo 'sqlite3: cannot parse VACUUM INTO target' >&2; exit 1; }",
        "    mkdir -p \"$(dirname \"$target\")\"",
        "    node --input-type=module -e \"",
        node_e_arg,
        "\"",
        "    ;;",
        '  *quick_check*|*count\\(*)',
        '    exec node "$(dirname "$0")/sqlite3-query.mjs" "$DB" "$sql"',
        "    ;;",
        "  *)",
        "    echo 'sqlite3: only VACUUM INTO and a single-row query are supported "
        "by this staged wrapper' >&2",
        "    exit 1",
        "    ;;",
        "esac",
    ]
    script = "\n".join(script_lines) + "\n"

    # install.sh now runs PRAGMA quick_check and reads the price row out of the
    # `.part` file before it renames the backup. The wrapper answers those two
    # reads through the same node:sqlite the VACUUM INTO uses.
    query = dest.parent / "sqlite3-query.mjs"
    try:
        query.write_text(
            "import { DatabaseSync } from 'node:sqlite';\n"
            "const [file, sql] = process.argv.slice(2);\n"
            "const db = new DatabaseSync(file);\n"
            "const row = db.prepare(sql.replace(/;\\s*$/, '')).get();\n"
            "db.close();\n"
            "console.log(row ? String(Object.values(row)[0]) : 'no answer');\n"
        )
        dest.write_text(script)
        dest.chmod(0o755)
        return (dest.exists() and os.access(dest, os.X_OK)
                and query.exists())
    except OSError:
        return False


def sanitized_path_without_sqlite3(dest: pathlib.Path) -> str | None:
    """Build a PATH that holds every command except the sqlite3 CLI.

    The check may run on a host that ships sqlite3 (CI images usually do), so
    dropping a directory from PATH would not prove the refusal. Shadow every
    other executable as a symlink and leave sqlite3 out.
    """
    dest.mkdir(parents=True, exist_ok=True)
    seen: set[str] = set()
    for raw in os.environ.get("PATH", "").split(os.pathsep):
        if not raw:
            continue
        try:
            names = os.listdir(raw)
        except OSError:
            continue
        for name in names:
            if name in seen or name == "sqlite3":
                continue
            source = pathlib.Path(raw) / name
            try:
                if not source.is_file() or not os.access(source, os.X_OK):
                    continue
                (dest / name).symlink_to(source)
            except OSError:
                continue
            seen.add(name)
    if "bash" not in seen:
        return None
    if shutil.which("sqlite3", path=str(dest)) is not None:
        return None
    return str(dest)


def missing_sqlite3_phase(
    bundle: pathlib.Path,
    root: pathlib.Path,
    node_bin: str,
    current: pathlib.Path,
    backup_dir: pathlib.Path,
    shadow_dir: pathlib.Path,
) -> None:
    """Live data plus no sqlite3 CLI must fail the install before the switch.

    The backup depends on sqlite3, so an upgrade over an existing database must
    exit non-zero and leave `current` where it was instead of moving to a
    release nobody backed up.
    """
    db = root / "var" / "lib" / "loveriver-entangle" / "prices.sqlite"
    if not db.is_file():
        fail("missing sqlite3: no prices.sqlite to protect")
        return
    if not current.is_symlink():
        fail("missing sqlite3: no current release to keep")
        return
    live = current.resolve()
    previous = current.parent / "previous"
    prior_release = previous.resolve() if previous.is_symlink() else None
    backups_before = (
        sorted(p.name for p in backup_dir.glob("loveriver-entangle-*.db"))
        if backup_dir.is_dir()
        else []
    )
    shadow = sanitized_path_without_sqlite3(shadow_dir)
    if shadow is None:
        fail("missing sqlite3: could not build a PATH without the sqlite3 CLI")
        return

    worker = bundle / "worker.js"
    stamp_path = bundle / "BUILD.json"
    original_worker = worker.read_bytes()
    original_stamp = stamp_path.read_bytes()
    # Make this a new bundle; the current one would take the early exit and
    # never reach the backup.
    with worker.open("ab") as handle:
        handle.write(b"\n// missing-sqlite3-drill: replaced worker\n")
    stamp = json.loads(original_stamp)
    stamp["missingSqlite3Drill"] = True
    stamp_path.write_text(json.dumps(stamp, indent=2) + "\n")
    try:
        done = install(bundle, root, node_bin, path_override=shadow)
        combined = done.stdout + done.stderr
        if done.returncode == 0:
            fail("missing sqlite3: install.sh switched current without a backup")
            print(tail(combined))
        elif "sqlite3 is not on PATH" not in combined:
            fail("missing sqlite3: the refusal does not name sqlite3")
            print(tail(combined))
        else:
            ok("missing sqlite3: install.sh refused to switch current")
        if current.is_symlink() and current.resolve() == live:
            ok("missing sqlite3: current stayed on the live release")
        else:
            fail("missing sqlite3: current moved even though the install failed")
        backups_after = (
            sorted(p.name for p in backup_dir.glob("loveriver-entangle-*.db"))
            if backup_dir.is_dir()
            else []
        )
        if backups_after == backups_before:
            ok("missing sqlite3: the failed install wrote no backup")
        else:
            fail(f"missing sqlite3: the failed install wrote backups {backups_after}")
        if prior_release is None:
            pass
        elif previous.is_symlink() and previous.resolve() == prior_release:
            ok("missing sqlite3: the rollback target did not move")
        else:
            fail("missing sqlite3: the failed install moved the rollback target")
    finally:
        worker.write_bytes(original_worker)
        stamp_path.write_bytes(original_stamp)


def missing_sqlite3_rollback_phase(
    bundle: pathlib.Path,
    root: pathlib.Path,
    node_bin: str,
    current: pathlib.Path,
    previous: pathlib.Path,
    backup_dir: pathlib.Path,
    shadow_dir: pathlib.Path,
) -> None:
    """`install.sh --rollback` takes the same backup first, so the same guard.

    Rollback swaps two symlinks, so a rollback that moved `current` without a
    backup would leave nobody holding a copy of the data it could not read.
    The refusal must come before either link moves.
    """
    if not current.is_symlink() or not previous.is_symlink():
        fail("missing sqlite3 rollback: no current/previous pair to roll back")
        return
    live = current.resolve()
    old = previous.resolve()
    if live == old:
        fail("missing sqlite3 rollback: current and previous are the same release")
        return
    backups_before = (
        sorted(p.name for p in backup_dir.glob("loveriver-entangle-*.db"))
        if backup_dir.is_dir()
        else []
    )
    shadow = sanitized_path_without_sqlite3(shadow_dir)
    if shadow is None:
        fail("missing sqlite3 rollback: could not build a PATH without the sqlite3 CLI")
        return

    done = install(bundle, root, node_bin, path_override=shadow, args=("--rollback",))
    combined = done.stdout + done.stderr
    if done.returncode == 0:
        fail("missing sqlite3 rollback: install.sh --rollback swapped current without a backup")
        print(tail(combined))
    elif "sqlite3 is not on PATH" not in combined:
        fail("missing sqlite3 rollback: the refusal does not name sqlite3")
        print(tail(combined))
    elif "rolled back" in combined:
        fail("missing sqlite3 rollback: install.sh reported a rollback it could not back up")
        print(tail(combined))
    else:
        ok("missing sqlite3 rollback: install.sh --rollback refused the swap")

    if current.is_symlink() and current.resolve() == live:
        ok("missing sqlite3 rollback: current stayed on the live release")
    else:
        fail("missing sqlite3 rollback: current moved even though the rollback failed")
    if previous.is_symlink() and previous.resolve() == old:
        ok("missing sqlite3 rollback: previous still names the older release")
    else:
        fail("missing sqlite3 rollback: previous moved even though the rollback failed")
    backups_after = (
        sorted(p.name for p in backup_dir.glob("loveriver-entangle-*.db"))
        if backup_dir.is_dir()
        else []
    )
    if backups_after == backups_before:
        ok("missing sqlite3 rollback: the failed rollback wrote no backup")
    else:
        fail(f"missing sqlite3 rollback: the failed rollback wrote backups {backups_after}")


def unproven_backup_phase(
    bundle: pathlib.Path,
    root: pathlib.Path,
    node_bin: str,
    sqlite3_dir: str,
) -> None:
    """A backup that reads but holds no price row must stop the switch.

    install.sh runs PRAGMA quick_check and reads the price row out of the `.part`
    file before it renames the backup and moves `current`. A file that is complete
    and readable but carries no prices is not a backup to switch on.
    """
    copy = root.parent / "unproven-bundle"
    if copy.exists():
        shutil.rmtree(copy, ignore_errors=True)
    try:
        shutil.copytree(bundle, copy)
    except OSError as exc:
        fail(f"unproven backup: could not copy the bundle: {exc}")
        return

    first = install(copy, root, node_bin, sqlite3_dir=sqlite3_dir)
    if first.returncode != 0:
        fail("unproven backup: the drill's first install failed")
        print(tail(first.stdout + first.stderr))
        return

    # A different build now, so the second install is a switch and not "already
    # installed", with a stamp that still covers the code it ships.
    try:
        with (copy / "worker.js").open("ab") as handle:
            handle.write(b"\n// unproven-backup drill\n")
        stamp_path = copy / "BUILD.json"
        stamp = json.loads(stamp_path.read_text())
        index = (copy / "public" / "index.html").read_bytes()
        stamp["assets"] = hashlib.sha256(index).hexdigest()[:12]
        stamp["indexSha256"] = hashlib.sha256(index).hexdigest()
        stamp["unprovenBackupDrill"] = True
        stamp_path.write_text(json.dumps(stamp, indent=2) + "\n")
    except (OSError, json.JSONDecodeError) as exc:
        fail(f"unproven backup: could not stage the drill bundle: {exc}")
        return

    installed = root / "opt" / "loveriver-entangle"
    current = installed / "current"
    backups = installed / "backups"
    live_release = current.resolve() if current.is_symlink() else None
    live_db = root / "var" / "lib" / "loveriver-entangle" / "prices.sqlite"

    # A live database the service could really produce: the table exists, no row.
    seeded = node_db(
        node_bin,
        live_db,
        "db.exec(\"CREATE TABLE IF NOT EXISTS price_snapshot (id INTEGER PRIMARY KEY "
        "CHECK (id = 1), fetched_at INTEGER NOT NULL, prices TEXT NOT NULL);\");\n"
        "db.exec(\"DELETE FROM price_snapshot;\");",
    )
    if seeded.returncode != 0:
        fail("unproven backup: could not seed an empty price_snapshot")
        print(tail(seeded.stdout + seeded.stderr))
        return

    second = install(copy, root, node_bin, sqlite3_dir=sqlite3_dir)
    combined = second.stdout + second.stderr
    if second.returncode == 0:
        fail("unproven backup: install.sh switched current with no price row in the backup")
        print(tail(combined))
    elif "not proven" not in combined:
        fail("unproven backup: the refusal does not say the backup is not proven")
        print(tail(combined))
    else:
        ok("unproven backup: the switch was refused")
        if "price row(s) with prices" in combined:
            ok("unproven backup: the refusal names the missing price row")
        else:
            fail("unproven backup: the refusal does not name the price row")

    if live_release is not None and current.is_symlink() and current.resolve() == live_release:
        ok("unproven backup: current stayed on the live release")
    else:
        fail("unproven backup: current moved even though the backup was not proven")

    left = sorted(p.name for p in backups.glob("loveriver-entangle-*")) if backups.is_dir() else []
    if left:
        fail(f"unproven backup: the refused switch left {left}")
    else:
        ok("unproven backup: the refused switch left no backup file")


def tampered_shell_phase(
    bundle: pathlib.Path,
    root: pathlib.Path,
    node_bin: str,
    current: pathlib.Path,
    releases: pathlib.Path,
    backup_dir: pathlib.Path,
    sqlite3_dir: str,
    data_dir: pathlib.Path,
) -> None:
    """A shell that is not the one BUILD.json stamped must not install.

    install.sh compares public/index.html with BUILD.json's indexSha256 before
    it writes anything. A tampered or half-copied bundle must be refused, and
    the release that is already live must keep serving its own page.
    """
    if not current.is_symlink():
        fail("tampered shell: no current release to keep serving")
        return
    live = current.resolve()
    live_index = (current / "public" / "index.html").read_bytes()
    releases_before = sorted(p.name for p in releases.iterdir() if p.is_dir())
    backups_before = (
        sorted(p.name for p in backup_dir.glob("loveriver-entangle-*.db"))
        if backup_dir.is_dir()
        else []
    )
    shell = bundle / "public" / "index.html"
    original_shell = shell.read_bytes()
    try:
        # One extra comment is enough: the sha256 no longer matches the stamp.
        with shell.open("ab") as handle:
            handle.write(b"\n<!-- tampered shell drill -->\n")
        done = install(bundle, root, node_bin, sqlite3_dir=sqlite3_dir)
        combined = done.stdout + done.stderr
        if done.returncode == 0:
            fail("tampered shell: install.sh installed a page BUILD.json does not stamp")
            print(tail(combined))
        elif "does not match public/index.html" not in combined:
            fail("tampered shell: the refusal does not name the page it compared")
            print(tail(combined))
        elif "refusing to install" not in combined:
            fail("tampered shell: the refusal does not say it stopped")
            print(tail(combined))
        else:
            ok("tampered shell: install.sh refused the mismatched page")
        if current.is_symlink() and current.resolve() == live:
            ok("tampered shell: current stayed on the live release")
        else:
            fail("tampered shell: current moved even though the install was refused")
        releases_after = sorted(p.name for p in releases.iterdir() if p.is_dir())
        if releases_after == releases_before:
            ok("tampered shell: the refusal created no release")
        else:
            fail(f"tampered shell: the refusal changed the releases: {releases_before} -> {releases_after}")
        backups_after = (
            sorted(p.name for p in backup_dir.glob("loveriver-entangle-*.db"))
            if backup_dir.is_dir()
            else []
        )
        if backups_after == backups_before:
            ok("tampered shell: the refusal wrote no backup")
        else:
            fail(f"tampered shell: the refusal wrote backups {backups_after}")
        assert_serves(current, data_dir, live_index, "tampered shell")
    finally:
        shell.write_bytes(original_shell)


def backup_copy_phase(
    bundle: pathlib.Path,
    root: pathlib.Path,
    node_bin: str,
    current: pathlib.Path,
    backup_dir: pathlib.Path,
    sqlite3_dir: str,
) -> None:
    """BACKUP_COPY_DIR must copy the backup off the host, or stop the install.

    The copy is the only thing that survives a lost disk, so a configured
    directory that is not there has to stop the switch rather than leave a
    local backup that looks copied.
    """
    env_file = root / "etc" / "loveriver-entangle.env"
    if not env_file.is_file() or not current.is_symlink():
        fail("off-box copy: no env file or no current release to install over")
        return
    mirror = root / "var" / "lib" / "offbox"
    absent = root / "var" / "lib" / "offbox-not-mounted"
    worker = bundle / "worker.js"
    stamp_path = bundle / "BUILD.json"
    original_env = env_file.read_bytes()
    original_worker = worker.read_bytes()
    original_stamp = stamp_path.read_bytes()

    def new_release(tag: str) -> None:
        # A new build id, so the run does not take the "already installed" exit.
        with worker.open("ab") as handle:
            handle.write(b"\n// " + tag.encode() + b"\n")
        stamp = json.loads(original_stamp)
        stamp[tag] = True
        stamp_path.write_text(json.dumps(stamp, indent=2) + "\n")

    def set_copy_dir(path: pathlib.Path) -> None:
        env_file.write_bytes(original_env + f"\nBACKUP_COPY_DIR={path}\n".encode())

    try:
        mirror.mkdir(parents=True, exist_ok=True)
        set_copy_dir(mirror)
        before = {p.name for p in backup_dir.glob("loveriver-entangle-*.db")}
        new_release("offboxCopyDrill")
        done = install(bundle, root, node_bin, sqlite3_dir=sqlite3_dir)
        if not check_install(done, "off-box copy"):
            print(tail(done.stdout + done.stderr))
            return
        added = sorted({p.name for p in backup_dir.glob("loveriver-entangle-*.db")} - before)
        copied = sorted(p.name for p in mirror.glob("loveriver-entangle-*.db"))
        if len(added) != 1:
            fail(f"off-box copy: expected one new local backup, got {added}")
        elif copied != added:
            fail(f"off-box copy: the mirror holds {copied}, the new backup is {added}")
        else:
            ok("off-box copy: the new backup is in the mirror")
            if (mirror / added[0]).read_bytes() == (backup_dir / added[0]).read_bytes():
                ok("off-box copy: the copy is byte-for-byte the local backup")
            else:
                fail("off-box copy: the copy differs from the local backup")

        # A configured directory that is not there must stop the install before
        # the switch, not leave a backup the operator believes is off the host.
        live = current.resolve()
        set_copy_dir(absent)
        new_release("offboxMissingDrill")
        refused = install(bundle, root, node_bin, sqlite3_dir=sqlite3_dir)
        combined = refused.stdout + refused.stderr
        if refused.returncode == 0:
            fail("off-box copy: install.sh switched current with no mirror mounted")
            print(tail(combined))
        elif "BACKUP_COPY_DIR" not in combined or str(absent) not in combined:
            fail("off-box copy: the refusal does not name BACKUP_COPY_DIR and the path")
            print(tail(combined))
        else:
            ok("off-box copy: install.sh refused a missing mirror")
        if current.is_symlink() and current.resolve() == live:
            ok("off-box copy: current stayed on the live release")
        else:
            fail("off-box copy: current moved even though the copy failed")
        if sorted(p.name for p in mirror.glob("loveriver-entangle-*.db")) == copied:
            ok("off-box copy: the failed copy added nothing to the mirror")
        else:
            fail("off-box copy: the failed copy left a file in the mirror")

        # `--rollback` swaps both links, so it backs up first too: a mirror that
        # works gives it a copy, and a mirror that is missing stops the swap.
        previous_link = current.parent / "previous"
        before_links = (current.resolve(), previous_link.resolve())
        set_copy_dir(mirror)
        local_before = {p.name for p in backup_dir.glob("loveriver-entangle-*.db")}
        mirror_before = {p.name for p in mirror.glob("loveriver-entangle-*.db")}
        rolled = install(
            bundle, root, node_bin, sqlite3_dir=sqlite3_dir, args=("--rollback",)
        )
        if not check_install(rolled, "off-box copy on rollback"):
            print(tail(rolled.stdout + rolled.stderr))
            return
        added = sorted({p.name for p in backup_dir.glob("loveriver-entangle-*.db")} - local_before)
        mirrored = sorted({p.name for p in mirror.glob("loveriver-entangle-*.db")} - mirror_before)
        if len(added) == 1 and mirrored == added:
            ok("off-box copy on rollback: the rollback backup is in the mirror")
        else:
            fail(f"off-box copy on rollback: local {added}, mirror {mirrored}")
        now_links = (current.resolve(), previous_link.resolve())
        if now_links == (before_links[1], before_links[0]):
            ok("off-box copy on rollback: the rollback swapped both links")
        else:
            fail(f"off-box copy on rollback: the links are {now_links}, expected a swap")

        set_copy_dir(absent)
        before_fail = (current.resolve(), previous_link.resolve())
        refused_again = install(
            bundle, root, node_bin, sqlite3_dir=sqlite3_dir, args=("--rollback",)
        )
        combined = refused_again.stdout + refused_again.stderr
        if refused_again.returncode == 0:
            fail("off-box copy on rollback: install.sh rolled back with no mirror mounted")
            print(tail(combined))
        elif "BACKUP_COPY_DIR" not in combined or str(absent) not in combined:
            fail("off-box copy on rollback: the refusal does not name BACKUP_COPY_DIR and the path")
            print(tail(combined))
        else:
            ok("off-box copy on rollback: install.sh refused a missing mirror")
        if (current.resolve(), previous_link.resolve()) == before_fail:
            ok("off-box copy on rollback: both links stayed put")
        else:
            fail("off-box copy on rollback: a link moved even though the rollback was refused")
    finally:
        env_file.write_bytes(original_env)
        worker.write_bytes(original_worker)
        stamp_path.write_bytes(original_stamp)


def backup_name_phase(
    bundle: pathlib.Path,
    root: pathlib.Path,
    node_bin: str,
    current: pathlib.Path,
    backup_dir: pathlib.Path,
    mirror: pathlib.Path,
    sqlite3_dir: str,
) -> None:
    """Two switches in one second must not collide on the backup name.

    VACUUM INTO refuses to write over an existing file, so a name built only
    from the timestamp fails the second switch of a second. Fill the names for
    the next 20 seconds and require the run to pick a suffixed one instead.
    The mirror is asserted because local retention keeps only 5 files.
    """
    env_file = root / "etc" / "loveriver-entangle.env"
    if not env_file.is_file() or not current.is_symlink():
        fail("backup name: no env file or no current release")
        return
    original_env = env_file.read_bytes()
    mirror.mkdir(parents=True, exist_ok=True)
    env_file.write_bytes(original_env + f"\nBACKUP_COPY_DIR={mirror}\n".encode())
    placeholders: list[pathlib.Path] = []
    start = time.time()
    try:
        for offset in range(20):
            stamp = time.strftime("%Y%m%dT%H%M%S", time.gmtime(start + offset))
            for suffix in ("", "-1", "-2", "-3"):
                path = backup_dir / f"loveriver-entangle-{stamp}{suffix}.db"
                if not path.exists():
                    path.write_bytes(b"")
                    placeholders.append(path)
        done = install(
            bundle, root, node_bin, sqlite3_dir=sqlite3_dir, args=("--rollback",)
        )
        combined = done.stdout + done.stderr
        if done.returncode != 0:
            fail("backup name: install.sh --rollback failed when its backup name was taken")
            print(tail(combined))
            return
        ok("backup name: install.sh --rollback survived a taken backup name")
        match = re.search(r"backed up .* to (\S*loveriver-entangle-[0-9T]+-\d+\.db)", combined)
        if match is None:
            fail("backup name: the backup did not take a suffixed name")
            print(tail(combined))
            return
        named = pathlib.Path(match.group(1)).name
        ok(f"backup name: the backup used {named}")
        if (mirror / named).is_file():
            ok("backup name: the suffixed backup reached the mirror")
        else:
            fail(f"backup name: the mirror has no {named}")
    finally:
        for path in placeholders:
            try:
                path.unlink()
            except OSError:
                pass
        env_file.write_bytes(original_env)


def previous_tree_phase(
    bundle: pathlib.Path,
    root: pathlib.Path,
    node_bin: str,
    current: pathlib.Path,
    sqlite3_dir: str,
) -> None:
    """A bundle that reuses a stamp but not a file must not reuse its release.

    The release id has to cover the whole bundle. An id built from BUILD.json
    alone lets a bundle with an edited worker.js land on the directory
    `previous` names, and staging deletes and re-copies that tree before the
    backup runs.
    """
    previous = current.parent / "previous"
    if not current.is_symlink() or not previous.is_symlink():
        fail("previous tree: no current/previous pair to install over")
        return
    old = previous.resolve()
    old_worker = (old / "worker.js").read_bytes()
    old_stamp = (old / "BUILD.json").read_bytes()
    old_index = (old / "public" / "index.html").read_bytes()
    worker = bundle / "worker.js"
    stamp_path = bundle / "BUILD.json"
    index_path = bundle / "public" / "index.html"
    keep = (worker.read_bytes(), stamp_path.read_bytes(), index_path.read_bytes())
    try:
        # The older release's own stamp and page, so the identity check passes,
        # with a worker.js that no release has run.
        index_path.write_bytes(old_index)
        stamp_path.write_bytes(old_stamp)
        worker.write_bytes(old_worker + b"\n// previous-tree drill: edited worker\n")
        done = install(bundle, root, node_bin, sqlite3_dir=sqlite3_dir)
        if not check_install(done, "previous tree"):
            print(tail(done.stdout + done.stderr))
        # A successful install prunes the tree `previous` named, and that is
        # fine: pruning runs after the backup and the switch. What must never
        # happen is that tree coming back with different bytes in it.
        reused = old.is_dir() and (old / "worker.js").is_file() and (
            (old / "worker.js").read_bytes() != old_worker
        )
        if reused:
            fail("previous tree: the install replaced the tree previous names")
        else:
            ok("previous tree: the tree previous named was not replaced")
        if current.is_symlink() and current.resolve() != old:
            ok("previous tree: the edited worker went to its own release")
        else:
            fail("previous tree: current moved onto the reused release directory")
    finally:
        worker.write_bytes(keep[0])
        stamp_path.write_bytes(keep[1])
        index_path.write_bytes(keep[2])


def _point_link(link: pathlib.Path, target: pathlib.Path) -> None:
    """Repoint a symlink with a rename, the way install.sh does."""
    tmp = link.parent / f".{link.name}.check.{os.getpid()}"
    os.symlink(target, tmp)
    os.replace(tmp, link)


def rollback_schema_phase(
    bundle: pathlib.Path,
    root: pathlib.Path,
    node_bin: str,
    current: pathlib.Path,
    previous: pathlib.Path,
    sqlite3_dir: str,
    backup_dir: pathlib.Path,
) -> None:
    """`--rollback` must refuse both schema cases before it touches anything.

    Rollback sends the older release at the SQLite file the newer one wrote, so
    a release that reports a schema change, or two releases that disagree on
    the schema version, must stop it before the backup and before either
    symlink moves. Both refusals are exercised with the real sqlite3 CLI on
    PATH, so only the schema guard can stop them.
    """
    if not current.is_symlink() or not previous.is_symlink():
        fail("rollback schema: no current/previous pair to roll back")
        return
    live = current.resolve()
    old = previous.resolve()
    if live == old:
        fail("rollback schema: current and previous are the same release")
        return
    current_stamp = live / "BUILD.json"
    previous_stamp = old / "BUILD.json"
    if not current_stamp.is_file() or not previous_stamp.is_file():
        fail("rollback schema: a release has no BUILD.json to edit")
        return
    original_current = current_stamp.read_bytes()
    original_previous = previous_stamp.read_bytes()
    backups_before = (
        sorted(p.name for p in backup_dir.glob("loveriver-entangle-*.db"))
        if backup_dir.is_dir()
        else []
    )

    def write_stamp(path: pathlib.Path, source: bytes, **extra: object) -> None:
        stamp = json.loads(source)
        stamp.update(extra)
        path.write_text(json.dumps(stamp, indent=2) + "\n")

    def attempt(label: str, expected: str) -> None:
        done = install(
            bundle, root, node_bin, sqlite3_dir=sqlite3_dir, args=("--rollback",)
        )
        combined = done.stdout + done.stderr
        if done.returncode == 0:
            fail(f"{label}: install.sh --rollback swapped current")
            print(tail(combined))
        elif expected not in combined:
            fail(f"{label}: the refusal does not say {expected!r}")
            print(tail(combined))
        elif "rolled back" in combined:
            fail(f"{label}: install.sh reported a rollback it must refuse")
            print(tail(combined))
        else:
            ok(f"{label}: install.sh --rollback refused the swap")
        if (
            current.is_symlink()
            and current.resolve() == live
            and previous.is_symlink()
            and previous.resolve() == old
        ):
            ok(f"{label}: both links stayed put")
        else:
            fail(f"{label}: a link moved even though the rollback was refused")
            if current.is_symlink() and current.resolve() != live:
                _point_link(current, live)
            if previous.is_symlink() and previous.resolve() != old:
                _point_link(previous, old)
        backups_after = (
            sorted(p.name for p in backup_dir.glob("loveriver-entangle-*.db"))
            if backup_dir.is_dir()
            else []
        )
        if backups_after == backups_before:
            ok(f"{label}: the refused rollback wrote no backup")
        else:
            fail(f"{label}: the refused rollback wrote backups {backups_after}")

    try:
        # 1. Either release reporting a schema change stops the rollback.
        write_stamp(previous_stamp, original_previous, schemaChanged=True)
        attempt("rollback schema change", "reports a schema change")

        # 2. Two releases that disagree on the schema version stop it too.
        write_stamp(current_stamp, original_current, schemaVersion=3)
        write_stamp(previous_stamp, original_previous, schemaVersion=2)
        attempt("rollback schema version", "disagree on schema version")
    finally:
        current_stamp.write_bytes(original_current)
        previous_stamp.write_bytes(original_previous)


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


def request(url: str, headers: dict[str, str] | None = None) -> tuple[int | None, dict[str, str], bytes]:
    """Return (status, lower-cased headers, body), including for 4xx/5xx."""
    req = urllib.request.Request(url, headers=headers or {})
    try:
        with urllib.request.urlopen(req, timeout=5) as res:
            return res.status, {k.lower(): v for k, v in res.headers.items()}, res.read()
    except urllib.error.HTTPError as exc:
        return exc.code, {k.lower(): v for k, v in exc.headers.items()}, exc.read()
    except (urllib.error.URLError, OSError):
        return None, {}, b""


def assert_serves(
    installed: pathlib.Path,
    data_dir: pathlib.Path,
    expected: bytes,
    label: str = "failed copy",
) -> None:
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
                    f"{label}: the installed host exited with "
                    f"{proc.returncode} instead of serving"
                )
                return
            status, body = http_get(base + "/")
            if status == 200:
                if body == expected:
                    ok(f"{label}: the installed host still serves the previous page")
                else:
                    fail(f"{label}: the host serves different bytes than the previous tree")
                return
            time.sleep(0.2)
        fail(f"{label}: the installed host did not answer within 20s")
    finally:
        if proc.poll() is None:
            proc.terminate()
        try:
            proc.wait(timeout=10)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait(timeout=5)


IMMUTABLE_CACHE = "public, max-age=31536000, immutable"
SHELL_CACHE = "no-cache"


def installed_asset_path(index_bytes: bytes) -> str | None:
    """The single JS bundle the installed shell names."""
    text = index_bytes.decode("utf-8", errors="replace")
    found = re.findall(r"assets/[A-Za-z0-9][A-Za-z0-9._-]*\.js", text)
    unique = sorted(set(found))
    if len(unique) != 1:
        fail(f"installed shell names {len(unique)} JS bundles, expected 1: {unique}")
        return None
    return "/" + unique[0]


def smoke_installed(
    installed: pathlib.Path,
    data_dir: pathlib.Path,
    node_bin: str,
    expected_worker: str,
    index_bytes: bytes,
    label: str,
) -> None:
    """Boot the installed host and probe /, /api/version and the asset hash."""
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
    log_fd, log_name = tempfile.mkstemp(prefix="loveriver-entangle-smoke-")
    os.close(log_fd)
    log_path = pathlib.Path(log_name)
    proc = subprocess.Popen(
        [node_bin, str(installed / "server.mjs")],
        cwd=str(installed),
        env=env,
        stdin=subprocess.DEVNULL,
        stdout=log_path.open("wb"),
        stderr=subprocess.STDOUT,
    )
    assets_id = hashlib.sha256(index_bytes).hexdigest()[:12]
    try:
        # Wait for the health route.
        version = None
        deadline = time.monotonic() + 20.0
        while time.monotonic() < deadline:
            if proc.poll() is not None:
                fail(f"{label}: host exited with {proc.returncode} before answering")
                break
            status, _, body = request(base + "/api/version")
            if status == 200:
                version = body
                break
            time.sleep(0.2)
        if version is None:
            if proc.poll() is None:
                fail(f"{label}: host did not answer /api/version within 20s")
            return
        ok(f"{label}: host answering on {base}")

        # Health route assertions.
        try:
            payload = json.loads(version)
        except json.JSONDecodeError as exc:
            fail(f"{label}: /api/version is not JSON: {exc}")
            payload = None
        if payload is not None:
            if payload.get("ok") is not True:
                fail(f"{label}: /api/version ok is {payload.get('ok')!r}, not true")
            else:
                ok(f"{label}: /api/version ok")
            if payload.get("worker") != expected_worker:
                fail(
                    f"{label}: /api/version worker is {payload.get('worker')!r}, "
                    f"expected {expected_worker!r}"
                )
            else:
                ok(f"{label}: /api/version worker {expected_worker}")
            if payload.get("assets") != assets_id:
                fail(
                    f"{label}: /api/version assets is {payload.get('assets')!r}, "
                    f"expected {assets_id!r}"
                )
            else:
                ok(f"{label}: /api/version assets {assets_id}")
            if payload.get("db") != "bound":
                fail(f"{label}: /api/version db is {payload.get('db')!r}, expected 'bound'")
            else:
                ok(f"{label}: /api/version db bound")

        # Shell.
        status, headers, body = request(base + "/")
        if status != 200:
            fail(f"{label}: / answered {status}, expected 200")
        else:
            ok(f"{label}: / answered 200")
        content_type = headers.get("content-type", "")
        if "text/html" not in content_type:
            fail(f"{label}: / content-type is {content_type!r}, expected text/html")
        else:
            ok(f"{label}: / is text/html")
        if headers.get("cache-control") != SHELL_CACHE:
            fail(
                f"{label}: / cache-control is {headers.get('cache-control')!r}, "
                f"expected {SHELL_CACHE!r}"
            )
        else:
            ok(f"{label}: / cache-control {SHELL_CACHE}")
        if body != index_bytes:
            fail(f"{label}: / body differs from the installed shell")
        else:
            ok(f"{label}: / body is the installed shell")

        # Asset hash + immutable + 304.
        asset = installed_asset_path(index_bytes)
        if asset:
            source = installed / "public" / asset.lstrip("/")
            if not source.is_file():
                fail(f"{label}: shell names {asset}, which is missing from the install")
            else:
                status, headers, body = request(base + asset)
                if status != 200:
                    fail(f"{label}: {asset} answered {status}, expected 200")
                else:
                    ok(f"{label}: {asset} answered 200")
                if headers.get("cache-control") != IMMUTABLE_CACHE:
                    fail(
                        f"{label}: {asset} cache-control is "
                        f"{headers.get('cache-control')!r}, expected {IMMUTABLE_CACHE!r}"
                    )
                else:
                    ok(f"{label}: {asset} cache-control immutable")
                if "javascript" not in headers.get("content-type", ""):
                    fail(
                        f"{label}: {asset} content-type is "
                        f"{headers.get('content-type')!r}, expected javascript"
                    )
                if source.is_file() and body != source.read_bytes():
                    fail(f"{label}: {asset} body differs from the installed file")
                else:
                    ok(f"{label}: {asset} body matches the installed file")
                etag = headers.get("etag")
                if not etag:
                    fail(f"{label}: {asset} has no ETag")
                else:
                    status2, headers2, body2 = request(
                        base + asset, {"If-None-Match": etag}
                    )
                    if status2 != 304:
                        fail(f"{label}: {asset} revalidation answered {status2}, expected 304")
                    elif headers2.get("cache-control") != IMMUTABLE_CACHE:
                        fail(
                            f"{label}: {asset} 304 cache-control is "
                            f"{headers2.get('cache-control')!r}, expected {IMMUTABLE_CACHE!r}"
                        )
                    elif body2:
                        fail(f"{label}: {asset} 304 carried {len(body2)} bytes")
                    else:
                        ok(f"{label}: {asset} revalidates to 304 with immutable")

        # Signing routes must not fall through to the shell.
        for path in ("/api/coinspot/sell", "/api/coinspot/buy"):
            status, headers, body = request(base + path)
            if status != 501:
                fail(f"{label}: {path} answered {status}, expected 501")
                continue
            if "application/json" not in headers.get("content-type", ""):
                fail(
                    f"{label}: {path} content-type is "
                    f"{headers.get('content-type')!r}, expected JSON"
                )
                continue
            if body == index_bytes:
                fail(f"{label}: {path} answered with the SPA shell instead of JSON")
                continue
            try:
                payload = json.loads(body)
            except json.JSONDecodeError:
                fail(f"{label}: {path} body is not JSON: {body[:80]!r}")
                continue
            if payload.get("ok") is not False or not payload.get("error"):
                fail(f"{label}: {path} JSON is {payload!r}, expected ok:false")
            else:
                ok(f"{label}: {path} answers 501 JSON")

        if proc.poll() is not None:
            fail(f"{label}: host exited during the smoke with code {proc.returncode}")
        else:
            ok(f"{label}: host stayed up for the whole smoke")
    finally:
        if proc.poll() is None:
            proc.terminate()
        try:
            proc.wait(timeout=10)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait(timeout=5)
        try:
            log_path.unlink(missing_ok=True)
        except OSError:
            pass


def set_env_port(env_file: pathlib.Path, port: int) -> bool:
    """Point the shared env file at another port, as an operator may."""
    text = env_file.read_text()
    updated, count = re.subn(r"(?m)^PORT=.*$", f"PORT={port}", text)
    if count != 1:
        fail(f"health: {env_file.name} holds {count} PORT lines, expected 1")
        return False
    env_file.write_text(updated)
    ok(f"health: set PORT={port} in {env_file.name}")
    return True


def start_host(
    bundle: pathlib.Path, data_dir: pathlib.Path, port: int, node_bin: str
) -> subprocess.Popen[bytes] | None:
    """Boot the extracted bundle on one port and wait for /api/version."""
    env = dict(os.environ)
    env.update(
        {
            "HOST": "127.0.0.1",
            "PORT": str(port),
            "DATA_DIR": str(data_dir),
            "PUBLIC_DIR": str(bundle / "public"),
        }
    )
    proc = subprocess.Popen(
        [node_bin, str(bundle / "server.mjs")],
        cwd=str(bundle),
        env=env,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    deadline = time.monotonic() + 20.0
    while time.monotonic() < deadline:
        if proc.poll() is not None:
            fail(f"health: the bundle host exited with {proc.returncode} before answering")
            return None
        status, _ = http_get(f"http://127.0.0.1:{port}/api/version")
        if status == 200:
            ok(f"health: the bundle host answers on port {port}")
            return proc
        time.sleep(0.2)
    fail("health: the bundle host did not answer within 20s")
    proc.terminate()
    proc.wait(timeout=10)
    return None


def health_phase(
    bundle: pathlib.Path,
    workdir: pathlib.Path,
    node_bin: str,
    expected_worker: str,
    sqlite3_dir: str,
    _install: callable,
) -> None:
    """The post-restart check must read PORT from the env file and match the worker.

    The upgrade phases cannot test this: a prefixed ROOT install has no service
    to restart, so `install.sh` skips the check. With FORCE_HEALTH=1 it runs
    anyway, against a host booted here, serving the bundle on a port that the
    env file names instead of the 8787 default.

      1. `BUILD.json` names a worker no process reports, while `/api/version`
         answers 200 with the bundle's worker: `install.sh` must refuse it.
      2. A new bundle with the real worker passes, which is only possible if the
         check used the port from the env file.

    The check polls with Node's own fetch, so it runs wherever the bundle can
    boot; there is no curl to be missing.
    """
    root = workdir / "health-root"
    env_file = root / "etc" / "loveriver-entangle.env"
    installed = root / "opt" / "loveriver-entangle"
    current = installed / "current"
    previous = installed / "previous"

    if not check_install(install(bundle, root, node_bin), "health: fresh install"):
        return
    if not env_file.is_file():
        fail("health: fresh install wrote no env file")
        return
    if not current.is_symlink():
        fail("health: fresh install left no current symlink")
        return
    good_release = current.resolve()
    port = free_port()
    if not set_env_port(env_file, port):
        return

    proc = start_host(bundle, root / "var" / "lib" / "loveriver-entangle", port, node_bin)
    if proc is None:
        return

    # Seed a snapshot row, so the failed upgrade below has to take a backup
    # before it moves `current`, and the revert path runs only after it.
    if not seed_row(node_bin, root / "var" / "lib" / "loveriver-entangle" / "prices.sqlite"):
        return

    stamp_path = bundle / "BUILD.json"
    original_stamp = stamp_path.read_bytes()
    stamp = json.loads(original_stamp)
    try:
        # 1. A release whose worker stamp no process reports must not pass.
        stamp["worker"] = "deliberately-stale-health"
        stamp_path.write_text(json.dumps(stamp, indent=2) + "\n")
        stale = _install(bundle, root, True)
        combined = stale.stdout + stale.stderr
        if stale.returncode == 0:
            fail("health: install.sh accepted a release the live process does not report")
            print(tail(combined))
        elif "deliberately-stale-health" not in combined or expected_worker not in combined:
            fail("health: the refusal does not name both the release's worker and the one that answered")
            print(tail(combined))
        else:
            ok("health: install.sh refused a release the live process does not report")

        if stale.returncode != 0:
            # The failed release must not stay live: current goes back to the
            # release that ran before this install.
            if "reverting to" not in combined:
                fail("health: the refusal does not say it reverted current")
            elif current.is_symlink() and current.resolve() == good_release:
                ok("health: the failed upgrade put current back on the earlier release")
            else:
                fail("health: the failed upgrade left current on the failed release")
            if previous.is_symlink() and previous.resolve() != good_release:
                ok("health: the failed release is recorded as previous")
            else:
                fail("health: the failed release is not recorded as previous")

            # The failure has to be visible on the host, not only on stderr.
            data = root / "var" / "lib" / "loveriver-entangle"
            marker = data / "FAILED"
            failure_log = data / "failures.log"
            if marker.is_file() and "health check" in marker.read_text():
                ok("health: the refused upgrade left a failure marker")
            else:
                fail("health: the refused upgrade wrote no FAILED marker")
            if failure_log.is_file() and "did not answer its health check" in failure_log.read_text():
                ok("health: the failure log names the failed check")
            else:
                fail("health: the failure log does not name the failed check")

            # The swap and the revert both moved `current`, and both must sit
            # after a backup of the live database.
            backups = sorted((installed / "backups").glob("loveriver-entangle-*.db"))
            if backups:
                ok("health: the failed upgrade took a backup before it moved current")
            else:
                fail("health: the failed upgrade moved current without a backup")

        # 2. A bundle with the real worker passes, which is only possible if the
        # check used the port from the env file. The stamp also gains a key, so
        # this is a new release and not the "already installed" early exit.
        stamp["worker"] = expected_worker
        stamp["healthDrill"] = True
        stamp_path.write_text(json.dumps(stamp, indent=2) + "\n")
        good = _install(bundle, root, True)
        if not check_install(good, "health: install over a live host"):
            print(tail(good.stdout + good.stderr))
        else:
            wanted = f":{port}/api/version"
            if wanted not in good.stdout:
                fail(f"health: the check did not use the port from the env file ({wanted})")
                print(tail(good.stdout))
            else:
                ok("health: install.sh checked the port from /etc/loveriver-entangle.env")

        # A release that answered its check must clear the older marker.
        data = root / "var" / "lib" / "loveriver-entangle"
        if not (data / "FAILED").exists():
            ok("health: a healthy install cleared the failure marker")
        else:
            fail("health: the failure marker survived a healthy install")
        failure_log = data / "failures.log"
        if failure_log.is_file() and "cleared the failure marker" in failure_log.read_text():
            ok("health: the failure log records the recovery")
        else:
            fail("health: the failure log does not record the recovery")
    finally:
        stamp_path.write_bytes(original_stamp)
        if proc.poll() is None:
            proc.terminate()
        try:
            proc.wait(timeout=10)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait(timeout=5)


def reinstall_phase(
    bundle: pathlib.Path,
    root: pathlib.Path,
    node_bin: str,
    current: pathlib.Path,
    releases: pathlib.Path,
) -> None:
    """Reinstalling the bundle that is current must not touch the live tree."""
    if not current.is_symlink():
        fail("reinstall: no current release to reinstall over")
        return
    live = current.resolve()
    sentinel = live / "reinstall-drill.txt"
    sentinel.write_text("written before the reinstall\n")
    releases_before = sorted(p.name for p in releases.iterdir() if p.is_dir())

    again = install(bundle, root, node_bin)
    combined = again.stdout + again.stderr
    if again.returncode != 0:
        fail(f"reinstall: install.sh exited {again.returncode} for the current bundle")
        print(tail(combined))
        return
    if "already installed" not in combined:
        fail("reinstall: install.sh did not say the bundle is already installed")
        print(tail(combined))
    else:
        ok("reinstall: install.sh said the bundle is already installed")

    if sentinel.is_file():
        ok("reinstall: the live release tree was not deleted")
    else:
        fail("reinstall: the live release tree was replaced")
    if current.is_symlink() and current.resolve() == live:
        ok("reinstall: current still points at the same release")
    else:
        fail("reinstall: current moved")
    releases_after = sorted(p.name for p in releases.iterdir() if p.is_dir())
    if releases_after == releases_before:
        ok("reinstall: the release list did not change")
    else:
        fail(f"reinstall: the release list changed: {releases_before} -> {releases_after}")


def backup_timer_phase(
    bundle: pathlib.Path,
    root: pathlib.Path,
    node_bin: str,
    sqlite3_dir: str,
) -> None:
    """The installed backup script and daily timer units must work on their own.

    The timer runs /opt/loveriver-entangle/backup.sh once a day, and install.sh
    runs the same script before a switch. The unit files must schedule it daily,
    keep a missed run, and report failure through the alert unit. The installed
    script must make one proved backup, copy it to BACKUP_COPY_DIR, and leave no
    `.part` file behind.
    """
    installed = root / "opt" / "loveriver-entangle"
    backup_dir = installed / "backups"
    systemd_dir = root / "etc" / "systemd" / "system"
    env_file = root / "etc" / "loveriver-entangle.env"
    script = installed / "backup.sh"
    if not script.is_file():
        fail("daily backup: install.sh did not install backup.sh")
        return
    if script.read_bytes() != (bundle / "backup.sh").read_bytes():
        fail("daily backup: the installed backup.sh is not the bundle's file")
        return
    if not os.access(script, os.X_OK):
        fail("daily backup: backup.sh is not executable")
        return
    ok("daily backup: install.sh installed backup.sh")

    service = systemd_dir / "loveriver-entangle-backup.service"
    timer = systemd_dir / "loveriver-entangle-backup.timer"
    for path, label, needles in (
        (service, "backup service", (
            "Type=oneshot",
            "EnvironmentFile=-/etc/loveriver-entangle.env",
            "ExecStart=/opt/loveriver-entangle/backup.sh",
            "OnFailure=loveriver-entangle-alert.service",
        )),
        (timer, "backup timer", (
            "OnCalendar=daily",
            "Persistent=true",
            "Unit=loveriver-entangle-backup.service",
            "WantedBy=timers.target",
        )),
    ):
        if not path.is_file():
            fail(f"daily backup: install.sh did not write the {label}")
            return
        text = path.read_text()
        missing = [needle for needle in needles if needle not in text]
        if missing:
            fail(f"daily backup: the {label} is missing {missing}")
        else:
            ok(f"daily backup: the installed {label} has the expected settings")

    original_env = env_file.read_bytes()
    mirror = root / "var" / "lib" / "offbox-timer"
    mirror.mkdir(parents=True, exist_ok=True)
    env_file.write_bytes(original_env + f"\nBACKUP_COPY_DIR={mirror}\n".encode())
    before = (
        {p.name for p in backup_dir.glob("loveriver-entangle-*.db")}
        if backup_dir.is_dir()
        else set()
    )
    env = dict(os.environ)
    env["ROOT"] = str(root)
    env["PATH"] = f"{sqlite3_dir}:{env.get('PATH', '')}"
    try:
        done = subprocess.run(
            [str(script)], env=env, capture_output=True, text=True, timeout=120,
        )
        combined = done.stdout + done.stderr
        if done.returncode != 0:
            fail(f"daily backup: the installed backup.sh exited {done.returncode}")
            print(tail(combined))
            return
        ok("daily backup: the installed backup.sh exits 0")
        added = sorted(
            {p.name for p in backup_dir.glob("loveriver-entangle-*.db")} - before
        )
        if len(added) != 1:
            fail(f"daily backup: expected one new backup, got {added}")
            return
        name = added[0]
        if not re.fullmatch(r"loveriver-entangle-[0-9]{8}T[0-9]{6}(?:-[0-9]+)?\.db", name):
            fail(f"daily backup: unexpected backup name {name}")
        if (not (mirror / name).is_file()
                or (mirror / name).read_bytes() != (backup_dir / name).read_bytes()):
            fail(f"daily backup: the mirror has no byte-identical copy of {name}")
        else:
            ok(f"daily backup: {name} is in the backup directory and the mirror")
        if list(backup_dir.glob("*.part")):
            fail("daily backup: the run left a .part file behind")
        else:
            ok("daily backup: the run left no .part file")
        if read_row(node_bin, backup_dir / name) is None:
            fail(f"daily backup: {name} has no price row")
        else:
            ok(f"daily backup: {name} holds the price row")
    finally:
        env_file.write_bytes(original_env)


def ownership_phase(bundle: pathlib.Path) -> None:
    """install.sh must chown the data directory and release tree on a real host.

    A real install runs as root with a service account. The data directory must
    belong to loveriver-entangle so the service can write prices.sqlite, and the
    release tree must belong to root so the service can read its own public/
    tree. These commands are guarded by `if [ -z "$ROOT" ]` so a prefixed test
    install does not touch the host. This phase reads install.sh and verifies
    the guards and commands are present, so a regression that removes them is
    caught without needing root.
    """
    script = (bundle / "install.sh").read_text()

    # Regex patterns that match the essential command structure while allowing
    # flexible whitespace, quotes and comments.  This catches a removed or
    # broken command without failing on harmless reformatting.
    checks = (
        (r'chown\s+loveriver-entangle:loveriver-entangle\s+["\']?\$data_dir["\']?',
         "data directory chown to loveriver-entangle"),
        (r'chown\s+-R\s+root:root\s+["\']?\$release_dir["\']?',
         "release tree chown to root"),
        (r'find\s+["\']?\$release_dir/public["\']?\s+-type\s+d\s+-exec\s+chmod\s+0755\s+\{\}\s+\+',
         "public directory permissions (0755)"),
        (r'find\s+["\']?\$release_dir/public["\']?\s+-type\s+f\s+-exec\s+chmod\s+0644\s+\{\}\s+\+',
         "public file permissions (0644)"),
    )
    for pattern, label in checks:
        if re.search(pattern, script):
            ok(f"ownership: install.sh {label}")
        else:
            fail(f"ownership: install.sh is missing {label}")

    # Verify the chown commands sit inside an `if [ -z "$ROOT" ]` guard so
    # they do not run (and fail) during a prefixed test install.  The guard
    # block is matched flexibly: optional spaces around brackets, semicolon,
    # and any content between `then` and `fi`.
    guard_pattern = r'if\s*\[+\s*-z\s*["\']?\$\{?ROOT\}?["\']?\s*\]+\s*;?\s*then\b(.*?)\bfi\b'
    guard_blocks = re.findall(guard_pattern, script, re.DOTALL)

    data_chown_in_guard = any(
        re.search(r'chown\s+loveriver-entangle:loveriver-entangle', block)
        for block in guard_blocks
    )
    release_chown_in_guard = any(
        re.search(r'chown\s+-R\s+root:root', block)
        for block in guard_blocks
    )

    if data_chown_in_guard:
        ok("ownership: data directory chown is guarded for real installs only")
    else:
        fail("ownership: data directory chown is not guarded by a real-install check")
    if release_chown_in_guard:
        ok("ownership: release tree chown is guarded for real installs only")
    else:
        fail("ownership: release tree chown is not guarded by a real-install check")


def main() -> int:
    print(f"python {sys.version.split()[0]}", flush=True)
    if sys.version_info[:2] != (3, 12):
        print(
            f"FAIL requires Python 3.12, got "
            f"{sys.version_info.major}.{sys.version_info.minor}"
        )
        return 1
    node_bin = shutil.which("node")
    if node_bin is None:
        fail("node is not on PATH; the bundle cannot be installed")
        return 1

    if not build_bundle() or not TARBALL.is_file():
        return 1

    expected_worker = expected_worker_id()
    if expected_worker is None:
        return 1

    workdir = pathlib.Path(tempfile.mkdtemp(prefix="loveriver-entangle-install-check-"))
    bundle = workdir / "bundle"
    root = workdir / "root"
    bundle.mkdir()

    # The installer now runs sqlite3 VACUUM INTO before switching current, so
    # the check needs the sqlite3 CLI on PATH during the install.sh runs. When
    # the host has no CLI (libsqlite3 may be present without it, as in this
    # sandbox), stage a thin wrapper into the workdir.
    sqlite3_dir = shutil.which("sqlite3")
    if sqlite3_dir is None:
        sqlite3_dir = str(workdir / "bin")
        (workdir / "bin").mkdir()
        staged = workdir / "bin" / "sqlite3"
        if not _stage_sqlite3_bin(staged):
            fail("could not stage a sqlite3 binary for the install check")
            return 1
    else:
        sqlite3_dir = os.path.dirname(sqlite3_dir)
    sqlite3_on_path = sqlite3_dir
    sqlite3_dir_inner = sqlite3_on_path
    def _install(b, r, fh=False):
        return install(b, r, node_bin, force_health=fh, sqlite3_dir=sqlite3_dir_inner)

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

        # Build identity: the extracted BUILD.json must match the sidecar the
        # break-glass bundle publishes next to the tarball.
        sidecar = BUILD / "loveriver-entangle-vps.BUILD.json"
        if sidecar.is_file():
            if build_stamp.read_bytes() != sidecar.read_bytes():
                fail("extracted BUILD.json does not match the .BUILD.json sidecar")
                return 1
            ok("extracted BUILD.json matches the .BUILD.json sidecar")

        # And its indexSha256 must match the sha256 of the shipped shell.
        actual_index_sha = hashlib.sha256((bundle / "public" / "index.html").read_bytes()).hexdigest()
        if recorded.get("indexSha256") != actual_index_sha:
            fail(
                f"BUILD.json indexSha256 is {recorded.get('indexSha256')!r}, "
                f"the shipped shell is {actual_index_sha!r}"
            )
            return 1
        ok("BUILD.json indexSha256 matches the shipped shell")

        installed = root / "opt" / "loveriver-entangle"
        current = installed / "current"
        releases = installed / "releases"
        public = current / "public"
        env_file = root / "etc" / "loveriver-entangle.env"
        unit = root / "etc" / "systemd" / "system" / "loveriver-entangle.service"
        data_db = root / "var" / "lib" / "loveriver-entangle" / "prices.sqlite"

        original_worker = (bundle / "worker.js").read_bytes()
        original_index = (bundle / "public" / "index.html").read_bytes()
        original_stamp = build_stamp.read_bytes()
        original_release = None

        # --- fresh install -------------------------------------------------
        first = install(bundle, root, node_bin, sqlite3_dir=sqlite3_on_path)
        if not check_install(first, "fresh install"):
            return 1

        if not env_file.is_file():
            fail("fresh install wrote no /etc/loveriver-entangle.env")
            return 1
        if b"HOST=127.0.0.1" not in env_file.read_bytes():
            fail("fresh install's env file does not hold env.example's HOST")
        else:
            ok("fresh install wrote the env file")

        for path, label in (
            (current / "server.mjs", "server"),
            (current / "assets.mjs", "assets shim"),
            (current / "sqlite-store.mjs", "sqlite shim"),
            (current / "BUILD.json", "build stamp"),
            (unit, "systemd unit"),
            (root / "etc" / "systemd" / "system" / "loveriver-entangle-alert.service", "failure alert unit"),
            (installed / "report-failure.sh", "failure recorder"),
        ):
            if path.is_file():
                ok(f"fresh install wrote {label}")
            else:
                fail(f"fresh install did not write {label}: {path}")

        if unit.is_file() and "OnFailure=loveriver-entangle-alert.service" in unit.read_text():
            ok("fresh install's unit starts the failure alert unit")
        else:
            fail("the installed unit does not name OnFailure=loveriver-entangle-alert.service")

        if not current.is_symlink():
            fail("fresh install did not create the current symlink")
            return 1
        else:
            ok("fresh install created the current symlink")
        if (len(list(releases.iterdir())) if releases.is_dir() else 0) != 1:
            fail(f"fresh install created {len(list(releases.iterdir())) if releases.is_dir() else 0} releases, expected 1")
            return 1
        else:
            ok("fresh install created one release")
        original_release = current.resolve()

        same(current / "worker.js", original_worker, "fresh install")
        same(public / "index.html", original_index, "fresh install")
        same(current / "BUILD.json", original_stamp, "fresh install")

        smoke_installed(
            current,
            root / "var" / "lib" / "loveriver-entangle",
            node_bin,
            expected_worker,
            original_index,
            "fresh install",
        )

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
        upgraded_worker = (bundle / "worker.js").read_bytes()
        upgraded_index = (bundle / "public" / "index.html").read_bytes()
        stamp = json.loads(original_stamp)
        stamp["upgradeDrill"] = True
        # Keep the build identity consistent with the mutated shell, so the
        # installer's identity check still passes on a valid new build.
        stamp["assets"] = hashlib.sha256(upgraded_index).hexdigest()[:12]
        stamp["indexSha256"] = hashlib.sha256(upgraded_index).hexdigest()
        build_stamp.write_text(json.dumps(stamp, indent=2) + "\n")
        upgraded_stamp = build_stamp.read_bytes()

        second = install(bundle, root, node_bin, sqlite3_dir=sqlite3_on_path)
        if not check_install(second, "upgrade install"):
            return 1

        differs(current / "worker.js", original_worker, "upgrade")
        same(current / "worker.js", upgraded_worker, "upgrade")
        differs(public / "index.html", original_index, "upgrade")
        same(public / "index.html", upgraded_index, "upgrade")
        differs(current / "BUILD.json", original_stamp, "upgrade")
        same(current / "BUILD.json", upgraded_stamp, "upgrade")

        if (len(list(releases.iterdir())) if releases.is_dir() else 0) != 2:
            fail(f"upgrade left {len(list(releases.iterdir())) if releases.is_dir() else 0} releases, expected 2")
        else:
            ok("upgrade kept exactly two releases")
        if current.resolve() == original_release:
            fail("upgrade did not move current to a new release")
        else:
            ok("upgrade moved current to a new release")
        previous_release = installed / "previous"
        if previous_release.is_symlink() and previous_release.resolve() == original_release:
            ok("upgrade recorded the previous release")
        else:
            fail("upgrade did not record the previous release")
        old_release = previous_release.resolve() if previous_release.is_symlink() else None
        if old_release is not None and (old_release / "public" / "index.html").is_file():
            if (old_release / "public" / "index.html").read_bytes() == original_index:
                ok("upgrade kept the previous release tree")
            else:
                fail("previous release tree is not the one the upgrade replaced")
        else:
            fail("upgrade did not keep the previous release")
        if (installed / "public.new").exists():
            fail("upgrade left a staged public.new behind")
        else:
            ok("upgrade left no public.new behind")

        if not env_file.is_file():
            fail("upgrade removed /etc/loveriver-entangle.env")
        elif env_file.read_bytes() != env_after_marker:
            fail("upgrade rewrote /etc/loveriver-entangle.env instead of leaving it alone")
        else:
            ok("upgrade left /etc/loveriver-entangle.env byte-for-byte unchanged")

        row = read_row(node_bin, data_db)
        if row is None:
            return 1
        if row.get("fetched_at") != SENTINEL_FETCHED_AT or row.get("prices") != SENTINEL_PRICES:
            fail(f"upgrade did not preserve the snapshot row: {row!r}")
        else:
            ok("upgrade preserved the price_snapshot row")

        # The installer must have taken a VACUUM INTO backup of the live
        # database before switching current. Exactly one backup should exist
        # now, and it must be a readable database with the same row.
        backup_dir = installed / "backups"
        backup_files = sorted(backup_dir.glob("loveriver-entangle-*.db")) if backup_dir.is_dir() else []
        if len(backup_files) != 1:
            fail(
                "upgrade did not leave exactly one backup; found "
                f"{len(backup_files)}: "
                + ", ".join(p.name for p in backup_files)
            )
        else:
            ok("upgrade took a timestamped SQLite backup")
            # The backup is written as `.part` and renamed when whole, so a complete
            # one leaves no temporary name behind for the live check to read.
            leftover = sorted(backup_dir.glob("loveriver-entangle-*.part"))
            if leftover:
                fail("a finished backup left a temporary file: "
                     + ", ".join(p.name for p in leftover))
            else:
                ok("backup: the temporary .part name is gone once the file is whole")
            upgrade_out = second.stdout + second.stderr
            if "checked the backup: quick_check ok, the price row is there" in upgrade_out:
                ok("backup: install.sh proved quick_check and the price row before the switch")
            else:
                fail("backup: install.sh did not report the backup check before the switch")
            backup_path = backup_files[0]
            backup_row = node_db(
                node_bin,
                backup_path,
                "const row = db.prepare(\"SELECT fetched_at, prices FROM price_snapshot WHERE id = 1\").get();"
                "console.log(JSON.stringify(row ?? null));",
            )
            if backup_row.returncode != 0:
                fail("backup is not a readable SQLite database")
                print(tail(backup_row.stdout + backup_row.stderr))
            else:
                try:
                    backup_row_data = json.loads(backup_row.stdout.strip())
                except json.JSONDecodeError as exc:
                    fail(f"backup row did not return JSON: {exc}")
                else:
                    if (
                        backup_row_data.get("fetched_at") != SENTINEL_FETCHED_AT
                        or backup_row_data.get("prices") != SENTINEL_PRICES
                    ):
                        fail(
                            "backup row does not match the live row: "
                            f"{backup_row_data!r}"
                        )
                    else:
                        ok("backup contains the seeded snapshot row")

        # --- sqlite3 missing with live data --------------------------------
        # The backup shells out to sqlite3, so an upgrade over an existing
        # database must fail before the switch when the CLI is gone.
        missing_sqlite3_phase(
            bundle, root, node_bin, current, backup_dir, workdir / "bin-no-sqlite3"
        )

        # --- sqlite3 missing before a rollback -----------------------------
        # `--rollback` backs up before it swaps the links, so it must refuse the
        # same way and leave both links where they are.
        missing_sqlite3_rollback_phase(
            bundle,
            root,
            node_bin,
            current,
            installed / "previous",
            backup_dir,
            workdir / "bin-no-sqlite3-rollback",
        )

        # --- schema refusals on rollback ------------------------------------
        # A schema change, or two releases that disagree on the schema version,
        # must stop a rollback before the backup and before either link moves.
        rollback_schema_phase(
            bundle,
            root,
            node_bin,
            current,
            installed / "previous",
            sqlite3_on_path,
            backup_dir,
        )

        # --- tampered shell ------------------------------------------------
        # BUILD.json's indexSha256 must match the shipped page, or the bundle is
        # corrupt. The refusal must come before anything is written, and the
        # live release must still answer with its own page.
        tampered_shell_phase(
            bundle,
            root,
            node_bin,
            current,
            releases,
            backup_dir,
            sqlite3_on_path,
            root / "var" / "lib" / "loveriver-entangle",
        )

        smoke_installed(
            current,
            root / "var" / "lib" / "loveriver-entangle",
            node_bin,
            expected_worker,
            upgraded_index,
            "upgrade install",
        )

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
                third = install(bundle, root, node_bin, sqlite3_dir=sqlite3_on_path)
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
                if (current / "worker.js").read_bytes() != upgraded_worker:
                    fail("failed copy: the worker changed even though the copy failed")
                else:
                    ok("failed copy: the worker was not touched")
                assert_serves(current, root / "var" / "lib" / "loveriver-entangle", upgraded_index)
        finally:
            index_source.chmod(0o644)

        # --- forced health check -------------------------------------------
        health_phase(bundle, workdir, node_bin, expected_worker, sqlite3_on_path, _install)

        # --- reinstall the same bundle --------------------------------------
        # The build id comes from BUILD.json, so the same tarball names the
        # release that is already current. A second run must stop before it
        # deletes and re-copies the tree the service is running from.
        reinstall_phase(bundle, root, node_bin, current, releases)

        # --- backup copied off the host ------------------------------------
        # BACKUP_COPY_DIR in the env file copies each pre-switch backup off the
        # host; a configured directory that is missing must stop the switch.
        backup_copy_phase(bundle, root, node_bin, current, backup_dir, sqlite3_on_path)

        # --- two switches in one second ------------------------------------
        # A backup name built only from the timestamp collides inside a second,
        # and VACUUM INTO will not write over a file, so the second switch would
        # fail. The name must count up instead.
        backup_name_phase(
            bundle,
            root,
            node_bin,
            current,
            backup_dir,
            root / "var" / "lib" / "offbox",
            sqlite3_on_path,
        )

        # --- a stamp that does not cover the code --------------------------
        # The release id hashes the whole bundle, so an edited worker.js can
        # never land on the directory `previous` names.
        previous_tree_phase(bundle, root, node_bin, current, sqlite3_on_path)

        # --- a backup that reads but holds no price row ---------------------
        # The check before the switch is what makes "checked the backup" mean
        # something: a file with no prices must stop the release from landing.
        unproven_backup_phase(
            bundle,
            workdir / "unproven-root",
            node_bin,
            sqlite3_on_path,
        )

        # --- daily backup timer ---------------------------------------------
        # The timer runs the installed backup script every day; a deploy runs the
        # same script. The installed copy must make a proved backup and mirror it
        # without touching the releases. Runs last so the extra backup file does
        # not change the earlier "exactly one backup" counts.
        backup_timer_phase(bundle, root, node_bin, sqlite3_on_path)

        # --- ownership -------------------------------------------------------
        # install.sh must chown the data directory to loveriver-entangle and the
        # release tree to root on a real host, and fix public/ permissions.
        ownership_phase(bundle)


        if failures:
            return 1
        print("\nall VPS installer checks passed")
        return 0
    finally:
        shutil.rmtree(workdir, ignore_errors=True)


if __name__ == "__main__":
    sys.exit(main())
