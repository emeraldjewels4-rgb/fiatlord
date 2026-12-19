import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { MAX_EMPTY_SECONDS, REFILL_TIMER_MS, UNIT } from "../src/fill-wallets.ts";

const execFileAsync = promisify(execFile);
const CHAIN_DIR = fileURLToPath(new URL("..", import.meta.url));
const RUN_FULL_SCALE = process.env.DRUGHUB_FULL_GENERATOR_TEST === "1";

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

async function assertSecretModes(outDir: string): Promise<void> {
  let walletFiles = 0;
  async function walk(dir: string): Promise<void> {
    assert.equal((await stat(dir)).mode & 0o777, 0o700, `key directory ${dir} must be mode 0700`);
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(path);
      } else if (entry.name.endsWith(".json")) {
        assert.equal((await stat(path)).mode & 0o777, 0o600, `wallet file ${path} must be mode 0600`);
        walletFiles += 1;
      }
    }
  }
  for (const root of ["nightowl", "evm"]) {
    await walk(join(outDir, root));
  }
  assert.ok(walletFiles > 0, "expected generated wallet files to check");
}

test("generator refills wait at zero, skip wait on nonzero top-ups, and never halve past 100 blocks", async (t) => {
  const outDir = await mkdtemp(join(tmpdir(), "drughub-generator-test-"));
  t.after(() => rm(outDir, { recursive: true, force: true }));

  // One operator, 69 recipient entries, one entry per batch. Each batch spends
  // 19,999,999,998.02 NIGHTOWL; a 39,999,999,996.04 operator target empties every
  // second batch, so 34 refills on odd batches 3 through 69 wait from zero,
  // leaving a nonzero final balance for one top-up that must skip the wait.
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
      finalOperatorTopUps: number;
      faucetTransfers: number;
      operatorTransfers: number;
      zeroBalanceWaits: number;
      nonzeroTopUps: number;
      zeroBalanceWaitMs: number;
      maxZeroBalanceWaitMs: number;
      refillTimerMs: number;
      faucetAllocation: string;
      totalSupply: string;
    };
  };
  const fill = summary.fill;

  assert.equal(fill.batchEntries, 1);
  assert.equal(fill.halvingInterval, 0);
  assert.equal(fill.blocksMined, 105);
  assert.equal(fill.operatorRefills, 34);
  assert.equal(fill.finalOperatorTopUps, 1);
  assert.equal(fill.faucetTransfers, 37);
  assert.equal(fill.operatorTransfers, 138);
  assert.equal(fill.refillTimerMs, REFILL_TIMER_MS);
  assert.equal(fill.zeroBalanceWaits, 34);
  assert.equal(fill.nonzeroTopUps, 1);
  assert.ok(fill.zeroBalanceWaitMs > 0, "zero-balance refills must record real elapsed time");
  assert.ok(fill.zeroBalanceWaitMs >= fill.maxZeroBalanceWaitMs);
  assert.ok(fill.maxZeroBalanceWaitMs > 0, "the slowest zero-balance refill must record real elapsed time");
  assert.ok(
    fill.maxZeroBalanceWaitMs < MAX_EMPTY_SECONDS * 1000,
    `expected each real refill wait under one second, got ${fill.maxZeroBalanceWaitMs} ms`,
  );
  assert.ok(
    fill.zeroBalanceWaitMs < fill.zeroBalanceWaits * MAX_EMPTY_SECONDS * 1000,
    `expected total real refill waits under ${fill.zeroBalanceWaits} seconds, got ${fill.zeroBalanceWaitMs} ms`,
  );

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
  await assertSecretModes(outDir);
});

test("rotates operators across batches and groups refills per operator", async (t) => {
  const outDir = await mkdtemp(join(tmpdir(), "drughub-generator-rotation-test-"));
  t.after(() => rm(outDir, { recursive: true, force: true }));

  // Three operators and six recipients in batches of four. Batch 1 uses
  // operator-01 for two entries and operator-02/03 for one each; batch 2
  // continues with operator-02/03. A 1 NIGHTOWL operator target forces every
  // group to top up before each batch and at the end. Batch 1 sees a nonzero
  // 1 NIGHTOWL balance; batch 2 and the final top-ups see zero balances.
  const { stdout } = await execFileAsync(
    process.execPath,
    [
      "scripts/generate-drughub-wallets.mjs",
      "--out",
      outDir,
      "--batch",
      "4",
      "--counts",
      "3,2,1,1,2",
      "--operator-amount",
      "1",
    ],
    { cwd: CHAIN_DIR, timeout: 120_000, maxBuffer: 5 * 1024 * 1024 },
  );

  const summary = JSON.parse(await readFile(join(outDir, "summary.json"), "utf8")) as {
    fill: {
      batchEntries: number;
      blocksMined: number;
      operatorRefills: number;
      finalOperatorTopUps: number;
      faucetTransfers: number;
      operatorTransfers: number;
      zeroBalanceWaits: number;
      nonzeroTopUps: number;
      zeroBalanceWaitMs: number;
      maxZeroBalanceWaitMs: number;
    };
  };
  const fill = summary.fill;

  assert.equal(fill.batchEntries, 4);
  assert.equal(fill.blocksMined, 6);
  assert.equal(fill.operatorTransfers, 12);
  assert.equal(fill.operatorRefills, 5, "three operator groups in batch 1 and two in batch 2");
  assert.equal(fill.faucetTransfers, 14, "six operator fills, five refills, three final top-ups");
  assert.equal(fill.finalOperatorTopUps, 3);
  assert.equal(fill.zeroBalanceWaits, 5, "two batch 2 refills from zero plus three zero final top-ups");
  assert.equal(fill.nonzeroTopUps, 3, "three batch 1 refills top up nonzero operator balances");
  assert.ok(fill.zeroBalanceWaitMs > 0, "zero-balance refills must record real elapsed time");
  assert.ok(fill.maxZeroBalanceWaitMs > 0 && fill.maxZeroBalanceWaitMs < MAX_EMPTY_SECONDS * 1000);
  assert.match(stdout, /batch 001-004: 4 wallet pairs filled in block \d+ \(3 operator refills\)/);
  assert.match(stdout, /batch 005-006: 2 wallet pairs filled in block \d+ \(2 operator refills\)/);
  for (const label of ["operator-01", "operator-02", "operator-03"]) {
    assert.ok(stdout.includes(label), `expected ${label} in generator output`);
  }
  await assertSecretModes(outDir);
});

test("rejects invalid generator flags before creating output", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "drughub-generator-invalid-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const batchError = /--batch must be a positive integer/;
  const countsError = /--counts must list non-negative integers for operators,admins,deployment,treasury,users with at least one operator/;
  const cases: { name: string; args: string[]; error: RegExp }[] = [
    { name: "zero batch", args: ["--batch", "0"], error: batchError },
    { name: "negative batch", args: ["--batch", "-1"], error: batchError },
    { name: "fractional batch", args: ["--batch", "1.5"], error: batchError },
    { name: "non-numeric batch", args: ["--batch", "many"], error: batchError },
    { name: "wrong counts length", args: ["--counts", "1,1,1,1"], error: countsError },
    { name: "negative count", args: ["--counts", "1,-1,1,1,1"], error: countsError },
    { name: "fractional count", args: ["--counts", "1,2.5,1,1,1"], error: countsError },
    { name: "non-numeric count", args: ["--counts", "1,abc,1,1,1"], error: countsError },
    { name: "no operators", args: ["--counts", "0,1,1,1,1"], error: countsError },
    { name: "negative operator amount", args: ["--operator-amount", "-1"], error: /invalid NIGHTOWL amount -1/ },
    { name: "too many amount decimals", args: ["--operator-amount", "1.000000001"], error: /invalid NIGHTOWL amount 1\.000000001/ },
    { name: "non-numeric operator amount", args: ["--operator-amount", "abc"], error: /invalid NIGHTOWL amount abc/ },
  ];

  for (const [index, scenario] of cases.entries()) {
    const outDir = join(root, `out-${index}`);
    await assert.rejects(
      execFileAsync(
        process.execPath,
        ["scripts/generate-drughub-wallets.mjs", "--out", outDir, ...scenario.args],
        { cwd: CHAIN_DIR, timeout: 30_000, maxBuffer: 5 * 1024 * 1024 },
      ),
      (error: Error & { code?: number; stderr?: string }) => {
        assert.equal(error.code, 1, `${scenario.name}: exit code`);
        assert.match(error.stderr ?? "", scenario.error, scenario.name);
        return true;
      },
    );
    await assert.rejects(stat(outDir), { code: "ENOENT" }, `${scenario.name}: must not create output`);
  }
});

if (RUN_FULL_SCALE) {
  test("full-scale default generator fills 6 operators and 690 wallet pairs", async (t) => {
    const outDir = await mkdtemp(join(tmpdir(), "drughub-generator-full-test-"));
    t.after(() => rm(outDir, { recursive: true, force: true }));

    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      ["scripts/generate-drughub-wallets.mjs", "--out", outDir],
      { cwd: CHAIN_DIR, timeout: 240_000, maxBuffer: 5 * 1024 * 1024 },
    );

    const summary = JSON.parse(await readFile(join(outDir, "summary.json"), "utf8")) as {
      counts: {
        operators: number;
        admins: number;
        deployment: number;
        treasury: number;
        users: number;
        total: number;
        walletPairs: number;
        faucetWallets: number;
        nightowlWallets: number;
        evmWallets: number;
      };
      fill: {
        batchEntries: number;
        halvingInterval: number;
        refillTimerMs: number;
        filledNighowlWallets: number;
        filledEvmChainAddresses: number;
        blocksMined: number;
        operatorRefills: number;
        finalOperatorTopUps: number;
        faucetTransfers: number;
        operatorTransfers: number;
        transfers: number;
        zeroBalanceWaits: number;
        nonzeroTopUps: number;
        zeroBalanceWaitMs: number;
        maxZeroBalanceWaitMs: number;
        faucetAllocation: string;
        totalSupply: string;
      };
    };
    const fill = summary.fill;

    assert.deepEqual(summary.counts, {
      operators: 6,
      admins: 6,
      deployment: 6,
      treasury: 6,
      users: 666,
      total: 690,
      walletPairs: 690,
      faucetWallets: 1,
      nightowlWallets: 691,
      evmWallets: 691,
    });
    assert.equal(fill.batchEntries, 24);
    assert.equal(fill.halvingInterval, 0);
    assert.equal(fill.refillTimerMs, REFILL_TIMER_MS);
    assert.equal(fill.filledNighowlWallets, 690);
    assert.equal(fill.filledEvmChainAddresses, 690);
    assert.equal(fill.blocksMined, 59);
    assert.equal(fill.operatorRefills, 168);
    assert.equal(fill.finalOperatorTopUps, 6);
    assert.equal(fill.faucetTransfers, 186);
    assert.equal(fill.operatorTransfers, 1368);
    assert.equal(fill.transfers, 1554);
    assert.equal(fill.zeroBalanceWaits, 0);
    assert.equal(fill.nonzeroTopUps, 174);
    assert.equal(fill.zeroBalanceWaitMs, 0);
    assert.equal(fill.maxZeroBalanceWaitMs, 0);

    const rewards = parseUnits(fill.totalSupply) - parseUnits(fill.faucetAllocation);
    assert.equal(rewards, BigInt(fill.blocksMined) * UNIT);
    const keys = new Set<string>();
    await collectPrivateKeys(outDir, keys);
    assert.equal(keys.size, 1382, "six operators, 684 recipients and one faucet pair");
    const output = stdout + stderr;
    for (const key of keys) {
      assert.equal(output.includes(key), false, "generator output must not include a private key");
    }
    assert.equal(output.includes("privateKey"), false);
    await assertSecretModes(outDir);
  });
}
