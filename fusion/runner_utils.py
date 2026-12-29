"""Shared runner discovery and environment helpers for the Fusion bytecode toolchain."""

from __future__ import annotations

import os
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
CSHARP_RUNNER = "Fusion.Bytecode.CSharp"
VISUALBASIC_RUNNER = "Fusion.Bytecode.VisualBasic"


def _explicit_runner(env_name: str) -> Path | None:
    value = os.environ.get(env_name)
    if value and Path(value).is_file():
        return Path(value)
    return None


def _first_file(paths: list[Path]) -> Path | None:
    for path in paths:
        if path.is_file():
            return path
    return None


def find_cpp_runner() -> Path | None:
    """Locate the C++ runner executable.

    Checks an explicit ``FUSION_CPP_RUNNER`` environment variable first,
    then well-known build locations relative to the project root.
    """
    explicit = _explicit_runner("FUSION_CPP_RUNNER")
    if explicit is not None:
        return explicit
    directories = [
        ROOT / "build",
        ROOT / "build" / "native",
        ROOT / "fusion" / "native" / "cpp" / "build",
    ]
    return _first_file(
        [
            directory / f"{name}{suffix}"
            for directory in directories
            for name in ("fusion-bytecode", "fusion-bytecode-cpp")
            for suffix in (".exe", "")
        ]
    )


def find_csharp_runner() -> Path | None:
    """Locate the C# runner executable.

    Checks an explicit ``FUSION_CSHARP_RUNNER`` environment variable first,
    then Release and Debug builds under ``fusion/native/managed/CSharp``.
    """
    explicit = _explicit_runner("FUSION_CSHARP_RUNNER")
    if explicit is not None:
        return explicit
    directories = [
        ROOT / "fusion" / "native" / "managed" / "CSharp" / "bin" / configuration / "net8.0"
        for configuration in ("Release", "Debug")
    ]
    return _first_file(
        [directory / f"{CSHARP_RUNNER}{suffix}" for directory in directories for suffix in (".exe", "")]
    )


def find_visualbasic_runner() -> Path | None:
    """Locate the Visual Basic runner executable.

    Checks an explicit ``FUSION_VISUALBASIC_RUNNER`` environment variable first,
    then Release and Debug builds under ``fusion/native/managed/VisualBasic``.
    """
    explicit = _explicit_runner("FUSION_VISUALBASIC_RUNNER")
    if explicit is not None:
        return explicit
    directories = [
        ROOT / "fusion" / "native" / "managed" / "VisualBasic" / "bin" / configuration / "net8.0"
        for configuration in ("Release", "Debug")
    ]
    return _first_file(
        [
            directory / f"{VISUALBASIC_RUNNER}{suffix}"
            for directory in directories
            for suffix in (".exe", "")
        ]
    )


def require_runner(available: bool, message: str) -> None:
    """Skip when a runner is optional, or fail when it is required.

    CI sets ``FUSION_REQUIRE_RUNNERS=1`` so a missing runner fails the test
    instead of passing as a skip.
    """
    if available:
        return
    if runners_required():
        raise AssertionError(message)
    import unittest

    raise unittest.SkipTest(message)


def runners_required() -> bool:
    return os.environ.get("FUSION_REQUIRE_RUNNERS") == "1"


def runner_env() -> dict[str, str]:
    """Environment for runner subprocesses.

    Adds the local dotnet install to ``DOTNET_ROOT`` and ``PATH`` when it
    exists, and preserves the CI ``setup-dotnet`` environment otherwise.
    """
    env = dict(os.environ)
    dotnet_root = Path.home() / ".local" / "share" / "dotnet"
    if dotnet_root.is_dir():
        env["DOTNET_ROOT"] = str(dotnet_root)
        env["PATH"] = str(dotnet_root) + os.pathsep + env.get("PATH", "")
    return env
