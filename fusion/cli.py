"""Command-line entry point: ``python -m fusion <file>``."""

from __future__ import annotations

import argparse
import difflib
import hashlib
import json
import sys
import zipfile
from pathlib import Path

from .bytecode import (
    FusionBytecodeError,
    compile_source,
    disassemble,
    verify_bytecode,
)
from . import __version__
from .errors import FusionRuntimeError, FusionSyntaxError
from .interpreter import Interpreter, run_program
from .modules import ModuleError, parse_file, parse_source
from .polyglot import PolyglotError, write_all
from .vm import FusionVMError, run_bytecode, run_file


def main(argv: list[str] | None = None) -> int:
    arguments = list(sys.argv[1:] if argv is None else argv)
    if arguments:
        command = arguments[0]
        if command == "diff":
            return _command_diff(arguments[1:])
        if command == "pack":
            return _command_pack(arguments[1:])
        if command == "unpack":
            return _command_unpack(arguments[1:])
        if command == "lsp":
            from .lsp import run_lsp

            return run_lsp()
        if command == "bench":
            from .benchmark import main as benchmark_main

            return benchmark_main(arguments[1:])

    parser = argparse.ArgumentParser(
        prog="fusion",
        description="Run a Fusion program. Fusion combines Python-like and JavaScript-like syntax.",
    )
    parser.add_argument("file", nargs="?", help="path to a .fusion source file")
    parser.add_argument("-e", "--eval", dest="code", help="run a source string instead of a file")
    parser.add_argument(
        "--emit-bytecode", type=Path, metavar="PATH",
        help="compile the bytecode subset to a FUS2 file instead of running it",
    )
    parser.add_argument(
        "--emit-polyglot", type=Path, metavar="DIR",
        help="emit the arithmetic subset as C++, C#, VB, Rust, JS, TS, Python, Java, Ruby and Go",
    )
    parser.add_argument(
        "--run-bytecode", type=Path, metavar="PATH",
        help="run a FUS1/FUS2 bytecode file with the Python reference VM",
    )
    parser.add_argument(
        "--disassemble", type=Path, metavar="PATH",
        help="print a labelled listing of a FUS1/FUS2 bytecode file",
    )
    parser.add_argument(
        "--verify", type=Path, metavar="PATH",
        help="check a bytecode file's header, opcodes and jump targets",
    )
    parser.add_argument(
        "--hash", type=Path, metavar="PATH",
        help="print the SHA-256 of a bytecode file",
    )
    parser.add_argument(
        "--trace", action="store_true",
        help="trace executed bytecode instructions to stderr (with --run-bytecode)",
    )
    parser.add_argument(
        "--debug", action="store_true",
        help="step through bytecode interactively (with --run-bytecode)",
    )
    parser.add_argument(
        "--repl", action="store_true",
        help="start an interactive read-eval-print loop",
    )
    parser.add_argument("--version", action="version", version=f"Fusion {__version__}")
    args = parser.parse_args(arguments)

    alone = [
        ("--run-bytecode", args.run_bytecode),
        ("--disassemble", args.disassemble),
        ("--verify", args.verify),
        ("--hash", args.hash),
    ]
    selected = [name for name, value in alone if value is not None]
    if len(selected) > 1:
        parser.error("use only one of " + ", ".join(selected))
    if selected:
        if args.code is not None or args.file is not None:
            parser.error(f"use {selected[0]} without a source file or --eval")
        if args.emit_bytecode is not None or args.emit_polyglot is not None:
            parser.error(f"use {selected[0]} alone")
        if (args.trace or args.debug) and selected[0] != "--run-bytecode":
            parser.error("--trace and --debug are only valid with --run-bytecode")
        if args.trace and args.debug:
            parser.error("use either --trace or --debug, not both")
        return _inspect(selected[0], args)

    if args.emit_bytecode is not None and args.emit_polyglot is not None:
        parser.error("use either --emit-bytecode or --emit-polyglot, not both")
    if args.trace or args.debug:
        parser.error("--trace and --debug need --run-bytecode")
    if args.repl and (args.code is not None or args.file is not None):
        parser.error("use --repl without a source file or --eval")

    if args.repl:
        return repl()

    if args.code is None and args.file is None:
        if sys.stdin.isatty():
            return repl()
        parser.print_help()
        return 2

    if args.code is not None:
        source = args.code
        name = "<eval>"
        program = None
    else:
        name = args.file
        try:
            source = Path(args.file).read_text(encoding="utf-8")
        except OSError as exc:
            print(f"fusion: cannot read {args.file}: {exc}", file=sys.stderr)
            return 1
        program = None

    try:
        if args.emit_polyglot is not None:
            write_all(args.emit_polyglot, source)
        elif args.emit_bytecode is not None:
            bytecode = (
                compile_source(source, filename=name)
                if args.code is None
                else compile_source(source)
            )
            try:
                args.emit_bytecode.write_bytes(bytecode)
            except (OSError, ValueError) as exc:
                print(f"fusion: cannot write {args.emit_bytecode}: {exc}", file=sys.stderr)
                return 1
        else:
            if args.code is None:
                program = parse_file(name)
            else:
                program = parse_source(source, "<eval>")
            run_program(program)
    except OSError as exc:
        print(f"fusion: cannot write output: {exc}", file=sys.stderr)
        return 1
    except PolyglotError as exc:
        print(f"{name}: polyglot error: {exc.message}", file=sys.stderr)
        return 1
    except FusionBytecodeError as exc:
        print(f"{name}: bytecode error: {exc.message}", file=sys.stderr)
        return 1
    except ModuleError as exc:
        print(f"{name}: import error: {exc.message}", file=sys.stderr)
        return 1
    except FusionSyntaxError as exc:
        location = f"{name}:{exc.line}:{exc.column}" if exc.line is not None else name
        print(f"{location}: syntax error: {exc.message}", file=sys.stderr)
        return 1
    except FusionRuntimeError as exc:
        print(f"{name}: runtime error: {exc.message}", file=sys.stderr)
        return 1
    return 0


def _inspect(mode: str, args: argparse.Namespace) -> int:
    path = {
        "--run-bytecode": args.run_bytecode,
        "--disassemble": args.disassemble,
        "--verify": args.verify,
        "--hash": args.hash,
    }[mode]
    try:
        data = Path(path).read_bytes()
    except OSError as exc:
        if mode == "--run-bytecode":
            print(f"{path}: vm error: cannot read {path}: {exc}", file=sys.stderr)
        else:
            print(f"fusion: cannot read {path}: {exc}", file=sys.stderr)
        return 1

    if mode == "--hash":
        print(hashlib.sha256(data).hexdigest())
        return 0
    if mode == "--verify":
        problems = verify_bytecode(data)
        if problems:
            for problem in problems:
                print(f"{path}: {problem}", file=sys.stderr)
            return 1
        print(f"{path}: ok")
        return 0
    if mode == "--disassemble":
        try:
            sys.stdout.write(disassemble(data))
        except FusionBytecodeError as exc:
            print(f"{path}: disassemble error: {exc.message}", file=sys.stderr)
            return 1
        return 0

    trace = None
    if args.trace:

        def trace(offset: int, text: str) -> None:
            print(f"[{offset:04d}] {text}", file=sys.stderr)

    if args.debug:
        stepping = True

        def trace(offset: int, text: str) -> None:
            nonlocal stepping
            if not stepping:
                return
            while True:
                try:
                    command = input(f"[{offset:04d}] {text} (s=step, c=continue, q=quit) > ")
                except EOFError:
                    stepping = False
                    return
                choice = command.strip().lower()
                if choice in ("c", "continue"):
                    stepping = False
                    return
                if choice in ("q", "quit"):
                    raise KeyboardInterrupt
                return

    try:
        run_bytecode(data, trace=trace)
    except KeyboardInterrupt:
        print("debug: stopped", file=sys.stderr)
        return 130
    except FusionVMError as exc:
        print(f"{path}: vm error: {exc.message}", file=sys.stderr)
        return 1
    return 0


def repl() -> int:
    """Interactive read-eval-print loop with persistent bindings."""
    interpreter = Interpreter()
    interactive = sys.stdin.isatty()
    if interactive:
        print(f"Fusion {__version__} REPL. Type 'exit' or Ctrl-D to leave.")
    buffer: list[str] = []
    depth = 0
    while True:
        prompt = "fusion> " if not buffer else "... "
        try:
            line = input(prompt if interactive else "")
        except EOFError:
            if interactive:
                print()
            return 0
        if not buffer and line.strip() in ("exit", "quit", "exit()", "quit()"):
            return 0
        buffer.append(line)
        depth += line.count("{") - line.count("}")
        if depth > 0:
            continue
        source = "\n".join(buffer)
        buffer = []
        depth = 0
        if not source.strip():
            continue
        try:
            program = parse_source(source, "<repl>")
            interpreter.run(program)
        except FusionSyntaxError as exc:
            print(f"syntax error: {exc.message}", file=sys.stderr)
        except (FusionRuntimeError, ModuleError) as exc:
            print(f"error: {exc.message}", file=sys.stderr)
        except RecursionError:
            print("error: source is too deeply nested", file=sys.stderr)


# Subcommands -----------------------------------------------------------------


def _command_diff(arguments: list[str]) -> int:
    if len(arguments) != 2:
        print("usage: fusion diff <left.fbc> <right.fbc>", file=sys.stderr)
        return 2
    left_path, right_path = (Path(item) for item in arguments)
    try:
        left = disassemble(left_path.read_bytes()).splitlines()
        right = disassemble(right_path.read_bytes()).splitlines()
    except OSError as exc:
        print(f"fusion: cannot read bytecode: {exc}", file=sys.stderr)
        return 1
    except FusionBytecodeError as exc:
        print(f"fusion: {exc.message}", file=sys.stderr)
        return 1
    diff = list(
        difflib.unified_diff(left, right, fromfile=str(left_path), tofile=str(right_path), lineterm="")
    )
    if not diff:
        print("no differences")
        return 0
    print("\n".join(diff))
    return 1


def _command_pack(arguments: list[str]) -> int:
    parser = argparse.ArgumentParser(prog="fusion pack")
    parser.add_argument("directory")
    parser.add_argument("-o", "--output", required=True)
    args = parser.parse_args(arguments)
    root = Path(args.directory)
    if not root.is_dir():
        print(f"fusion: {root} is not a directory", file=sys.stderr)
        return 1
    files = sorted(path for path in root.rglob("*") if path.is_file())
    manifest = {
        "format": "fusp1",
        "created_by": f"Fusion {__version__}",
        "files": [str(path.relative_to(root)).replace("\\", "/") for path in files],
    }
    try:
        with zipfile.ZipFile(args.output, "w", compression=zipfile.ZIP_DEFLATED) as archive:
            archive.writestr("manifest.json", json.dumps(manifest, indent=2) + "\n")
            for path in files:
                archive.write(path, str(path.relative_to(root)).replace("\\", "/"))
    except OSError as exc:
        print(f"fusion: cannot write {args.output}: {exc}", file=sys.stderr)
        return 1
    print(f"packed {len(files)} file(s) into {args.output}")
    return 0


def _command_unpack(arguments: list[str]) -> int:
    parser = argparse.ArgumentParser(prog="fusion unpack")
    parser.add_argument("archive")
    parser.add_argument("-o", "--output", required=True)
    args = parser.parse_args(arguments)
    destination = Path(args.output)
    try:
        with zipfile.ZipFile(args.archive) as archive:
            for name in archive.namelist():
                relative = Path(name)
                if relative.is_absolute() or ".." in relative.parts:
                    print(f"fusion: refusing unsafe archive path {name!r}", file=sys.stderr)
                    return 1
            archive.extractall(destination)
    except (OSError, zipfile.BadZipFile) as exc:
        print(f"fusion: cannot unpack {args.archive}: {exc}", file=sys.stderr)
        return 1
    print(f"unpacked {args.archive} into {destination}")
    return 0
