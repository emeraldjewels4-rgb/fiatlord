#!/usr/bin/env python3
"""Patch the saved JS bundle and carry the change through every place that pins it.

`build/web/assets/index-<12 hex>.js` is not a build output: it is a saved copy of
the live site that has been patched by hand several times (see "Where
build/web/assets came from" in RUNBOOK.md). Its name is the first 12 hex of the
sha256 of its own bytes, and five other files state that name or those bytes:

    build/web/index.html                  the <script src> the page requests
    .gitignore                            the whitelist line that tracks it
    .github/check_shell_bytes.py          the published-bytes pins
    build/check_site_worker.mjs           the /assets/ URL the header checks use
    RUNBOOK.md                            the name, the size and the sha256

Changing the bundle by hand means editing six files in the right order, then
restaging `build/site-loveriver-entangle` and rebuilding the VPS bundle. Skip one
step and the tree still looks fine: a stale pin fails `.github/check_shell_bytes.py`
only later, and a stale staged tree ships the old bytes. This does the whole set
in one run, in that order, and then checks its own work.

Usage:
    python build/patch_shell.py --replace 'old text=new text' [--replace ...]
    python build/patch_shell.py --check

Each `--replace` must match at least once, and the run stops before writing
anything when the tree already drifts, so a patch is never applied on top of a
half-updated checkout.

--check writes nothing. It fails when the asset is not named by its own bytes,
when a pin, the page, the whitelist, the worker check or the runbook disagrees
with the file, or when the staged tree or the VPS bundle is stale.

Exit codes: 0 everything agrees (or the patch was applied and agrees); 1 drift,
a missing match, or a failed restage; 2 usage.
"""
from __future__ import annotations

import argparse
import hashlib
import pathlib
import re
import subprocess
import sys

ROOT = pathlib.Path(__file__).resolve().parents[1]
WEB = ROOT / "build" / "web"
ASSETS = WEB / "assets"
PAGE = WEB / "index.html"
PINS = ROOT / ".github" / "check_shell_bytes.py"
WHITELIST = ROOT / ".gitignore"
WORKER_CHECK = ROOT / "build" / "check_site_worker.mjs"
RUNBOOK = ROOT / "RUNBOOK.md"
STAGE = ROOT / "build" / "site-loveriver-entangle"
VPS_STAGE = ROOT / "build" / "vps-stage"
VPS_TARBALL = ROOT / "build" / "loveriver-entangle-vps.tar.gz"
MAKE_SITE = ROOT / "build" / "make_site_loveriver_entangle.py"
MAKE_VPS = ROOT / "build" / "make_vps_bundle.py"
WORKER = ROOT / "build" / "site-loveriver-entangle.worker.js"
WORKER_BUNDLE = ROOT / "build" / "site-loveriver-entangle.worker.bundle.js"

JS_NAME = re.compile(r"^index-([0-9a-f]{12})\.js$")
ANY_JS_NAME = re.compile(r"index-[0-9a-f]{12}\.js")
PIN_LINE = re.compile(r'^(\s*)"([^"]+)": "([0-9a-f]{64})",$', re.MULTILINE)


def sha256(raw: bytes) -> str:
    return hashlib.sha256(raw).hexdigest()


def die(why: str) -> int:
    print(f"FAIL {why}")
    return 1


def js_files() -> list[pathlib.Path]:
    return sorted(p for p in ASSETS.glob("index-*.js") if JS_NAME.match(p.name))


def name_for(raw: bytes) -> str:
    """The name the bundle must carry: first 12 hex of sha256 of its own bytes."""
    return f"index-{sha256(raw)[:12]}.js"


def pinned() -> dict[str, str]:
    text = PINS.read_text(encoding="utf-8")
    block = text.split("PINNED = {", 1)
    if len(block) != 2:
        return {}
    body = block[1].split("}", 1)[0]
    return {m.group(2): m.group(3) for m in PIN_LINE.finditer(body)}


def expected_pins(js: pathlib.Path) -> list[pathlib.Path]:
    return [
        PAGE,
        WEB / "ads.html",
        WEB / "ads.js",
        ASSETS / "index-6o21nwvo.css",
        js,
    ]


def run(*args: str) -> subprocess.CompletedProcess:
    return subprocess.run(args, cwd=ROOT, capture_output=True, text=True,
                          encoding="utf-8", errors="replace")


def check_stage() -> list[str]:
    """The staged tree must be a copy of build/web, and the worker must pass."""
    done = run(sys.executable, str(MAKE_SITE), "--check")
    if done.returncode == 0:
        print("ok   staged tree matches build/web, and the worker passes")
        return []
    tail = [line for line in (done.stdout + done.stderr).splitlines() if line.strip()]
    print("FAIL staged tree is stale")
    for line in tail[-12:]:
        print(f"     {line}")
    print("     run: python build/make_site_loveriver_entangle.py")
    return ["the staged tree does not match build/web"]


def check_vps(js: pathlib.Path) -> tuple[list[str], list[str]]:
    """Compare an existing VPS stage with the tree it was built from."""
    if not VPS_STAGE.is_dir():
        return [], ["build/vps-stage is absent; nothing to compare (build it to ship)"]
    faults: list[str] = []
    built = VPS_STAGE / "public"
    if not built.is_dir():
        faults.append("build/vps-stage/public is missing")
    else:
        # make_vps_bundle.py copies build/web whole, not the reachable subset the
        # Sites manifest publishes, so this compares against build/web.
        mine = {f"./{p.relative_to(WEB).as_posix()}": p for p in WEB.rglob("*")
                if p.is_file()}
        theirs = {f"./{p.relative_to(built).as_posix()}": p for p in built.rglob("*")
                  if p.is_file()}
        if set(mine) != set(theirs):
            extra = sorted(set(theirs) - set(mine))
            absent = sorted(set(mine) - set(theirs))
            faults.append("build/vps-stage/public holds a different file set"
                          + (f" (extra: {', '.join(extra[:3])})" if extra else "")
                          + (f" (missing: {', '.join(absent[:3])})" if absent else ""))
        else:
            stale = [rel for rel, src in mine.items()
                     if src.read_bytes() != theirs[rel].read_bytes()]
            if stale:
                faults.append("build/vps-stage/public holds old bytes for "
                              + ", ".join(stale[:3]))
    shipped = WORKER_BUNDLE if WORKER_BUNDLE.is_file() else WORKER
    hosted = VPS_STAGE / "worker.js"
    if not hosted.is_file():
        faults.append("build/vps-stage/worker.js is missing")
    elif hosted.read_bytes() != shipped.read_bytes():
        faults.append(f"build/vps-stage/worker.js is not {shipped.name}")
    if not VPS_TARBALL.is_file():
        faults.append("build/loveriver-entangle-vps.tar.gz is missing")
    if faults:
        print("FAIL VPS bundle is stale")
        for line in faults:
            print(f"     {line}")
        print("     run: python build/make_vps_bundle.py")
    else:
        print("ok   VPS bundle holds this build/web and this worker")
    return faults, []


def check() -> int:
    """Report every place that disagrees with the bundle on disk."""
    print("bundle   build/web/assets/index-<12 hex>.js")
    faults: list[str] = []

    found = js_files()
    if len(found) != 1:
        print(f"FAIL found {len(found)} bundle(s) named index-<12 hex>.js in build/web/assets")
        for path in found:
            print(f"     {path.name}")
        return 1
    js = found[0]
    raw = js.read_bytes()
    digest = sha256(raw)
    print(f"         {js.name}  {len(raw):,} bytes  {digest[:16]}")

    if name_for(raw) != js.name:
        faults.append(f"{js.name}: the name says one hash, the bytes hash to {digest[:12]}")
        print(f"FAIL name is not the hash of the bytes; it should be {name_for(raw)}")

    page = PAGE.read_bytes()
    wanted = f"assets/{js.name}".encode()
    if page.count(wanted) != 1:
        faults.append(f"build/web/index.html requests the bundle {page.count(wanted)} time(s)")
        print(f"FAIL index.html does not request /{wanted.decode()} exactly once")
    else:
        print(f"ok   index.html requests /{wanted.decode()}")

    pins = pinned()
    want = [p.relative_to(ROOT).as_posix() for p in expected_pins(js)]
    for rel in want:
        path = ROOT / rel
        if rel not in pins:
            faults.append(f"{rel}: not pinned in .github/check_shell_bytes.py")
            print(f"FAIL {rel} is not pinned")
            continue
        if not path.is_file():
            faults.append(f"{rel}: pinned but missing")
            print(f"FAIL {rel} is pinned but missing")
            continue
        got = sha256(path.read_bytes())
        if pins[rel] != got:
            faults.append(f"{rel}: pin is {pins[rel][:16]}, bytes are {got[:16]}")
            print(f"FAIL {rel} pin says {pins[rel][:16]}, bytes hash to {got[:16]}")
    extra = sorted(set(pins) - set(want))
    for rel in extra:
        faults.append(f"{rel}: pinned but no longer part of the page")
        print(f"FAIL {rel} is pinned and should not be")
    if not extra and all(rel in pins for rel in want):
        print(f"ok   check_shell_bytes.py pins all {len(want)} files at their bytes")

    whitelist = WHITELIST.read_bytes()
    if f"!/build/web/assets/{js.name}".encode() not in whitelist:
        faults.append(f".gitignore does not unignore build/web/assets/{js.name}")
        print(f"FAIL .gitignore does not track build/web/assets/{js.name}")
    else:
        print("ok   .gitignore tracks the bundle")
    stale = {m for m in re.findall(r"index-[0-9a-f]{12}", whitelist.decode("utf-8", "replace"))}
    stale.discard(js.name[:-3])
    for name in sorted(stale):
        faults.append(f".gitignore still names {name}.js")
        print(f"FAIL .gitignore still names {name}.js")

    worker_check = WORKER_CHECK.read_text(encoding="utf-8", errors="replace")
    if f"assets/{js.name}" not in worker_check:
        faults.append(f"build/check_site_worker.mjs does not request /assets/{js.name}")
        print(f"FAIL check_site_worker.mjs never requests /assets/{js.name}")
    else:
        print("ok   check_site_worker.mjs requests the bundle")
    stale = {m for m in ANY_JS_NAME.findall(worker_check)} - {js.name}
    for name in sorted(stale):
        faults.append(f"build/check_site_worker.mjs still names {name}")
        print(f"FAIL check_site_worker.mjs still names {name}")

    runbook = RUNBOOK.read_text(encoding="utf-8", errors="replace")
    if f"assets/{js.name}" not in runbook:
        faults.append(f"RUNBOOK.md does not name assets/{js.name}")
        print(f"FAIL RUNBOOK.md does not name assets/{js.name}")
    row = re.search(rf"\| `assets/{re.escape(js.name)}` \| ([\d,]+) \| `([0-9a-f]{{64}})` \|",
                    runbook)
    if row is None:
        faults.append(f"RUNBOOK.md has no pinned row for assets/{js.name}")
        print(f"FAIL RUNBOOK.md has no pinned row for assets/{js.name}")
    else:
        size = int(row.group(1).replace(",", ""))
        if size != len(raw) or row.group(2) != digest:
            faults.append(f"RUNBOOK.md row says {row.group(1)} bytes {row.group(2)[:16]}, "
                          f"file is {len(raw):,} bytes {digest[:16]}")
            print(f"FAIL RUNBOOK.md row says {row.group(1)} bytes {row.group(2)[:16]}")
        else:
            print("ok   RUNBOOK.md names the bundle, its size and its sha256")
    stale = {m for m in ANY_JS_NAME.findall(runbook)} - {js.name}
    for name in sorted(stale):
        faults.append(f"RUNBOOK.md still names {name}")
        print(f"FAIL RUNBOOK.md still names {name}")

    faults += check_stage()
    vps_faults, notes = check_vps(js)
    faults += vps_faults
    for line in notes:
        print(f"note {line}")

    print()
    if faults:
        print(f"{len(faults)} place(s) disagree with the bundle; "
              "a patch run would have to guess which side is right")
        print("fix them, or restage with: python build/patch_shell.py --replace 'a=b'")
        return 1
    print("the page, the pins, the runbook and the bundles all name one bundle")
    return 0


def rewrite_pins(js: pathlib.Path) -> None:
    """Point every pin at the files as they are now."""

    def swap(match: re.Match) -> str:
        indent, rel, _old = match.groups()
        path = ROOT / rel
        return f'{indent}"{rel}": "{sha256(path.read_bytes())}",'

    text = PINS.read_text(encoding="utf-8")
    head, sep, rest = text.partition("PINNED = {")
    body, tail = rest.split("}", 1)
    PINS.write_text(head + sep + PIN_LINE.sub(swap, body) + "}" + tail, encoding="utf-8")


def rename_pin(old: str, new: str) -> None:
    text = PINS.read_text(encoding="utf-8")
    needle = f'"build/web/assets/{old}"'
    if needle not in text:
        raise SystemExit(f"FAIL .github/check_shell_bytes.py does not pin {old}")
    PINS.write_text(text.replace(needle, f'"build/web/assets/{new}"'), encoding="utf-8")


def patch(replacements: list[tuple[str, str]]) -> int:
    print("bundle   checking the tree before writing")
    if check() != 0:
        print("\nnothing written: fix the drift above first")
        return 1

    js = js_files()[0]
    raw = js.read_bytes()
    text = raw.decode("utf-8")
    for old, new in replacements:
        hits = text.count(old)
        if hits == 0:
            return die(f"{old!r} appears nowhere in {js.name}; nothing was written")
        text = text.replace(old, new)
        print(f"patched  {hits} x {old!r} -> {new!r}")
    changed = text.encode("utf-8")
    if changed == raw:
        return die("the replacements changed nothing; nothing was written")

    new_name = name_for(changed)
    new_path = ASSETS / new_name
    new_path.write_bytes(changed)
    if new_path != js:
        js.unlink()
    print(f"renamed  {js.name} -> {new_name}  ({len(changed):,} bytes)")

    page = PAGE.read_bytes()
    before = f"assets/{js.name}".encode()
    if page.count(before) != 1:
        return die("index.html no longer requests the old bundle once; fix it by hand")
    PAGE.write_bytes(page.replace(before, f"assets/{new_name}".encode()))
    print("updated  build/web/index.html")

    whitelist = WHITELIST.read_bytes()
    needle = f"!/build/web/assets/{js.name}".encode()
    if whitelist.count(needle) != 1:
        return die(".gitignore no longer whitelists the old bundle once; fix it by hand")
    WHITELIST.write_bytes(whitelist.replace(needle, f"!/build/web/assets/{new_name}".encode()))
    print("updated  .gitignore")

    rename_pin(js.name, new_name)
    rewrite_pins(new_path)
    print("updated  .github/check_shell_bytes.py")

    worker_check = WORKER_CHECK.read_text(encoding="utf-8")
    WORKER_CHECK.write_text(worker_check.replace(js.name, new_name), encoding="utf-8")
    print("updated  build/check_site_worker.mjs")

    runbook = RUNBOOK.read_text(encoding="utf-8")
    runbook = runbook.replace(f"assets/{js.name}", f"assets/{new_name}")
    digest = sha256(changed)
    row = re.compile(rf"\| `assets/{re.escape(new_name)}` \| [\d,]+ \| `[0-9a-f]{{64}}` \|")
    if not row.search(runbook):
        return die(f"RUNBOOK.md has no pinned row for assets/{new_name}")
    runbook = row.sub(f"| `assets/{new_name}` | {len(changed):,} | `{digest}` |", runbook)
    RUNBOOK.write_text(runbook, encoding="utf-8")
    print("updated  RUNBOOK.md")

    done = run(sys.executable, str(MAKE_SITE))
    if done.returncode != 0:
        print((done.stdout + done.stderr)[-2000:])
        return die("the staged tree did not rebuild")
    print("staged   build/site-loveriver-entangle")

    done = run(sys.executable, str(MAKE_VPS))
    if done.returncode != 0:
        print((done.stdout + done.stderr)[-2000:])
        return die("the VPS bundle did not rebuild")
    print("bundled  build/loveriver-entangle-vps.tar.gz")

    print()
    return check()


def main() -> int:
    ap = argparse.ArgumentParser(
        description="Patch the saved JS bundle and update every pin, the staged "
                    "tree and the VPS bundle.")
    ap.add_argument("--replace", action="append", default=[], metavar="OLD=NEW",
                    help="text to replace in the bundle; repeat for more patches")
    ap.add_argument("--check", action="store_true",
                    help="report drift and write nothing")
    args = ap.parse_args()

    if args.check and args.replace:
        return die("choose --check or --replace, not both")
    if args.check:
        return check()
    if not args.replace:
        ap.print_usage()
        return 2

    pairs: list[tuple[str, str]] = []
    for item in args.replace:
        if "=" not in item:
            return die(f"--replace {item!r} is not OLD=NEW")
        old, new = item.split("=", 1)
        if not old:
            return die("--replace needs text before the =")
        pairs.append((old, new))
    return patch(pairs)


if __name__ == "__main__":
    raise SystemExit(main())
