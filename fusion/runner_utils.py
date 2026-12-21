"""Shared runner discovery and environment helpers for the Fusion bytecode toolchain."""

from __future__ import annotations

import os
from pathlib import Path


def find_cpp_runner() -> Path | None:
    """Locate the C++ runner executable.

    Checks an explicit ``FUSION_CPP_RUNNER`` environment variable first,
    then a set of well-known build locations relative to the project root.
    """
    root = Path(__file__).resolve().parents[1]
    explicit = os.environ.get("FUSION_CPP_RUNNER")
    if explicit and Path(explicit).is_file():
        return Path(explicit)
    candidates = [
        root / "build" / "fusion-bytecode-cpp.exe",
        root / "build" / "native" / "fusion-bytecode-cpp.exe",
        root / "fusion" / "native" / "cpp" / "build" / "fusion-bytecode-cpp.exe",
        root / "build" / "fusion-bytecode-cpp",
        root / "build" / "native" / "fusion-bytecode-cpp",
        root / "fusion" / "native" / "cpp" / "build" / "fusion-bytecode-cpp",
    ]
    for cand in candidates:
        if cand.is_file():
            return cand
    return None


def find_csharp_runner() -> Path | None:
    """Locate the C# runner executable.

    Checks an explicit ``FUSION_CSHARP_RUNNER`` environment variable first,
    then Release/Debug builds under ``fusion/native/managed/CSharp``.
    """
    root = Path(__file__).resolve().parents[1]
    explicit = os.environ.get("FUSION_CSHARP_RUNNER")
    if explicit and Path(explicit).is_file():
        return Path(explicit)
    for configuration in ("Release", "Debug"):
        directory = (
            root
            / "fusion"
            / "native"
            / "managed"
            / "CSharp"
            / "bin"
            / configuration
            / "net8.0"
        )
        for filename in (f"{'Fusion.Bytecode.CSharp'}.exe", "Fusion.Bytecode.CSharp"):
            candidate = directory / filename
            if candidate.is_file():
                return candidate
    return None


def runner_env() -> dict[str, str]:
    """Environment dict for dotnet runners.

    Sets ``DOTNET_ROOT`` and ``PATH`` when ``~/.local/share/dotnet`` exists,
    preserving the CI ``setup-dotnet`` environment.
    """
    env = dict(os.environ)
    dotnet_root = Path.home() / ".local" / "share" / "dotnet"
    if dotnet_root.is_dir():
        env["DOTNET_ROOT"] = str(dotnet_root)
        env["PATH"] = str(dotnet_root) + ":" + env.get("PATH", "")
    return env
