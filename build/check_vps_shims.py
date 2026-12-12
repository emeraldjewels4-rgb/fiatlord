#!/usr/bin/env python3.12
"""Fail if build/site-loveriver-entangle.worker.js uses a D1/asset binding call that the
VPS shims in deploy/vps/ do not implement.

The self-hosted host (deploy/vps/server.mjs) runs the Worker unchanged and
supplies env.DB and env.ASSETS through sqlite-store.mjs and assets.mjs. Those
shims deliberately implement only the subset of the binding surface the Worker
uses today. A future Worker edit that calls a new method (e.g. env.DB.batch or
env.DB.exec) would build and deploy fine, but fail at runtime on the VPS with
"X is not a function" — invisible until the upstream dies and the carry path
runs.

This check makes that a CI failure instead. Run from the repository root:

    python build/check_vps_shims.py

Exit 0 when every binding call is covered, 1 otherwise.
"""

import pathlib
import re
import sys

ROOT = pathlib.Path(__file__).resolve().parents[1]
WORKER = ROOT / "build" / "site-loveriver-entangle.worker.js"
STAGED = ROOT / "build" / "vps-stage" / "worker.js"
# make_vps_bundle ships the esbuild bundle when it exists, so compare
# the staged copy with whichever file is actually shipped.
BUNDLE = ROOT / "build" / "site-loveriver-entangle.worker.bundle.js"
SHIPPED = BUNDLE if BUNDLE.is_file() else WORKER

SHIMS = {
    "DB": ROOT / "deploy" / "vps" / "sqlite-store.mjs",
    "ASSETS": ROOT / "deploy" / "vps" / "assets.mjs",
}

# Binding surface implemented by each shim. Update these when a shim gains a
# method; the existence check below fails if a listed method disappears.
SHIM_METHODS = {
    "DB": {"prepare", "bind", "run", "first", "all", "batch"},
    "ASSETS": {"fetch"},
}

# Methods that exist on every JS promise/result and are never the shim's job.
PROMISE_METHODS = {"then", "catch", "finally"}
# Common JS built-ins that may appear in chained calls; never binding calls.
STANDARD_METHODS = {
    "json", "text", "arrayBuffer", "blob", "formData", "clone",
    "map", "filter", "reduce", "forEach", "find", "some", "every",
    "push", "pop", "shift", "unshift", "slice", "splice", "concat",
    "includes", "indexOf", "join", "keys", "values", "entries", "flat",
    "flatMap", "sort", "reverse", "fill", "trim", "split", "replace",
    "replaceAll", "toLowerCase", "toUpperCase",     "startsWith", "endsWith", "charAt", "match", "toString", "valueOf", "get", "set", "has",
    "padStart", "padEnd", "toISOString",
    "clear", "digest", "timeout", "searchParams", "subtle",
}
LOOSE_ALLOWED = PROMISE_METHODS | STANDARD_METHODS | set().union(*SHIM_METHODS.values())


def discover_aliases(source: str, binding: str) -> set[str]:
    """Variable names assigned from env.<binding> / env?.<binding>."""
    return {m.group(1) for m in re.finditer(rf"(\w+)\s*=\s*env\??\.{binding}\b", source)}


def collect_direct(source: str, aliases: set[str], binding: str) -> set[str]:
    """Method names called directly on the binding or its aliases."""
    methods: set[str] = set()
    for m in re.finditer(rf"env\??\.{binding}\.(\w+)", source):
        methods.add(m.group(1))
    for alias in aliases:
        for m in re.finditer(rf"\b{re.escape(alias)}\??\.(\w+)", source):
            methods.add(m.group(1))
    return methods


def collect_chained(source: str) -> set[str]:
    return {m.group(1) for m in re.finditer(r"\)\.(\w+)\(", source)}


def main() -> int:
    print(f"python {sys.version.split()[0]}", flush=True)
    if sys.version_info[:2] != (3, 12):
        print(
            f"FAIL requires Python 3.12, got "
            f"{sys.version_info.major}.{sys.version_info.minor}"
        )
        return 1
    if not WORKER.exists():
        print(f"FAIL {WORKER}: not found")
        return 1

    source = WORKER.read_text()
    failed = 0

    # Existence check: every listed shim method must actually be defined there.
    for binding, shim_path in SHIMS.items():
        if not shim_path.exists():
            print(f"FAIL {shim_path}: shim not found")
            failed += 1
            continue
        shim_src = shim_path.read_text()
        missing = {m for m in SHIM_METHODS[binding] if m not in shim_src}
        if missing:
            print(f"FAIL {shim_path.name}: listed method(s) not found in shim: "
                  f"{', '.join(sorted(missing))}")
            failed += 1
        else:
            print(f"ok   {shim_path.name}: implements {', '.join(sorted(SHIM_METHODS[binding]))}")

    # Direct binding calls must all be implemented by the corresponding shim.
    for binding in SHIMS:
        aliases = discover_aliases(source, binding)
        direct = collect_direct(source, aliases, binding)
        implemented = SHIM_METHODS[binding]
        unknown = direct - implemented
        if unknown:
            failed += 1
            print(f"FAIL {binding}: worker calls method(s) the shim does not implement: "
                  f"{', '.join(sorted(unknown))}")
            print(f"     implemented: {', '.join(sorted(implemented))}")
            print(f"     aliases seen: {', '.join(sorted(aliases)) or '(none)'}")
        else:
            print(f"ok   {binding}: direct calls {sorted(direct) or '(none)'} all covered "
                  f"(aliases: {', '.join(sorted(aliases)) or 'none'})")

    # Chained calls: flag anything that is neither a known JS built-in nor a
    # shim-implemented binding method.
    chained = collect_chained(source)
    suspicious = chained - LOOSE_ALLOWED
    if suspicious:
        failed += 1
        print(f"FAIL chained: unrecognized method call(s) after a call expression: "
              f"{', '.join(sorted(suspicious))}")
        print("     verify the VPS shim supports each of these")
    else:
        print(f"ok   chained: {len(chained)} call(s), all recognized")

    # A staged copy that no longer matches the canonical worker is a stale
    # bundle: it would deploy code the checkout no longer has. That is a
    # failure, not a note -- check_vps_host.py rebuilds before booting, so a
    # stale tree here means something else produced it.
    if STAGED.exists():
        if STAGED.read_bytes() != SHIPPED.read_bytes():
            failed += 1
            print(f"FAIL {STAGED.relative_to(ROOT)} differs from "
                  f"{WORKER.relative_to(ROOT)}: stale bundle")
            print("     rebuild: python build/make_vps_bundle.py")
        else:
            print(f"ok   staged worker matches canonical")

    if failed:
        print(f"\n{failed} check(s) failed: the VPS bundle is stale, or the Worker "
              "uses a D1/asset binding call the shims do not implement.")
        return 1
    print("\nall VPS shim binding calls are covered")
    return 0


if __name__ == "__main__":
    sys.exit(main())
