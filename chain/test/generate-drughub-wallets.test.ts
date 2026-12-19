import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { REFILL_TIMER_MS, UNIT } from "../src/fill-wallets.ts";

const execFileAsync = promisify(execFile);
const CHAIN_DIR = fileURLToPath(new URL("..", import.meta.url));

function parseUnits(text: string): bigint {
  const match = /^(\d+)(?:\.(\d{1,8}))?$/.exec(text);
  if (!match) throw new Error(`invalid amount ${text}`);
  return BigInt(match[1]!) * UNIT + BigInt((match[2] ?? "").padEnd(8, "0"));
}

async function collectPrivateKeys(dir: string, keys: Set<string>): Promise<void> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      await collectPrivateKeys(path, keys);
    } else if (entry.name.endsWith(".json")) {
      const parsed = JSON.parse(await readFile(path, "utf8")) as { privateKey?: unknown };
      if (typeof parsed.privateKey === "string" && parsed.privateKey.length > 0) {
        keys.add(parsed.privateKey);
      }
    }
  }
}

test("generator refills wait at zero, skip wait on nonzero top-ups, and never halve past 100 blocks", async (t) => {
  const outDir = await mkdtemp(join(tmpdir(), "drughub-generator-test-"));
  t.after(() => rm(outDir, { recursive: true, force: true }));

  // One operator, 69 recipient entries, one entry per batch. Each batch spends
  // 19,999,999,998.02 NIGHTOWL; a 39,999,999,996.04 operator target empties every
  // second batch, so odd batches from 3 through 69 refill from zero, leaving a
  // nonzero final balance for one top-up that must skip the wait.
  const { stdout, stderr } = await execFileAsync(
    process.execPath,
    [
      "scripts/generate-drughub-wallets.mjs",
      "--out",
      outDir,
      "--batch",
      "1",
      "--counts",
      "1,1,1,1,66",
      "--operator-amount",
      "39999999996.04",
    ],
    { cwd: CHAIN_DIR, timeout: 120_000, maxBuffer: 5 * 1024 * 1024 },
  );

  const summary = JSON.parse(await readFile(join(outDir, "summary.json"), "utf8")) as {
    fill: {
      batchEntries: number;
      halvingInterval: number;
      blocksMined: number;
      operatorRefills: number;
      faucetTransfers: number;
      zeroBalanceWaits: number;
      nonzeroTopUps: number;
      refillTimerMs: number;
      faucetAllocation: string;
      totalSupply: string;
    };
  };
  const fill = summary.fill;

  assert.equal(fill.batchEntries, 1);
  assert.equal(fill.halvingInterval, 0);
  assert.ok(fill.blocksMined > 100, `expected more than 100 blocks, got ${fill.blocksMined}`);
  assert.ok(fill.operatorRefills > 0, "operator refills must run");
  assert.ok(fill.faucetTransfers > fill.operatorRefills, "faucet must refill operators");
  assert.equal(fill.refillTimerMs, REFILL_TIMER_MS);
  assert.ok(fill.zeroBalanceWaits > 0, "refills from a zero operator balance must wait");
  assert.ok(fill.nonzeroTopUps > 0, "nonzero operator top-ups must skip the wait");

  const rewards = parseUnits(fill.totalSupply) - parseUnits(fill.faucetAllocation);
  assert.equal(
    rewards,
    BigInt(fill.blocksMined) * UNIT,
    "every block past 100 must pay the full 1 NIGHTOWL reward",
  );
  const keys = new Set<string>();
  await collectPrivateKeys(outDir, keys);
  assert.ok(keys.size > 0, "expected generated private keys to check");
  const output = stdout + stderr;
  for (const key of keys) {
    assert.equal(output.includes(key), false, "generator output must not include a private key");
  }
  assert.equal(output.includes("privateKey"), false);
});
