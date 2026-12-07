#!/usr/bin/env python3
"""Regression for the self-URL live.php fetches back.

The deployed page sits behind x10's proxy, where SERVER_NAME can be the proxy's
internal name while Host (or X-Forwarded-Host) carries the public name. These
cases pin the origin chosen from Host, forwarded headers, protocol and port, and
keep an invalid Host from becoming a different URL.

The function lives in the PHP source, so the cases run through PHP rather than a
Python copy of the rules. PHP is not installed in every checkout; the test skips
with a clear reason instead of silently passing when it is unavailable.
"""

from __future__ import annotations

import base64
import json
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
LIVE_PHP = ROOT / "build" / "web" / "live.php"
START = "// live_origin:start"
END = "// live_origin:end"

CASES = [
    {
        "name": "proxy Host wins over internal SERVER_NAME",
        "server": {
            "HTTP_HOST": "fiatgod.x10.mx",
            "SERVER_NAME": "localhost",
            "HTTP_X_FORWARDED_PROTO": "https",
        },
        "want": "https://fiatgod.x10.mx",
    },
    {
        "name": "forwarded https does not append the proxy's port 80",
        "server": {
            "HTTP_HOST": "fiatgod.x10.mx",
            "SERVER_NAME": "127.0.0.1",
            "SERVER_PORT": "80",
            "HTTP_X_FORWARDED_PROTO": "https",
        },
        "want": "https://fiatgod.x10.mx",
    },
    {
        "name": "explicit Host port is preserved",
        "server": {
            "HTTP_HOST": "fiatgod.x10.mx:8080",
            "SERVER_PORT": "80",
            "HTTP_X_FORWARDED_PROTO": "http",
        },
        "want": "http://fiatgod.x10.mx:8080",
    },
    {
        "name": "X-Forwarded-Host is used when Host is absent",
        "server": {
            "HTTP_X_FORWARDED_HOST": "fiatgod.x10.mx",
            "SERVER_NAME": "internal.proxy",
            "HTTP_X_FORWARDED_PROTO": "https",
        },
        "want": "https://fiatgod.x10.mx",
    },
    {
        "name": "public X-Forwarded-Host wins over a loopback Host",
        "server": {
            "HTTP_HOST": "127.0.0.1:8080",
            "HTTP_X_FORWARDED_HOST": "fiatgod.x10.mx",
            "HTTP_X_FORWARDED_PROTO": "https",
        },
        "want": "https://fiatgod.x10.mx",
    },
    {
        "name": "public X-Forwarded-Host wins over a single-label Host",
        "server": {
            "HTTP_HOST": "internal:8080",
            "HTTP_X_FORWARDED_HOST": "fiatgod.x10.mx",
            "HTTP_X_FORWARDED_PROTO": "https",
        },
        "want": "https://fiatgod.x10.mx",
    },
    {
        "name": "public Host stays ahead of a different public forwarded host",
        "server": {
            "HTTP_HOST": "fiatgod.x10.mx",
            "HTTP_X_FORWARDED_HOST": "evil.example",
            "HTTP_X_FORWARDED_PROTO": "https",
        },
        "want": "https://fiatgod.x10.mx",
    },
    {
        "name": "Host remains the fallback when no forwarded host exists",
        "server": {
            "HTTP_HOST": "fiatgod.x10.mx:8443",
            "SERVER_NAME": "internal",
            "HTTPS": "on",
        },
        "want": "https://fiatgod.x10.mx:8443",
    },
    {
        "name": "SERVER_NAME is still the last fallback",
        "server": {
            "SERVER_NAME": "fiatgod.x10.mx",
            "SERVER_PORT": "8443",
            "HTTPS": "on",
        },
        "want": "https://fiatgod.x10.mx:8443",
    },
    {
        "name": "invalid Host falls back instead of becoming a URL",
        "server": {
            "HTTP_HOST": "evil.example/other",
            "SERVER_NAME": "fiatgod.x10.mx",
            "HTTPS": "on",
        },
        "want": "https://fiatgod.x10.mx",
    },
    {
        "name": "invalid Host port falls back",
        "server": {
            "HTTP_HOST": "fiatgod.x10.mx:99999",
            "SERVER_NAME": "fiatgod.x10.mx",
            "HTTP_X_FORWARDED_PROTO": "https",
        },
        "want": "https://fiatgod.x10.mx",
    },
    {
        "name": "first X-Forwarded-Proto hop wins",
        "server": {
            "HTTP_HOST": "fiatgod.x10.mx",
            "HTTP_X_FORWARDED_PROTO": "https, http",
        },
        "want": "https://fiatgod.x10.mx",
    },
    {
        "name": "forwarded proto http overrides HTTPS=on",
        "server": {
            "HTTP_HOST": "fiatgod.x10.mx",
            "HTTPS": "on",
            "HTTP_X_FORWARDED_PROTO": "http",
        },
        "want": "http://fiatgod.x10.mx",
    },
    {
        "name": "X-Forwarded-Port supplies a non-default port",
        "server": {
            "HTTP_HOST": "fiatgod.x10.mx",
            "HTTP_X_FORWARDED_PROTO": "https",
            "HTTP_X_FORWARDED_PORT": "8443",
        },
        "want": "https://fiatgod.x10.mx:8443",
    },
    {
        "name": "default HTTPS port is removed from the origin",
        "server": {
            "HTTP_HOST": "fiatgod.x10.mx:443",
            "HTTP_X_FORWARDED_PROTO": "https",
        },
        "want": "https://fiatgod.x10.mx",
    },
    {
        "name": "IPv6 Host keeps its brackets and port",
        "server": {
            "HTTP_HOST": "[2001:db8::1]:8080",
            "HTTP_X_FORWARDED_PROTO": "http",
        },
        "want": "http://[2001:db8::1]:8080",
    },
]


class LiveOriginCases(unittest.TestCase):
    def test_host_and_forwarded_proto_choose_the_public_origin(self) -> None:
        php = shutil.which("php")
        if php is None:
            self.skipTest("php CLI is not installed; the live origin cases need the PHP source")

        source = LIVE_PHP.read_text(encoding="utf-8")
        start = source.find(START)
        end = source.find(END)
        self.assertGreaterEqual(start, 0, f"{LIVE_PHP} lacks {START}")
        self.assertGreater(end, start, f"{LIVE_PHP} lacks {END}")
        snippet = source[start:end]
        self.assertIn("function live_origin(", snippet)

        payload = base64.b64encode(json.dumps(CASES).encode()).decode()
        script = f"""<?php
declare(strict_types=1);
{snippet}
$cases = json_decode(base64_decode('{payload}'), true, 512, JSON_THROW_ON_ERROR);
$failed = [];
foreach ($cases as $case) {{
    $_SERVER = $case['server'];
    $got = live_origin();
    if ($got !== $case['want']) {{
        $failed[] = $case['name'] . ': expected ' . $case['want'] . ', got ' . $got;
    }}
}}
if ($failed) {{
    fwrite(STDERR, implode("\\n", $failed) . "\\n");
    exit(1);
}}
echo count($cases) . " origin cases passed\\n";
"""
        with tempfile.TemporaryDirectory() as work:
            script_path = Path(work) / "live_origin_cases.php"
            script_path.write_text(script, encoding="utf-8")
            done = subprocess.run(
                [php, "-d", "display_errors=1", str(script_path)],
                cwd=str(ROOT),
                capture_output=True,
                text=True,
                timeout=20,
            )
        output = done.stdout + done.stderr
        self.assertEqual(done.returncode, 0, output)
        self.assertIn(f"{len(CASES)} origin cases passed", done.stdout)


if __name__ == "__main__":
    unittest.main()
