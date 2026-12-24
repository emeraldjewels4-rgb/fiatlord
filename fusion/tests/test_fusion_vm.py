from __future__ import annotations

import io
import shutil
import subprocess
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest import mock

from fusion.bytecode import (
    ADD,
    HALT,
    PUSH_I32,
    compile_source,
)
from fusion.cli import main
from fusion.runner_utils import require_runner
from fusion.vm import FusionVMError, run_bytecode, run_file


class FusionVMTest(unittest.TestCase):
    def run_code(self, source: str) -> str:
        output = io.StringIO()
        run_bytecode(compile_source(source), output=output)
        return output.getvalue()

    def test_runs_arithmetic_and_slots(self) -> None:
        self.assertEqual(self.run_code("let x = 6; print(x * 7)"), "42\n")

    def test_input_distinguishes_eof_from_empty_line(self) -> None:
        source = """
        def classify(value) {
          if value == null { return "eof" }
          if value == "" { return "empty" }
          return value
        }
        print(classify(input()))
        print(classify(input()))
        print(classify(input()))
        """
        output = io.StringIO()
        with mock.patch("sys.stdin", io.StringIO("\nhello\n")):
            run_bytecode(compile_source(source), output=output)
        self.assertEqual(output.getvalue(), "empty\nhello\neof\n")

    def test_runs_a_slot_above_255(self) -> None:
        source = "\n".join(f"let v{i} = {i}" for i in range(257)) + "\nprint(v256)"
        self.assertEqual(self.run_code(source), "256\n")

    def test_checked_overflow(self) -> None:
        with self.assertRaises(FusionVMError) as raised:
            self.run_code("print(2147483647 + 1)")
        self.assertIn("overflow", str(raised.exception))

    def test_invalid_header(self) -> None:
        with self.assertRaises(FusionVMError) as raised:
            run_bytecode(b"NOPE", output=io.StringIO())
        self.assertIn("header", str(raised.exception))

    def test_stack_underflow(self) -> None:
        with self.assertRaises(FusionVMError) as raised:
            run_bytecode(b"FUS1" + bytes([ADD, HALT]), output=io.StringIO())
        self.assertIn("underflow", str(raised.exception))

    def test_trailing_bytes_and_nonempty_stack(self) -> None:
        for data, message in (
            (b"FUS1" + bytes([HALT, 0]), "trailing"),
            (b"FUS1" + bytes([PUSH_I32]) + (1).to_bytes(4, "little", signed=True) + bytes([HALT]), "nonempty"),
            (b"FUS1" + bytes([PUSH_I32]), "truncated"),
        ):
            with self.subTest(message=message):
                with self.assertRaises(FusionVMError) as raised:
                    run_bytecode(data, output=io.StringIO())
                self.assertIn(message, str(raised.exception))

    def test_cli_runs_a_bytecode_file(self) -> None:
        with TemporaryDirectory() as directory, redirect_stdout(io.StringIO()) as stdout:
            path = Path(directory) / "program.fbc"
            path.write_bytes(compile_source("print(6 * 7)"))
            self.assertEqual(main(["--run-bytecode", str(path)]), 0)
            self.assertEqual(stdout.getvalue(), "42\n")

    def test_cli_reports_a_missing_bytecode_file(self) -> None:
        with TemporaryDirectory() as directory, redirect_stderr(io.StringIO()) as stderr:
            path = Path(directory) / "missing.fbc"
            self.assertEqual(main(["--run-bytecode", str(path)]), 1)
            self.assertIn("vm error", stderr.getvalue())

    def test_cli_rejects_source_with_run_bytecode(self) -> None:
        with TemporaryDirectory() as directory, redirect_stderr(io.StringIO()):
            path = Path(directory) / "program.fbc"
            path.write_bytes(compile_source("print(1)"))
            with self.assertRaises(SystemExit) as raised:
                main(["--run-bytecode", str(path), "-e", "print(2)"])
            self.assertEqual(raised.exception.code, 2)

    def test_fixtures_match_across_python_and_bun(self) -> None:
        bun = shutil.which("bun")
        require_runner(bun is not None, "bun is not available")
        fixtures = {
            "control_flow.fbc": "5\n7\n1\n1\n1\n",
            "functions.fbc": "55\n45\nfusion-vm\n19\n5\n1\n",
            # Jumps, logical tests and slot writes: `a < 5 && b > 0` short-circuits
            # through JZ, and the loop updates the same slots on each pass.
            "slots_logic.fbc": "11\n0\n1\n0\n",
        }
        bun_vm = Path(__file__).resolve().parents[1] / "js" / "fus1-vm.ts"
        for name, expected in fixtures.items():
            with self.subTest(fixture=name):
                fixture = Path(__file__).resolve().parent / "fixtures" / name
                self.assertTrue(fixture.is_file(), f"missing fixture: {fixture}")

                python_output = io.StringIO()
                run_file(fixture, output=python_output)
                python_text = python_output.getvalue()

                completed = subprocess.run(
                    [bun, str(bun_vm), str(fixture)],
                    capture_output=True,
                    text=True,
                    check=False,
                )
                self.assertEqual(completed.returncode, 0, completed.stderr)

                self.assertEqual(python_text, completed.stdout)
                self.assertEqual(python_text, expected)


if __name__ == "__main__":
    unittest.main()
