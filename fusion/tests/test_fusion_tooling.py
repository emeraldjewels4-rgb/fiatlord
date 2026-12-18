from __future__ import annotations

import io
import json
import subprocess
import sys
import zipfile
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from fusion.bytecode import ADD, HALT, compile_source
from fusion.cli import main

ROOT = Path(__file__).resolve().parents[2]


def frame(message: dict) -> bytes:
    body = json.dumps(message).encode("utf-8")
    return f"Content-Length: {len(body)}\r\n\r\n".encode("ascii") + body


def read_frames(data: bytes) -> list[dict]:
    messages: list[dict] = []
    position = 0
    while position < len(data):
        header_end = data.find(b"\r\n\r\n", position)
        if header_end < 0:
            break
        header = data[position:header_end].decode("ascii", "replace")
        length = 0
        for line in header.splitlines():
            if line.lower().startswith("content-length:"):
                length = int(line.split(":", 1)[1].strip())
        start = header_end + 4
        messages.append(json.loads(data[start:start + length].decode("utf-8")))
        position = start + length
    return messages


class DisassemblerTest(unittest.TestCase):
    def test_listing_has_labels_operands_and_lines(self) -> None:
        data = compile_source("let x = 0\nwhile x < 2 { x += 1 }\nprint(x)\n")
        with TemporaryDirectory() as directory, redirect_stdout(io.StringIO()) as stdout:
            path = Path(directory) / "program.fbc"
            path.write_bytes(data)
            self.assertEqual(main(["--disassemble", str(path)]), 0)
        listing = stdout.getvalue()
        self.assertIn("FUS2", listing)
        self.assertIn("STORE_U16 0", listing)
        self.assertRegex(listing, r"L\d{4}:")
        self.assertIn("JMP L", listing)
        self.assertIn("; line 2", listing)

    def test_disassemble_rejects_garbage(self) -> None:
        with TemporaryDirectory() as directory, redirect_stderr(io.StringIO()) as stderr:
            path = Path(directory) / "bad.fbc"
            path.write_bytes(b"nope")
            self.assertEqual(main(["--disassemble", str(path)]), 1)
        self.assertIn("header", stderr.getvalue())


class VerifyAndHashTest(unittest.TestCase):
    def test_hash_is_stable_and_byte_sensitive(self) -> None:
        with TemporaryDirectory() as directory, redirect_stdout(io.StringIO()) as stdout:
            first = Path(directory) / "a.fbc"
            second = Path(directory) / "b.fbc"
            first.write_bytes(compile_source("print(1)"))
            second.write_bytes(compile_source("print(2)"))
            self.assertEqual(main(["--hash", str(first)]), 0)
            hash_one = stdout.getvalue().strip()
            stdout.seek(0)
            stdout.truncate(0)
            self.assertEqual(main(["--hash", str(first)]), 0)
            self.assertEqual(stdout.getvalue().strip(), hash_one)
            stdout.seek(0)
            stdout.truncate(0)
            self.assertEqual(main(["--hash", str(second)]), 0)
            self.assertNotEqual(stdout.getvalue().strip(), hash_one)

    def test_verify_reports_a_broken_jump(self) -> None:
        data = bytearray(compile_source("print(1)"))
        # The code section starts after the header and line table.
        code_start = 9 + int.from_bytes(data[5:9], "little") * 8
        data[code_start:code_start + 5] = bytes([8]) + (999).to_bytes(4, "little", signed=True)
        with TemporaryDirectory() as directory, redirect_stderr(io.StringIO()) as stderr:
            path = Path(directory) / "broken.fbc"
            path.write_bytes(bytes(data))
            self.assertEqual(main(["--verify", str(path)]), 1)
        self.assertIn("outside the code section", stderr.getvalue())

    def test_verify_reports_stack_underflow(self) -> None:
        data = bytearray(b"FUS2")
        data.append(1)
        data.extend((0).to_bytes(4, "little"))
        data.extend(bytes([ADD, HALT]))
        with TemporaryDirectory() as directory, redirect_stderr(io.StringIO()) as stderr:
            path = Path(directory) / "underflow.fbc"
            path.write_bytes(bytes(data))
            self.assertEqual(main(["--verify", str(path)]), 1)
        self.assertIn("stack underflow", stderr.getvalue())


class ImportTest(unittest.TestCase):
    def test_import_inlines_a_relative_module(self) -> None:
        with TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "lib").mkdir()
            (root / "lib" / "greeting.fusion").write_text(
                'def greet(name) { return "hello, " + name }\n', encoding="utf-8"
            )
            program = root / "main.fusion"
            program.write_text(
                'import "lib/greeting.fusion"\nprint(greet("fusion"))\n',
                encoding="utf-8",
            )
            with redirect_stdout(io.StringIO()) as stdout:
                self.assertEqual(main([str(program)]), 0)
            self.assertEqual(stdout.getvalue(), "hello, fusion\n")

            bytecode = root / "main.fbc"
            with redirect_stdout(io.StringIO()):
                self.assertEqual(main([str(program), "--emit-bytecode", str(bytecode)]), 0)
                self.assertEqual(main(["--run-bytecode", str(bytecode)]), 0)

    def test_a_module_is_included_only_once(self) -> None:
        with TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "values.fusion").write_text(
                "def value() { return 7 }\n", encoding="utf-8"
            )
            program = root / "main.fusion"
            program.write_text(
                'import "values.fusion"\nimport "values.fusion"\nprint(value())\n',
                encoding="utf-8",
            )
            bytecode = root / "main.fbc"
            with redirect_stdout(io.StringIO()):
                self.assertEqual(main([str(program), "--emit-bytecode", str(bytecode)]), 0)
                self.assertEqual(main(["--run-bytecode", str(bytecode)]), 0)

    def test_circular_import_is_reported(self) -> None:
        with TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "a.fusion").write_text('import "b.fusion"\nprint(1)\n', encoding="utf-8")
            (root / "b.fusion").write_text('import "a.fusion"\nprint(2)\n', encoding="utf-8")
            with redirect_stderr(io.StringIO()) as stderr:
                self.assertEqual(main([str(root / "a.fusion")]), 1)
            self.assertIn("circular import", stderr.getvalue())


class DiffTest(unittest.TestCase):
    def test_diff_reports_no_differences_for_identical_files(self) -> None:
        with TemporaryDirectory() as directory, redirect_stdout(io.StringIO()) as stdout:
            left = Path(directory) / "a.fbc"
            right = Path(directory) / "b.fbc"
            left.write_bytes(compile_source("print(1)"))
            right.write_bytes(compile_source("print(1)"))
            self.assertEqual(main(["diff", str(left), str(right)]), 0)
        self.assertIn("no differences", stdout.getvalue())

    def test_diff_shows_changed_instructions(self) -> None:
        with TemporaryDirectory() as directory, redirect_stdout(io.StringIO()) as stdout:
            left = Path(directory) / "a.fbc"
            right = Path(directory) / "b.fbc"
            left.write_bytes(compile_source("print(1)"))
            right.write_bytes(compile_source("print(2)"))
            self.assertEqual(main(["diff", str(left), str(right)]), 1)
        self.assertIn("-0000  PUSH_I32 1", stdout.getvalue())
        self.assertIn("+0000  PUSH_I32 2", stdout.getvalue())


class PackTest(unittest.TestCase):
    def test_pack_and_unpack_round_trip(self) -> None:
        with TemporaryDirectory() as directory:
            source = Path(directory) / "src"
            source.mkdir()
            (source / "main.fusion").write_text("print(1)\n", encoding="utf-8")
            (source / "data.txt").write_text("hello\n", encoding="utf-8")
            archive = Path(directory) / "bundle.fusp"
            destination = Path(directory) / "out"
            with redirect_stdout(io.StringIO()):
                self.assertEqual(main(["pack", str(source), "-o", str(archive)]), 0)
                self.assertEqual(main(["unpack", str(archive), "-o", str(destination)]), 0)
            self.assertEqual((destination / "main.fusion").read_text(encoding="utf-8"), "print(1)\n")
            self.assertEqual((destination / "data.txt").read_text(encoding="utf-8"), "hello\n")
            manifest = json.loads((destination / "manifest.json").read_text(encoding="utf-8"))
            self.assertEqual(manifest["format"], "fusp1")
            self.assertIn("main.fusion", manifest["files"])

    def test_unpack_refuses_traversal(self) -> None:
        with TemporaryDirectory() as directory:
            archive = Path(directory) / "evil.fusp"
            with zipfile.ZipFile(archive, "w") as handle:
                handle.writestr("../escape.txt", "no")
            with redirect_stdout(io.StringIO()), redirect_stderr(io.StringIO()) as stderr:
                self.assertEqual(main(["unpack", str(archive), "-o", str(Path(directory) / "out")]), 1)
            self.assertIn("unsafe archive path", stderr.getvalue())


class LanguageToolingTest(unittest.TestCase):
    def run_module(self, arguments: list[str], stdin: bytes = b"") -> subprocess.CompletedProcess:
        return subprocess.run(
            [sys.executable, "-m", "fusion", *arguments],
            cwd=ROOT,
            input=stdin,
            capture_output=True,
            check=False,
        )

    def test_repl_keeps_state_between_lines(self) -> None:
        completed = self.run_module(
            ["--repl"],
            b"let x = 6\nprint(x * 7)\nexit\n",
        )
        self.assertEqual(completed.returncode, 0, completed.stderr.decode("utf-8", "replace"))
        self.assertIn("42", completed.stdout.decode("utf-8", "replace"))

    def test_lsp_reports_syntax_errors(self) -> None:
        messages = (
            frame({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}})
            + frame(
                {
                    "jsonrpc": "2.0",
                    "method": "textDocument/didOpen",
                    "params": {
                        "textDocument": {
                            "uri": "file:///demo.fusion",
                            "languageId": "fusion",
                            "version": 1,
                            "text": "let = 1\n",
                        }
                    },
                }
            )
            + frame({"jsonrpc": "2.0", "id": 2, "method": "shutdown"})
            + frame({"jsonrpc": "2.0", "method": "exit"})
        )
        completed = self.run_module(["lsp"], messages)
        self.assertEqual(completed.returncode, 0, completed.stderr.decode("utf-8", "replace"))
        parsed = read_frames(completed.stdout)
        self.assertTrue(any(message.get("id") == 1 for message in parsed))
        diagnostics = [
            message
            for message in parsed
            if message.get("method") == "textDocument/publishDiagnostics"
        ]
        self.assertEqual(len(diagnostics), 1)
        entries = diagnostics[0]["params"]["diagnostics"]
        self.assertEqual(len(entries), 1)
        self.assertIn("expected", entries[0]["message"])

    def test_trace_writes_instructions_to_stderr(self) -> None:
        with TemporaryDirectory() as directory, redirect_stderr(io.StringIO()) as stderr:
            path = Path(directory) / "program.fbc"
            path.write_bytes(compile_source("print(1)"))
            self.assertEqual(main(["--run-bytecode", str(path), "--trace"]), 0)
        self.assertIn("[0000] PUSH_I32 1", stderr.getvalue())


if __name__ == "__main__":
    unittest.main()
