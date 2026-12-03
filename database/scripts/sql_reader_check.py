#!/usr/bin/env python3
"""
sql_reader_check.py — fail when a reader of `accounts`/`settings` forgets
`deleted_at`.

A soft-deleted row still exists on every node: `deleted_at` is set instead of
the row being removed. A reader that does not constrain that column therefore
reports removed rows as if they were live, which is exactly the mistake
`sql/soft-delete.sql` exists to prevent. This check makes that a CI failure
instead of something a reviewer has to notice.

What it scans:

  * `scripts/` — Python string literals (module-level constants, f-strings and
    `+` concatenation included), and `.sh`/`.php` text split on `;`.
  * `docs/` — fenced code blocks in `.md` that are anchored `sql`, `mysql`,
    `mariadb`, or unlabelled.

A statement is flagged when it is a SELECT that reads `accounts` or `settings`
(optionally schema-qualified, optionally backticked, as a FROM or JOIN target)
and does not constrain `deleted_at`.

`deleted_at IS NOT NULL` counts as constrained: the DB Verify block counts
removed rows on purpose, and a query that states which side of the flag it
wants is not an unfiltered reader. Anything else — no predicate at all — is a
failure.

Statements whose table name is not written next to FROM are handled rather
than skipped, because a reader that assembles its table name is still a
reader:

  * A module-level constant or a `str.format(...)` argument is resolved first,
    so a template whose table slot is filled by `LEDGER` becomes a statement
    about `ledger_entries` and is judged as if it were written that way.
  * A table that stays a placeholder — an f-string over a function parameter,
    for example — leaves the table unknown. Such a statement is *covered* when
    its text contains a `deleted_at` predicate, since the read is then
    constrained whichever table is substituted, and it is reported as a NOTE
    so the reader is visible in the log. Without the predicate it is a FAILURE:
    the check cannot show the table is not `accounts`/`settings`, and an
    interpolated read of those without the filter is the very defect above.

Statement splitting is textual, on `;`, so a `;` inside a string literal ends a
statement early. Resolution covers the shapes this repository uses (constants,
`.format`, f-strings on constants); a table name computed at runtime is
reported as unknown, not guessed. This is a convention guard, not a SQL parser.

`test_*.py` modules are not scanned. Their SQL literals are fixtures about a
check — including deliberately unfiltered statements that must stay unfiltered
to prove the check flags them — not reads of a node.

Exit codes, following the repository's convention:
    0  PASS          every reader found constrains deleted_at
    1  FAIL          at least one reader does not
    2  HARNESS ERROR a file could not be read or a Python file did not parse

Usage: python3 scripts/sql_reader_check.py [PATH ...]

Paths default to `scripts` and `docs`; files are accepted as well as
directories, so a caller can check one file.
"""

import ast
import os
import re
import sys

PASS = 0
FAIL = 1
HARNESS_ERROR = 2

DEFAULT_PATHS = ("scripts", "docs")

SQL_SUFFIXES = (".sql",)
PY_SUFFIXES = (".py",)
RAW_SUFFIXES = (".sh", ".php")
MARKDOWN_SUFFIXES = (".md",)

TEST_MODULE = re.compile(r"^test_")
SQL_KEYWORD = re.compile(r"\bselect\b", re.I)
TABLE_REF = re.compile(
    r"\b(?:from|join)\s+(?:`?\w+`?\s*\.\s*)?`?(?:accounts|settings)`?\b",
    re.I,
)
# FROM/JOIN whose target is a placeholder: `{table}`, {table}, %s, ?. The name
# is not written down, so the statement cannot be judged by its table alone.
DYNAMIC_TABLE_REF = re.compile(
    r"\b(?:from|join)\s+(?:`?\w+`?\s*\.\s*)?[`'\"]?(?:\{[^{}]*\}|%s|\?)",
    re.I,
)
PREDICATE = re.compile(r"`?\bdeleted_at\b`?\s+is\s+(?:not\s+)?null\b", re.I)
FORMAT_PLACEHOLDER = re.compile(r"\{[^{}]*\}")
FENCE = re.compile(r"^```([^\n`]*)$", re.M)


def snippet(text, limit=120):
    """One line of the statement, short enough to read in a CI log."""
    flat = " ".join(text.split())
    return flat if len(flat) <= limit else flat[: limit - 1] + "…"


def split_statements(text):
    """Textual split on `;`, yielding (offset, statement).

    Its limits are documented: a `;` inside a literal ends a statement early.
    """
    offset = 0
    for part in text.split(";"):
        if part.strip():
            yield offset, part
        offset += len(part) + 1


def scan_chunk(chunk, path, base_line, findings, notes):
    """Inspect one piece of text: flag readers that ignore deleted_at."""
    for offset, statement in split_statements(chunk):
        if not SQL_KEYWORD.search(statement):
            continue
        line = base_line + chunk.count(
            "\n", 0, offset + len(statement) - len(statement.lstrip())
        )
        if TABLE_REF.search(statement):
            if not PREDICATE.search(statement):
                findings.append(((path, line), snippet(statement), "static"))
            continue
        if DYNAMIC_TABLE_REF.search(statement):
            if PREDICATE.search(statement):
                notes.append(((path, line), snippet(statement)))
            else:
                findings.append(((path, line), snippet(statement), "dynamic"))


# --- Python -------------------------------------------------------------------


def format_text(template, args, constants):
    """Fill `str.format` placeholders positionally, for text only.

    Arguments that are not resolvable stay visible as `{…}`, so an unresolved
    table name remains a placeholder rather than becoming a guess.
    """
    out = []
    position = 0
    index = 0
    for match in FORMAT_PLACEHOLDER.finditer(template):
        out.append(template[position : match.start()])
        inner = match.group(0)[1:-1].strip()
        fill = "{…}"
        if inner == "":
            if index < len(args):
                resolved = node_text(args[index], constants)
                fill = resolved if resolved is not None else "{…}"
                index += 1
        elif inner.isdigit():
            slot = int(inner)
            if slot < len(args):
                resolved = node_text(args[slot], constants)
                fill = resolved if resolved is not None else "{…}"
        elif inner in constants:
            fill = constants[inner]
        out.append(fill)
        position = match.end()
    out.append(template[position:])
    return "".join(out)


def node_text(node, constants):
    """The string a node evaluates to, as text, or None.

    Formatted values keep their braces unless the value is a known constant, so
    an interpolated table name stays `{table}` and cannot be mistaken for a
    literal `accounts`. `str.format(...)` over a literal template is resolved
    the same way, which is how a table passed as a constant still gets judged.
    """
    if isinstance(node, ast.Constant) and isinstance(node.value, str):
        return node.value
    if isinstance(node, ast.Name):
        return constants.get(node.id)
    if isinstance(node, ast.JoinedStr):
        parts = []
        for value in node.values:
            if isinstance(value, ast.Constant) and isinstance(value.value, str):
                parts.append(value.value)
            elif isinstance(value, ast.FormattedValue):
                if isinstance(value.value, ast.Name) and value.value.id in constants:
                    parts.append(constants[value.value.id])
                    continue
                try:
                    parts.append("{" + ast.unparse(value.value) + "}")
                except Exception:  # pragma: no cover - unparse is best effort
                    parts.append("{…}")
        return "".join(parts)
    if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Add):
        left, right = node_text(node.left, constants), node_text(node.right, constants)
        if left is not None and right is not None:
            return left + right
    if isinstance(node, ast.Call):
        function = node.func
        if (
            isinstance(function, ast.Attribute)
            and function.attr == "format"
            and isinstance(function.value, ast.Constant)
            and isinstance(function.value.value, str)
        ):
            return format_text(function.value.value, node.args, constants)
    return None


def module_constants(tree):
    """Module-level `NAME = "literal"` bindings, resolved left to right."""
    constants = {}
    for node in tree.body:
        if (
            isinstance(node, ast.Assign)
            and len(node.targets) == 1
            and isinstance(node.targets[0], ast.Name)
        ):
            text = node_text(node.value, constants)
            if text is not None:
                constants[node.targets[0].id] = text
    return constants


def scan_python(node, path, findings, notes, constants):
    """Walk string-producing expressions; stop at each so nothing is doubled.

    A bare `Name` is a reference to a statement already scanned where it was
    assigned, so it is not scanned again here.
    """
    if isinstance(node, ast.Name):
        return
    text = node_text(node, constants)
    if text is not None:
        scan_chunk(text, path, getattr(node, "lineno", 0), findings, notes)
        return
    for child in ast.iter_child_nodes(node):
        scan_python(child, path, findings, notes, constants)


# --- Markdown -----------------------------------------------------------------


def markdown_sql_blocks(text):
    """Yield (line_offset, block_body) for fenced blocks that may hold SQL."""
    offset = 0
    open_fence = None
    body = []
    for line in text.splitlines(keepends=True):
        match = FENCE.match(line.rstrip("\n"))
        if open_fence is None:
            if match:
                open_fence = match.group(1).strip().lower()
                body = []
        elif line.rstrip("\n").startswith("```"):
            if open_fence in ("", "sql", "mysql", "mariadb"):
                yield offset - len(body) + 1, "".join(body)
            open_fence = None
            body = []
        else:
            body.append(line)
        offset += 1
    if open_fence is not None and open_fence in ("", "sql", "mysql", "mariadb"):
        yield offset - len(body) + 1, "".join(body)


# --- Driver -------------------------------------------------------------------


def files_under(path):
    if os.path.isdir(path):
        for root, dirs, names in os.walk(path):
            dirs[:] = sorted(d for d in dirs if not d.startswith("."))
            for name in sorted(names):
                yield os.path.join(root, name)
    else:
        yield path


def scan_file(path, findings, notes):
    suffix = os.path.splitext(path)[1].lower()
    if suffix not in PY_SUFFIXES + RAW_SUFFIXES + MARKDOWN_SUFFIXES + SQL_SUFFIXES:
        return 0
    if suffix in PY_SUFFIXES and TEST_MODULE.match(os.path.basename(path)):
        return 0
    try:
        with open(path, encoding="utf-8") as handle:
            text = handle.read()
    except OSError as error:
        print(f"sql_reader_check.py: cannot read {path}: {error}", file=sys.stderr)
        return -1

    if suffix in PY_SUFFIXES:
        try:
            tree = ast.parse(text, filename=path)
        except SyntaxError as error:
            print(f"sql_reader_check.py: {path}: {error}", file=sys.stderr)
            return -1
        scan_python(tree, path, findings, notes, module_constants(tree))
        return 1
    if suffix in MARKDOWN_SUFFIXES:
        for base_line, body in markdown_sql_blocks(text):
            if body.strip():
                scan_chunk(body, path, base_line, findings, notes)
        return 1
    scan_chunk(text, path, 1, findings, notes)
    return 1


def main(argv):
    paths = argv[1:] or list(DEFAULT_PATHS)
    findings = []
    notes = []
    scanned = 0
    for path in paths:
        for name in files_under(path):
            if name.endswith((".py", ".sh", ".php", ".md", ".sql")):
                result = scan_file(name, findings, notes)
                if result < 0:
                    return HARNESS_ERROR
                scanned += result

    for (path, line), detail in notes:
        print(
            f"NOTE   {path}:{line}: table name is interpolated and the statement "
            f"constrains deleted_at: {detail}"
        )

    if not findings:
        covered = f", {len(notes)} interpolated-table reader(s) covered" if notes else ""
        print(
            f"OK     {scanned} file(s): every reader of accounts/settings "
            f"constrains deleted_at{covered}"
        )
        return PASS

    for (path, line), detail, kind in findings:
        if kind == "dynamic":
            reason = (
                "interpolated table name and no deleted_at predicate: "
                "cannot show this is not a reader of accounts/settings"
            )
        else:
            reason = "reader without a deleted_at predicate"
        print(f"::error file={path},line={line}::{reason}: {detail}")
        print(f"FAIL   {path}:{line}: {reason}: {detail}")
    print("")
    print(
        f"{len(findings)} reader(s) of accounts/settings do not constrain deleted_at; "
        "a removed row would be reported as live."
    )
    return FAIL


if __name__ == "__main__":
    sys.exit(main(sys.argv))
