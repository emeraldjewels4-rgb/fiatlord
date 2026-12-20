#!/usr/bin/env python3
"""Regression tests for the selective push and rollback in x10_deploy.py.

    python3 test_x10_deploy.py

The cPanel calls and the deploy history are replaced with fakes, so nothing
touches the host or the database. The backup files are real, in a temp folder.
"""
from __future__ import annotations

import hashlib
import os
import pathlib
import shutil
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))

import x10_deploy  # noqa: E402

REMOTE = "/home/acct/public_html"


def read_file(path: str) -> dict:
    with open(path, "rb") as fh:
        raw = fh.read()
    return {"bytes": raw, "sha256": hashlib.sha256(raw).hexdigest(), "path": path}


class DeployTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.mkdtemp(prefix="x10-deploy-test-")
        self.addCleanup(shutil.rmtree, self.temp, ignore_errors=True)
        local = pathlib.Path(self.temp, "local")
        (local / "web9999").mkdir(parents=True)
        (local / "nightowl.php").write_text("<?php // new relay\n", encoding="utf-8")
        (local / "web9999" / "index.html").write_text("<p>new page</p>\n", encoding="utf-8")
        self.local = local

        self.files = {
            "nightowl.php": dict(
                read_file(str(local / "nightowl.php")),
                remote_dir=REMOTE,
                remote_file="nightowl.php",
                url="/nightowl.php",
            ),
            "web9999/index.html": dict(
                read_file(str(local / "web9999" / "index.html")),
                remote_dir=REMOTE + "/web9999",
                remote_file="index.html",
                url="/",
            ),
        }
        self.remote = {
            (REMOTE, "nightowl.php"): "<?php // old relay\n",
            (REMOTE + "/web9999", "index.html"): "<p>old page</p>\n",
        }
        self.saved = []
        self.history = []
        self.calls = []

        def fake_call(module, function, **params):
            self.calls.append((module, function, params))
            if function == "get_file_content":
                return self.remote.get((params["dir"], params["file"]))
            if function == "save_file_content":
                self.remote[(params["dir"], params["file"])] = params["content"]
                self.saved.append((params["dir"], params["file"], params["content"]))
                return True
            raise AssertionError(f"unexpected call {module}::{function}")

        self.patches = [
            mock.patch.object(x10_deploy, "BACKUP_DIR", os.path.join(self.temp, "backups")),
            mock.patch.object(x10_deploy, "managed_files", lambda: self.files),
            mock.patch.object(x10_deploy, "call", fake_call),
            mock.patch.object(
                x10_deploy,
                "record",
                lambda name, action, sha256, size: self.history.append((name, action, sha256, size)),
            ),
        ]
        for patch in self.patches:
            patch.start()
            self.addCleanup(patch.stop)

    def test_push_only_uploads_selected_and_backs_up(self):
        changed = x10_deploy.push(only=["nightowl.php"])
        self.assertEqual(changed, 1)
        self.assertEqual(self.saved, [(REMOTE, "nightowl.php", "<?php // new relay\n")])
        self.assertEqual(self.remote[(REMOTE + "/web9999", "index.html")], "<p>old page</p>\n")
        stamps = x10_deploy.backup_stamps()
        self.assertEqual(len(stamps), 1)
        manifest = x10_deploy._read_manifest(stamps[0])
        self.assertEqual(list(manifest["files"]), ["nightowl.php"])

    def test_push_unknown_only_does_nothing(self):
        with self.assertRaises(SystemExit) as ctx:
            x10_deploy.push(only=["missing.php"])
        self.assertIn("unknown file", str(ctx.exception))
        self.assertEqual(self.saved, [])
        self.assertEqual(self.calls, [])

    def test_rollback_restores_previous_copy(self):
        x10_deploy.push(only=["nightowl.php", "web9999/index.html"])
        self.assertEqual(self.remote[(REMOTE, "nightowl.php")], "<?php // new relay\n")
        stamp = x10_deploy.backup_stamps()[0]

        count = x10_deploy.rollback(stamp=stamp, only=["nightowl.php"])
        self.assertEqual(count, 1)
        self.assertEqual(self.remote[(REMOTE, "nightowl.php")], "<?php // old relay\n")
        self.assertEqual(self.remote[(REMOTE + "/web9999", "index.html")], "<p>new page</p>\n")
        self.assertIn(("nightowl.php", "rollback"), [(row[0], row[1]) for row in self.history])

        count = x10_deploy.rollback(stamp=stamp)
        self.assertEqual(count, 2)
        self.assertEqual(self.remote[(REMOTE + "/web9999", "index.html")], "<p>old page</p>\n")

    def test_missing_remote_file_is_not_backed_up_or_deleted(self):
        x10_deploy.push(only=["web9999/index.html"])
        stamps = x10_deploy.backup_stamps()
        self.assertEqual(len(stamps), 1)
        del self.remote[(REMOTE, "nightowl.php")]
        x10_deploy.push(only=["nightowl.php"])
        self.assertEqual(x10_deploy.backup_stamps(), stamps)
        self.assertNotIn("nightowl.php", x10_deploy._read_manifest(stamps[0])["files"])

        x10_deploy.rollback(stamp=stamps[0])
        self.assertEqual(self.remote[(REMOTE, "nightowl.php")], "<?php // new relay\n")
        self.assertEqual(self.remote[(REMOTE + "/web9999", "index.html")], "<p>old page</p>\n")

    def test_status_unknown_only_fails(self):
        with self.assertRaises(SystemExit) as ctx:
            x10_deploy.compare(["missing.php"])
        self.assertIn("unknown file", str(ctx.exception))

    def test_rollback_rejects_path_outside_backup(self):
        x10_deploy.push(only=["nightowl.php"])
        stamp = x10_deploy.backup_stamps()[0]
        manifest = x10_deploy._read_manifest(stamp)
        manifest["files"]["nightowl.php"]["path"] = "../../outside.txt"
        x10_deploy._write_manifest(stamp, manifest)
        with self.assertRaises(SystemExit) as ctx:
            x10_deploy.rollback(stamp=stamp)
        self.assertIn("unsafe path", str(ctx.exception))
        self.assertEqual(self.remote[(REMOTE, "nightowl.php")], "<?php // new relay\n")

    def test_rollback_without_backup_fails(self):
        with self.assertRaises(SystemExit) as ctx:
            x10_deploy.rollback()
        self.assertIn("no backup", str(ctx.exception))

    def test_backup_copy_hash_is_checked(self):
        x10_deploy.push(only=["nightowl.php"])
        stamp = x10_deploy.backup_stamps()[0]
        manifest = x10_deploy._read_manifest(stamp)
        path = pathlib.Path(self.temp, "backups", stamp, manifest["files"]["nightowl.php"]["path"])
        path.write_text("tampered", encoding="utf-8")
        with self.assertRaises(SystemExit) as ctx:
            x10_deploy.rollback(stamp=stamp)
        self.assertIn("does not match", str(ctx.exception))
        self.assertEqual(self.remote[(REMOTE, "nightowl.php")], "<?php // new relay\n")

    def test_cli_push_only_and_rollback(self):
        with mock.patch.object(x10_deploy, "_require_deployment", lambda: None):
            args = x10_deploy.main(["push", "--only", "nightowl.php"])
            self.assertEqual(args, 0)
            self.assertEqual(self.remote[(REMOTE, "nightowl.php")], "<?php // new relay\n")
            self.assertEqual(self.remote[(REMOTE + "/web9999", "index.html")], "<p>old page</p>\n")
            self.assertEqual(x10_deploy.main(["rollback"]), 0)
            self.assertEqual(self.remote[(REMOTE, "nightowl.php")], "<?php // old relay\n")


if __name__ == "__main__":
    unittest.main(verbosity=2)
