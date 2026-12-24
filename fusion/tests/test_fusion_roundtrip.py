"""Round-trip checks: the same Fusion source must behave identically on every
runner, and malformed bytecode must always be rejected as a VM error."""

from __future__ import annotations

import io
import random
import re
import struct
import shutil
import subprocess
import unittest
from unittest import mock
from pathlib import Path
from tempfile import TemporaryDirectory

from fusion.bytecode import compile_source
from fusion.interpreter import run_source
from fusion.runner_utils import (
    find_cpp_runner,
    find_csharp_runner,
    require_runner,
    runner_env,
    runners_required,
)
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
    "nulls": """\
        let x = null
        let y = nil
        if x == y { print("same") } else { print("different") }
        if x == 0 { print("zero") } else { print("not-zero") }
        if x == "" { print("empty") } else { print("not-empty") }
        if !x { print("falsy") }
        if x { print("truthy") } else { print("not-truthy") }
        print(x)
    """,
}


def bun() -> str | None:
    return shutil.which("bun")


def available_runners() -> list[tuple[str, list[str]]]:
    """Return ``(name, command)`` for each runner present on this machine."""
    runners: list[tuple[str, list[str]]] = []
    bun_bin = bun()
    if bun_bin is not None:
        runners.append(("bun", [bun_bin, str(ROOT / "fusion" / "js" / "fus1-vm.ts")]))
    cpp = find_cpp_runner()
    if cpp is not None:
        runners.append(("c++", [str(cpp)]))
    csharp = find_csharp_runner()
    if csharp is not None:
        runners.append(("c#", [str(csharp)]))
    return runners


def required_runners() -> list[tuple[str, list[str]]]:
    """Return available runners; skip locally, fail in CI when one is missing."""
    runners = available_runners()
    names = {name for name, _ in runners}
    require_runner(bool(names), "no external runner is available")
    if runners_required():
        missing = [name for name in ("bun", "c++", "c#") if name not in names]
        if missing:
            raise AssertionError(f"required runners are missing: {', '.join(missing)}")
    return runners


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

    def run_runners(self, path: Path) -> dict[str, subprocess.CompletedProcess[str]]:
        results: dict[str, subprocess.CompletedProcess[str]] = {}
        for name, command in available_runners():
            results[name] = subprocess.run(
                [*command, str(path)],
                capture_output=True,
                text=True,
                check=False,
                env=runner_env(),
            )
        return results

    def test_cases_match_every_runner(self) -> None:
        required_runners()
        with TemporaryDirectory() as directory:
            for name, source in CASES.items():
                with self.subTest(case=name):
                    path = Path(directory) / f"{name}.fbc"
                    path.write_bytes(compile_source(source))
                    reference = self.reference(source)
                    for runner_name, completed in self.run_runners(path).items():
                        with self.subTest(case=name, runner=runner_name):
                            self.assertEqual(completed.returncode, 0, completed.stderr)
                            self.assertEqual(completed.stdout, reference)

    def test_input_eof_and_empty_line_match_every_runner(self) -> None:
        required_runners()
        source = """\
        def classify(value) {
          if value == null { return "eof" }
          if value == "" { return "empty" }
          return value
        }
        print(classify(input()))
        print(classify(input()))
        print(classify(input()))
        """
        with TemporaryDirectory() as directory:
            path = Path(directory) / "input.fbc"
            path.write_bytes(compile_source(source))
            with mock.patch("sys.stdin", io.StringIO("\nhello\n")):
                reference_output = io.StringIO()
                run_source(source, output=reference_output)
            reference = reference_output.getvalue()
            self.assertEqual(reference, "empty\nhello\neof\n")
            with mock.patch("sys.stdin", io.StringIO("\nhello\n")):
                vm_output = io.StringIO()
                run_bytecode(compile_source(source), output=vm_output)
            self.assertEqual(vm_output.getvalue(), reference)
            for runner_name, command in available_runners():
                completed = subprocess.run(
                    [*command, str(path)],
                    input="\nhello\n",
                    capture_output=True,
                    text=True,
                    check=False,
                    env=runner_env(),
                )
                with self.subTest(runner=runner_name):
                    self.assertEqual(completed.returncode, 0, completed.stderr)
                    self.assertEqual(completed.stdout, reference)

    def test_random_programs_match_every_runner(self) -> None:
        required_runners()
        with TemporaryDirectory() as directory:
            for label, source in random_program_sources():
                with self.subTest(label=label, source=source):
                    path = Path(directory) / f"{label}.fbc"
                    path.write_bytes(compile_source(source))
                    reference = self.reference(source)
                    results = self.run_runners(path)
                    exit_codes = [result.returncode for result in results.values()]
                    self.assertEqual(
                        len(set(exit_codes)),
                        1,
                        f"mismatched exit codes across runners for {label}: {exit_codes}",
                    )
                    for runner_name, completed in results.items():
                        with self.subTest(label=label, runner=runner_name):
                            self.assertEqual(
                                completed.returncode,
                                0,
                                f"{runner_name} runner failed for {label}: {completed.stderr}",
                            )
                            self.assertEqual(
                                completed.stdout,
                                reference,
                                f"{runner_name} stdout mismatch for {label}",
                            )


class PropertyTest(unittest.TestCase):
    def assert_same_output(self, source: str) -> None:
        expected = io.StringIO()
        run_source(source, output=expected)
        output = io.StringIO()
        run_bytecode(compile_source(source), output=output)
        self.assertEqual(output.getvalue(), expected.getvalue())


    def test_random_arithmetic_programs_match_the_interpreter(self) -> None:
        rng = random.Random(20261208)
        for index in range(40):
            expression = _random_expression(rng, ["a", "b"])
            source = (
                f"let a = {rng.randint(0, 5)}\n"
                f"let b = {rng.randint(1, 5)}\n"
                f"print({expression})\n"
            )
            with self.subTest(index=index, source=source):
                self.assert_same_output(source)

    def test_random_function_programs_match_the_interpreter(self) -> None:
        rng = random.Random(20261209)
        for index in range(20):
            expression = _random_expression(rng, ["x"])
            argument = rng.randint(0, 5)
            source = (
                f"def f(x) {{\n"
                f"  return {expression}\n"
                f"}}\n"
                f"print(f({argument}))\n"
            )
            with self.subTest(index=index, source=source):
                self.assert_same_output(source)

    def test_random_string_programs_match_the_interpreter(self) -> None:
        rng = random.Random(20261210)
        for index in range(20):
            expression = _random_string_expression(rng)
            source = f"print({expression})\n"
            with self.subTest(index=index, source=source):
                self.assert_same_output(source)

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
                self.assert_same_output(source)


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


def fuzz_inputs() -> list[tuple[str, bytes]]:
    """Malformed bytecode inputs: random noise, truncations, bad headers, mutated code."""
    rng = random.Random(7)
    inputs: list[tuple[str, bytes]] = []
    for index in range(100):
        length = rng.randint(0, 24)
        inputs.append((f"random-{index}", bytes(rng.randrange(256) for _ in range(length))))
    data = compile_source(CASES["functions"])
    for length in range(len(data)):
        inputs.append((f"truncated-{length}", data[:length]))
    data = bytearray(compile_source(CASES["control-flow"]))
    for position in range(5):
        for value in (0, 1, 255):
            if (position < 4 and value == ord("FUS2"[position])) or (position == 4 and value == 1):
                continue
            mutated = bytearray(data)
            mutated[position] = value
            inputs.append((f"header-{position}-{value}", bytes(mutated)))
    # Flip one random bit in the code section of each valid program. The header
    # and line table stay intact, so the decoder and runtime are exercised.
    for name, source in CASES.items():
        data = compile_source(source)
        line_count = struct.unpack_from("<I", data, 5)[0]
        code_start = 9 + 8 * line_count
        for index in range(25):
            position = rng.randrange(code_start, len(data))
            mutated = bytearray(data)
            mutated[position] ^= 1 << rng.randrange(8)
            inputs.append((f"mutated-{name}-{index}", bytes(mutated)))
    return inputs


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

    def _python_vm_ok(self, data: bytes) -> bool:
        try:
            with mock.patch("sys.stdin", io.StringIO("")):
                run_bytecode(data, output=io.StringIO(), max_steps=100_000)
            return True
        except FusionVMError:
            return False

    def assert_runner_fuzz_matches_python_vm(self, command: list[str]) -> None:
        with TemporaryDirectory() as directory:
            path = Path(directory) / "input.fbc"
            for label, data in fuzz_inputs():
                python_ok = self._python_vm_ok(data)
                path.write_bytes(data)
                completed = subprocess.run(
                    [*command, str(path)],
                    stdin=subprocess.DEVNULL,
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.PIPE,
                    text=True,
                    check=False,
                    env=runner_env(),
                )
                with self.subTest(input=label):
                    if python_ok:
                        self.assertEqual(
                            completed.returncode,
                            0,
                            f"runner failed on input Python accepted: {completed.stderr}",
                        )
                    else:
                        self.assertNotEqual(completed.returncode, 0, "runner accepted input Python rejected")
                        self.assertLess(
                            completed.returncode,
                            128,
                            f"runner crashed (exit {completed.returncode})",
                        )

    def test_runners_fuzz_matches_python_vm(self) -> None:
        for name, command in required_runners():
            with self.subTest(runner=name):
                self.assert_runner_fuzz_matches_python_vm(command)


if __name__ == "__main__":
    unittest.main()
