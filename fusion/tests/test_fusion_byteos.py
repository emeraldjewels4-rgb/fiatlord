from __future__ import annotations

import os
import stat
import subprocess
import sys
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

ROOT = Path(__file__).resolve().parents[2]
BYTEOS = ROOT / "fusion" / "examples" / "byteos.fusion"
INSTALLER = ROOT / "os" / "install.py"
INSTALL_SH = ROOT / "os" / "install.sh"


def run_fusion(arguments: list[str], stdin: str = "", cwd: Path = ROOT) -> subprocess.CompletedProcess[str]:
    env = os.environ.copy()
    env.pop("PYTHONPATH", None)
    return subprocess.run(
        [sys.executable, "-m", "fusion", *arguments],
        cwd=cwd,
        input=stdin,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        env=env,
        check=False,
    )


def state_from_output(output: str) -> str:
    marker = "SAVE:"
    start = output.index(marker)
    end = output.index("\n", start)
    return output[start:end]


class ByteOSTest(unittest.TestCase):
    def test_source_and_bytecode_match(self) -> None:
        stdin = "echo bytecode > /tmp/check.txt\ncat /tmp/check.txt\nexit\n"
        source = run_fusion([str(BYTEOS)], stdin)
        self.assertEqual(source.returncode, 0, source.stderr)
        self.assertIn("Demo complete.", source.stdout)
        self.assertIn("bytecode", source.stdout)
        self.assertIn("ByteOS 1.1.0 (bytecode edition)", source.stdout)
        with TemporaryDirectory() as directory:
            output = Path(directory) / "byteos.fbc"
            emitted = run_fusion([str(BYTEOS), "--emit-bytecode", str(output)])
            self.assertEqual(emitted.returncode, 0, emitted.stderr)
            verified = run_fusion(["--verify", str(output)])
            self.assertEqual(verified.returncode, 0, verified.stderr)
            bytecode = run_fusion(["--run-bytecode", str(output)], stdin)
            self.assertEqual(bytecode.returncode, 0, bytecode.stderr)
            self.assertEqual(bytecode.stdout, source.stdout)

    def test_shell_commands_are_case_insensitive_and_paths_normalize(self) -> None:
        stdin = (
            "echo first > /tmp/note.txt\n"
            "echo second >> /tmp/note.txt\n"
            "mkdir /tmp/box\n"
            "copy /tmp/note.txt /tmp/box\n"
            "mv /tmp/box/note.txt /tmp/box/moved.txt\n"
            "cd /tmp/box/../..\n"
            "pwd\n"
            "DIR /tmp/box\n"
            "TYPE /tmp/box/moved.txt\n"
            "grep second /tmp\n"
            "STAT /tmp/box/moved.txt\n"
            "HISTORY\n"
            "KILL 0\n"
            "exit\n"
        )
        completed = run_fusion([str(BYTEOS)], stdin)
        self.assertEqual(completed.returncode, 0, completed.stderr)
        output = completed.stdout
        self.assertIn("moved.txt", output)
        self.assertIn("first\nsecond", output)
        self.assertIn("/tmp/box/moved.txt:2:second", output)
        self.assertIn("Type: file", output)
        self.assertIn("Size: 12 bytes", output)
        self.assertIn("0  echo first > /tmp/note.txt", output)
        self.assertIn("kill: (0) - Operation not permitted", output)
        self.assertIn("root@byteos:/$ ", output)

    def test_save_and_load_round_trip(self) -> None:
        save_input = (
            "echo alpha > /tmp/memo.txt\n"
            "echo beta >> /tmp/memo.txt\n"
            "echo pipe > /tmp/has|bar.txt\n"
            "save\n"
            "exit\n"
        )
        saved = run_fusion([str(BYTEOS)], save_input)
        self.assertEqual(saved.returncode, 0, saved.stderr)
        state = state_from_output(saved.stdout)
        self.assertFalse(any(ord(char) < 32 for char in state), "saved state must be printable")
        restored = run_fusion(
            [str(BYTEOS)],
            state + "\ncat /tmp/memo.txt\ncat /tmp/has|bar.txt\nexit\n",
        )
        self.assertEqual(restored.returncode, 0, restored.stderr)
        self.assertIn("State restored.", restored.stdout)
        self.assertIn("alpha\nbeta", restored.stdout)
        self.assertIn("pipe", restored.stdout)
        invalid = run_fusion([str(BYTEOS)], "load SAVE:bad\nexit\n")
        self.assertEqual(invalid.returncode, 0, invalid.stderr)
        self.assertIn("load: invalid state", invalid.stdout)


class ByteOSInstallTest(unittest.TestCase):
    def run_install(self, directory: Path) -> tuple[Path, Path]:
        prefix = directory / "share"
        bin_dir = directory / "bin"
        if os.name == "nt":
            command = [
                sys.executable,
                str(INSTALLER),
                "--prefix",
                str(prefix),
                "--bin-dir",
                str(bin_dir),
                "--no-path",
            ]
        else:
            command = [
                "sh",
                str(INSTALL_SH),
                "--prefix",
                str(prefix),
                "--bin-dir",
                str(bin_dir),
                "--no-path",
            ]
        completed = subprocess.run(command, capture_output=True, text=True, check=False)
        self.assertEqual(completed.returncode, 0, completed.stderr)
        return prefix, bin_dir

    def test_installer_writes_image_bytecode_and_launchers(self) -> None:
        with TemporaryDirectory() as temporary:
            directory = Path(temporary)
            prefix, bin_dir = self.run_install(directory)
            self.assertTrue((prefix / "byteos.fusion").is_file())
            self.assertTrue((prefix / "fusion" / "cli.py").is_file())
            bytecode = prefix / "byteos.fbc"
            self.assertTrue(bytecode.is_file())
            self.assertEqual(bytecode.read_bytes()[:4], b"FUS2")
            for name in ("byteos", "byteos.ps1", "byteos.cmd"):
                self.assertTrue((bin_dir / name).is_file(), name)
            if os.name != "nt":
                mode = (bin_dir / "byteos").stat().st_mode
                self.assertTrue(mode & stat.S_IXUSR)

            environment = os.environ.copy()
            environment.pop("PYTHONPATH", None)
            environment.pop("BYTEOS_SOURCE", None)
            if os.name == "nt":
                command = [str(bin_dir / "byteos.cmd")]
            else:
                command = [str(bin_dir / "byteos")]
            completed = subprocess.run(
                command,
                cwd=directory,
                input="echo installed > /tmp/installed.txt\ncat /tmp/installed.txt\nexit\n",
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                env=environment,
                check=False,
            )
            self.assertEqual(completed.returncode, 0, completed.stderr)
            self.assertIn("Demo complete.", completed.stdout)
            self.assertIn("installed", completed.stdout)

    def test_installer_refuses_the_repository_root_as_prefix(self) -> None:
        if os.name == "nt":
            command = [sys.executable, str(INSTALLER), "--prefix", str(ROOT), "--no-path"]
        else:
            command = ["sh", str(INSTALL_SH), "--prefix", str(ROOT), "--no-path"]
        completed = subprocess.run(command, capture_output=True, text=True, check=False)
        self.assertNotEqual(completed.returncode, 0)
        self.assertIn("outside the repository", completed.stderr)
        self.assertTrue((ROOT / "fusion" / "examples" / "byteos.fusion").is_file())


if __name__ == "__main__":
    unittest.main()
