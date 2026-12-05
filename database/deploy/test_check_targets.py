#!/usr/bin/env python3
"""Regression for the offline target checker's most important promise.

The checker may inspect the checkout, but it must not turn a missing host or a
missing credential into a successful deployment. This test runs the real CLI
against this checkout and expects the static checks to pass while the live steps
stay blocked.
"""

from __future__ import annotations

import os
import subprocess
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SCRIPT = Path(__file__).with_name("check_targets.py")


class OfflineTargetCheck(unittest.TestCase):
    def test_live_steps_stay_blocked_without_credentials(self) -> None:
        if (ROOT / ".env").exists() or (ROOT / "database" / "deploy" / "secrets.env").exists():
            self.skipTest("operator credentials are present; this test must not read them")

        done = subprocess.run(
            [sys.executable, str(SCRIPT), "all"],
            cwd=str(ROOT),
            capture_output=True,
            text=True,
            timeout=90,
            env={key: value for key, value in os.environ.items()
                 if not key.startswith(("X10_", "MYSQL_", "KAFKA_", "CONNECT_", "RECON_"))},
        )
        output = done.stdout + done.stderr
        self.assertEqual(done.returncode, 3, output)
        for label in (
            "PASS          common/layout",
            "PASS          linux/install-stops-at-preflight",
            "PASS          x10/status-stops-without-host",
            "BLOCKED       linux/live-database-and-connectors",
            "BLOCKED       x10/live-upload-and-verify",
            "static checks completed; live steps are BLOCKED",
        ):
            self.assertIn(label, output)
        self.assertNotIn("uploaded", output.lower())
        self.assertNotIn("password", output.lower())

    def test_missing_root_is_a_harness_error(self) -> None:
        done = subprocess.run(
            [sys.executable, str(SCRIPT), "linux", "--root", str(ROOT / "does-not-exist")],
            cwd=str(ROOT),
            capture_output=True,
            text=True,
            timeout=30,
        )
        self.assertEqual(done.returncode, 2)
        self.assertIn("HARNESS ERROR", done.stderr)


if __name__ == "__main__":
    unittest.main()
