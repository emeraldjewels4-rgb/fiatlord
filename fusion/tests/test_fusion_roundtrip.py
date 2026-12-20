"""Round-trip checks: the same Fusion source must behave identically on every
runner, and malformed bytecode must always be rejected as a VM error."""

from __future__ import annotations

import io
import os
import random
import re
import struct
import shutil
import subprocess
import sys
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory

from fusion.bytecode import compile_source
from fusion.interpreter import run_source
from fusion.vm import FusionVMError, run_bytecode

ROOT = Path(__file__).resolve().parents[2]


def _random_expression(rng: random.Random, variables: list[str], depth: int = 2) -> str:
    if depth == 0 or rng.random() < 0.4:
        choices = list(variables) + [str(rng.randint(0, 7))]
        return rng.choice(choices)
    operator = rng.choice(["+", "-", "*"])
    return (
        "("
        + _random_expression(rng, variables, depth - 1)
        + f" {operator} "
        + _random_expression(rng, variables, depth - 1)
        + ")"
    )


def _random_string_expression(rng: random.Random, depth: int = 2) -> str:
    if depth == 0 or rng.random() < 0.5:
        return rng.choice(['""', '"a"', '"b"', '"x"'])
    return (
        _random_string_expression(rng, depth - 1)
        + " + "
        + _random_string_expression(rng, depth - 1)
    )


def random_program_sources() -> list[tuple[str, str]]:
    """Deterministic set of small programs used to compare every runner."""
    sources: list[tuple[str, str]] = []
    rng = random.Random(20261208)
    for _ in range(10):
        expression = _random_expression(rng, ["a", "b"])
        sources.append(
            (
                "arithmetic",
                f"let a = {rng.randint(0, 5)}\n"
                f"let b = {rng.randint(1, 5)}\n"
                f"print({expression})\n",
            )
        )
    rng = random.Random(20261209)
    for _ in range(10):
        expression = _random_expression(rng, ["x"])
        argument = rng.randint(0, 5)
        sources.append(
            (
                "function",
                f"def f(x) {{\n"
                f"  return {expression}\n"
                f"}}\n"
                f"print(f({argument}))\n",
            )
        )
    rng = random.Random(20261210)
    for _ in range(10):
        expression = _random_string_expression(rng)
        sources.append(("string", f"print({expression})\n"))
    rng = random.Random(20261211)
    for _ in range(10):
        limit = rng.randint(0, 8)
        threshold = rng.randint(0, limit)
        sources.append(
            (
                "loop",
                f"let total = 0\n"
                f"for i in range({limit}) {{\n"
                f"  if i < {threshold} {{ total += i }} else {{ total += 1 }}\n"
                f"}}\n"
                f"print(total)\n",
            )
        )
    return sources

DOTNET_ROOT = Path.home() / ".local" / "share" / "dotnet"


def raw_fus2(code: bytes, lines: list[tuple[int, int]] | None = None) -> bytes:
    entries = lines or []
    out = bytearray(b"FUS2")
    out.append(1)
    out.extend(struct.pack("<I", len(entries)))
    for offset, line in entries:
        out.extend(struct.pack("<II", offset, line))
    out.extend(code)
    return bytes(out)

CASES = {
    "arithmetic": "let x = 6\nprint(x * 7)\n",
    "control-flow": """
        let x = 0
        let y = 0
        while x < 5 {
          x += 1
          if x == 3 { continue }
          if x == 5 { break }
          y = y + x
        }
        print(x)
        print(y)
        if x > 0 && y > 0 { print(1) } else { print(0) }
        if !0 { print(1) } else { print(0) }
    """,
    "functions": """
        def fib(n) {
          if n < 2 { return n }
          return fib(n - 1) + fib(n - 2)
        }
        def apply(f, value) { return f(value) }
        def add(a, b) { return a + b }
        print(fib(10))
        print(apply(fib, 7))
        print(add(2, 3))
        print(abs(-7) + min(3, 5) + max(2, 9))
    """,
    "for-strings": """
        let text = "fusion" + "-" + "vm"
        let total = 0
        for i in range(10) { total += i }
        for i in range(3, 0, -1) { total += i }
        print(text)
        print(total)
        if "a" < "b" { print(1) } else { print(0) }
        print("" || "fallback")
    """,
    "conditional-slots": """
        if 1 < 0 { let hidden = 1 }
        let after = 2
        print(after)

        def pick(flag) {
          if flag { let inner = 7 }
          return 5
        }

        print(pick(0))
        print(pick(1))
    """,
    "arrays": """\
        let nums = [10, 20, 30]
        print(nums)
        print(len(nums))
        nums[1] = 99
        print(nums)
        let empty = []
        print(empty)
        print(len(empty))
        let nested = [[1, 2], [3, 4]]
        print(nested)
        print(nested[0])
        print(nested[1][1])
    """,
    "objects": """\
        let obj = {z: 1, a: 2, m: 3}
        print(obj)
        print(len(obj))
        print(obj.z)
        print(obj.a)
        print(obj.m)
        obj.a = 20
        print(obj)
        let nested = {inner: {x: 5, y: 6}}
        print(nested.inner)
        print(nested.inner.x)
        print(nested.inner.y)
    """,
    "dict-insertion-order": """\
        let d = {third: 3, first: 1, second: 2}
        print(d)
        d["fourth"] = 4
        print(d)
        let d2 = {b: 10, a: 20}
        print(d2)
    """,
}


def find_cpp_runner() -> Path | None:
    explicit = os.environ.get("FUSION_CPP_RUNNER")
    candidates = [Path(explicit)] if explicit else []
    candidates += [
        ROOT / "build" / "fusion-bytecode-cpp.exe",
        ROOT / "build" / "fusion-bytecode-cpp",
        ROOT / "build" / "native" / "fusion-bytecode-cpp.exe",
        ROOT / "build" / "native" / "fusion-bytecode-cpp",
        ROOT / "fusion" / "native" / "cpp" / "build" / "fusion-bytecode-cpp.exe",
        ROOT / "fusion" / "native" / "cpp" / "build" / "fusion-bytecode-cpp",
    ]
    return next((path for path in candidates if path.is_file()), None)


def find_dotnet_runner(folder: str, name: str, env_name: str) -> Path | None:
    explicit = os.environ.get(env_name)
    candidates = [Path(explicit)] if explicit else []
    for configuration in ("Debug", "Release"):
        directory = (
            ROOT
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
            candidates.append(directory / filename)
    return next((path for path in candidates if path.is_file()), None)


def find_csharp_runner() -> Path | None:
    return find_dotnet_runner("CSharp", "Fusion.Bytecode.CSharp", "FUSION_CSHARP_RUNNER")



def runner_env() -> dict[str, str]:
    env = dict(os.environ)
    if DOTNET_ROOT.is_dir():
        env["DOTNET_ROOT"] = str(DOTNET_ROOT)
        env["PATH"] = str(DOTNET_ROOT) + ":" + env.get("PATH", "")
    return env


def bun() -> str | None:
    return shutil.which("bun")


class RoundTripTest(unittest.TestCase):
    def run_python(self, data: bytes) -> str:
        output = io.StringIO()
        run_bytecode(data, output=output)
        return output.getvalue()

    def test_every_case_matches_the_python_vm(self) -> None:
        for name, source in CASES.items():
            with self.subTest(case=name):
                self.assertEqual(self.run_python(compile_source(source)), self.reference(source))

    def reference(self, source: str) -> str:
        output = io.StringIO()
        run_source(source, output=output)
        return output.getvalue()

    def test_bun_runner_matches_the_python_vm(self) -> None:
        runner = bun()
        if runner is None:
            self.skipTest("bun is not available")
        with TemporaryDirectory() as directory:
            for name, source in CASES.items():
                with self.subTest(case=name):
                    path = Path(directory) / f"{name}.fbc"
                    path.write_bytes(compile_source(source))
                    completed = subprocess.run(
                        [runner, str(ROOT / "fusion" / "js" / "fus1-vm.ts"), str(path)],
                        capture_output=True,
                        text=True,
                        check=False,
                    )
                    self.assertEqual(completed.returncode, 0, completed.stderr)
                    self.assertEqual(completed.stdout, self.reference(source))

    def test_cpp_runner_matches_the_python_vm(self) -> None:
        runner = find_cpp_runner()
        if runner is None:
            self.skipTest("the C++ runner is not built")
        with TemporaryDirectory() as directory:
            for name, source in CASES.items():
                with self.subTest(case=name):
                    path = Path(directory) / f"{name}.fbc"
                    path.write_bytes(compile_source(source))
                    completed = subprocess.run(
                        [str(runner), str(path)], capture_output=True, text=True, check=False, env=runner_env()
                    )
                    self.assertEqual(completed.returncode, 0, completed.stderr)
                    self.assertEqual(completed.stdout, self.reference(source))

    def test_csharp_runner_matches_the_python_vm(self) -> None:
        runner = find_csharp_runner()
        if runner is None:
            self.skipTest("the C# runner is not built")
        with TemporaryDirectory() as directory:
            for name, source in CASES.items():
                with self.subTest(case=name):
                    path = Path(directory) / f"{name}.fbc"
                    path.write_bytes(compile_source(source))
                    completed = subprocess.run(
                        [str(runner), str(path)], capture_output=True, text=True, check=False, env=runner_env()
                    )
                    self.assertEqual(completed.returncode, 0, completed.stderr)
                    self.assertEqual(completed.stdout, self.reference(source))

    def test_random_programs_through_bun_runner(self) -> None:
        runner = bun()
        if runner is None:
            self.skipTest("bun is not available")
        sources = random_program_sources()
        with TemporaryDirectory() as directory:
            for label, source in sources:
                with self.subTest(label=label, source=source):
                    path = Path(directory) / f"{label}.fbc"
                    path.write_bytes(compile_source(source))
                    completed = subprocess.run(
                        [runner, str(ROOT / "fusion" / "js" / "fus1-vm.ts"), str(path)],
                        capture_output=True,
                        text=True,
                        check=False,
                    )
                    self.assertEqual(completed.returncode, 0, completed.stderr)
                    self.assertEqual(completed.stdout, self.reference(source))

    def test_random_programs_through_cpp_runner(self) -> None:
        runner = find_cpp_runner()
        if runner is None:
            self.skipTest("the C++ runner is not built")
        sources = random_program_sources()
        with TemporaryDirectory() as directory:
            for label, source in sources:
                with self.subTest(label=label, source=source):
                    path = Path(directory) / f"{label}.fbc"
                    path.write_bytes(compile_source(source))
                    completed = subprocess.run(
                        [str(runner), str(path)], capture_output=True, text=True, check=False, env=runner_env()
                    )
                    self.assertEqual(completed.returncode, 0, completed.stderr)
                    self.assertEqual(completed.stdout, self.reference(source))

    def test_random_programs_through_csharp_runner(self) -> None:
        runner = find_csharp_runner()
        if runner is None:
            self.skipTest("the C# runner is not built")
        sources = random_program_sources()
        with TemporaryDirectory() as directory:
            for label, source in sources:
                with self.subTest(label=label, source=source):
                    path = Path(directory) / f"{label}.fbc"
                    path.write_bytes(compile_source(source))
                    completed = subprocess.run(
                        [str(runner), str(path)], capture_output=True, text=True, check=False, env=runner_env()
                    )
                    self.assertEqual(completed.returncode, 0, completed.stderr)
                    self.assertEqual(completed.stdout, self.reference(source))


class PropertyTest(unittest.TestCase):
    def random_expression(
        self, rng: random.Random, variables: list[str], depth: int = 2
    ) -> str:
        if depth == 0 or rng.random() < 0.4:
            choices = list(variables) + [str(rng.randint(0, 7))]
            return rng.choice(choices)
        operator = rng.choice(["+", "-", "*"])
        return (
            "("
            + self.random_expression(rng, variables, depth - 1)
            + f" {operator} "
            + self.random_expression(rng, variables, depth - 1)
            + ")"
        )

    def random_string_expression(self, rng: random.Random, depth: int = 2) -> str:
        if depth == 0 or rng.random() < 0.5:
            return rng.choice(['""', '"a"', '"b"', '"x"'])
        return (
            self.random_string_expression(rng, depth - 1)
            + " + "
            + self.random_string_expression(rng, depth - 1)
        )

    def test_random_arithmetic_programs_match_the_interpreter(self) -> None:
        rng = random.Random(20261208)
        for index in range(40):
            expression = self.random_expression(rng, ["a", "b"])
            source = (
                f"let a = {rng.randint(0, 5)}\n"
                f"let b = {rng.randint(1, 5)}\n"
                f"print({expression})\n"
            )
            with self.subTest(index=index, source=source):
                expected = io.StringIO()
                run_source(source, output=expected)
                output = io.StringIO()
                run_bytecode(compile_source(source), output=output)
                self.assertEqual(output.getvalue(), expected.getvalue())

    def test_random_function_programs_match_the_interpreter(self) -> None:
        rng = random.Random(20261209)
        for index in range(20):
            expression = self.random_expression(rng, ["x"])
            argument = rng.randint(0, 5)
            source = (
                f"def f(x) {{\n"
                f"  return {expression}\n"
                f"}}\n"
                f"print(f({argument}))\n"
            )
            with self.subTest(index=index, source=source):
                expected = io.StringIO()
                run_source(source, output=expected)
                output = io.StringIO()
                run_bytecode(compile_source(source), output=output)
                self.assertEqual(output.getvalue(), expected.getvalue())

    def test_random_string_programs_match_the_interpreter(self) -> None:
        rng = random.Random(20261210)
        for index in range(20):
            expression = self.random_string_expression(rng)
            source = f"print({expression})\n"
            with self.subTest(index=index, source=source):
                expected = io.StringIO()
                run_source(source, output=expected)
                output = io.StringIO()
                run_bytecode(compile_source(source), output=output)
                self.assertEqual(output.getvalue(), expected.getvalue())

    def test_random_loop_programs_match_the_interpreter(self) -> None:
        rng = random.Random(20261211)
        for index in range(20):
            limit = rng.randint(0, 8)
            threshold = rng.randint(0, limit)
            source = (
                f"let total = 0\n"
                f"for i in range({limit}) {{\n"
                f"  if i < {threshold} {{ total += i }} else {{ total += 1 }}\n"
                f"}}\n"
                f"print(total)\n"
            )
            with self.subTest(index=index, source=source):
                expected = io.StringIO()
                run_source(source, output=expected)
                output = io.StringIO()
                run_bytecode(compile_source(source), output=output)
                self.assertEqual(output.getvalue(), expected.getvalue())


KNOWN_VM_MESSAGES = {
    "stack underflow",
    "stack overflow",
    "signed int32 overflow",
    "slots must be contiguous",
    "too many slots",
    "instruction limit exceeded",
    "missing HALT",
    "HALT inside a function",
    "trailing bytes after HALT",
    "nonempty stack at HALT",
    "truncated bytecode",
    "truncated line table",
    "truncated string literal",
    "invalid FUS2 header",
    "call target is outside the bytecode",
    "call stack overflow",
    "call target must be an integer function reference",
    "call target must be a function reference",
    "RET outside a function",
    "jump target is outside the bytecode",
    "slot does not exist",
    "abs needs an integer",
    "min needs two integers",
    "max needs two integers",
    "string literal is not valid UTF-8",
    "'-' needs two integers",
    "'*' needs two integers",
}

KNOWN_VM_PATTERNS = (
    re.compile(r"^cannot add \w+ and \w+$"),
    re.compile(r"^cannot compare \w+ and \w+$"),
    re.compile(r"^unknown opcode \d+ at code offset \d+$"),
    re.compile(r"^unknown opcode \d+$"),
    re.compile(r"^unsupported FUS2 version \d+$"),
)


def strip_line_prefix(message: str) -> str:
    return re.sub(r"^line \d+: ", "", message)


class FuzzTest(unittest.TestCase):
    def assert_known_vm_message(self, message: str) -> None:
        body = strip_line_prefix(message)
        if body in KNOWN_VM_MESSAGES:
            return
        if any(pattern.match(body) for pattern in KNOWN_VM_PATTERNS):
            return
        self.fail(f"unexpected VM error message: {message!r}")

    def test_random_bytes_never_crash_the_vm(self) -> None:
        rng = random.Random(7)
        for _ in range(200):
            length = rng.randint(0, 24)
            data = bytes(rng.randrange(256) for _ in range(length))
            try:
                run_bytecode(data, output=io.StringIO(), max_steps=100_000)
            except FusionVMError as exc:
                # Malformed input must report one of the VM's known problems.
                self.assert_known_vm_message(str(exc))

    def test_truncated_programs_are_vm_errors(self) -> None:
        data = compile_source(CASES["functions"])
        errors = 0
        messages: list[str] = []
        for length in range(len(data)):
            try:
                run_bytecode(data[:length], output=io.StringIO(), max_steps=100_000)
            except FusionVMError as exc:
                errors += 1
                messages.append(str(exc))
        # Prefixes that end exactly at a chunk boundary (main or a function)
        # are still valid programs.
        self.assertGreaterEqual(errors, len(data) - 5)
        for message in messages:
            self.assert_known_vm_message(message)

    def test_corrupted_magic_and_version_are_vm_errors(self) -> None:
        data = bytearray(compile_source(CASES["control-flow"]))
        for position in range(0, 5):
            for value in (0, 1, 255):
                mutated = bytearray(data)
                mutated[position] = value
                with self.subTest(position=position, value=value):
                    if (position < 4 and value == ord("FUS2"[position])) or (
                        position == 4 and value == 1
                    ):
                        continue
                    try:
                        run_bytecode(bytes(mutated), output=io.StringIO(), max_steps=100_000)
                    except FusionVMError as raised:
                        self.assert_known_vm_message(str(raised))
                    else:
                        self.fail("expected FusionVMError")

    def test_every_opcode_has_a_defined_failure_mode(self) -> None:
        # Operand-bearing opcodes are truncated by a one-byte program.
        operand_opcodes = {1, 6, 7, 8, 9, 10, 20, 22, 23}
        for opcode in range(28):
            with self.subTest(opcode=opcode):
                if opcode in operand_opcodes:
                    data = raw_fus2(bytes([opcode]))
                    try:
                        run_bytecode(data, output=io.StringIO())
                        self.fail("expected FusionVMError")
                    except FusionVMError as raised:
                        self.assertEqual(strip_line_prefix(str(raised)), "truncated bytecode")
                else:
                    data = raw_fus2(bytes([opcode, 0]))
                    try:
                        run_bytecode(data, output=io.StringIO())
                    except FusionVMError as raised:
                        self.assert_known_vm_message(str(raised))


if __name__ == "__main__":
    unittest.main()
