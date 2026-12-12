"""Resolve ``import "file.fusion"`` by inlining the imported program.

Fusion has no namespaces: an import splices the imported statements into the
importing program, so a module's top-level bindings and functions become
visible at the point of the import.  Paths are resolved relative to the file
that contains the import.  A module is included once per compilation, and a
cycle is reported as an error instead of recursing forever.
"""

from __future__ import annotations

from pathlib import Path

from . import ast_nodes as ast
from .errors import FusionError
from .lexer import Lexer
from .parser import Parser


class ModuleError(FusionError):
    """An import could not be resolved or would form a cycle."""


def parse_source(source: str, filename: str = "<source>") -> ast.Program:
    """Parse *source* and expand every import relative to *filename*."""
    try:
        program = Parser(Lexer(source).tokenize()).parse()
    except RecursionError as exc:
        raise ModuleError("source is too deeply nested") from exc
    return expand_program(program, filename)


def parse_file(path: str | Path) -> ast.Program:
    """Read, parse and expand a Fusion source file."""
    resolved = Path(path).resolve()
    try:
        source = resolved.read_text(encoding="utf-8")
    except OSError as exc:
        raise ModuleError(f"cannot read {resolved}: {exc}") from exc
    return parse_source(source, str(resolved))


def expand_program(program: ast.Program, filename: str) -> ast.Program:
    """Return a program with every import replaced by the imported statements."""
    cache: dict[Path, ast.Program] = {}
    included: set[Path] = set()
    stack: list[Path] = []
    base = Path(filename)
    if base.name in ("<source>", "<eval>"):
        base = Path.cwd() / base.name
    return ast.Program(_expand_body(program.body, base.parent, cache, included, stack))


def _expand_body(
    body: list[ast.Stmt],
    directory: Path,
    cache: dict[Path, ast.Program],
    included: set[Path],
    stack: list[Path],
) -> list[ast.Stmt]:
    expanded: list[ast.Stmt] = []
    for statement in body:
        if not isinstance(statement, ast.Import):
            expanded.append(statement)
            continue
        target = _resolve(directory, statement.path)
        if target in stack:
            chain = " -> ".join(str(item.name) for item in [*stack, target])
            raise ModuleError(f"circular import: {chain}")
        if target in included:
            continue
        if target not in cache:
            try:
                source = target.read_text(encoding="utf-8")
            except OSError as exc:
                raise ModuleError(f"cannot read {target}: {exc}") from exc
            try:
                program = Parser(Lexer(source).tokenize()).parse()
            except RecursionError as exc:
                raise ModuleError(f"{target}: source is too deeply nested") from exc
            cache[target] = program
        included.add(target)
        stack.append(target)
        imported = _expand_body(cache[target].body, target.parent, cache, included, stack)
        stack.pop()
        expanded.extend(imported)
    return expanded


def _resolve(directory: Path, path: str) -> Path:
    candidate = Path(path)
    if not candidate.is_absolute():
        candidate = directory / candidate
    if not candidate.suffix:
        candidate = candidate.with_suffix(".fusion")
    try:
        candidate = candidate.resolve()
    except OSError as exc:
        raise ModuleError(f"cannot resolve import {path!r}: {exc}") from exc
    if not candidate.is_file():
        raise ModuleError(f"cannot find import {path!r} (looked for {candidate})")
    return candidate
