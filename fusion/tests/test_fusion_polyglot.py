from __future__ import annotations

import io
import shutil
import subprocess
import sys
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from fusion.cli import main
from fusion.interpreter import run_source
from fusion.polyglot import LANGUAGES, emit_all

PROGRAMS = {
    "arithmetic": "let x = 6\nprint(x * 7)\n",
    "precedence": "let a = 2\nlet b = 3\nprint(a + b * 4 - 1)\n",
    "unary": "print(-3 + 5)\n",
    "negative-binding": "let y = -2 * (3 + 4)\nprint(y)\n",
}


class FusionPolyglotTest(unittest.TestCase):
    def test_cli_writes_every_target_and_the_binary(self) -> None:
        source = Path(__file__).resolve().parents[1] / "examples" / "polyglot.fusion"
        with TemporaryDirectory() as directory, redirect_stdout(io.StringIO()) as stdout:
            output = Path(directory) / "generated"
            self.assertEqual(main([str(source), "--emit-polyglot", str(output)]), 0)
            self.assertEqual(stdout.getvalue(), "")
            for filename in LANGUAGES.values():
                self.assertTrue((output / filename).is_file(), filename)
            self.assertEqual(
                (output / "program.js").read_text(encoding="utf-8"),
                "let x = 6;\nconsole.log((x * 7));\n",
            )
            self.assertEqual((output / "program.fbc").read_bytes()[:4], b"FUS2")
            self.assertIn("program.py", [path.name for path in output.iterdir()])
            self.assertIn("program.ts", [path.name for path in output.iterdir()])
            self.assertEqual(
                (output / "program.py").read_text(encoding="utf-8"),
                "x = 6\nprint((x * 7))\n",
            )

    def test_invalid_source_does_not_create_the_output_directory(self) -> None:
        with TemporaryDirectory() as directory, redirect_stderr(io.StringIO()) as stderr:
            output = Path(directory) / "generated"
            self.assertEqual(main(["--emit-polyglot", str(output), "-e", "print(1 / 2)"]), 1)
            self.assertIn("polyglot error", stderr.getvalue())
            self.assertFalse(output.exists())

    def reference(self, source: str) -> str:
        output = io.StringIO()
        run_source(source, output=output)
        return output.getvalue()

    def run_js_or_ts(self, extension: str) -> None:
        bun = shutil.which("bun")
        if bun is None:
            self.skipTest("bun is not available")
        for name, source in PROGRAMS.items():
            with self.subTest(case=name), TemporaryDirectory() as directory:
                path = Path(directory) / f"program.{extension}"
                path.write_text(emit_all(source)[extension], encoding="utf-8")
                completed = subprocess.run(
                    [bun, str(path)], capture_output=True, text=True, check=False
                )
                self.assertEqual(completed.returncode, 0, completed.stderr)
                self.assertEqual(completed.stdout, self.reference(source))

    def test_emitted_javascript_runs_with_bun(self) -> None:
        self.run_js_or_ts("js")

    def test_emitted_typescript_runs_with_bun(self) -> None:
        self.run_js_or_ts("ts")

    def test_emitted_python_runs_with_python(self) -> None:
        for name, source in PROGRAMS.items():
            with self.subTest(case=name), TemporaryDirectory() as directory:
                path = Path(directory) / "program.py"
                path.write_text(emit_all(source)["python"], encoding="utf-8")
                completed = subprocess.run(
                    [sys.executable, str(path)], capture_output=True, text=True, check=False
                )
                self.assertEqual(completed.returncode, 0, completed.stderr)
                self.assertEqual(completed.stdout, self.reference(source))

    def test_emit_bytecode_and_polyglot_are_mutually_exclusive(self) -> None:
        with TemporaryDirectory() as directory, redirect_stderr(io.StringIO()):
            output = Path(directory)
            with self.assertRaises(SystemExit) as raised:
                main([
                    "--emit-bytecode",
                    str(output / "program.fbc"),
                    "--emit-polyglot",
                    str(output / "generated"),
                    "-e",
                    "print(1)",
                ])
            self.assertEqual(raised.exception.code, 2)
