#!/usr/bin/env python3
"""
recon_check.py — read-only reconciliation across the nodes of this stack.

Compares what the stack guarantees, from each node's own point of view:

  1. `ledger_entries` over one window: entries per `origin_node`, per node.
     Insert-only rows are the record that money moved, so two nodes must hold
     the same set over the same window.
  2. `accounts` and `settings` once `sql/soft-delete.sql` is applied: each
     node's live key set (the primary key of every row where deleted_at IS
     NULL) and a digest per key over the compared columns.

Read-only: every statement it issues is a SELECT. It never writes, never runs
DDL, never restarts a connector, and needs no privilege beyond SELECT on the
database.

Exit codes (the shared convention, one code only):
    0  PASS          read and compared, no drift
    1  FAIL          drift found
    2  HARNESS ERROR could not read or compare (missing client, bad output)
    3  BLOCKED       a prerequisite is missing: credential rejected, endpoint
                     unreachable, or a node without the deleted_at column
    4  NOT RUN       nothing to read yet: one node only, or a table absent
   64  usage         arguments were passed, or the environment is unusable

Inputs, all from the environment — neither caller passes arguments:
    RECON_HOST      required. The nodes to read, comma-separated as
                    `host[:port]`. One entry is a single node: there is nothing
                    to compare, so the result is 4 NOT RUN.
    RECON_TOKEN     required. Password for the read-only user on each node.
                    Passed to the client through MYSQL_PWD, never on argv.
    RECON_NODE      optional. The node under verification, set by
                    `deploy/deploy recon NODE=<node>`; the cron path has no node
                    concept. When it matches one of the RECON_HOST entries, that
                    node is compared against the others; otherwise it is only
                    named in the output.
    RECON_USER      optional, default `scan`.
    RECON_DATABASE  optional, default `fiatgodx_scan`.
    RECON_WINDOW_HOURS  optional, default 24. The window both nodes are read
                    over; the ledger is compared inside it and nothing older.
    RECON_MYSQL_CLIENT   optional. Path to the client binary; otherwise `mysql`
                    or `mariadb` from PATH.

Missing or empty RECON_HOST/RECON_TOKEN is 2, on both the deploy and cron paths:
the check cannot reach a node and must not report PASS.

Two decisions this file makes explicit, because the tables' DDL is not recorded
anywhere in this repository:

  * Key columns come from each node's own information_schema (`INDEX_NAME =
    'PRIMARY'`), the same source `sql/verify-keys.sql` prints.
  * A row's digest covers every column except `deleted_at` (NULL on both sides
    under the filter), `created_at`/`updated_at` (not part of what the stack
    guarantees) and `origin_node` (the writer, identical after replication).
    Values are hex-encoded in SQL so NULL and the empty string cannot collide,
    and the digest is computed by the server, so no value crosses this process.
"""

import os
import shutil
import subprocess
import sys

# --- Exit codes ---------------------------------------------------------------
PASS = 0
FAIL = 1
HARNESS_ERROR = 2
BLOCKED = 3
NOT_RUN = 4
USAGE = 64

# Severity, low to high, matching scripts/gate.py and deploy/bootstrap-deploy.sh.
SEVERITY = [PASS, NOT_RUN, FAIL, BLOCKED, USAGE, HARNESS_ERROR]

CODE_NAMES = {
    PASS: "PASS",
    FAIL: "FAIL",
    HARNESS_ERROR: "HARNESS ERROR",
    BLOCKED: "BLOCKED",
    NOT_RUN: "NOT RUN",
    USAGE: "usage",
}

LEDGER = "ledger_entries"
MUTABLE_TABLES = ("accounts", "settings")

# Columns left out of a mutable row's digest. deleted_at is NULL on both sides
# under the filter, and the other three are properties of the write rather than
# of the row's live value.
DIGEST_EXCLUDED = {"deleted_at", "created_at", "updated_at", "origin_node"}


class NodeError(Exception):
    """A node could not be read. Carries the exit code the reason maps to."""

    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def highest(*codes):
    """Return the most severe code, by the shared ladder."""
    return max(codes, key=lambda c: SEVERITY.index(c) if c in SEVERITY else len(SEVERITY))


def note(message):
    print(message, file=sys.stderr)


def usage(message=None):
    if message:
        print(f"recon_check.py: {message}", file=sys.stderr)
    print(__doc__.strip().splitlines()[0], file=sys.stderr)
    print("takes its inputs from the environment; no arguments are accepted", file=sys.stderr)
    return USAGE


# --- Environment --------------------------------------------------------------

def host_list(raw):
    """Split RECON_HOST into (host, port) pairs."""
    nodes = []
    for entry in raw.split(","):
        entry = entry.strip()
        if not entry:
            continue
        host, sep, port = entry.partition(":")
        nodes.append((host.strip(), port.strip() if sep and port.strip() else os.environ.get("RECON_PORT", "3306")))
    return nodes


class Config:
    def __init__(self):
        self.hosts = host_list(os.environ.get("RECON_HOST", ""))
        self.token = os.environ.get("RECON_TOKEN", "")
        self.node = os.environ.get("RECON_NODE", "").strip()
        self.user = os.environ.get("RECON_USER", "scan")
        self.database = os.environ.get("RECON_DATABASE", "fiatgodx_scan")
        self.client = os.environ.get("RECON_MYSQL_CLIENT", "")
        try:
            self.window_hours = int(os.environ.get("RECON_WINDOW_HOURS", "24"))
        except ValueError:
            raise NodeError(HARNESS_ERROR, "RECON_WINDOW_HOURS is not a whole number")
        if self.window_hours <= 0:
            raise NodeError(HARNESS_ERROR, "RECON_WINDOW_HOURS must be positive")


# --- Reading a node ------------------------------------------------------------

def client_binary(requested):
    if requested:
        if not os.path.isfile(requested) or not os.access(requested, os.X_OK):
            raise NodeError(HARNESS_ERROR, f"RECON_MYSQL_CLIENT is not executable: {requested}")
        return requested
    for name in ("mysql", "mariadb"):
        found = shutil.which(name)
        if found:
            return found
    raise NodeError(HARNESS_ERROR, "no mysql/mariadb client found on PATH; cannot read a node")


def classify(stderr):
    """Map a client failure onto the shared codes."""
    lowered = stderr.lower()
    if "unknown column" in lowered:
        return BLOCKED
    if "doesn't exist" in lowered or "does not exist" in lowered:
        return NOT_RUN
    if "access denied" in lowered:
        return BLOCKED
    if any(s in lowered for s in ("can't connect", "cannot connect", "connection refused",
                                  "lost connection", "timed out", "unknown server host")):
        return BLOCKED
    return HARNESS_ERROR


def read_rows(config, client, host, port, sql, label):
    """Run one SELECT on one node and return its rows as lists of strings."""
    if not sql.lstrip().upper().startswith("SELECT"):
        raise NodeError(HARNESS_ERROR, f"refusing a non-SELECT statement for {label}")

    cmd = [
        client,
        "--batch",
        "--skip-column-names",
        "--default-character-set=utf8mb4",
        "--connect-timeout=10",
        "-h", host,
        "-P", str(port),
        "-u", config.user,
        "-D", config.database,
        "-e", sql,
    ]
    env = dict(os.environ)
    # Not on argv: a password in a process list is readable by every user on
    # the machine the check runs on.
    env["MYSQL_PWD"] = config.token

    try:
        done = subprocess.run(cmd, capture_output=True, text=True, env=env)
    except OSError as e:
        raise NodeError(HARNESS_ERROR, f"{client}: could not be launched: {e}")

    if done.returncode != 0:
        detail = (done.stderr or "").strip().splitlines()
        detail = detail[0] if detail else f"client exited {done.returncode}"
        raise NodeError(classify(done.stderr or ""), f"{host}: {label}: {detail}")

    rows = []
    for line in done.stdout.splitlines():
        rows.append(line.split("\t"))
    return rows


# --- Queries ------------------------------------------------------------------

def table_exists(config, client, host, port, table):
    """True when the node has the table at all; an absent table is NOT RUN."""
    sql = (
        "SELECT TABLE_NAME FROM information_schema.TABLES "
        f"WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = '{table}'"
    )
    return bool(read_rows(config, client, host, port, sql, f"{table} presence"))


def pk_columns(config, client, host, port, table):
    """Primary-key columns of a table, in key order, from the node itself."""
    sql = (
        "SELECT COLUMN_NAME FROM information_schema.STATISTICS "
        f"WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = '{table}' "
        "AND INDEX_NAME = 'PRIMARY' ORDER BY SEQ_IN_INDEX"
    )
    return [row[0] for row in read_rows(config, client, host, port, sql, f"{table} primary key")]


def table_columns(config, client, host, port, table):
    sql = (
        "SELECT COLUMN_NAME FROM information_schema.COLUMNS "
        f"WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = '{table}' "
        "ORDER BY ORDINAL_POSITION"
    )
    return [row[0] for row in read_rows(config, client, host, port, sql, f"{table} columns")]


def hex_of(column):
    """A column's value as hex, with NULL as a marker hex output cannot produce."""
    return f"IFNULL(HEX(CAST(`{column}` AS CHAR)), '<N>')"


def ledger_counts(config, client, host, port):
    """Entries per origin_node inside the window."""
    window = config.window_hours
    sql = (
        "SELECT origin_node, COUNT(*) FROM `{}` "
        "WHERE `timestamp` >= NOW() - INTERVAL {} HOUR "
        "GROUP BY origin_node ORDER BY origin_node"
    ).format(LEDGER, window)
    rows = read_rows(config, client, host, port, sql, f"{LEDGER} counts")
    return {row[0]: int(row[1]) for row in rows if len(row) >= 2}


def live_snapshot(config, client, host, port, table):
    """Live rows as {key: digest}; the filter lives in this one query."""
    if not table_exists(config, client, host, port, table):
        raise NodeError(NOT_RUN, f"{host}: {table} does not exist; nothing to compare yet")
    keys = pk_columns(config, client, host, port, table)
    if not keys:
        raise NodeError(BLOCKED, f"{host}: {table} has no primary key; the live key set cannot be compared")
    columns = table_columns(config, client, host, port, table)
    if "deleted_at" not in columns:
        # Not reached in practice: the read below is what fails with 1054. Kept
        # so the reason is stated even if a node answers the metadata query
        # from a different schema.
        raise NodeError(BLOCKED, f"{host}: {table} has no deleted_at column; apply sql/soft-delete.sql")

    compared = [c for c in columns if c not in DIGEST_EXCLUDED]
    if not compared:
        compared = list(keys)

    key_sql = "CONCAT_WS(CHAR(31), " + ", ".join(hex_of(c) for c in keys) + ")"
    digest_sql = f"SHA2(CONCAT_WS(CHAR(31), {', '.join(hex_of(c) for c in compared)}), 256)"

    # The filter, in this node's own read: a soft-deleted row still exists
    # everywhere and still replicates, so filtering in the comparison instead
    # would hide a delete that reached one node and not the other.
    sql = (
        f"SELECT {key_sql}, {digest_sql} FROM `{table}` "
        "WHERE deleted_at IS NULL "
        f"ORDER BY {', '.join('`' + c + '`' for c in keys)}"
    )

    rows = read_rows(config, client, host, port, sql, f"{table} live rows")
    snapshot = {}
    for row in rows:
        if len(row) < 2:
            raise NodeError(HARNESS_ERROR, f"{host}: {table}: unexpected client output")
        snapshot[row[0]] = row[1]
    return snapshot


# --- Comparison ---------------------------------------------------------------

def compare_ledger(config, client, per_node):
    """Counts per origin_node must agree across nodes."""
    codes = [PASS]
    baseline_host, baseline = per_node[0]
    for host, counts in per_node[1:]:
        origins = sorted(set(baseline) | set(counts))
        for origin in origins:
            left, right = baseline.get(origin, 0), counts.get(origin, 0)
            if left != right:
                print(f"DRIFT  {LEDGER} origin_node={origin}: {baseline_host} has {left}, {host} has {right}")
                codes.append(FAIL)
    if codes == [PASS]:
        print(f"OK     {LEDGER}: {len(per_node)} node(s) agree inside the last {config.window_hours}h")
    return codes


def compare_table(config, client, snapshots, table):
    """Live key sets and per-key digests must agree across nodes."""
    codes = [PASS]
    baseline_host, baseline = snapshots[0]
    for host, snapshot in snapshots[1:]:
        missing = sorted(set(baseline) - set(snapshot))
        extra = sorted(set(snapshot) - set(baseline))
        for key in missing:
            print(f"DRIFT  {table} key {key}: live on {baseline_host}, not live on {host}")
        for key in extra:
            print(f"DRIFT  {table} key {key}: live on {host}, not live on {baseline_host}")
        if missing or extra:
            codes.append(FAIL)
        differing = [k for k in sorted(set(baseline) & set(snapshot)) if baseline[k] != snapshot[k]]
        for key in differing:
            print(f"DRIFT  {table} key {key}: values differ between {baseline_host} and {host}")
        if differing:
            codes.append(FAIL)
    if codes == [PASS]:
        print(f"OK     {table}: {len(snapshots)} node(s) agree on {len(baseline)} live key(s)")
    return codes


# --- Main ---------------------------------------------------------------------

def main(argv):
    if argv:
        return usage("this checker takes no arguments")

    try:
        config = Config()
    except NodeError as e:
        note(f"recon: HARNESS ERROR -- {e}")
        return e.code

    if not config.hosts or not config.token:
        missing = "RECON_HOST" if not config.hosts else "RECON_TOKEN"
        note(f"recon: HARNESS ERROR -- {missing} is empty; the check cannot reach a node")
        return HARNESS_ERROR

    try:
        client = client_binary(config.client)
    except NodeError as e:
        note(f"recon: HARNESS ERROR -- {e}")
        return e.code

    nodes = config.hosts
    if len(nodes) < 2:
        note(f"recon: NOT RUN -- one node ({nodes[0][0]}); nothing to compare")
        return NOT_RUN

    subject = None
    if config.node:
        for index, (host, port) in enumerate(nodes):
            if config.node in (host, f"{host}:{port}"):
                subject = nodes[index]
                break
        else:
            note(f"note: RECON_NODE={config.node} is not one of RECON_HOST; reporting every node")
    if subject is not None:
        nodes = [subject] + [n for n in nodes if n != subject]
        note(f"note: verifying node {subject[0]} against the other(s)")

    codes = [PASS]
    ledger_per_node = []

    for host, port in nodes:
        try:
            ledger_per_node.append((host, ledger_counts(config, client, host, port)))
        except NodeError as e:
            note(str(e))
            codes.append(e.code)

    if len(ledger_per_node) >= 2:
        codes.extend(compare_ledger(config, client, ledger_per_node))
    elif len(ledger_per_node) == 1 and len(nodes) > 1:
        # Only one node answered: the comparison could not happen, and that is
        # not a pass. The failure code for that node is already in `codes`.
        note("recon: the ledger was read from one node only; no comparison was possible")

    for table in MUTABLE_TABLES:
        snapshots = []
        for host, port in nodes:
            try:
                snapshots.append((host, live_snapshot(config, client, host, port, table)))
            except NodeError as e:
                note(str(e))
                codes.append(e.code)
        if len(snapshots) >= 2:
            codes.extend(compare_table(config, client, snapshots, table))

    final = highest(*codes)
    print(f"recon: {CODE_NAMES[final]} ({final})")
    return final


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
