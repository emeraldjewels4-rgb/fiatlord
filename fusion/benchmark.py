"""Cross-runner benchmark for the Fusion bytecode subset.

The workload uses recursion, loops, integer arithmetic, string building and
``print``.  It runs the tree-walking interpreter, the Python VM and every
native/Bun runner that is present on this machine, checks that each produces
the same output, and reports wall-clock milliseconds.

Run it with ``python -m fusion bench``.
"""

from __future__ import annotations

import io
import os
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

from .bytecode import compile_source
from .interpreter import run_source
from .vm import run_bytecode

WORKLOAD = """
def fib(n) {
  if n < 2 { return n }
  return fib(n - 1) + fib(n - 2)
}

let total = 0
for i in range(40000) { total += i }

let text = "fusion" + "-" + "bench"
print(fib(20))
print(total)
print(text)
print(abs(-7) + min(3, 5) + max(2, 9))
"""


def _reference() -> str:
    output = io.StringIO()
    run_bytecode(compile_source(WORKLOAD), output=output)
    return output.getvalue()


def _find_cpp() -> Path | None:
    root = Path(__file__).resolve().parents[1]
    candidates = [
        Path(item)
        for item in (os.environ.get("FUSION_CPP_RUNNER", ""),)
        if item
    ]
    candidates += [
        root / "build" / "fusion-bytecode-cpp.exe",
        root / "build" / "native" / "fusion-bytecode-cpp.exe",
        root / "fusion" / "native" / "cpp" / "build" / "fusion-bytecode-cpp.exe",
    ]
    for candidate in candidates:
        if candidate.is_file():
            return candidate
    return None


def _find_dotnet_runner(folder: str, name: str, env_name: str) -> Path | None:
    root = Path(__file__).resolve().parents[1]
    explicit = os.environ.get(env_name)
    if explicit and Path(explicit).is_file():
        return Path(explicit)
    for configuration in ("Release", "Debug"):
        directory = (
            root
            / "fusion"
            / "native"
            / "managed"
            / folder
            / "bin"
            / configuration
            / "net8.0"
        )
        # Windows builds a .exe, while Linux and macOS build the bare name.
        for filename in (f"{name}.exe", name):
            candidate = directory / filename
            if candidate.is_file():
                return candidate
    return None


def _find_csharp() -> Path | None:
    return _find_dotnet_runner("CSharp", "Fusion.Bytecode.CSharp", "FUSION_CSHARP_RUNNER")



def _time_interpreter() -> float:
    output = io.StringIO()
    start = time.perf_counter()
    run_source(WORKLOAD, output=output)
    elapsed = time.perf_counter() - start
    if output.getvalue() != _reference():
        raise RuntimeError("interpreter output does not match the reference VM")
    return elapsed


def _time_python_vm(data: bytes) -> float:
    output = io.StringIO()
    start = time.perf_counter()
    run_bytecode(data, output=output)
    elapsed = time.perf_counter() - start
    if output.getvalue() != _reference():
        raise RuntimeError("Python VM output does not match the reference")
    return elapsed


def _time_command(command: list[str], bytecode_path: str) -> float:
    start = time.perf_counter()
    completed = subprocess.run(
        [*command, bytecode_path],
        capture_output=True,
        text=True,
        check=False,
    )
    elapsed = time.perf_counter() - start
    if completed.returncode != 0:
        raise RuntimeError(completed.stderr.strip() or "runner failed")
    if completed.stdout != _reference():
        raise RuntimeError("runner output does not match the reference")
    return elapsed


def main(argv: list[str] | None = None) -> int:
    del argv
    reference = _reference()
    bytecode = compile_source(WORKLOAD)
    with tempfile.TemporaryDirectory() as directory:
        path = Path(directory) / "bench.fbc"
        path.write_bytes(bytecode)

        rows: list[tuple[str, float | None, str]] = []
        try:
            rows.append(("interpreter", _time_interpreter(), "ok"))
        except RuntimeError as exc:
            rows.append(("interpreter", None, str(exc)))
        try:
            rows.append(("python-vm", _time_python_vm(bytecode), "ok"))
        except RuntimeError as exc:
            rows.append(("python-vm", None, str(exc)))

        bun = shutil.which("bun")
        if bun:
            runner = Path(__file__).resolve().parent / "js" / "fus1-vm.ts"
            try:
                rows.append(("bun", _time_command([bun, str(runner)], str(path)), "ok"))
            except RuntimeError as exc:
                rows.append(("bun", None, str(exc)))
        else:
            rows.append(("bun", None, "not installed"))

        cpp = _find_cpp()
        if cpp:
            try:
                rows.append(("c++", _time_command([str(cpp)], str(path)), "ok"))
            except RuntimeError as exc:
                rows.append(("c++", None, str(exc)))
        else:
            rows.append(("c++", None, "runner not built"))

        csharp = _find_csharp()
        if csharp:
            try:
                rows.append(("c#", _time_command([str(csharp)], str(path)), "ok"))
            except RuntimeError as exc:
                rows.append(("c#", None, str(exc)))
        else:
            rows.append(("c#", None, "runner not built"))


    print(f"{'runner':<12}{'ms':>10}  status")
    for name, elapsed, status in rows:
        milliseconds = "-" if elapsed is None else f"{elapsed * 1000:.1f}"
        print(f"{name:<12}{milliseconds:>10}  {status}")
    print(f"\nreference output: {reference.count(chr(10))} lines, "
          f"{len(bytecode)} bytecode bytes")
    # Missing optional runners are reported, not treated as failures.  Times
    # include process startup for the external runners, so this compares the
    # end-to-end path rather than pure VM throughput.
    allowed = ("ok", "not installed", "runner not built")
    return 0 if all(status in allowed for _, _, status in rows) else 1


if __name__ == "__main__":
    raise SystemExit(main())
