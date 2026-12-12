from __future__ import annotations

import io
import struct
import unittest

from fusion.bytecode import (
    FusionBytecodeError,
    compile_source,
    disassemble,
    verify_bytecode,
)
from fusion.vm import FusionVMError, run_bytecode


def raw_fus2(code: bytes, lines: list[tuple[int, int]] | None = None) -> bytes:
    entries = lines or []
    out = bytearray(b"FUS2")
    out.append(1)
    out.extend(struct.pack("<I", len(entries)))
    for offset, line in entries:
        out.extend(struct.pack("<II", offset, line))
    out.extend(code)
    return bytes(out)


class FusionFunctionTest(unittest.TestCase):
    def run_code(self, source: str) -> str:
        output = io.StringIO()
        run_bytecode(compile_source(source), output=output)
        return output.getvalue()

    # Functions ---------------------------------------------------------------

    def test_direct_call_with_arguments(self) -> None:
        source = "def add(a, b) { return a + b }\nprint(add(2, 3))"
        self.assertEqual(self.run_code(source), "5\n")

    def test_recursion(self) -> None:
        source = (
            "def fib(n) { if n < 2 { return n } "
            "return fib(n - 1) + fib(n - 2) }\n"
            "print(fib(10))"
        )
        self.assertEqual(self.run_code(source), "55\n")

    def test_indirect_call_through_a_binding(self) -> None:
        source = "def add(a, b) { return a + b }\nlet f = add\nprint(f(4, 5))"
        self.assertEqual(self.run_code(source), "9\n")
        self.assertIn("CALL_INDIRECT 2", disassemble(compile_source(source)))

    def test_function_reference_can_be_passed_around(self) -> None:
        source = (
            "def double(x) { return x * 2 }\n"
            "def apply(f, value) { return f(value) }\n"
            "print(apply(double, 21))"
        )
        self.assertEqual(self.run_code(source), "42\n")

    def test_missing_return_value_is_zero(self) -> None:
        source = "def side() { print(1) }\nprint(side())"
        self.assertEqual(self.run_code(source), "1\n0\n")

    def test_recursion_keeps_frame_local_slots(self) -> None:
        source = (
            "def countdown(n) { let x = n; if x == 0 { return 0 } "
            "return countdown(x - 1) + 1 }\n"
            "print(countdown(5))"
        )
        self.assertEqual(self.run_code(source), "5\n")

    def test_arity_and_duplicate_functions_are_reported(self) -> None:
        for source, message in (
            ("def f(a) { return a }\nf()", "expects 1 argument"),
            ("def f() { return 1 }\ndef f() { return 2 }", "duplicate function"),
            ("def f() { return 1 }\nlet f = 2", "shadows a function"),
            ("def f() { def g() { return 1 } return 1 }", "nested function"),
        ):
            with self.subTest(source=source):
                with self.assertRaises(FusionBytecodeError) as raised:
                    compile_source(source)
                self.assertIn(message, str(raised.exception))

    # Strings and logical values ----------------------------------------------

    def test_strings_concatenate_and_compare(self) -> None:
        source = (
            'let text = "fusion" + "-" + "vm"\n'
            "print(text)\n"
            'print("a" < "b")\n'
            'print("a" == "a")\n'
            'print("" || "z")\n'
            'print("x" && 7)\n'
            "print(!\"\")\n"
            'print(!text)'
        )
        self.assertEqual(self.run_code(source), "fusion-vm\n1\n1\nz\n7\n1\n0\n")

    def test_concatenating_a_string_and_an_int_is_a_runtime_error(self) -> None:
        with self.assertRaises(FusionVMError) as raised:
            self.run_code('print("n = " + 7)')
        self.assertIn("cannot add", str(raised.exception))

    def test_mixed_arithmetic_is_a_runtime_error(self) -> None:
        source = 'let text = "a"\nprint(text - 1)'
        with self.assertRaises(FusionVMError) as raised:
            self.run_code(source)
        self.assertIn("needs two integers", str(raised.exception))

    # For loops ---------------------------------------------------------------

    def test_for_range_forms(self) -> None:
        source = (
            "for i in range(3) { print(i) }\n"
            "for i in range(2, 4) { print(i) }\n"
            "for i in range(3, 0, -1) { print(i) }"
        )
        self.assertEqual(self.run_code(source), "0\n1\n2\n2\n3\n3\n2\n1\n")

    def test_for_break_and_continue(self) -> None:
        source = (
            "for i in range(10) {\n"
            "  if i == 2 { continue }\n"
            "  if i == 5 { break }\n"
            "  print(i)\n"
            "}"
        )
        self.assertEqual(self.run_code(source), "0\n1\n3\n4\n")

    def test_for_loop_variable_is_not_bound_after_loop(self) -> None:
        with self.assertRaises(FusionBytecodeError) as raised:
            compile_source("for i in range(2) { print(i) }\nprint(i)")
        self.assertIn("undefined binding", str(raised.exception))

    def test_branch_binding_is_not_bound_after_the_branch(self) -> None:
        with self.assertRaises(FusionBytecodeError) as raised:
            compile_source("if 1 { let a = 1 }\nprint(a)")
        self.assertIn("undefined binding", str(raised.exception))

    def test_indirect_call_rejects_a_plain_integer(self) -> None:
        with self.assertRaises(FusionVMError) as raised:
            self.run_code("let x = 5\nx()")
        self.assertIn("function reference", str(raised.exception))

    # Machine contract --------------------------------------------------------

    def test_line_numbers_appear_in_runtime_errors(self) -> None:
        source = "print(1)\nprint(2)\nprint(3)\nprint(2147483647 + 1)\n"
        with self.assertRaises(FusionVMError) as raised:
            self.run_code(source)
        self.assertIn("line 4:", str(raised.exception))

    def test_call_stack_overflow_is_reported(self) -> None:
        source = "def f(n) { return f(n) }\nprint(f(1))"
        with self.assertRaises(FusionVMError) as raised:
            self.run_code(source)
        self.assertIn("call stack overflow", str(raised.exception))

    def test_ret_outside_a_function_is_reported(self) -> None:
        push = bytes([1]) + (1).to_bytes(4, "little", signed=True)
        code = raw_fus2(push + bytes([21, 0]))
        with self.assertRaises(FusionVMError) as raised:
            run_bytecode(code, output=io.StringIO())
        self.assertIn("RET outside a function", str(raised.exception))

    def test_unknown_version_is_rejected(self) -> None:
        data = bytearray(compile_source("print(1)"))
        data[4] = 99
        with self.assertRaises(FusionVMError) as raised:
            run_bytecode(bytes(data), output=io.StringIO())
        self.assertIn("version", str(raised.exception))

    def test_legacy_fus1_bytecode_still_runs(self) -> None:
        push = bytes([1]) + (6).to_bytes(4, "little", signed=True)
        mul_arg = bytes([1]) + (7).to_bytes(4, "little", signed=True)
        code = b"FUS1" + push + bytes([7, 0, 0]) + bytes([6, 0, 0]) + mul_arg + bytes([4, 5, 0])
        output = io.StringIO()
        run_bytecode(code, output=output)
        self.assertEqual(output.getvalue(), "42\n")
        self.assertEqual(verify_bytecode(code), [])

    def test_verifier_rejects_a_bad_jump_target(self) -> None:
        code = bytes([8]) + (999).to_bytes(4, "little", signed=True) + bytes([0])
        problems = verify_bytecode(raw_fus2(code))
        self.assertTrue(any("outside the code section" in problem for problem in problems))

    def test_verifier_rejects_an_unknown_opcode(self) -> None:
        problems = verify_bytecode(raw_fus2(bytes([200, 0])))
        self.assertTrue(any("unknown opcode" in problem for problem in problems))

    def test_invalid_utf8_is_a_bytecode_error(self) -> None:
        data = raw_fus2(bytes([23, 1, 0, 0xFF, 0]))  # PUSH_STR 1 <invalid byte>; HALT
        problems = verify_bytecode(data)
        self.assertTrue(any("UTF-8" in problem for problem in problems))
        with self.assertRaises(FusionVMError) as raised:
            run_bytecode(data, output=io.StringIO())
        self.assertIn("UTF-8", str(raised.exception))


if __name__ == "__main__":
    unittest.main()
