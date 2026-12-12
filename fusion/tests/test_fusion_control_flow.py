from __future__ import annotations

import io
import unittest

from fusion.bytecode import STORE_U16, FusionBytecodeError, compile_source
from fusion.vm import FusionVMError, run_bytecode


class FusionControlFlowTest(unittest.TestCase):
    def run_code(self, source: str) -> str:
        output = io.StringIO()
        run_bytecode(compile_source(source), output=output)
        return output.getvalue()

    def test_while_and_compound_assignment(self) -> None:
        self.assertEqual(
            self.run_code("let x = 0\nwhile x < 5 { x += 1 }\nprint(x)"),
            "5\n",
        )

    def test_if_elif_else(self) -> None:
        source = """
        let x = 3
        if x < 2 { print(1) }
        elif x == 3 { print(2) }
        else { print(3) }
        """
        self.assertEqual(self.run_code(source), "2\n")

    def test_break_and_continue(self) -> None:
        source = """
        let x = 0
        while x < 10 {
          x += 1
          if x == 3 { continue }
          if x == 6 { break }
          print(x)
        }
        """
        self.assertEqual(self.run_code(source), "1\n2\n4\n5\n")

    def test_comparisons_and_logical_values(self) -> None:
        source = """
        print(2 < 3)
        print(2 == 3)
        print(!0)
        print(not 0)
        print(!5)
        print(1 && 2)
        print(0 || 4)
        """
        self.assertEqual(self.run_code(source), "1\n0\n1\n1\n0\n2\n4\n")

    def test_nested_loops_keep_their_break_targets(self) -> None:
        # Slots are flat and persist for the whole run, so a binding declared
        # inside a loop body is allocated once, before the loop jumps back.
        source = """
        let outer = 0
        while outer < 3 {
          outer += 1
          let inner = 0
          while inner < 5 {
            inner += 1
            if inner == 2 { break }
          }
          print(outer)
          print(inner)
        }
        """
        self.assertEqual(self.run_code(source), "1\n2\n2\n2\n3\n2\n")

    def test_loop_body_binding_is_reset_on_each_iteration(self) -> None:
        source = """
        let i = 0
        while i < 2 {
          i += 1
          let count = 0
          count += 1
          print(count)
        }
        """
        self.assertEqual(self.run_code(source), "1\n1\n")

    def test_unsupported_constructs_are_reported(self) -> None:
        for source, message in (
            ("break", "outside a loop"),
            ("continue", "outside a loop"),
            ("const x = 1\nx = 2", "constant"),
            ("for x in [1, 2] { print(x) }", "range"),
            ("1 + 2", "unsupported statement"),
            ("{ let x = 1 }", "unsupported statement"),
        ):
            with self.subTest(source=source):
                with self.assertRaises(FusionBytecodeError) as raised:
                    compile_source(source)
                self.assertIn(message, str(raised.exception))

    def test_store_appends_or_updates_a_slot(self) -> None:
        push_one = bytes([1]) + (1).to_bytes(4, "little", signed=True)
        push_two = bytes([1]) + (2).to_bytes(4, "little", signed=True)
        output = io.StringIO()
        run_bytecode(
            b"FUS1"
            + push_one
            + bytes([STORE_U16, 0, 0])
            + push_two
            + bytes([STORE_U16, 0, 0, 6, 0, 0, 5, 0]),
            output=output,
        )
        self.assertEqual(output.getvalue(), "2\n")

        with self.assertRaises(FusionVMError) as raised:
            run_bytecode(b"FUS1" + push_one + bytes([STORE_U16, 1, 0, 0]), output=io.StringIO())
        self.assertIn("slots must be contiguous", str(raised.exception))

    def test_jump_target_is_an_absolute_offset(self) -> None:
        def push(value: int) -> bytes:
            return bytes([1]) + value.to_bytes(4, "little", signed=True)

        # The JZ at offset 9 targets the second PUSH at offset 21.
        code = (
            b"FUS1"
            + push(0)
            + bytes([9])
            + (21).to_bytes(4, "little", signed=True)
            + push(1)
            + bytes([5, 0])
            + push(7)
            + bytes([5, 0])
        )
        output = io.StringIO()
        run_bytecode(code, output=output)
        self.assertEqual(output.getvalue(), "7\n")

    def test_runtime_jump_target_is_checked(self) -> None:
        with self.assertRaises(FusionVMError) as raised:
            run_bytecode(b"FUS1" + bytes([8]) + (999).to_bytes(4, "little", signed=True), output=io.StringIO())
        self.assertIn("jump target", str(raised.exception))


if __name__ == "__main__":
    unittest.main()
