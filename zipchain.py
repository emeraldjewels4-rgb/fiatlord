#!/usr/bin/env python3
"""ZipChain: a ZIP archive with a root manifest and verified unpack.

A ZipChain archive is an ordinary ZIP whose root contains ``zipchain.json``::

    {
      "format": "zipchain",
      "version": 1,
      "files": [
        {"path": "bin/app", "size": 1234, "sha256": "..."}
      ]
    }

``path`` is a relative POSIX path, ``size`` is the exact byte length, and
``sha256`` is 64 lowercase hex characters. The manifest is not listed and is not
checksummed. Checksums prove integrity, not authenticity: obtain the archive
from a source you trust.

This is software-only. It has no hardware, radio, or wireless behavior.

Usage:
    python3 zipchain.py pack SOURCE --out ARCHIVE
    python3 zipchain.py unpack ARCHIVE --out DIR

Packing sorts entries, uses fixed ZIP timestamps, and records the size and
SHA-256 of every file. Unpacking verifies the manifest before publishing the
directory. Exit codes: 0 verified, 1 archive/manifest/checksum error, 2 usage.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import shutil
import stat
import sys
import tempfile
import zipfile
from pathlib import Path

MANIFEST_NAME = "zipchain.json"
FORMAT = "zipchain"
VERSION = 1
MAX_MANIFEST_BYTES = 1024 * 1024
MAX_FILES = 10_000
_HEX_SHA256 = re.compile(r"^[0-9a-f]{64}$")


class ZipChainError(Exception):
    """A malformed archive, unsafe path, or failed verification."""


def _safe_path(value: object) -> str:
    """Return a canonical relative POSIX path, or reject it."""
    if not isinstance(value, str) or not value or len(value) > 1024:
        raise ZipChainError("manifest path must be a non-empty string")
    if value.startswith("/") or "\\" in value or "\x00" in value or ":" in value:
        raise ZipChainError(f"unsafe manifest path {value!r}")
    if value.endswith("/"):
        raise ZipChainError(f"manifest path must name a file: {value!r}")
    parts = value.split("/")
    if any(part in ("", ".", "..") for part in parts):
        raise ZipChainError(f"unsafe manifest path {value!r}")
    if value == MANIFEST_NAME:
        raise ZipChainError("the manifest cannot list itself")
    return value


def _load_manifest(raw: bytes) -> dict[str, tuple[int, str]]:
    if len(raw) > MAX_MANIFEST_BYTES:
        raise ZipChainError("manifest is too large")
    try:
        document = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise ZipChainError(f"manifest is not valid JSON: {error}") from error
    if not isinstance(document, dict):
        raise ZipChainError("manifest must be a JSON object")
    if document.get("format") != FORMAT or document.get("version") != VERSION:
        raise ZipChainError(f"manifest must be format {FORMAT!r} version {VERSION}")
    items = document.get("files")
    if not isinstance(items, list):
        raise ZipChainError("manifest files must be an array")
    if len(items) > MAX_FILES:
        raise ZipChainError(f"manifest lists more than {MAX_FILES} files")

    files: dict[str, tuple[int, str]] = {}
    for index, item in enumerate(items):
        if not isinstance(item, dict):
            raise ZipChainError(f"manifest files[{index}] must be an object")
        path = _safe_path(item.get("path"))
        size = item.get("size")
        if isinstance(size, bool) or not isinstance(size, int) or size < 0:
            raise ZipChainError(f"manifest size for {path!r} must be a non-negative integer")
        digest = item.get("sha256")
        if not isinstance(digest, str) or not _HEX_SHA256.match(digest):
            raise ZipChainError(f"manifest sha256 for {path!r} must be 64 lowercase hex characters")
        if path in files:
            raise ZipChainError(f"manifest lists {path!r} more than once")
        files[path] = (size, digest)
    return files


def _zip_info(name: str) -> zipfile.ZipInfo:
    """Build a deterministic regular-file entry."""
    info = zipfile.ZipInfo(name, date_time=(1980, 1, 1, 0, 0, 0))
    info.compress_type = zipfile.ZIP_DEFLATED
    info.create_system = 3
    info.external_attr = (stat.S_IFREG | 0o644) << 16
    return info


def _source_files(source: Path) -> list[tuple[str, Path]]:
    """List regular files under source as sorted relative POSIX paths."""
    if source.is_symlink() or not source.is_dir():
        raise ZipChainError(f"source is not a directory: {source}")

    files: list[tuple[str, Path]] = []
    for root, directories, names in os.walk(source, followlinks=False):
        root_path = Path(root)
        directories.sort()
        names.sort()
        for name in directories:
            path = root_path / name
            if path.is_symlink():
                relative = path.relative_to(source).as_posix()
                raise ZipChainError(f"source contains symbolic link {relative!r}")
        for name in names:
            path = root_path / name
            relative = path.relative_to(source).as_posix()
            if path.is_symlink():
                raise ZipChainError(f"source contains symbolic link {relative!r}")
            if not path.is_file():
                raise ZipChainError(f"source entry is not a regular file: {relative!r}")
            _safe_path(relative)
            files.append((relative, path))

    files.sort(key=lambda item: item[0])
    if len(files) > MAX_FILES:
        raise ZipChainError(f"source contains more than {MAX_FILES} files")
    return files


def pack(source: Path, archive_path: Path) -> int:
    """Create a ZipChain archive from source; return the file count."""
    source = Path(source)
    archive_path = Path(archive_path)
    if archive_path.exists():
        raise ZipChainError(f"output path already exists: {archive_path}")

    files = _source_files(source)
    archive_path.parent.mkdir(parents=True, exist_ok=True)
    fd, temporary_name = tempfile.mkstemp(
        prefix=f".{archive_path.name}.", dir=archive_path.parent
    )
    os.close(fd)
    temporary = Path(temporary_name)
    try:
        records: list[dict[str, object]] = []
        with zipfile.ZipFile(temporary, "w", compression=zipfile.ZIP_DEFLATED) as archive:
            for relative, path in files:
                digest = hashlib.sha256()
                size = 0
                try:
                    with path.open("rb") as source_file, archive.open(
                        _zip_info(relative), "w"
                    ) as target:
                        for chunk in iter(lambda: source_file.read(1024 * 1024), b""):
                            size += len(chunk)
                            digest.update(chunk)
                            target.write(chunk)
                except OSError as error:
                    raise ZipChainError(f"cannot read {relative!r}: {error}") from error
                records.append(
                    {"path": relative, "size": size, "sha256": digest.hexdigest()}
                )

            manifest = {"format": FORMAT, "version": VERSION, "files": records}
            raw = (json.dumps(manifest, sort_keys=True, indent=2) + "\n").encode("utf-8")
            archive.writestr(_zip_info(MANIFEST_NAME), raw)
        os.replace(temporary, archive_path)
    except Exception:
        temporary.unlink(missing_ok=True)
        raise
    return len(files)


def _archive_entries(
    archive: zipfile.ZipFile,
) -> tuple[zipfile.ZipInfo, dict[str, zipfile.ZipInfo]]:
    """Find the manifest and exactly one safe regular-file entry per declared path."""
    manifest_info: zipfile.ZipInfo | None = None
    entries: dict[str, zipfile.ZipInfo] = {}
    for info in archive.infolist():
        mode = info.external_attr >> 16
        if stat.S_ISLNK(mode):
            raise ZipChainError(f"archive entry {info.filename!r} is a symbolic link")
        if info.is_dir():
            continue
        if info.flag_bits & 0x1:
            raise ZipChainError(f"archive entry {info.filename!r} is encrypted")
        if info.filename == MANIFEST_NAME:
            if manifest_info is not None:
                raise ZipChainError(f"archive contains more than one {MANIFEST_NAME}")
            manifest_info = info
        elif info.filename in entries:
            raise ZipChainError(f"archive contains duplicate entry {info.filename!r}")
        else:
            entries[info.filename] = info
    if manifest_info is None:
        raise ZipChainError(f"archive has no root {MANIFEST_NAME}")
    return manifest_info, entries


def unpack(archive_path: Path, output_dir: Path) -> int:
    """Extract a ZipChain archive to a new directory; return the file count."""
    archive_path = Path(archive_path)
    output_dir = Path(output_dir)
    if not archive_path.is_file():
        raise ZipChainError(f"archive does not exist: {archive_path}")
    if output_dir.exists():
        raise ZipChainError(f"output path already exists: {output_dir}")

    try:
        archive = zipfile.ZipFile(archive_path)
    except (OSError, zipfile.BadZipFile) as error:
        raise ZipChainError(f"not a readable ZIP archive: {error}") from error

    with archive:
        manifest_info, entries = _archive_entries(archive)
        if manifest_info.file_size > MAX_MANIFEST_BYTES:
            raise ZipChainError("manifest is too large")
        files = _load_manifest(archive.read(manifest_info))
        unexpected = sorted(set(entries) - set(files))
        missing = sorted(set(files) - set(entries))
        if unexpected:
            raise ZipChainError(f"archive entry {unexpected[0]!r} is not listed in the manifest")
        if missing:
            raise ZipChainError(f"manifest entry {missing[0]!r} is missing from the archive")

        output_dir.parent.mkdir(parents=True, exist_ok=True)
        staging = Path(tempfile.mkdtemp(prefix=f".{output_dir.name}.", dir=output_dir.parent))
        try:
            for path in sorted(files):
                size, expected = files[path]
                info = entries[path]
                if info.file_size != size:
                    raise ZipChainError(
                        f"size mismatch for {path!r}: manifest {size}, archive {info.file_size}"
                    )
                destination = staging / path
                destination.parent.mkdir(parents=True, exist_ok=True)
                digest = hashlib.sha256()
                written = 0
                with archive.open(info) as source, destination.open("wb") as target:
                    for chunk in iter(lambda: source.read(1024 * 1024), b""):
                        written += len(chunk)
                        digest.update(chunk)
                        target.write(chunk)
                if written != size:
                    raise ZipChainError(
                        f"size mismatch for {path!r}: manifest {size}, read {written}"
                    )
                actual = digest.hexdigest()
                if actual != expected:
                    raise ZipChainError(
                        f"checksum mismatch for {path!r}: expected {expected}, got {actual}"
                    )
            os.replace(staging, output_dir)
        except Exception:
            shutil.rmtree(staging, ignore_errors=True)
            raise
    return len(files)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="zipchain",
        description="Pack a directory or verify and unpack a ZipChain archive.",
    )
    commands = parser.add_subparsers(dest="command", required=True)
    pack_parser = commands.add_parser("pack", help="create a checksummed archive")
    pack_parser.add_argument("source", help="directory to pack")
    pack_parser.add_argument(
        "-o", "--out", required=True, help="archive file to create"
    )
    unpack_parser = commands.add_parser("unpack", help="verify and extract an archive")
    unpack_parser.add_argument("archive", help="path to the .zip/.zipchain archive")
    unpack_parser.add_argument("-o", "--out", required=True, help="new directory to create")
    args = parser.parse_args(argv)

    try:
        if args.command == "pack":
            count = pack(Path(args.source), Path(args.out))
            print(f"ok: packed {count} file(s) -> {args.out}")
        else:
            count = unpack(Path(args.archive), Path(args.out))
            print(f"ok: verified {count} file(s) -> {args.out}")
    except (OSError, ZipChainError) as error:
        print(f"zipchain: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
