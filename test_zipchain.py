#!/usr/bin/env python3
"""Local tests for zipchain.py; no network or production data."""

from __future__ import annotations

import hashlib
import io
import json
import os
import tempfile
import unittest
import zipfile
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path

import zipchain


def manifest_for(files: dict[str, bytes], paths: list[str] | None = None) -> dict:
    selected = sorted(files if paths is None else paths)
    return {
        "format": "zipchain",
        "version": 1,
        "files": [
            {"path": path, "size": len(files[path]), "sha256": hashlib.sha256(files[path]).hexdigest()}
            for path in selected
        ],
    }


def write_archive(
    path: Path,
    files: dict[str, bytes],
    manifest: dict | None = None,
    extra: dict[str, bytes] | None = None,
) -> None:
    with zipfile.ZipFile(path, "w", compression=zipfile.ZIP_DEFLATED) as archive:
        for name, data in files.items():
            archive.writestr(name, data)
        if manifest is not None:
            archive.writestr(zipchain.MANIFEST_NAME, json.dumps(manifest))
        for name, data in (extra or {}).items():
            archive.writestr(name, data)


class ZipChainTest(unittest.TestCase):
    def setUp(self) -> None:
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.archive = self.root / "bundle.zipchain"
        self.output = self.root / "out"
        self.source = self.root / "source"

    def tearDown(self) -> None:
        self.temp.cleanup()

    def run_pack(self) -> tuple[int, str, str]:
        out = io.StringIO()
        err = io.StringIO()
        with redirect_stdout(out), redirect_stderr(err):
            code = zipchain.main(["pack", str(self.source), "--out", str(self.archive)])
        return code, out.getvalue(), err.getvalue()

    def run_unpack(self) -> tuple[int, str, str]:
        out = io.StringIO()
        err = io.StringIO()
        with redirect_stdout(out), redirect_stderr(err):
            code = zipchain.main(["unpack", str(self.archive), "--out", str(self.output)])
        return code, out.getvalue(), err.getvalue()

    def test_packs_and_unpacks_with_verified_checksums(self) -> None:
        files = {"bin/run.txt": b"hello\n", "data/blob.bin": b"\x00\x01\x02"}
        for name, data in files.items():
            path = self.source / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(data)

        code, out, err = self.run_pack()

        self.assertEqual(code, 0, err)
        self.assertIn("ok: packed 2 file(s)", out)
        with zipfile.ZipFile(self.archive) as archive:
            self.assertEqual(
                json.loads(archive.read(zipchain.MANIFEST_NAME)),
                manifest_for(files),
            )
            self.assertEqual(
                sorted(archive.namelist()),
                ["bin/run.txt", "data/blob.bin", zipchain.MANIFEST_NAME],
            )

        code, out, err = self.run_unpack()
        self.assertEqual(code, 0, err)
        self.assertIn("ok: verified 2 file(s)", out)
        for name, data in files.items():
            self.assertEqual((self.output / name).read_bytes(), data)

    def test_pack_rejects_an_existing_archive(self) -> None:
        self.source.mkdir()
        (self.source / "app.bin").write_bytes(b"payload")
        self.archive.write_bytes(b"existing")

        code, _, err = self.run_pack()

        self.assertEqual(code, 1)
        self.assertIn("output path already exists", err)
        self.assertEqual(self.archive.read_bytes(), b"existing")

    def test_pack_rejects_a_symlink(self) -> None:
        self.source.mkdir()
        (self.source / "real.txt").write_bytes(b"real")
        try:
            os.symlink("real.txt", self.source / "link.txt")
        except (OSError, NotImplementedError):
            self.skipTest("symbolic links are not available on this platform")

        code, _, err = self.run_pack()

        self.assertEqual(code, 1)
        self.assertIn("symbolic link", err)
        self.assertFalse(self.archive.exists())

    def test_pack_rejects_a_root_manifest(self) -> None:
        self.source.mkdir()
        (self.source / zipchain.MANIFEST_NAME).write_text("{}", encoding="utf-8")

        code, _, err = self.run_pack()

        self.assertEqual(code, 1)
        self.assertIn("manifest cannot list itself", err)
        self.assertFalse(self.archive.exists())

    def test_verifies_and_extracts_listed_files(self) -> None:
        files = {"bin/run.txt": b"hello\n", "data/blob.bin": b"\x00\x01\x02"}
        write_archive(self.archive, files, manifest_for(files))

        code, out, err = self.run_unpack()

        self.assertEqual(code, 0, err)
        self.assertIn("ok: verified 2 file(s)", out)
        self.assertEqual((self.output / "bin/run.txt").read_bytes(), b"hello\n")
        self.assertEqual((self.output / "data/blob.bin").read_bytes(), b"\x00\x01\x02")

    def test_rejects_a_checksum_mismatch_without_creating_output(self) -> None:
        files = {"app.bin": b"payload"}
        manifest = manifest_for(files)
        manifest["files"][0]["sha256"] = "0" * 64
        write_archive(self.archive, files, manifest)

        code, _, err = self.run_unpack()

        self.assertEqual(code, 1)
        self.assertIn("checksum mismatch for 'app.bin'", err)
        self.assertFalse(self.output.exists())

    def test_rejects_an_unlisted_archive_entry(self) -> None:
        files = {"good.txt": b"good"}
        write_archive(
            self.archive,
            files,
            manifest_for(files),
            extra={"unlisted.txt": b"no"},
        )

        code, _, err = self.run_unpack()

        self.assertEqual(code, 1)
        self.assertIn("not listed in the manifest", err)
        self.assertFalse(self.output.exists())

    def test_rejects_path_traversal(self) -> None:
        files = {"../escape.txt": b"no"}
        manifest = manifest_for(files, ["../escape.txt"])
        write_archive(self.archive, files, manifest)

        code, _, err = self.run_unpack()

        self.assertEqual(code, 1)
        self.assertIn("unsafe manifest path", err)
        self.assertFalse((self.root / "escape.txt").exists())
        self.assertFalse(self.output.exists())

    def test_rejects_missing_manifest(self) -> None:
        write_archive(self.archive, {"app.bin": b"payload"})

        code, _, err = self.run_unpack()

        self.assertEqual(code, 1)
        self.assertIn("archive has no root zipchain.json", err)
        self.assertFalse(self.output.exists())


if __name__ == "__main__":
    unittest.main()
