#!/usr/bin/env python3
"""Run ByteOS and optionally keep its state in a host file.

Without ``--state`` this starts the Fusion VM directly.  With ``--state FILE``
it loads a saved state line before the session and writes the final state back
to FILE when ByteOS exits.  The guest stays dependency-free; only this host
runner touches the file.
"""

from __future__ import annotations

import argparse
import os
import re
import subprocess
import sys
import threading
from pathlib import Path

# ByteOS OS version, matching VERSION in fusion/examples/byteos.fusion.
# The fusion-lang package version is separate and comes from fusion.__version__.
VERSION = "1.1.0"
AUTOSAVE_LINE = "\x1dBYTEOS_AUTOSAVE\x1d"
STATE_MARKER = b"\x1dBYTEOS_STATE\x1d"
DEFAULT_PROMPT = b"root@byteos:/home/root$ "
RESTORED_LINE = re.compile(rb"State restored\.\r?\n")


def locate_paths() -> tuple[bool, Path, Path]:
    """Return (installed, image path or directory, package root)."""
    here = Path(__file__).resolve().parent
    if (here / "byteos.fusion").is_file() or (here / "byteos.fbc").is_file():
        return True, here, here
    root = here.parent
    if (root / "byteos.fusion").is_file() or (root / "byteos.fbc").is_file():
        return True, root, root
    return False, root / "fusion" / "examples" / "byteos.fusion", root


def fusion_command() -> tuple[list[str], dict[str, str]]:
    installed, image, package_root = locate_paths()
    source_mode = os.environ.get("BYTEOS_SOURCE") == "1"
    if installed:
        source = package_root / "byteos.fusion"
        bytecode = package_root / "byteos.fbc"
        chosen = source if source_mode or not bytecode.is_file() else bytecode
    else:
        chosen = image
    if not chosen.is_file():
        raise FileNotFoundError(f"ByteOS image not found: {chosen}")
    if chosen.suffix == ".fbc":
        arguments = ["--run-bytecode", str(chosen)]
    else:
        arguments = [str(chosen)]
    env = os.environ.copy()
    existing = env.get("PYTHONPATH")
    env["PYTHONPATH"] = str(package_root) + (os.pathsep + existing if existing else "")
    return [sys.executable, "-m", "fusion", *arguments], env


def split_state_fields(body: str) -> list[str]:
    if "\x1e" in body:
        return body.split("\x1e")
    fields: list[str] = []
    current: list[str] = []
    index = 0
    while index < len(body):
        char = body[index]
        if char == "\\" and index + 1 < len(body):
            current.append(body[index:index + 2])
            index += 2
        elif char == "|":
            fields.append("".join(current))
            current = []
            index += 1
        else:
            current.append(char)
            index += 1
    fields.append("".join(current))
    return fields


def load_state_file(path: Path) -> str | None:
    if not path.exists():
        return None
    if not path.is_file():
        raise ValueError("not a regular file")
    text = path.read_text(encoding="utf-8-sig").rstrip("\r\n")
    if text == "":
        return None
    if "\r" in text or "\n" in text:
        raise ValueError("state must be one line")
    if not text.startswith("SAVE:"):
        text = "SAVE:" + text
    fields = split_state_fields(text[5:])
    if len(fields) != 8 or not fields[5].isascii() or not fields[5].isdigit():
        raise ValueError("not a valid ByteOS state")
    return text


def write_state_file(path: Path, state_text: str) -> None:
    if "\n" in state_text or "\r" in state_text:
        raise ValueError("state from ByteOS is not one line")
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name(f".{path.name}.{os.getpid()}.tmp")
    try:
        temporary.write_text("SAVE:" + state_text + "\n", encoding="utf-8", newline="\n")
        os.replace(temporary, path)
    finally:
        try:
            temporary.unlink()
        except FileNotFoundError:
            pass


class OutputFilter:
    """Forward ByteOS output while capturing and hiding its state line."""

    def __init__(self, restoring: bool) -> None:
        self.pending = b""
        self.capturing = False
        self.state_bytes: bytes | None = None
        self.skip_until = RESTORED_LINE if restoring else None
        self.restored_seen = not restoring
        self.prompts_to_strip = 0 if restoring else 1

    @staticmethod
    def _partial_suffix(data: bytes, token: bytes) -> int:
        limit = min(len(data), len(token) - 1)
        for size in range(limit, 0, -1):
            if data[-size:] == token[:size]:
                return size
        return 0

    def feed(self, chunk: bytes) -> bytes:
        data = self.pending + chunk
        self.pending = b""
        if self.skip_until is not None:
            match = self.skip_until.search(data)
            if match is None:
                keep = len(b"State restored.\r")
                self.pending = data[-keep:] if len(data) > keep else data
                return b""
            data = data[match.end():]
            self.skip_until = None
            self.restored_seen = True
        return self._process(data)

    def _process(self, data: bytes) -> bytes:
        output = bytearray()
        buffer = data
        while True:
            if self.capturing:
                index = buffer.find(b"\n")
                if index < 0:
                    self.pending = buffer
                    break
                self.state_bytes = buffer[:index].rstrip(b"\r")
                buffer = buffer[index + 1:]
                self.capturing = False
                continue
            marker_index = buffer.find(STATE_MARKER)
            prompt_index = (
                buffer.find(DEFAULT_PROMPT) if self.prompts_to_strip > 0 else -1
            )
            if prompt_index >= 0 and (marker_index < 0 or prompt_index < marker_index):
                output.extend(buffer[:prompt_index])
                buffer = buffer[prompt_index + len(DEFAULT_PROMPT):]
                self.prompts_to_strip -= 1
                continue
            if marker_index >= 0:
                output.extend(buffer[:marker_index])
                buffer = buffer[marker_index + len(STATE_MARKER):]
                self.capturing = True
                continue
            keep = self._partial_suffix(buffer, STATE_MARKER)
            if self.prompts_to_strip > 0:
                keep = max(keep, self._partial_suffix(buffer, DEFAULT_PROMPT))
            if keep:
                if len(buffer) > keep:
                    output.extend(buffer[:-keep])
                    buffer = buffer[-keep:]
                self.pending = buffer
            else:
                output.extend(buffer)
                self.pending = b""
            break
        return bytes(output)

    def finish(self) -> bytes:
        data = self.pending
        self.pending = b""
        if self.skip_until is not None:
            return b""
        if self.capturing:
            self.state_bytes = data.rstrip(b"\r\n")
            return b""
        return data


def run_with_state(state_path: Path, command: list[str], env: dict[str, str]) -> int:
    try:
        initial = load_state_file(state_path)
    except (OSError, ValueError) as exc:
        print(f"byteos: cannot load state {state_path}: {exc}", file=sys.stderr)
        return 1
    try:
        process = subprocess.Popen(
            command,
            env=env,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=None,
            bufsize=0,
        )
    except OSError as exc:
        print(f"byteos: cannot start Fusion VM: {exc}", file=sys.stderr)
        return 1
    assert process.stdin is not None and process.stdout is not None

    startup = AUTOSAVE_LINE + "\n"
    if initial is not None:
        startup += initial + "\n"
    try:
        process.stdin.write(startup.encode("utf-8"))
        process.stdin.flush()
    except OSError as exc:
        process.kill()
        process.wait()
        print(f"byteos: cannot send state to ByteOS: {exc}", file=sys.stderr)
        return 1

    def pump_stdin() -> None:
        stream = getattr(sys.stdin, "buffer", None)
        try:
            while True:
                if stream is not None:
                    if hasattr(stream, "read1"):
                        data = stream.read1(4096)
                    else:
                        data = stream.read(4096)
                else:
                    data = os.read(sys.stdin.fileno(), 4096)
                if not data:
                    break
                process.stdin.write(data)
                process.stdin.flush()
        except (BrokenPipeError, OSError, ValueError):
            pass
        finally:
            try:
                process.stdin.close()
            except (OSError, ValueError):
                pass

    threading.Thread(target=pump_stdin, daemon=True).start()
    output_filter = OutputFilter(initial is not None)
    stdout = sys.stdout.buffer
    try:
        descriptor = process.stdout.fileno()
        while True:
            chunk = os.read(descriptor, 4096)
            if not chunk:
                break
            forwarded = output_filter.feed(chunk)
            if forwarded:
                stdout.write(forwarded)
                stdout.flush()
        tail = output_filter.finish()
        if tail:
            stdout.write(tail)
            stdout.flush()
        returncode = process.wait()
    except KeyboardInterrupt:
        try:
            process.terminate()
        except OSError:
            pass
        try:
            process.wait(timeout=5)
        except subprocess.TimeoutExpired:
            try:
                process.kill()
            except OSError:
                pass
            process.wait()
        print("", file=sys.stderr)
        return 130
    finally:
        try:
            process.stdin.close()
        except (OSError, ValueError):
            pass

    if initial is not None and not output_filter.restored_seen:
        print(f"byteos: failed to restore state from {state_path}", file=sys.stderr)
        return 1
    if returncode != 0:
        return returncode
    if output_filter.state_bytes is None:
        print("byteos: ByteOS did not return state", file=sys.stderr)
        return 1
    try:
        state_text = output_filter.state_bytes.decode("utf-8")
        write_state_file(state_path, state_text)
    except (UnicodeDecodeError, ValueError, OSError) as exc:
        print(f"byteos: cannot write state {state_path}: {exc}", file=sys.stderr)
        return 1
    try:
        interactive = sys.stdin.isatty()
    except (AttributeError, ValueError):
        interactive = False
    if interactive:
        print(f"ByteOS state saved to {state_path}")
    return 0


def finish(code: int) -> int:
    """Exit cleanly even when the interactive stdin reader is still blocked."""
    lingering = any(
        thread.is_alive()
        for thread in threading.enumerate()
        if thread is not threading.current_thread()
    )
    if lingering:
        try:
            sys.stdout.flush()
            sys.stderr.flush()
        except Exception:
            pass
        os._exit(code)
    return code


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="byteos",
        description=(
            "Run ByteOS. Use --state FILE to keep the virtual filesystem "
            "between sessions."
        ),
    )
    parser.add_argument(
        "--state",
        type=Path,
        metavar="FILE",
        help="load state from FILE if it exists, then save it on exit",
    )
    parser.add_argument("--version", action="version", version=f"ByteOS {VERSION}")
    args = parser.parse_args(argv)
    try:
        command, env = fusion_command()
    except OSError as exc:
        print(f"byteos: {exc}", file=sys.stderr)
        return 1
    if args.state is None:
        completed = subprocess.run(command, env=env)
        return completed.returncode
    return finish(run_with_state(args.state.expanduser(), command, env))


if __name__ == "__main__":
    raise SystemExit(main())
