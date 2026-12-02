"""Command-line entry point: ``python -m fusion <file>``."""

from __future__ import annotations

import argparse
import sys

from .errors import FusionRuntimeError, FusionSyntaxError
from .interpreter import run_source

VERSION = "0.1.0"


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="fusion",
        description="Run a Fusion program. Fusion combines Python-like and JavaScript-like syntax.",
    )
    parser.add_argument("file", nargs="?", help="path to a .fusion source file")
    parser.add_argument("-e", "--eval", dest="code", help="run a source string instead of a file")
    parser.add_argument("--version", action="version", version=f"Fusion {VERSION}")
    args = parser.parse_args(argv)

    if args.code is not None and args.file is not None:
        parser.error("use either a file or --eval, not both")
    if args.code is None and args.file is None:
        parser.print_help()
        return 2

    if args.code is not None:
        source = args.code
        name = "<eval>"
    else:
        name = args.file
        try:
            with open(args.file, encoding="utf-8") as handle:
                source = handle.read()
        except OSError as exc:
            print(f"fusion: cannot read {args.file}: {exc}", file=sys.stderr)
            return 1

    try:
        run_source(source)
    except FusionSyntaxError as exc:
        location = f"{name}:{exc.line}:{exc.column}" if exc.line is not None else name
        print(f"{location}: syntax error: {exc.message}", file=sys.stderr)
        return 1
    except FusionRuntimeError as exc:
        print(f"{name}: runtime error: {exc.message}", file=sys.stderr)
        return 1
    return 0
