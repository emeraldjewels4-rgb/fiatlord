"""Round-trip checks: the same Fusion source must behave identically on every
runner, and malformed bytecode must always be rejected as a VM error."""

from __future__ import annotations

import io
import random
import re
import struct
import shutil
import subprocess
import sys
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from fusion.bytecode import (
    ADD,
    CALL,
    CONCAT,
    HALT,
    INDEX_GET,
    INDEX_SET,
    INPUT,
    INT_TO_STR,
    LEN,
    LOAD_GLOBAL,
    LOAD_U16,
    NEW_ARRAY,
    NEW_OBJECT,
    POP,
    PRINT,
    PUSH_I32,
    PUSH_NULL,
    PUSH_STR,
    RET,
    STORE_GLOBAL,
    STORE_U16,
    STR_AT,
    STR_LEN,
    STR_SLICE,
    STR_TO_INT,
    compile_source,
)
from fusion.interpreter import run_source
from fusion.runner_utils import (
    find_cpp_runner,
    find_csharp_runner,
    find_visualbasic_runner,
    require_runner,
    runner_env,
)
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


def u16_op(opcode: int, operand: int) -> bytes:
    return bytes([opcode]) + struct.pack("<H", operand)


def push_int(value: int) -> bytes:
    return bytes([PUSH_I32]) + struct.pack("<i", value)


def push_str(value: str) -> bytes:
    data = value.encode("utf-8")
    return bytes([PUSH_STR]) + struct.pack("<H", len(data)) + data


def call(target: int, argc: int = 0) -> bytes:
    return bytes([CALL]) + struct.pack("<i", target) + bytes([argc])


def op(opcode: int) -> bytes:
    return bytes([opcode])


def build_globals_program() -> bytes:
    def main(target: int) -> bytes:
        return b"".join(
            [
                push_int(10),
                u16_op(STORE_GLOBAL, 0),
                push_str("global"),
                u16_op(STORE_GLOBAL, 1),
                call(target),
                op(POP),
                u16_op(LOAD_GLOBAL, 0),
                op(PRINT),
                u16_op(LOAD_GLOBAL, 1),
                op(PRINT),
                op(HALT),
            ]
        )

    placeholder = main(0)
    code = main(len(placeholder))
    function = b"".join(
        [
            u16_op(LOAD_GLOBAL, 0),
            push_int(5),
            op(ADD),
            u16_op(STORE_GLOBAL, 0),
            u16_op(LOAD_GLOBAL, 0),
            op(RET),
        ]
    )
    return raw_fus2(code + function)


OPCODE_CASES: dict[str, tuple[bytes, str, str]] = {
    "arrays": (
        raw_fus2(
            b"".join(
                [
                    push_int(10),
                    push_int(20),
                    push_int(30),
                    u16_op(NEW_ARRAY, 3),
                    u16_op(STORE_U16, 0),
                    u16_op(LOAD_U16, 0),
                    op(PRINT),
                    u16_op(LOAD_U16, 0),
                    push_int(1),
                    op(INDEX_GET),
                    op(PRINT),
                    u16_op(LOAD_U16, 0),
                    push_int(1),
                    push_int(99),
                    op(INDEX_SET),
                    op(POP),
                    u16_op(LOAD_U16, 0),
                    push_int(1),
                    op(INDEX_GET),
                    op(PRINT),
                    u16_op(LOAD_U16, 0),
                    op(LEN),
                    op(PRINT),
                    op(HALT),
                ]
            )
        ),
        "",
        "[10, 20, 30]\n20\n99\n3\n",
    ),
    "objects": (
        raw_fus2(
            b"".join(
                [
                    push_str("name"),
                    push_str("fusion"),
                    push_str("count"),
                    push_int(2),
                    push_str("empty"),
                    op(PUSH_NULL),
                    u16_op(NEW_OBJECT, 3),
                    u16_op(STORE_U16, 0),
                    u16_op(LOAD_U16, 0),
                    op(PRINT),
                    u16_op(LOAD_U16, 0),
                    push_str("count"),
                    op(INDEX_GET),
                    op(PRINT),
                    u16_op(LOAD_U16, 0),
                    push_str("count"),
                    push_int(7),
                    op(INDEX_SET),
                    op(POP),
                    u16_op(LOAD_U16, 0),
                    push_str("count"),
                    op(INDEX_GET),
                    op(PRINT),
                    u16_op(LOAD_U16, 0),
                    op(LEN),
                    op(PRINT),
                    op(HALT),
                ]
            )
        ),
        "",
        '{"name": fusion, "count": 2, "empty": null}\n2\n7\n3\n',
    ),
    "input": (
        raw_fus2(
            b"".join(
                [
                    push_str("name? "),
                    op(INPUT),
                    u16_op(STORE_U16, 0),
                    u16_op(LOAD_U16, 0),
                    op(PRINT),
                    push_str(""),
                    op(INPUT),
                    u16_op(STORE_U16, 1),
                    u16_op(LOAD_U16, 1),
                    op(PRINT),
                    op(HALT),
                ]
            )
        ),
        "fusion\n",
        "name? fusion\nnull\n",
    ),
    "globals": (
        build_globals_program(),
        "",
        "15\nglobal\n",
    ),
    "strings": (
        raw_fus2(
            b"".join(
                [
                    push_str("héllo"),
                    op(STR_LEN),
                    op(PRINT),
                    push_str("héllo"),
                    push_int(1),
                    op(STR_AT),
                    op(PRINT),
                    push_str("héllo"),
                    push_int(1),
                    push_int(4),
                    op(STR_SLICE),
                    op(PRINT),
                    push_str("fus"),
                    push_str("ion"),
                    op(CONCAT),
                    op(PRINT),
                    push_int(-42),
                    op(INT_TO_STR),
                    op(PRINT),
                    push_str(" 12 "),
                    op(STR_TO_INT),
                    op(PRINT),
                    push_str("¹²³"),
                    op(STR_TO_INT),
                    op(PRINT),
                    push_str("abc"),
                    op(LEN),
                    op(PRINT),
                    op(HALT),
                ]
            )
        ),
        "",
        "5\né\néll\nfusion\n-42\n12\n123\n3\n",
    ),
    "unicode-strings": (
        raw_fus2(
            b"".join(
                [
                    push_str("a😀b"),
                    op(STR_LEN),
                    op(PRINT),
                    push_str("a😀b"),
                    push_int(1),
                    op(STR_AT),
                    op(PRINT),
                    push_str("a😀b"),
                    push_int(1),
                    push_int(2),
                    op(STR_SLICE),
                    op(PRINT),
                    push_str("⁰¹²³⁴⁵⁶⁷⁸⁹"),
                    op(STR_TO_INT),
                    op(PRINT),
                    op(HALT),
                ]
            )
        ),
        "",
        "3\n😀\n😀\n123456789\n",
    ),
}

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
}


def bun() -> str | None:
    return shutil.which("bun")


class RoundTripTest(unittest.TestCase):
    def run_python(self, data: bytes, stdin: str = "") -> str:
        output = io.StringIO()
        with patch("sys.stdin", io.StringIO(stdin)):
            run_bytecode(data, output=output)
        return output.getvalue()

    def test_every_case_matches_the_python_vm(self) -> None:
        for name, source in CASES.items():
            with self.subTest(case=name):
                self.assertEqual(self.run_python(compile_source(source)), self.reference(source))

    def test_opcode_cases_match_the_expected_output(self) -> None:
        for name, (data, stdin, expected) in OPCODE_CASES.items():
            with self.subTest(case=name):
                self.assertEqual(self.run_python(data, stdin), expected)

    def reference(self, source: str) -> str:
        output = io.StringIO()
        run_source(source, output=output)
        return output.getvalue()

    def assert_runner_matches(self, command_for) -> None:
        with TemporaryDirectory() as directory:
            for name, source in CASES.items():
                with self.subTest(case=name):
                    path = Path(directory) / f"{name}.fbc"
                    path.write_bytes(compile_source(source))
                    completed = subprocess.run(
                        command_for(path),
                        capture_output=True,
                        input="",
                        encoding="utf-8",
                        check=False,
                        env=runner_env(),
                    )
                    self.assertEqual(completed.returncode, 0, completed.stderr)
                    self.assertEqual(completed.stdout, self.reference(source))
            for name, (data, stdin, expected) in OPCODE_CASES.items():
                with self.subTest(case=f"opcode-{name}"):
                    path = Path(directory) / f"opcode-{name}.fbc"
                    path.write_bytes(data)
                    completed = subprocess.run(
                        command_for(path),
                        capture_output=True,
                        input=stdin,
                        encoding="utf-8",
                        check=False,
                        env=runner_env(),
                    )
                    self.assertEqual(completed.returncode, 0, completed.stderr)
                    self.assertEqual(completed.stdout, expected)

    def test_bun_runner_matches_the_python_vm(self) -> None:
        runner = bun()
        require_runner(runner is not None, "bun is not available")
        self.assert_runner_matches(
            lambda path: [runner, str(ROOT / "fusion" / "js" / "fus1-vm.ts"), str(path)]
        )

    def test_cpp_runner_matches_the_python_vm(self) -> None:
        runner = find_cpp_runner()
        require_runner(runner is not None, "the C++ runner is not built")
        self.assert_runner_matches(lambda path: [str(runner), str(path)])

    def test_csharp_runner_matches_the_python_vm(self) -> None:
        runner = find_csharp_runner()
        require_runner(runner is not None, "the C# runner is not built")
        self.assert_runner_matches(lambda path: [str(runner), str(path)])

    def test_visualbasic_runner_matches_the_python_vm(self) -> None:
        runner = find_visualbasic_runner()
        require_runner(runner is not None, "the Visual Basic runner is not built")
        self.assert_runner_matches(lambda path: [str(runner), str(path)])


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
