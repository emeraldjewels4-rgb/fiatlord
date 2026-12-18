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

from fusion.bytecode import (
    ADD,
    CALL,
    CALL_INDIRECT,
    HALT,
    JMP,
    JZ,
    LOAD_U16,
    POP,
    PRINT,
    PUSH_I32,
    RET,
    STORE_U16,
    compile_source,
    verify_bytecode,
)
from fusion.interpreter import run_source
from fusion.vm import FusionVMError, run_bytecode

ROOT = Path(__file__).resolve().parents[2]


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
    "indirect-function": """
        def double(x) { return x * 2 }
        def apply(f, value) { return f(value) }
        print(apply(double, 21))
    """,
}


def find_cpp_runner() -> Path | None:
    explicit = os.environ.get("FUSION_CPP_RUNNER")
    candidates = [Path(explicit)] if explicit else []
    candidates += [
        ROOT / "build" / "fusion-bytecode-cpp.exe",
        ROOT / "build" / "fusion-bytecode-cpp",
        ROOT / "build" / "fusion-bytecode",
        ROOT / "build" / "native" / "fusion-bytecode-cpp.exe",
        ROOT / "fusion" / "native" / "cpp" / "build" / "fusion-bytecode.exe",
        ROOT / "fusion" / "native" / "cpp" / "build" / "fusion-bytecode",
    ]
    return next((path for path in candidates if path.is_file()), None)


def find_csharp_runner() -> Path | None:
    explicit = os.environ.get("FUSION_CSHARP_RUNNER")
    candidates = [Path(explicit)] if explicit else []
    for configuration in ("Debug", "Release"):
        for name in ("Fusion.Bytecode.CSharp.exe", "Fusion.Bytecode.CSharp.dll"):
            candidates.append(
                ROOT
                / "fusion"
                / "native"
                / "managed"
                / "CSharp"
                / "bin"
                / configuration
                / "net8.0"
                / name
            )
    return next((path for path in candidates if path.is_file()), None)


def find_visualbasic_runner() -> Path | None:
    explicit = os.environ.get("FUSION_VISUALBASIC_RUNNER")
    candidates = [Path(explicit)] if explicit else []
    for configuration in ("Debug", "Release"):
        for name in ("Fusion.Bytecode.VisualBasic.exe", "Fusion.Bytecode.VisualBasic.dll"):
            candidates.append(
                ROOT
                / "fusion"
                / "native"
                / "managed"
                / "VisualBasic"
                / "bin"
                / configuration
                / "net8.0"
                / name
            )
    return next((path for path in candidates if path.is_file()), None)


def bun() -> str | None:
    return shutil.which("bun")


def runner_command(runner: Path, path: Path) -> list[str]:
    if runner.suffix.lower() == ".dll":
        return ["dotnet", str(runner), str(path)]
    return [str(runner), str(path)]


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
                        runner_command(runner, path), capture_output=True, text=True, check=False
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
                        runner_command(runner, path), capture_output=True, text=True, check=False
                    )
                    self.assertEqual(completed.returncode, 0, completed.stderr)
                    self.assertEqual(completed.stdout, self.reference(source))

    def test_visualbasic_runner_matches_the_python_vm(self) -> None:
        runner = find_visualbasic_runner()
        if runner is None:
            self.skipTest("the Visual Basic runner is not built")
        with TemporaryDirectory() as directory:
            for name, source in CASES.items():
                with self.subTest(case=name):
                    path = Path(directory) / f"{name}.fbc"
                    path.write_bytes(compile_source(source))
                    completed = subprocess.run(
                        runner_command(runner, path), capture_output=True, text=True, check=False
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


def push_i32(value: int) -> bytes:
    return bytes([PUSH_I32]) + struct.pack("<i", value)


def store_u16(slot: int) -> bytes:
    return bytes([STORE_U16]) + struct.pack("<H", slot)


def load_u16(slot: int) -> bytes:
    return bytes([LOAD_U16]) + struct.pack("<H", slot)


def call(target: int, argc: int = 0) -> bytes:
    return bytes([CALL]) + struct.pack("<i", target) + bytes([argc])


def jump(opcode: int, target: int) -> bytes:
    return bytes([opcode]) + struct.pack("<i", target)


INVALID_VALIDATION_CASES = {
    "stack underflow": (raw_fus2(bytes([ADD, HALT])), "stack underflow"),
    "nonempty stack at HALT": (raw_fus2(push_i32(1) + bytes([HALT])), "nonempty stack at HALT"),
    "missing slot": (raw_fus2(load_u16(0) + bytes([PRINT, HALT])), "slot does not exist"),
    "slot gap": (raw_fus2(push_i32(1) + store_u16(1) + bytes([HALT])), "slots must be contiguous"),
    "RET in main": (raw_fus2(push_i32(1) + bytes([RET, HALT])), "RET outside a function"),
    "CALL mid-instruction": (
        raw_fus2(call(1) + bytes([HALT])),
        "not an instruction boundary",
    ),
    "CALL into main": (raw_fus2(call(0) + bytes([HALT])), "not a function entry"),
    "CALL non-entry": (
        raw_fus2(call(13) + bytes([POP, HALT]) + push_i32(1) + bytes([RET])),
        "not a function entry",
    ),
    "CALL arity mismatch": (
        raw_fus2(call(8) + bytes([POP, HALT]) + push_i32(0) + store_u16(1) + load_u16(0) + bytes([RET])),
        "expects 1",
    ),
    "conflicting CALL argument counts": (
        raw_fus2(call(14) + call(14, 1) + bytes([POP, HALT]) + push_i32(1) + bytes([RET])),
        "conflicting argument counts",
    ),
    "jump into function area": (
        raw_fus2(jump(JMP, 6) + bytes([HALT]) + push_i32(1) + bytes([RET])),
        "crosses a function boundary",
    ),
    "function stack underflow": (
        raw_fus2(call(8) + bytes([POP, HALT]) + bytes([ADD, RET])),
        "stack underflow",
    ),
    "line table mid-instruction": (
        raw_fus2(push_i32(1) + bytes([PRINT, HALT]), lines=[(1, 2)]),
        "line table offset 1",
    ),
    "line table unsorted": (
        raw_fus2(push_i32(1) + bytes([PRINT, HALT]), lines=[(5, 2), (0, 1)]),
        "line table is not sorted",
    ),
    "stack depth mismatch": (
        raw_fus2(
            push_i32(1) + jump(JZ, 20) + push_i32(2) + jump(JMP, 20) + bytes([HALT])
        ),
        "stack depth mismatch",
    ),
    "slot count mismatch": (
        raw_fus2(
            push_i32(1)
            + jump(JZ, 23)
            + push_i32(2)
            + store_u16(0)
            + jump(JMP, 23)
            + bytes([HALT])
        ),
        "slot count mismatch",
    ),
    "function entry overlaps another frame": (
        raw_fus2(
            call(24)
            + bytes([POP, HALT])
            + push_i32(0)
            + jump(JZ, 24)
            + push_i32(1)
            + bytes([RET])
            + push_i32(2)
            + bytes([RET])
        ),
        "overlaps another frame",
    ),
}


KNOWN_VM_MESSAGES = {
    "stack underflow",
    "stack overflow",
    "signed int32 overflow",
    "slots must be contiguous",
    "too many slots",
    "instruction limit exceeded",
    "empty code section",
    "missing HALT",
    "HALT inside a function",
    "trailing bytes after HALT",
    "nonempty stack at HALT",
    "truncated bytecode",
    "truncated line table",
    "truncated string literal",
    "invalid FUS2 header",
    "code does not end with HALT or RET",
    "code section has no HALT",
    "code section must have one HALT",
    "line table is not sorted",
    "line table points past the code section",
    "call target is outside the bytecode",
    "call stack overflow",
    "call target must be an integer function reference",
    "call target must be a function reference",
    "call target is not a function entry",
    "RET outside a function",
    "RET needs exactly one return value",
    "function does not return",
    "jump crosses a function boundary",
    "control flow crosses a function boundary",
    "jump target is outside the bytecode",
    "jump target is not an instruction boundary",
    "control flow target is outside the bytecode",
    "control flow target is not an instruction boundary",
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
    re.compile(r"^[A-Z]+ at \d+ has (jump|call) target -?\d+, (outside the code section|which is not an instruction boundary)$"),
    re.compile(r"^stack depth mismatch at code offset \d+$"),
    re.compile(r"^slot count mismatch at code offset \d+$"),
    re.compile(r"^line table offset \d+ is not an instruction boundary$"),
    re.compile(r"^CALL at \d+ targets (-?\d+|null), which is not a function entry$"),
    re.compile(r"^CALL at \d+ passes \d+ argument\(s\), but function entry \d+ expects \d+$"),
    re.compile(r"^conflicting argument counts at function entry \d+$"),
    re.compile(r"^function entry \d+ overlaps another frame$"),
)


def strip_line_prefix(message: str) -> str:
    return re.sub(r"^line \d+: ", "", message)


class ValidationRulesTest(unittest.TestCase):
    def external_runners(self) -> list[tuple[str, Path | None]]:
        return [
            ("bun", Path(bun()) if bun() is not None else None),
            ("cpp", find_cpp_runner()),
            ("csharp", find_csharp_runner()),
            ("visualbasic", find_visualbasic_runner()),
        ]

    def runner_exec(self, name: str, runner: Path, path: Path) -> list[str]:
        if name == "bun":
            return [str(runner), str(ROOT / "fusion" / "js" / "fus1-vm.ts"), str(path)]
        return runner_command(runner, path)

    def test_invalid_bytecode_is_rejected_before_execution(self) -> None:
        output = io.StringIO()
        source = raw_fus2(push_i32(1) + bytes([PRINT, RET, HALT]))
        with self.assertRaises(FusionVMError) as raised:
            run_bytecode(source, output=output)
        self.assertIn("RET outside a function", str(raised.exception))
        self.assertEqual(output.getvalue(), "")

    def test_every_runner_rejects_every_strict_rule(self) -> None:
        runners = self.external_runners()
        with TemporaryDirectory() as directory:
            for case_name, (data, expected) in INVALID_VALIDATION_CASES.items():
                with self.subTest(case=case_name):
                    with self.assertRaises(FusionVMError) as raised:
                        run_bytecode(data, output=io.StringIO())
                    self.assertIn(expected, str(raised.exception))
                path = Path(directory) / f"{case_name.replace(' ', '_')}.fbc"
                path.write_bytes(data)
                for runner_name, runner in runners:
                    if runner is None:
                        continue
                    with self.subTest(case=case_name, runner=runner_name):
                        completed = subprocess.run(
                            self.runner_exec(runner_name, runner, path),
                            capture_output=True,
                            text=True,
                            check=False,
                        )
                        self.assertNotEqual(completed.returncode, 0, completed.stdout)
                        self.assertIn(expected, completed.stderr + completed.stdout)

    def test_every_runner_rejects_an_indirect_call_to_a_non_entry(self) -> None:
        data = raw_fus2(
            push_i32(-1) + bytes([CALL_INDIRECT, 0, POP, HALT])
        )
        self.assertEqual(verify_bytecode(data), [])
        with self.assertRaises(FusionVMError) as raised:
            run_bytecode(data, output=io.StringIO())
        self.assertIn("call target is not a function entry", str(raised.exception))
        with TemporaryDirectory() as directory:
            path = Path(directory) / "indirect.fbc"
            path.write_bytes(data)
            for runner_name, runner in self.external_runners():
                if runner is None:
                    continue
                with self.subTest(runner=runner_name):
                    completed = subprocess.run(
                        self.runner_exec(runner_name, runner, path),
                        capture_output=True,
                        text=True,
                        check=False,
                    )
                    self.assertNotEqual(completed.returncode, 0, completed.stdout)
                    self.assertIn(
                        "call target is not a function entry",
                        completed.stderr + completed.stdout,
                    )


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
