from __future__ import annotations

import os
import shutil
import stat
import subprocess
import sys
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

ROOT = Path(__file__).resolve().parents[2]
BYTEOS = ROOT / "fusion" / "examples" / "byteos.fusion"
BYTEOS_HOST = ROOT / "os" / "byteos.py"
INSTALL_SH = ROOT / "os" / "install.sh"
INSTALL_PS1 = ROOT / "os" / "install.ps1"


def clean_environment() -> dict[str, str]:
    environment = os.environ.copy()
    environment.pop("PYTHONPATH", None)
    environment.pop("BYTEOS_SOURCE", None)
    return environment


def powershell_executable() -> str:
    found = shutil.which("powershell.exe") or shutil.which("powershell")
    if found:
        return found
    system_root = os.environ.get("SystemRoot", r"C:\Windows")
    candidate = (
        Path(system_root)
        / "System32"
        / "WindowsPowerShell"
        / "v1.0"
        / "powershell.exe"
    )
    if candidate.is_file():
        return str(candidate)
    return "powershell.exe"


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


def run_host(arguments: list[str], stdin: str = "", cwd: Path = ROOT) -> subprocess.CompletedProcess[str]:
    env = os.environ.copy()
    env.pop("PYTHONPATH", None)
    return subprocess.run(
        [sys.executable, str(BYTEOS_HOST), *arguments],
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
    def test_restore_marker_across_pipe_reads(self) -> None:
        from fusion.byteos import OutputFilter

        for newline in (b"\n", b"\r\n"):
            stream = b"startup\nState restored." + newline + b"ready"
            for split in range(len(stream) + 1):
                with self.subTest(newline=newline, split=split):
                    output = OutputFilter(restoring=True)
                    forwarded = output.feed(stream[:split]) + output.feed(stream[split:])
                    self.assertEqual(forwarded + output.finish(), b"ready")
                    self.assertTrue(output.restored_seen)

    def test_source_and_bytecode_match(self) -> None:
        stdin = "\necho bytecode > /tmp/check.txt\n\ncat /tmp/check.txt\nexit\n"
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

    def test_empty_lines_do_not_exit_the_shell(self) -> None:
        completed = run_fusion([str(BYTEOS)], "\n   \necho still-here\n\npwd\nexit\n")
        self.assertEqual(completed.returncode, 0, completed.stderr)
        self.assertIn("still-here", completed.stdout)
        self.assertEqual(completed.stdout.count("root@byteos:/home/root$ "), 6)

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

    def test_host_state_file_persists_between_sessions(self) -> None:
        with TemporaryDirectory() as directory:
            state_path = Path(directory) / "nested" / "byteos.state"
            first = run_host(
                ["--state", str(state_path)],
                "\necho alpha > /tmp/memo.txt\ncd /tmp\nmkdir box\nexit\n",
            )
            self.assertEqual(first.returncode, 0, first.stderr)
            self.assertIn("Demo complete.", first.stdout)
            self.assertNotIn("\x1d", first.stdout)
            self.assertTrue(state_path.is_file())
            saved = state_path.read_text(encoding="utf-8")
            self.assertTrue(saved.startswith("SAVE:"))
            self.assertEqual(saved.count("\n"), 1)
            self.assertFalse(any(ord(char) < 32 and char not in "\r\n" for char in saved))

            second = run_host(
                ["--state", str(state_path)],
                "pwd\ncat /tmp/memo.txt\nexit\n",
            )
            self.assertEqual(second.returncode, 0, second.stderr)
            self.assertNotIn("Demo complete.", second.stdout)
            self.assertIn("root@byteos:/tmp$ ", second.stdout)
            self.assertIn("alpha", second.stdout)

            eof = run_host(["--state", str(state_path)], "echo beta >> /tmp/memo.txt\n")
            self.assertEqual(eof.returncode, 0, eof.stderr)
            third = run_host(["--state", str(state_path)], "cat /tmp/memo.txt\nexit\n")
            self.assertEqual(third.returncode, 0, third.stderr)
            self.assertIn("alpha\nbeta", third.stdout)

    def test_host_runner_rejects_invalid_state_without_overwriting(self) -> None:
        with TemporaryDirectory() as directory:
            state_path = Path(directory) / "bad.state"
            original = "SAVE:broken\n"
            state_path.write_text(original, encoding="utf-8")
            completed = run_host(["--state", str(state_path)], "exit\n")
            self.assertNotEqual(completed.returncode, 0)
            self.assertIn("cannot load state", completed.stderr)
            self.assertEqual(state_path.read_text(encoding="utf-8"), original)

    def test_host_runner_reports_version(self) -> None:
        completed = run_host(["--version"])
        self.assertEqual(completed.returncode, 0, completed.stderr)
        self.assertEqual(completed.stdout.strip(), "ByteOS 1.1.0")


class ByteOSInstallTest(unittest.TestCase):
    def installer_command(
        self,
        prefix: Path,
        bin_dir: Path,
        extra_args: list[str] | None = None,
    ) -> list[str]:
        extra = extra_args or []
        if os.name == "nt":
            return [
                powershell_executable(),
                "-NoProfile",
                "-ExecutionPolicy",
                "Bypass",
                "-File",
                str(INSTALL_PS1),
                "-Prefix",
                str(prefix),
                "-BinDir",
                str(bin_dir),
                "-NoPathUpdate",
                *extra,
            ]
        return [
            "sh",
            str(INSTALL_SH),
            "--prefix",
            str(prefix),
            "--bin-dir",
            str(bin_dir),
            "--no-path",
            *extra,
        ]

    def run_native_installer(
        self,
        prefix: Path,
        bin_dir: Path,
        *,
        extra_args: list[str] | None = None,
        env: dict[str, str] | None = None,
        cwd: Path = ROOT,
    ) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            self.installer_command(prefix, bin_dir, extra_args),
            cwd=cwd,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            env=env,
            check=False,
        )

    def launcher_command(self, bin_dir: Path) -> list[str]:
        if os.name == "nt":
            return [
                powershell_executable(),
                "-NoProfile",
                "-ExecutionPolicy",
                "Bypass",
                "-File",
                str(bin_dir / "byteos.ps1"),
            ]
        return [str(bin_dir / "byteos")]

    def run_launcher(
        self,
        bin_dir: Path,
        arguments: list[str],
        stdin: str,
        cwd: Path,
    ) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            [*self.launcher_command(bin_dir), *arguments],
            cwd=cwd,
            input=stdin,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            env=clean_environment(),
            check=False,
        )

    def run_install(self, directory: Path) -> tuple[Path, Path]:
        prefix = directory / "share"
        bin_dir = directory / "bin"
        completed = self.run_native_installer(prefix, bin_dir)
        self.assertEqual(completed.returncode, 0, completed.stderr)
        return prefix, bin_dir

    def test_installer_writes_image_bytecode_and_launchers(self) -> None:
        with TemporaryDirectory() as temporary:
            directory = Path(temporary)
            prefix, bin_dir = self.run_install(directory)
            self.assertTrue((prefix / "byteos.fusion").is_file())
            self.assertTrue((prefix / "byteos_host.py").is_file())
            self.assertTrue((prefix / "fusion" / "cli.py").is_file())
            bytecode = prefix / "byteos.fbc"
            self.assertTrue(bytecode.is_file())
            self.assertEqual(bytecode.read_bytes()[:4], b"FUS2")
            for name in ("byteos", "byteos.ps1", "byteos.cmd"):
                self.assertTrue((bin_dir / name).is_file(), name)
            if os.name != "nt":
                mode = (bin_dir / "byteos").stat().st_mode
                self.assertTrue(mode & stat.S_IXUSR)

            environment = clean_environment()
            command = self.launcher_command(bin_dir)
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

            state = directory / "state file.txt"
            state_command = [*command, "--state", str(state)]
            first = subprocess.run(
                state_command,
                cwd=directory,
                input="echo persisted > /tmp/persisted.txt\nexit\n",
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                env=environment,
                check=False,
            )
            self.assertEqual(first.returncode, 0, first.stderr)
            self.assertTrue(state.is_file())
            self.assertTrue(state.read_text(encoding="utf-8").startswith("SAVE:"))
            second = subprocess.run(
                state_command,
                cwd=directory,
                input="cat /tmp/persisted.txt\nexit\n",
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                env=environment,
                check=False,
            )
            self.assertEqual(second.returncode, 0, second.stderr)
            self.assertIn("persisted", second.stdout)
            self.assertNotIn("Demo complete.", second.stdout)

    def test_installer_handles_paths_with_spaces(self) -> None:
        with TemporaryDirectory() as temporary:
            directory = Path(temporary) / "Byte OS work"
            directory.mkdir()
            prefix = directory / "share folder"
            bin_dir = directory / "bin folder"
            completed = self.run_native_installer(prefix, bin_dir)
            self.assertEqual(completed.returncode, 0, completed.stderr)
            self.assertTrue((prefix / "byteos.fbc").is_file())
            self.assertTrue((bin_dir / "byteos").is_file())

            state = directory / "state file.txt"
            first = self.run_launcher(
                bin_dir,
                ["--state", str(state)],
                "echo spaced > /tmp/spaced.txt\nexit\n",
                directory,
            )
            self.assertEqual(first.returncode, 0, first.stderr)
            self.assertIn("Demo complete.", first.stdout)
            self.assertTrue(state.is_file())

            second = self.run_launcher(
                bin_dir,
                ["--state", str(state)],
                "cat /tmp/spaced.txt\nexit\n",
                directory,
            )
            self.assertEqual(second.returncode, 0, second.stderr)
            self.assertIn("spaced", second.stdout)
            self.assertNotIn("Demo complete.", second.stdout)

    def test_installer_rerun_replaces_installed_files(self) -> None:
        with TemporaryDirectory() as temporary:
            directory = Path(temporary) / "Byte OS rerun"
            prefix = directory / "share folder"
            bin_dir = directory / "bin folder"
            first = self.run_native_installer(prefix, bin_dir)
            self.assertEqual(first.returncode, 0, first.stderr)
            stale = prefix / "fusion" / "stale.py"
            stale.write_text("stale", encoding="utf-8")
            image = prefix / "byteos.fusion"
            image.write_text("broken", encoding="utf-8")

            second = self.run_native_installer(prefix, bin_dir)
            self.assertEqual(second.returncode, 0, second.stderr)
            self.assertFalse(stale.exists())
            self.assertEqual(image.read_bytes(), BYTEOS.read_bytes())

            completed = self.run_launcher(bin_dir, [], "echo rerun\nexit\n", directory)
            self.assertEqual(completed.returncode, 0, completed.stderr)
            self.assertIn("rerun", completed.stdout)

    def test_installer_rejects_missing_python_argument(self) -> None:
        with TemporaryDirectory() as temporary:
            directory = Path(temporary) / "Byte OS missing python"
            prefix = directory / "share folder"
            bin_dir = directory / "bin folder"
            extra = (
                ["-Python", "byteos-missing-python"]
                if os.name == "nt"
                else ["--python", "byteos-missing-python"]
            )
            completed = self.run_native_installer(prefix, bin_dir, extra_args=extra)
            self.assertNotEqual(completed.returncode, 0)
            self.assertIn("Python not found", completed.stderr + completed.stdout)
            self.assertFalse(prefix.exists())

    @unittest.skipIf(os.name == "nt", "install.sh runs on POSIX shells")
    def test_install_sh_reports_missing_python(self) -> None:
        with TemporaryDirectory() as temporary:
            directory = Path(temporary) / "Byte OS missing shell python"
            fake_bin = directory / "fake bin"
            fake_bin.mkdir(parents=True)
            shell = shutil.which("sh") or "/bin/sh"
            env = clean_environment()
            env["PATH"] = str(fake_bin)
            prefix = directory / "share folder"
            bin_dir = directory / "bin folder"
            completed = subprocess.run(
                [
                    shell,
                    str(INSTALL_SH),
                    "--prefix",
                    str(prefix),
                    "--bin-dir",
                    str(bin_dir),
                    "--no-path",
                ],
                cwd=ROOT,
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                env=env,
                check=False,
            )
            self.assertNotEqual(completed.returncode, 0)
            self.assertIn("needs Python 3.10 or newer", completed.stderr)
            self.assertFalse(prefix.exists())

    @unittest.skipUnless(os.name == "nt", "Windows installers run on Windows")
    def test_cmd_installer_supports_spaces_and_reruns(self) -> None:
        with TemporaryDirectory() as temporary:
            directory = Path(temporary) / "Byte OS cmd work"
            prefix = directory / "share folder"
            bin_dir = directory / "bin folder"
            comspec = os.environ.get("COMSPEC", r"C:\Windows\System32\cmd.exe")
            command = [
                comspec,
                "/d",
                "/c",
                "install.cmd",
                "--prefix",
                str(prefix),
                "--bin-dir",
                str(bin_dir),
                "--no-path",
            ]
            first = subprocess.run(
                command,
                cwd=ROOT / "os",
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                check=False,
            )
            self.assertEqual(first.returncode, 0, first.stderr + first.stdout)
            second = subprocess.run(
                command,
                cwd=ROOT / "os",
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                check=False,
            )
            self.assertEqual(second.returncode, 0, second.stderr + second.stdout)

            state = directory / "state file.txt"
            launcher = [comspec, "/d", "/c", "byteos.cmd", "--state", str(state)]
            first_run = subprocess.run(
                launcher,
                cwd=bin_dir,
                input="echo cmdspaced > /tmp/cmdspaced.txt\nexit\n",
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                check=False,
            )
            self.assertEqual(first_run.returncode, 0, first_run.stderr + first_run.stdout)
            self.assertTrue(state.is_file())
            restored = subprocess.run(
                launcher,
                cwd=bin_dir,
                input="cat /tmp/cmdspaced.txt\nexit\n",
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                check=False,
            )
            self.assertEqual(restored.returncode, 0, restored.stderr + restored.stdout)
            self.assertIn("cmdspaced", restored.stdout)

    @unittest.skipUnless(os.name == "nt", "Windows installers run on Windows")
    def test_windows_installers_report_missing_python(self) -> None:
        with TemporaryDirectory() as temporary:
            directory = Path(temporary) / "Byte OS missing windows python"
            directory.mkdir()
            empty_bin = directory / "empty bin"
            empty_bin.mkdir()
            prefix = directory / "share folder"
            bin_dir = directory / "bin folder"

            env = clean_environment()
            env["PATH"] = str(empty_bin)
            powershell = subprocess.run(
                [
                    powershell_executable(),
                    "-NoProfile",
                    "-ExecutionPolicy",
                    "Bypass",
                    "-File",
                    str(INSTALL_PS1),
                    "-Prefix",
                    str(prefix),
                    "-BinDir",
                    str(bin_dir),
                    "-NoPathUpdate",
                ],
                cwd=directory,
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                env=env,
                check=False,
            )
            self.assertNotEqual(powershell.returncode, 0)
            self.assertIn(
                "Python 3.10 or newer was not found",
                powershell.stdout + powershell.stderr,
            )
            self.assertFalse(prefix.exists())

            fake_bin = directory / "empty path"
            fake_bin.mkdir()
            cmd_env = clean_environment()
            cmd_env["PATH"] = str(fake_bin)
            comspec = os.environ.get("COMSPEC", r"C:\Windows\System32\cmd.exe")
            cmd = subprocess.run(
                [
                    comspec,
                    "/d",
                    "/c",
                    "install.cmd",
                    "--prefix",
                    str(prefix),
                    "--bin-dir",
                    str(bin_dir),
                    "--no-path",
                ],
                cwd=ROOT / "os",
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                env=cmd_env,
                check=False,
            )
            self.assertNotEqual(cmd.returncode, 0)
            self.assertIn(
                "needs Python 3.10 or newer",
                cmd.stdout + cmd.stderr,
            )
            self.assertFalse(prefix.exists())

    def test_installer_refuses_the_repository_root_as_prefix(self) -> None:
        completed = self.run_native_installer(ROOT, ROOT / "bin")
        self.assertNotEqual(completed.returncode, 0)
        self.assertIn("outside the repository", completed.stderr + completed.stdout)
        self.assertTrue((ROOT / "fusion" / "examples" / "byteos.fusion").is_file())


if __name__ == "__main__":
    unittest.main()
