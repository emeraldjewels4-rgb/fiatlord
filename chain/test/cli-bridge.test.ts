import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { FileBridgeStore } from "../src/bridge-store.ts";

const execFileAsync = promisify(execFile);
const CHAIN_DIR = fileURLToPath(new URL("..", import.meta.url));

interface StatusReport {
  readOnly: boolean;
  store: string;
  exists: boolean;
  reserved: string[];
  stuck: {
    mint: Array<{
      key: string;
      type: string;
      status: string;
      chainId: string;
      txHash: string;
      logIndex: number | null;
      reason: string;
    }>;
    release: Array<{
      key: string;
      type: string;
      status: string;
      chainId: string;
      txHash: string;
      logIndex: number | null;
      reason: string;
    }>;
  };
  unknown: Array<{ key: string; status: string; reason: string }>;
  counts: { reserved: number; stuckMint: number; stuckRelease: number; unknown: number };
}

test("bridge status lists reserved replay keys and stuck items without writes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bridge-status-"));
  const storePath = join(dir, "bridge-store.json");
  const mintKey = `mint:8453:0x${"11".repeat(32)}`;
  const releaseKey = `release:8453:0x${"22".repeat(32)}:2`;
  const unknownKey = "legacy-key";
  try {
    const store = new FileBridgeStore(storePath);
    assert.equal(store.reserve(mintKey), true);
    assert.equal(store.reserve(releaseKey), true);
    assert.equal(store.reserve(unknownKey), true);
    const before = readFileSync(storePath, "utf8");

    const { stdout } = await execFileAsync(
      process.execPath,
      ["src/cli.ts", "bridge", "status", "--store", storePath],
      { cwd: CHAIN_DIR },
    );
    const report = JSON.parse(stdout) as StatusReport;
    assert.equal(report.readOnly, true);
    assert.equal(report.store, storePath);
    assert.equal(report.exists, true);
    assert.deepEqual(report.reserved, [mintKey, releaseKey, unknownKey]);
    assert.deepEqual(report.counts, {
      reserved: 3,
      stuckMint: 1,
      stuckRelease: 1,
      unknown: 1,
    });
    assert.equal(report.stuck.mint.length, 1);
    assert.equal(report.stuck.mint[0]!.key, mintKey);
    assert.equal(report.stuck.mint[0]!.type, "mint");
    assert.equal(report.stuck.mint[0]!.status, "stuck");
    assert.equal(report.stuck.mint[0]!.chainId, "8453");
    assert.equal(report.stuck.mint[0]!.txHash, `0x${"11".repeat(32)}`);
    assert.equal(report.stuck.mint[0]!.logIndex, null);
    assert.equal(report.stuck.release.length, 1);
    assert.equal(report.stuck.release[0]!.key, releaseKey);
    assert.equal(report.stuck.release[0]!.type, "release");
    assert.equal(report.stuck.release[0]!.logIndex, 2);
    assert.equal(report.unknown.length, 1);
    assert.equal(report.unknown[0]!.key, unknownKey);
    assert.equal(report.unknown[0]!.status, "unknown");

    const alias = await execFileAsync(
      process.execPath,
      ["src/cli.ts", "bridge", "reconcile", "--store", storePath],
      { cwd: CHAIN_DIR },
    );
    assert.deepEqual(JSON.parse(alias.stdout), report);
    assert.equal(readFileSync(storePath, "utf8"), before);
    assert.equal(existsSync(`${storePath}.lock`), false);

    const missingPath = join(dir, "missing.json");
    const missing = await execFileAsync(
      process.execPath,
      ["src/cli.ts", "bridge", "status", "--store", missingPath],
      { cwd: CHAIN_DIR },
    );
    const missingReport = JSON.parse(missing.stdout) as StatusReport;
    assert.equal(missingReport.exists, false);
    assert.deepEqual(missingReport.reserved, []);
    assert.equal(missingReport.counts.reserved, 0);
    assert.equal(existsSync(missingPath), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("bridge CLI documents the read-only status command and requires a store", async () => {
  const help = await execFileAsync(process.execPath, ["src/cli.ts", "--help"], {
    cwd: CHAIN_DIR,
  });
  assert.match(help.stdout, /^  bridge status/m);
  assert.match(help.stdout, /--store <path>/);
  assert.match(help.stdout, /BRIDGE_STORE_PATH/);
  await assert.rejects(
    () =>
      execFileAsync(process.execPath, ["src/cli.ts", "bridge", "status"], {
        cwd: CHAIN_DIR,
        env: { ...process.env, BRIDGE_STORE_PATH: "" },
      }),
    /--store is required/,
  );
});
