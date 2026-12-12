#!/usr/bin/env python3
"""Fail when the live site's name and URL are not the same in all three places.

`build/live-host.json` is the one place they are written. `build/check_live.py`
reads that file, so its default URL cannot drift. `build/web/index.html` and
`RUNBOOK.md` cannot read it, so this compares what they say with it. A rename
that reached one of the three and not the others has already shipped twice; this
is the check that would have caught both.

    python build/check_live_host.py

Exit codes: 0 all three agree, 1 they do not, 2 the file that holds them is
            unreadable.
"""
from __future__ import annotations

import json
import pathlib
import re
import sys

ROOT = pathlib.Path(__file__).resolve().parents[1]
HOST_FILE = ROOT / "build" / "live-host.json"
PAGE = ROOT / "build" / "web" / "index.html"
RUNBOOK = ROOT / "RUNBOOK.md"
LIVE_CHECK = ROOT / "build" / "check_live.py"
HOST_RE = re.compile(r"^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.freebuff\.site$")

failures: list[str] = []


def check(name: str, ok: bool, detail: str = "") -> None:
    """Record one assertion, printing a line either way."""
    if ok:
        print("ok   " + name)
        return
    failures.append(name if not detail else name + ": " + detail)
    print("FAIL " + name + (": " + detail if detail else ""))


def read(path: pathlib.Path) -> str:
    try:
        return path.read_text("utf-8")
    except OSError as exc:
        raise SystemExit("FAIL cannot read %s: %s" % (path.relative_to(ROOT), exc))


def main() -> int:
    try:
        data = json.loads(read(HOST_FILE))
    except ValueError as exc:
        raise SystemExit("FAIL build/live-host.json is not JSON: %s" % exc)
    name = data.get("name")
    url = data.get("url")
    if not isinstance(name, str) or not name.strip():
        raise SystemExit("FAIL build/live-host.json has no name")
    if not isinstance(url, str) or not url.startswith("https://"):
        raise SystemExit("FAIL build/live-host.json has no https url")

    host = url[len("https://"):]
    check("build/live-host.json writes the url without a path", "/" not in host and "?" not in host,
          url)
    check("build/live-host.json names a sites host", bool(HOST_RE.match(host)), host)

    page = read(PAGE)
    row = re.search(r'href="%s"[^>]*>([^<]*)</a>' % re.escape(url), page)
    check("the page links the url", row is not None, url)
    if row is not None:
        shown = row.group(1).strip()
        check("the page names the site", shown == name, "%r, not %r" % (shown, name))
    check("the page shows the host", '<span class="fh-host">%s</span>' % host in page, host)

    runbook = read(RUNBOOK)
    check("the runbook heading names the site", ("### Published host: " + name) in runbook, name)
    check("the runbook quotes the url", ("<" + url + ">") in runbook, url)

    live = read(LIVE_CHECK)
    check("build/check_live.py reads build/live-host.json", "live-host.json" in live)
    literals = sorted(set(re.findall(r"https://[a-z0-9.-]+\.freebuff\.site", live)))
    check("build/check_live.py keeps no host of its own", not literals, ", ".join(literals))

    if failures:
        print("\n%d place(s) disagree with build/live-host.json:" % len(failures))
        for failure in failures:
            print("  - " + failure)
        return 1
    print("\nthe page, RUNBOOK.md and build/check_live.py all name %s at %s" % (name, url))
    return 0


if __name__ == "__main__":
    sys.exit(main())
