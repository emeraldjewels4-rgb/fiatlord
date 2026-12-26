#!/usr/bin/env python3
"""Tests for the Python 3.11 tar-extraction fallback in build/check_fused_stack.py.

    python3 -m unittest test_fused_stack_bundle -v
"""
from __future__ import annotations

import importlib.util
import io
import pathlib
import tarfile
import tempfile
import unittest

ROOT = pathlib.Path(__file__).resolve().parent
CHECK = ROOT / "build" / "check_fused_stack.py"


def load_check():
    spec = importlib.util.spec_from_file_location("check_fused_stack", CHECK)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


check = load_check()


class TarExtractionFallbackTest(unittest.TestCase):
    def setUp(self):
        self._orig_extractall = tarfile.TarFile.extractall
        self.addCleanup(setattr, tarfile.TarFile, "extractall", self._orig_extractall)

    def force_python_311(self):
        orig = self._orig_extractall

        def extractall(tar_self, path, *args, **kwargs):
            if "filter" in kwargs:
                raise TypeError("TarFile.extractall() got an unexpected keyword argument 'filter'")
            return orig(tar_self, path, *args, **kwargs)

        tarfile.TarFile.extractall = extractall

    @staticmethod
    def make_tar(add):
        buf = io.BytesIO()
        with tarfile.open(fileobj=buf, mode="w:gz") as tar:
            add(tar)
        buf.seek(0)
        return tarfile.open(fileobj=buf, mode="r:gz")

    @staticmethod
    def add_file(tar, name, data):
        info = tarfile.TarInfo(name)
        info.size = len(data)
        tar.addfile(info, io.BytesIO(data))

    def test_safe_bundle_extracts_on_python_311_fallback(self):
        self.force_python_311()
        with self.make_tar(lambda tar: self.add_file(tar, "loveriver-fused-stack/README.md", b"fused stack")) as tar:
            with tempfile.TemporaryDirectory() as tmp:
                check.extract_bundle(tar, pathlib.Path(tmp))
                got = (pathlib.Path(tmp) / "loveriver-fused-stack" / "README.md").read_bytes()
                self.assertEqual(got, b"fused stack")

    def test_unsafe_members_are_refused_on_python_311_fallback(self):
        self.force_python_311()

        def traversal(tar):
            self.add_file(tar, "loveriver-fused-stack/../escape.txt", b"escape")

        def absolute(tar):
            self.add_file(tar, "/tmp/escape.txt", b"escape")

        def symlink(tar):
            info = tarfile.TarInfo("loveriver-fused-stack/link")
            info.type = tarfile.SYMTYPE
            info.linkname = "/etc/passwd"
            tar.addfile(info)

        def hardlink(tar):
            info = tarfile.TarInfo("loveriver-fused-stack/hard")
            info.type = tarfile.LNKTYPE
            info.linkname = "loveriver-fused-stack/real.txt"
            tar.addfile(info)

        for label, add in (
            ("parent traversal", traversal),
            ("absolute path", absolute),
            ("symlink", symlink),
            ("hardlink", hardlink),
        ):
            with self.subTest(member=label):
                with tempfile.TemporaryDirectory() as tmp:
                    with self.make_tar(add) as tar:
                        with self.assertRaises(SystemExit) as raised:
                            check.extract_bundle(tar, pathlib.Path(tmp))
                    self.assertIn("unsafe tar member", str(raised.exception))
                    self.assertEqual(list(pathlib.Path(tmp).iterdir()), [])


if __name__ == "__main__":
    unittest.main()
