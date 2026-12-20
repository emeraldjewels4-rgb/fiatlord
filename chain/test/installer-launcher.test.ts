import assert from "node:assert/strict";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";

const LAUNCHER_SOURCE = fileURLToPath(
  new URL("../deploy/windows/installer-launcher.js", import.meta.url),
);

interface ParsedArgs {
  help: boolean;
  peers: string;
  feeWalletKey: string;
  feeBurnTask: boolean;
  noMine: boolean;
}

interface BuildArgumentOptions {
  script: string;
  directory: string;
  peers: string;
  feeWalletKey: string;
  feeBurnTask: boolean;
  noMine?: boolean;
}

interface Launcher {
  parseArgs(argv: string[]): ParsedArgs;
  normalizePeers(value: string): string;
  normalizeFeeWalletKey(value: string): string;
  buildArgument(options: BuildArgumentOptions): string;
}

// The chain package is ESM, so load a .cjs copy of the CommonJS launcher.
const launcherDir = await mkdtemp(join(tmpdir(), "installer-launcher-test-"));
after(() => rm(launcherDir, { recursive: true, force: true }));
const launcherCopy = join(launcherDir, "installer-launcher.cjs");
await copyFile(LAUNCHER_SOURCE, launcherCopy);
const launcher = createRequire(import.meta.url)(launcherCopy) as Launcher;

test("parseArgs returns defaults and parses --peers", () => {
  assert.deepEqual(launcher.parseArgs([]), {
    help: false,
    peers: "",
    feeWalletKey: "",
    feeBurnTask: false,
    noMine: false,
  });
  assert.equal(
    launcher.parseArgs(["--peers", "93.127.143.110:20100, 203.0.113.5:20100"]).peers,
    "93.127.143.110:20100,203.0.113.5:20100",
  );
  assert.equal(
    launcher.parseArgs(["--peers=93.127.143.110:20100"]).peers,
    "93.127.143.110:20100",
  );
  assert.equal(
    launcher.parseArgs(["-Peers", "93.127.143.110:20100"]).peers,
    "93.127.143.110:20100",
  );
});

test("parseArgs sets --fee-burn-task", () => {
  const options = launcher.parseArgs([
    "--peers",
    "93.127.143.110:20100",
    "--fee-burn-task",
  ]);
  assert.equal(options.help, false);
  assert.equal(options.peers, "93.127.143.110:20100");
  assert.equal(options.feeBurnTask, true);
  assert.equal(launcher.parseArgs(["-FeeBurnTask"]).feeBurnTask, true);
  assert.equal(launcher.parseArgs(["--fee-burn-task"]).feeBurnTask, true);
});

test("parseArgs parses --fee-wallet-key", () => {
  const path = "C:\\keys\\nightowl.json";
  assert.equal(launcher.parseArgs(["--fee-wallet-key", path]).feeWalletKey, path);
  assert.equal(launcher.parseArgs([`--fee-wallet-key=${path}`]).feeWalletKey, path);
  assert.equal(launcher.parseArgs(["-FeeWalletKey", path]).feeWalletKey, path);
  const options = launcher.parseArgs(["--fee-wallet-key", path, "--fee-burn-task"]);
  assert.equal(options.feeWalletKey, path);
  assert.equal(options.feeBurnTask, true);
});

test("parseArgs handles --help", () => {
  for (const flag of ["--help", "-h", "/?"]) {
    assert.deepEqual(launcher.parseArgs([flag]), {
      help: true,
      peers: "",
      feeWalletKey: "",
      feeBurnTask: false,
      noMine: false,
    });
  }
});

test("parseArgs sets --no-mine", () => {
  assert.equal(launcher.parseArgs(["--no-mine"]).noMine, true);
  assert.equal(launcher.parseArgs(["-NoMine"]).noMine, true);
  assert.equal(launcher.parseArgs([]).noMine, false);
});

test("parseArgs rejects invalid peers", () => {
  const cases: [string, string[], RegExp][] = [
    ["missing value", ["--peers"], /--peers requires a comma-separated host:port list/],
    ["option as value", ["--peers", "--fee-burn-task"], /--peers requires a comma-separated host:port list/],
    ["empty list", ["--peers="], /--peers requires a comma-separated host:port list/],
    ["empty entry", ["--peers", "93.127.143.110:20100,,203.0.113.5:20100"], /empty peer entry/],
    ["missing port", ["--peers", "93.127.143.110"], /invalid peer/],
    ["port zero", ["--peers", "93.127.143.110:0"], /invalid port/],
    ["port too large", ["--peers", "93.127.143.110:65536"], /invalid port/],
    ["bad host", ["--peers", "bad host:20100"], /invalid peer/],
  ];
  for (const [name, argv, error] of cases) {
    assert.throws(() => launcher.parseArgs(argv), error, name);
  }
});

test("parseArgs rejects invalid --fee-wallet-key", () => {
  const missing = /--fee-wallet-key requires a path to nightowl.json/;
  const invalid = /invalid --fee-wallet-key value/;
  const cases: [string, string[], RegExp][] = [
    ["missing value", ["--fee-wallet-key"], missing],
    ["option as value", ["--fee-wallet-key", "--fee-burn-task"], missing],
    ["empty value", ["--fee-wallet-key="], missing],
    ["quote in path", ["--fee-wallet-key", 'C:\\keys\\bad"name.json'], invalid],
    ["newline in path", ["--fee-wallet-key=C:\\keys\\bad\nname.json"], invalid],
  ];
  for (const [name, argv, error] of cases) {
    assert.throws(() => launcher.parseArgs(argv), error, name);
  }
});

test("normalizeFeeWalletKey trims and validates paths", () => {
  assert.equal(
    launcher.normalizeFeeWalletKey("  C:\\keys\\nightowl.json  "),
    "C:\\keys\\nightowl.json",
  );
  assert.throws(() => launcher.normalizeFeeWalletKey(""), /requires a path to nightowl.json/);
  assert.throws(() => launcher.normalizeFeeWalletKey("   "), /requires a path to nightowl.json/);
  assert.throws(() => launcher.normalizeFeeWalletKey('C:\\keys\\a"b.json'), /invalid --fee-wallet-key value/);
  assert.throws(() => launcher.normalizeFeeWalletKey("C:\\keys\\a\rb.json"), /invalid --fee-wallet-key value/);
});

test("buildArgument passes options to install-service.ps1", () => {
  const base = {
    script: "C:\\pkg\\install-service.ps1",
    directory: "C:\\pkg",
    peers: "",
    feeWalletKey: "",
    feeBurnTask: false,
  };
  assert.equal(
    launcher.buildArgument(base),
    '-NoProfile -ExecutionPolicy Bypass -File "C:\\pkg\\install-service.ps1" -SourceRoot "C:\\pkg" -OpenFirewall',
  );
  assert.equal(
    launcher.buildArgument({
      ...base,
      peers: "93.127.143.110:20100",
      feeWalletKey: "C:\\keys\\nightowl.json",
      feeBurnTask: true,
    }),
    '-NoProfile -ExecutionPolicy Bypass -File "C:\\pkg\\install-service.ps1" -SourceRoot "C:\\pkg" -OpenFirewall -Peers "93.127.143.110:20100" -FeeWalletKey "C:\\keys\\nightowl.json" -FeeBurnTask',
  );
  assert.equal(
    launcher.buildArgument({ ...base, noMine: true }),
    '-NoProfile -ExecutionPolicy Bypass -File "C:\\pkg\\install-service.ps1" -SourceRoot "C:\\pkg" -OpenFirewall -NoMine',
  );
});

test("normalizePeers trims, joins, and validates peers", () => {
  assert.equal(
    launcher.normalizePeers(" 93.127.143.110:20100 , node-1.example.com:20100 "),
    "93.127.143.110:20100,node-1.example.com:20100",
  );
  assert.equal(launcher.normalizePeers("93.127.143.110:65535"), "93.127.143.110:65535");
  assert.throws(() => launcher.normalizePeers(""), /requires a comma-separated host:port list/);
  assert.throws(() => launcher.normalizePeers("   "), /requires a comma-separated host:port list/);
  assert.throws(() => launcher.normalizePeers("93.127.143.110:20100,"), /empty peer entry/);
  assert.throws(() => launcher.normalizePeers(":20100"), /invalid peer/);
  assert.throws(() => launcher.normalizePeers("93.127.143.110:99999"), /invalid port/);
});
