from __future__ import annotations

import io
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from fusion.cli import main
from fusion.polyglot import LANGUAGES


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
