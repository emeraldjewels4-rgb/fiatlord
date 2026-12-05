#!/usr/bin/env python3
"""Runnable, credential-free checks for the three deployment targets.

The operator checklist in deploy/TARGETS.md used to be prose. This file is its
runnable half: it inspects the checkout for Linux, Windows/WSL and x10hosting,
and it reports every live step as BLOCKED because no host, path, account or
authorization is part of this repository.

    python3 deploy/check_targets.py all
    python3 deploy/check_targets.py linux
    python3 deploy/check_targets.py windows
    python3 deploy/check_targets.py x10
    python3 deploy/check_targets.py web

Nothing here connects to a database, a Connect worker, a cPanel account or a
web host. It does not read deploy/secrets.env or .env. The only commands it
executes are local, read-only checks: `bash -n`, `make` target inspection, one
`bootstrap-deploy.sh install <node>` invocation that must stop at preflight, and
one `x10_deploy.py status` invocation that must stop before any request. Both
are run with operator credentials removed from the environment, and both are
expected to report BLOCKED/non-zero without config.

Exit codes: 0 PASS, 1 FAIL, 2 HARNESS ERROR, 3 BLOCKED, 4 NOT RUN.
Where several checks run, the worst severity wins: 0 < 4 < 3 < 1 < 2.
"""

from __future__ import annotations

import argparse
import ast
import json
import os
import platform
import re
import shutil
import subprocess
import sys
from dataclasses import dataclass
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]

PASS = 0
FAIL = 1
HARNESS = 2
BLOCKED = 3
NOT_RUN = 4

LABELS = {
    PASS: "PASS",
    FAIL: "FAIL",
    HARNESS: "HARNESS ERROR",
    BLOCKED: "BLOCKED",
    NOT_RUN: "NOT RUN",
}
RANK = {PASS: 0, NOT_RUN: 1, BLOCKED: 2, FAIL: 3, HARNESS: 4}

TEXT_SUFFIXES = {
    ".sh", ".py", ".php", ".json", ".sql", ".md", ".properties",
    ".java", ".ts", ".js", ".mjs", ".html", ".css", ".yml", ".yaml",
}
TEXT_NAMES = {"Makefile", "deploy", "recon-wrapper"}


@dataclass(frozen=True)
class Result:
    name: str
    code: int
    detail: str = ""


class Report:
    def __init__(self) -> None:
        self.results: list[Result] = []

    def add(self, name: str, code: int, detail: str = "") -> None:
        self.results.append(Result(name, code, detail))

    def worst(self) -> int:
        return max((result.code for result in self.results), key=lambda code: RANK[code], default=PASS)

    def show(self, start: int = 0) -> None:
        for result in self.results[start:]:
            line = "%-13s %s" % (LABELS[result.code], result.name)
            if result.detail:
                line += ": " + result.detail
            print(line)


def read_text(path: Path) -> str:
    return path.read_text(encoding="utf-8", errors="replace")


def run(command: list[str], *, cwd: Path, timeout: float = 20.0) -> subprocess.CompletedProcess[str] | None:
    try:
        return subprocess.run(
            command,
            cwd=str(cwd),
            capture_output=True,
            text=True,
            errors="replace",
            timeout=timeout,
            env=clean_env(),
        )
    except (OSError, subprocess.SubprocessError):
        return None


def clean_env() -> dict[str, str]:
    """Keep the local toolchain, drop every operator credential namespace."""
    drop = ("X10_", "MYSQL_", "KAFKA_", "CONNECT_", "RECON_")
    return {key: value for key, value in os.environ.items() if not key.startswith(drop)}


def is_wsl() -> bool:
    return "microsoft" in platform.release().lower() or bool(os.environ.get("WSL_DISTRO_NAME"))


def shell_path() -> str | None:
    return shutil.which("bash")


def deployment_text_files(root: Path) -> list[Path]:
    """Only files the deployment actually consumes, not the whole app shell."""
    files = [
        root / "x10_deploy.py",
        root / "x10_fuse.py",
        root / "x10_ai.py",
        root / "x10_agent.py",
        root / "build" / "web" / "live.php",
        root / "build" / "web" / "web9999" / "index.html",
        root / "build" / "web" / "mining" / "index.html",
    ]
    for base in (root / "database",):
        for path in base.rglob("*"):
            if any(part in {".git", "node_modules", "__pycache__"} for part in path.parts):
                continue
            if path.is_file() and (path.suffix in TEXT_SUFFIXES or path.name in TEXT_NAMES):
                files.append(path)
    return sorted({path for path in files if path.is_file()})


def check_layout(root: Path, report: Report) -> None:
    required = [
        "database/deploy/TARGETS.md",
        "database/deploy/Makefile",
        "database/deploy/deploy",
        "database/deploy/bootstrap-deploy.sh",
        "database/deploy/check_db.py",
        "database/deploy/secrets.env.example",
        "database/deploy/connectors/source-mariadb.json",
        "database/deploy/connectors/sink-mutable.json",
        "database/deploy/connectors/sink-ledger.json",
        "database/deploy/cron.d/recon-wrapper",
        "database/deploy/logrotate.d/recon-wrapper",
        "database/sql/schema.sql",
        "database/sql/soft-delete.sql",
        "database/sql/verify-keys.sql",
        "database/scripts/x10_push.php",
        "build/web/web9999/index.html",
        "build/web/mining/index.html",
        "build/web/live.php",
        "x10_deploy.py",
    ]
    missing = [name for name in required if not (root / name).is_file()]
    if missing:
        report.add("common/layout", FAIL, "missing " + ", ".join(missing))
    else:
        report.add("common/layout", PASS, "%d required files present" % len(required))


def check_no_tracked_secrets(root: Path, report: Report) -> None:
    git = shutil.which("git")
    if not git:
        report.add("common/no-tracked-secrets", NOT_RUN, "git is not installed")
        return
    sensitive = ["database/deploy/secrets.env", ".env", "chain/.env"]
    tracked = []
    for name in sensitive:
        done = run([git, "-C", str(root), "ls-files", "--error-unmatch", "--", name], cwd=root, timeout=10)
        if done is None:
            report.add("common/no-tracked-secrets", HARNESS, "git could not run")
            return
        if done.returncode == 0:
            tracked.append(name)
        elif done.returncode != 1:
            report.add("common/no-tracked-secrets", HARNESS, "git ls-files exited %d" % done.returncode)
            return
    if tracked:
        report.add("common/no-tracked-secrets", FAIL, "tracked: " + ", ".join(tracked))
        return
    present = [name for name in sensitive if (root / name).exists()]
    detail = "no secret file is tracked"
    if present:
        detail += "; present but untracked and not read: " + ", ".join(present)
    report.add("common/no-tracked-secrets", PASS, detail)


def check_line_endings(root: Path, report: Report) -> None:
    bad = []
    for path in deployment_text_files(root):
        try:
            raw = path.read_bytes()
        except OSError:
            continue
        if b"\r\n" in raw:
            bad.append(str(path.relative_to(root)))
    if bad:
        report.add("common/lf-endings", FAIL, "CRLF in " + ", ".join(bad[:6]))
    else:
        report.add("common/lf-endings", PASS, "shell, SQL and config files use LF")


def check_python_syntax(root: Path, report: Report) -> None:
    files = sorted(
        path for path in root.rglob("*.py")
        if not any(part in {".git", "node_modules", ".worktrees", "__pycache__"} for part in path.parts)
    )
    failures = []
    for path in files:
        try:
            ast.parse(read_text(path), filename=str(path))
        except SyntaxError as error:
            failures.append("%s:%s" % (path.relative_to(root), error.lineno))
    if failures:
        report.add("common/python-syntax", FAIL, ", ".join(failures[:6]))
    elif not files:
        report.add("common/python-syntax", NOT_RUN, "no Python files found")
    else:
        report.add("common/python-syntax", PASS, "%d files parse" % len(files))


def check_json_config(root: Path, report: Report) -> None:
    files = sorted((root / "database" / "deploy" / "connectors").glob("*.json"))
    files.append(root / "build" / "site-fiatlord.deploy.json")
    failures = []
    names = []
    for path in files:
        if not path.is_file():
            failures.append(str(path.relative_to(root)) + " missing")
            continue
        try:
            payload = json.loads(read_text(path))
        except json.JSONDecodeError as error:
            failures.append("%s:%s" % (path.name, error.lineno))
            continue
        if path.parent.name == "connectors":
            name = payload.get("name")
            if not isinstance(name, str) or not name:
                failures.append(path.name + " has no name")
            else:
                names.append(name)
    duplicates = sorted({name for name in names if names.count(name) > 1})
    if duplicates:
        failures.append("duplicate connector names: " + ", ".join(duplicates))
    if failures:
        report.add("common/json-config", FAIL, "; ".join(failures[:6]))
    else:
        report.add("common/json-config", PASS, "%d connector/worker files parse" % len(files))


def check_sql(root: Path, report: Report) -> None:
    schema_path = root / "database" / "sql" / "schema.sql"
    soft_path = root / "database" / "sql" / "soft-delete.sql"
    if not schema_path.is_file() or not soft_path.is_file():
        report.add("common/sql-schema", FAIL, "sql/schema.sql or sql/soft-delete.sql is missing")
        return
    schema = read_text(schema_path)
    soft = read_text(soft_path)
    # Comments may discuss DROP; only executable statements matter.
    executable_schema = "\n".join(line.split("--", 1)[0] for line in schema.splitlines())
    required_schema = [
        "CREATE TABLE ledger_entries",
        "CREATE TABLE cached_balance",
        "CREATE TRIGGER balance_after_insert",
        "CREATE TRIGGER ledger_entries_no_delete",
    ]
    missing = [needle for needle in required_schema if needle not in executable_schema]
    if "DROP TABLE" in executable_schema.upper():
        missing.append("executable DROP TABLE")
    required_soft = [
        "ALTER TABLE IF EXISTS accounts",
        "ALTER TABLE IF EXISTS settings",
        "ADD COLUMN IF NOT EXISTS deleted_at",
        "idx_accounts_deleted_at",
        "idx_settings_deleted_at",
    ]
    missing.extend(needle for needle in required_soft if needle not in soft)
    if missing:
        report.add("common/sql-schema", FAIL, "missing " + "; ".join(missing[:6]))
    else:
        report.add(
            "common/sql-schema",
            PASS,
            "ledger, balance trigger, soft-delete columns/indexes are present; no executable DROP TABLE",
        )


def check_linux(root: Path, report: Report) -> None:
    on_linux = platform.system() == "Linux" or is_wsl()
    report.add(
        "linux/host",
        PASS if on_linux else NOT_RUN,
        platform.platform() if on_linux else "not Linux/WSL; structural checks only",
    )

    bash = shell_path()
    scripts = [
        root / "database" / "deploy" / "bootstrap-deploy.sh",
        root / "database" / "deploy" / "deploy",
        root / "database" / "deploy" / "dry-run.sh",
        root / "database" / "deploy" / "test-gate-cases.sh",
        root / "database" / "scripts" / "recon-wrapper.sh",
    ]
    if not bash:
        report.add("linux/shell-syntax", NOT_RUN, "bash is not installed")
    else:
        failures = []
        for path in scripts:
            if not path.is_file():
                failures.append(str(path.relative_to(root)) + " missing")
                continue
            done = run([bash, "-n", str(path)], cwd=root, timeout=15)
            if done is None or done.returncode != 0:
                failures.append(str(path.relative_to(root)))
        report.add(
            "linux/shell-syntax",
            FAIL if failures else PASS,
            "bash -n failed for " + ", ".join(failures[:6]) if failures else "%d shell scripts pass bash -n" % len(scripts),
        )

    if os.name == "posix":
        modes = []
        for name in (
            "database/deploy/bootstrap-deploy.sh",
            "database/deploy/deploy",
            "database/deploy/dry-run.sh",
            "database/deploy/test-gate-cases.sh",
            "database/scripts/recon-wrapper.sh",
        ):
            path = root / name
            if path.is_file() and not os.access(path, os.X_OK):
                modes.append(name)
        report.add(
            "linux/executable-bits",
            FAIL if modes else PASS,
            "not executable: " + ", ".join(modes) if modes else "operator entry points are executable",
        )

    makefile_path = root / "database" / "deploy" / "Makefile"
    if not makefile_path.is_file():
        report.add("linux/make-targets", FAIL, "database/deploy/Makefile is missing")
    else:
        makefile = read_text(makefile_path)
        targets = re.findall(r"^([A-Za-z0-9_-]+):", makefile, re.MULTILINE)
        wanted = ["install", "upgrade", "verify", "recon", "gate"]
        missing_targets = [name for name in wanted if name not in targets]
        report.add(
            "linux/make-targets",
            FAIL if missing_targets else PASS,
            "missing make target(s): " + ", ".join(missing_targets) if missing_targets else "install/upgrade/verify/recon/gate are present",
        )

    secrets = root / "database" / "deploy" / "secrets.env"
    if secrets.exists():
        report.add(
            "linux/install-stops-at-preflight",
            BLOCKED,
            "operator secrets.env is present; this offline check does not read it and does not run install",
        )
    elif not bash:
        report.add("linux/install-stops-at-preflight", NOT_RUN, "bash is not installed")
    else:
        done = run(
            [bash, str(root / "database" / "deploy" / "bootstrap-deploy.sh"), "install", "linux"],
            cwd=root,
            timeout=20,
        )
        output = "" if done is None else (done.stdout + done.stderr)
        stopped = (
            done is not None
            and done.returncode == BLOCKED
            and "missing deploy/secrets.env" in output
            and "nothing was changed" in output
        )
        report.add(
            "linux/install-stops-at-preflight",
            PASS if stopped else FAIL,
            "preflight refused missing secrets and stopped"
            if stopped
            else "expected exit 3 and a missing-secret refusal, got %r"
            % (None if done is None else (done.returncode, output[-160:])),
        )

    report.add(
        "linux/live-database-and-connectors",
        BLOCKED,
        "database host, Connect listener, node name and authorization were not supplied; no connection attempted",
    )


def check_windows(root: Path, report: Report) -> None:
    bash = shell_path()
    native = os.name == "nt" and not is_wsl()
    if native and not bash:
        report.add(
            "windows/shell-host",
            BLOCKED,
            "native PowerShell deployment is not implemented; use WSL or Git Bash",
        )
    elif is_wsl():
        report.add("windows/shell-host", PASS, "WSL shell is available (host %s)" % platform.platform())
    elif native and bash:
        report.add("windows/shell-host", PASS, "Git Bash is available; native PowerShell is not implemented")
    else:
        report.add(
            "windows/shell-host",
            NOT_RUN,
            "not a Windows/WSL host; structural checks only",
        )

    report.add(
        "windows/native-powershell",
        NOT_RUN,
        "not implemented; this checklist covers WSL/Git Bash only",
    )

    if not bash:
        report.add("windows/bash-syntax", NOT_RUN, "bash is not installed")
    else:
        scripts = [
            root / "database" / "deploy" / "bootstrap-deploy.sh",
            root / "database" / "deploy" / "deploy",
            root / "database" / "deploy" / "dry-run.sh",
            root / "database" / "deploy" / "test-gate-cases.sh",
            root / "database" / "scripts" / "recon-wrapper.sh",
        ]
        failures = []
        for path in scripts:
            done = run([bash, "-n", str(path)], cwd=root, timeout=15)
            if done is None or done.returncode != 0:
                failures.append(str(path.relative_to(root)))
        report.add(
            "windows/bash-syntax",
            FAIL if failures else PASS,
            "bash -n failed for " + ", ".join(failures[:6]) if failures else "scripts parse under bash",
        )

    report.add(
        "windows/live-service-and-firewall",
        BLOCKED,
        "Windows service/WSL unit, Connect listener and firewall peers were not supplied; no connection attempted",
    )


def check_x10(root: Path, report: Report) -> None:
    pages = [
        root / "build" / "web" / "web9999" / "index.html",
        root / "build" / "web" / "mining" / "index.html",
        root / "build" / "web" / "live.php",
        root / "build" / "web" / "live.js",
    ]
    missing_pages = [str(path.relative_to(root)) for path in pages if not path.is_file()]
    report.add(
        "x10/pages",
        FAIL if missing_pages else PASS,
        "missing " + ", ".join(missing_pages) if missing_pages else "web9999, mining, live.php and live.js are present",
    )

    deploy_path = root / "x10_deploy.py"
    deploy = read_text(deploy_path) if deploy_path.is_file() else ""
    wiring = [
        '"file": "web9999/index.html"',
        '"file": "mining/index.html"',
        '"file": "live.js"',
        "def local_files",
        "def _require_deployment",
        "if args.command != \"verify\":",
    ]
    missing_wiring = [needle for needle in wiring if needle not in deploy]
    report.add(
        "x10/static-wiring",
        FAIL if missing_wiring else PASS,
        "missing " + ", ".join(missing_wiring) if missing_wiring else "PAGES, ASSETS, local_files and the deployment guard are wired",
    )

    api = root / "build" / "web" / "api" / "web9999"
    report.add(
        "x10/api-tree",
        NOT_RUN if not api.is_dir() else PASS,
        "build/web/api/web9999 is absent; push skips the API tree, so API health cannot be verified from this checkout"
        if not api.is_dir()
        else "API source tree is present",
    )

    dotenv = root / ".env"
    if dotenv.exists():
        report.add(
            "x10/status-stops-without-host",
            BLOCKED,
            ".env is present; this offline check does not read it and does not call status, push or verify",
        )
    else:
        done = run([sys.executable, str(root / "x10_deploy.py"), "status"], cwd=root, timeout=20)
        output = "" if done is None else (done.stdout + done.stderr)
        refused = (
            done is not None
            and done.returncode != 0
            and "no X10_REMOTE_DIR" in output
            and "nothing here guesses" in output
        )
        report.add(
            "x10/status-stops-without-host",
            PASS if refused else FAIL,
            "status refused missing host/path configuration before any request"
            if refused
            else "expected a missing-host refusal, got %r"
            % (None if done is None else (done.returncode, output[-160:])),
        )

    report.add(
        "x10/live-upload-and-verify",
        BLOCKED,
        "X10_CPANEL_*, X10_REMOTE_DIR and X10_SITE_DB were not supplied; no upload, pull or verify was attempted",
    )


def check_web(root: Path, report: Report) -> None:
    web = root / "build" / "web"
    live = web / "live.php"
    live_js = web / "live.js"
    pages = [web / "web9999" / "index.html", web / "mining" / "index.html"]
    failures = []
    if not live.is_file():
        failures.append("live.php missing")
    else:
        php = read_text(live)
        for needle in ("text/event-stream", "live_send('snapshot'", "live_send('ping'",
                       "LIVE_MAX_SECONDS", "LIVE_MAX_STREAMS",
                       "HTTP_HOST", "HTTP_X_FORWARDED_PROTO", "HTTP_X_FORWARDED_HOST"):
            if needle not in php:
                failures.append("live.php lacks " + needle)
    if not live_js.is_file():
        failures.append("live.js missing")
    else:
        shared = read_text(live_js)
        for needle in ("FatlordLive", "new EventSource", "reconnect"):
            if needle not in shared:
                failures.append("live.js lacks " + needle)
    for page in pages:
        text = read_text(page) if page.is_file() else ""
        for needle in ("/live.js", "/live.php", "FatlordLive"):
            if needle not in text:
                failures.append("%s lacks %s" % (page.name, needle))
    report.add(
        "web/live-pages",
        FAIL if failures else PASS,
        "; ".join(failures[:6]) if failures else "both pages load the shared SSE client and endpoint",
    )

    scan = root / "chain" / "src" / "loveriver-scan.ts"
    cli = root / "chain" / "src" / "cli.ts"
    if not scan.is_file() or not cli.is_file():
        report.add("web/scan-cli", FAIL, "loveriver scan source is missing")
    elif "loveriver scan" not in read_text(cli):
        report.add("web/scan-cli", FAIL, "cli.ts does not advertise loveriver scan")
    else:
        node = shutil.which("node")
        if not node:
            report.add("web/scan-cli", NOT_RUN, "node is not installed; source presence is the only check")
        else:
            done = run([node, "--check", str(scan)], cwd=root, timeout=20)
            done_cli = run([node, "--check", str(cli)], cwd=root, timeout=20)
            ok = done is not None and done.returncode == 0 and done_cli is not None and done_cli.returncode == 0
            report.add(
                "web/scan-cli",
                PASS if ok else FAIL,
                "loveriver scan source parses" if ok else "node --check failed for the scan CLI",
            )

    report.add(
        "web/live-http",
        BLOCKED,
        "the deployed origin was not supplied; no page, API or scan endpoint was fetched",
    )


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(
        description="Credential-free Linux, Windows/WSL and x10hosting deployment checks.",
    )
    parser.add_argument(
        "target",
        nargs="?",
        choices=("all", "linux", "windows", "x10", "web"),
        default="all",
        help="target whose checks to run (default: all)",
    )
    parser.add_argument("--root", default=str(ROOT), help=argparse.SUPPRESS)
    args = parser.parse_args(argv)
    root = Path(args.root).resolve()
    if not root.is_dir():
        print("HARNESS ERROR: %s is not a directory" % root, file=sys.stderr)
        return HARNESS

    report = Report()
    common = [
        check_layout,
        check_no_tracked_secrets,
        check_line_endings,
        check_python_syntax,
        check_json_config,
        check_sql,
    ]
    selected = [args.target] if args.target != "all" else ["linux", "windows", "x10", "web"]
    groups = [("common", common)]
    groups.extend(
        (name, {"linux": check_linux, "windows": check_windows, "x10": check_x10, "web": check_web}[name])
        for name in selected
    )

    for name, functions in groups:
        print("== %s ==" % name)
        start = len(report.results)
        calls = functions if isinstance(functions, list) else [functions]
        for function in calls:
            try:
                function(root, report)
            except Exception as error:  # a checker crash is a harness error, not a pass
                report.add("%s/%s" % (name, function.__name__), HARNESS, str(error))
        report.show(start)
        print()

    code = report.worst()
    print("== summary ==")
    print("worst result: %s" % LABELS[code])
    if code == BLOCKED:
        print("static checks completed; live steps are BLOCKED until hosts and authorization are supplied")
    elif code == PASS:
        print("all selected checks passed")
    else:
        print("checks did not pass")
    return code


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
