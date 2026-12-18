from __future__ import annotations

import io
import struct
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from fusion.bytecode import (
    HEADER,
    JMP,
    JZ,
    VERSION,
    _Compiler,
    compile_source,
    decode_instructions,
    disassemble,
    verify_bytecode,
)
from fusion.cli import main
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


class FusionBytecodeTest(unittest.TestCase):
    def run_code(self, source: str) -> str:
        output = io.StringIO()
        run_bytecode(compile_source(source), output=output)
        return output.getvalue()

    def test_unicode_superscript_and_subscript_digits_compile(self) -> None:
        source = "print(⁰); print(₀); print(⁰₀¹); print(² + ₃); print(0x²)"
        self.assertEqual(self.run_code(source), "0\n0\n1\n5\n2\n")

    def test_unicode_digits_in_hex_prefix_compile(self) -> None:
        source = "print(⁰x¹); print(₀x²); print(0X⁵); print(⁰x⁹f); print(₀X²A)"
        self.assertEqual(self.run_code(source), "1\n2\n5\n159\n42\n")

    def test_unicode_digit_i32_boundaries_compile(self) -> None:
        source = "print(²¹⁴⁷⁴⁸³⁶⁴⁷); print(-²¹⁴⁷⁴⁸³⁶⁴⁸)"
        self.assertEqual(self.run_code(source), "2147483647\n-2147483648\n")

    def test_names_may_contain_unicode_digits_after_the_first_character(self) -> None:
        self.assertEqual(self.run_code("let x² = ⁵; print(x²)"), "5\n")

    def test_cli_emits_arithmetic_example_without_running_it(self) -> None:
        source = Path(__file__).resolve().parents[1] / "examples" / "arithmetic.fusion"
        with TemporaryDirectory() as directory, redirect_stdout(io.StringIO()) as stdout:
            output = Path(directory) / "arithmetic.fbc"
            self.assertEqual(main([str(source), "--emit-bytecode", str(output)]), 0)
            self.assertEqual(stdout.getvalue(), "")
            data = output.read_bytes()
            self.assertEqual(data[:4], HEADER)
            self.assertEqual(data[4], VERSION)
            self.assertEqual(verify_bytecode(data), [])
            self.assertEqual(self.run_code("let x = 6; print(x * 7)"), "42\n")
            listing = disassemble(data)
            self.assertIn("PUSH_I32 7", listing)
            self.assertIn("MUL", listing)
            self.assertIn("STORE_U16 0", listing)

    def test_emit_encodes_signed_literals_and_binding_order(self) -> None:
        source = "const a = -2147483648; var b = +a + 2; print(-b - 1)"
        data = compile_source(source)
        self.assertEqual(verify_bytecode(data), [])
        self.assertEqual(self.run_code(source), "2147483645\n")
        self.assertIn("PUSH_I32 -2147483648", disassemble(data))

    def test_emit_encodes_a_slot_above_255_in_little_endian_order(self) -> None:
        source = "\n".join(f"let v{i} = 1" for i in range(257)) + "\nprint(v256)"
        data = compile_source(source)
        self.assertEqual(verify_bytecode(data), [])
        self.assertEqual(self.run_code(source), "1\n")
        self.assertIn("LOAD_U16 256", disassemble(data))
        self.assertIn(bytes([6, 0, 1]), data)

    def test_emit_leaves_overflow_checks_for_the_vm(self) -> None:
        source = "print(2147483647 + 1)"
        data = compile_source(source)
        self.assertEqual(verify_bytecode(data), [])
        with self.assertRaises(FusionVMError) as raised:
            run_bytecode(data, output=io.StringIO())
        self.assertIn("overflow", str(raised.exception))

    def test_constant_folding_keeps_small_sums_out_of_the_vm(self) -> None:
        data = compile_source("print(2 + 3 * 4)")
        self.assertEqual(self.run_code("print(2 + 3 * 4)"), "14\n")
        listing = disassemble(data)
        self.assertIn("PUSH_I32 14", listing)
        self.assertNotIn("ADD", listing)
        self.assertNotIn("MUL", listing)

    def test_verifier_rejects_an_unknown_opcode(self) -> None:
        problems = verify_bytecode(raw_fus2(bytes([200, 0])))
        self.assertTrue(any("unknown opcode" in problem for problem in problems))

    def test_line_table_records_source_lines(self) -> None:
        data = compile_source("let x = 1\n\nprint(x)\n")
        decoded = decode_instructions(data)
        self.assertEqual(decoded.format, "FUS2")
        self.assertTrue(decoded.lines)
        self.assertIn(3, [line for _offset, line in decoded.lines])

    def test_invalid_input_does_not_create_output(self) -> None:
        invalid = (
            ("let = 2", "syntax error"),
            ("if true { print(1) }", "bytecode error"),
            ("let x = 1; const x = 2", "duplicate binding"),
            ("let x = x", "undefined binding"),
            ("print(x); let x = 1", "undefined binding"),
            ("var x; print(x)", "initializer"),
            ("print(1, 2)", "exactly one argument"),
            ("print(1 / 2)", "unsupported binary operator"),
            ("print(1.0)", "integer and string"),
            ("print(2.5)", "integer and string"),
            ("let ²x = 1", "syntax error"),
            ("print(⁰x)", "expected hexadecimal digits after 0x"),
            ("print(١)", "unexpected character"),
            ("print(int(\"١\"))", "undefined function"),
            ("print(true)", "integer and string"),
            ("print(2147483648)", "int32"),
            ("print(²¹⁴⁷⁴⁸³⁶⁴⁸)", "int32"),
            ("print(⁰x⁸⁰⁰⁰⁰⁰⁰⁰⁰)", "int32"),
            ("print(-2147483649)", "int32"),
            ("let x١ = 1", "unexpected character"),
            ("let print = 1; print(2)", "shadowed"),
            ("return 1", "outside a function"),
            ("print([1])", "unsupported expression"),
        )
        with TemporaryDirectory() as directory:
            output = Path(directory) / "invalid.fbc"
            for source, error in invalid:
                with self.subTest(source=source), redirect_stderr(io.StringIO()) as stderr:
                    output.unlink(missing_ok=True)
                    self.assertEqual(main(["--emit-bytecode", str(output), "-e", source]), 1)
                    self.assertIn(error, stderr.getvalue())
                    self.assertFalse(output.exists())

    def test_compile_failure_preserves_existing_output(self) -> None:
        with TemporaryDirectory() as directory, redirect_stderr(io.StringIO()):
            output = Path(directory) / "existing.fbc"
            output.write_bytes(b"keep me")
            self.assertEqual(main(["--emit-bytecode", str(output), "-e", "print([])"]), 1)
            self.assertEqual(output.read_bytes(), b"keep me")

    def test_treewalker_remains_default_for_non_bytecode_source(self) -> None:
        with redirect_stdout(io.StringIO()) as stdout:
            self.assertEqual(main(["-e", 'print("hello", [1, 2])']), 0)
        self.assertEqual(stdout.getvalue(), "hello [1, 2]\n")

    def test_cli_reports_verify_and_hash(self) -> None:
        with TemporaryDirectory() as directory, redirect_stdout(io.StringIO()) as stdout:
            path = Path(directory) / "program.fbc"
            path.write_bytes(compile_source("print(1 + 1)"))
            self.assertEqual(main(["--verify", str(path)]), 0)
            self.assertIn("ok", stdout.getvalue())
            stdout.seek(0)
            stdout.truncate(0)
            self.assertEqual(main(["--hash", str(path)]), 0)
            self.assertEqual(len(stdout.getvalue().strip()), 64)

            bad = Path(directory) / "bad.fbc"
            bad.write_bytes(b"NOPE")
            with redirect_stderr(io.StringIO()):
                self.assertEqual(main(["--verify", str(bad)]), 1)

    def test_dead_code_elimination_changes_emitted_bytecode(self) -> None:
        source = (
            "def f(x) {\n"
            "  if x < 2 { return 1 } else { return 2 }\n"
            "  print(999)\n"
            "}\n"
            "print(f(1))\n"
        )
        optimized = compile_source(source)
        compiler = _Compiler()
        compiler._optimize = lambda self=None: None
        unoptimized = compiler.compile(
            __import__("fusion.parser", fromlist=["Parser"]).Parser(
                __import__("fusion.lexer", fromlist=["Lexer"]).Lexer(source).tokenize()
            ).parse()
        )
        self.assertNotEqual(optimized, unoptimized)
        self.assertLess(len(optimized), len(unoptimized))
        output = io.StringIO()
        run_bytecode(optimized, output=output)
        self.assertEqual(output.getvalue(), "1\n")

    def test_jump_threading_rewrites_a_jump_target(self) -> None:
        compiler = _Compiler()
        chunk = compiler.chunks[0]
        # JZ at 0 whose target label points at a JMP at 5.
        chunk.code.extend(bytes([JZ, 0, 0, 0, 0]))
        chunk.code.extend(bytes([JMP, 0, 0, 0, 0]))
        chunk.code.extend(bytes([1, 7, 0, 0, 0]))  # PUSH_I32 7
        chunk.patches.append((1, "through", False))
        chunk.patches.append((6, "destination", False))
        compiler.labels["through"] = (0, 5)
        compiler.labels["destination"] = (0, 10)
        compiler._optimize()
        self.assertTrue(
            any(patch[1] == "destination" for patch in chunk.patches),
            chunk.patches,
        )
        self.assertNotIn((1, "through", False), chunk.patches)


if __name__ == "__main__":
    unittest.main()
