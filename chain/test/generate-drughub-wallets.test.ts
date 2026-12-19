import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Wallet } from "ethers";
import { Chain } from "../src/chain.ts";
import { defaultConfig } from "../src/config.ts";
import { addressFromPublicKey, publicKeyFromPrivate } from "../src/crypto.ts";
import { chainAddressOfEthAddress } from "../src/evm-address.ts";
import { MAX_EMPTY_SECONDS, REFILL_TIMER_MS, UNIT } from "../src/fill-wallets.ts";
import { silentLogger } from "../src/log.ts";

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

async function assertNoPrivateKeyLeak(
  outDir: string,
  output: string,
  keys: Set<string>,
): Promise<void> {
  const sources: [string, string][] = [
    ["stdout and stderr", output],
    ["index.csv", await readFile(join(outDir, "index.csv"), "utf8")],
    ["summary.json", await readFile(join(outDir, "summary.json"), "utf8")],
  ];
  for (const [name, text] of sources) {
    assert.equal(text.includes("privateKey"), false, `${name} must not mention privateKey`);
    for (const key of keys) {
      assert.equal(text.includes(key), false, `${name} must not include a private key`);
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
  await assertNoPrivateKeyLeak(outDir, stdout + stderr, keys);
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

test("reopened saved chain matches every index row balance and total supply independently", async (t) => {
  const outDir = await mkdtemp(join(tmpdir(), "drughub-generator-reopen-test-"));
  t.after(() => rm(outDir, { recursive: true, force: true }));

  await execFileAsync(
    process.execPath,
    [
      "scripts/generate-drughub-wallets.mjs",
      "--out",
      outDir,
      "--batch",
      "2",
      "--counts",
      "2,1,1,1,3",
    ],
    { cwd: CHAIN_DIR, timeout: 120_000, maxBuffer: 5 * 1024 * 1024 },
  );

  // Read only public outputs and the saved block file. Do not use summary.json
  // for expected values; compute them from the index rows, the generator's
  // faucet buffer, and the block count.
  const FAUCET_BUFFER = 1_000n * UNIT;
  const indexLines = (await readFile(join(outDir, "index.csv"), "utf8")).trim().split("\n");
  const headers = indexLines[0]!.split(",");
  const rows = indexLines.slice(1).map((line) => {
    const cells = line.split(",");
    assert.equal(cells.length, headers.length, `index row column count: ${line}`);
    return Object.fromEntries(headers.map((header, position) => [header, cells[position]!])) as {
      role: string;
      nightowl_address: string;
      evm_chain_address: string;
      amount_nightowl: string;
    };
  });
  assert.equal(rows.length, 2 + 1 + 1 + 1 + 3 + 1, "wallet rows plus the faucet row");
  assert.equal(rows.filter((row) => row.role === "faucet").length, 1, "one faucet row");

  const blocksLines = (await readFile(join(outDir, "chain", "blocks.jsonl"), "utf8"))
    .trim()
    .split("\n");
  const savedHeight = blocksLines.length - 1;
  const genesis = JSON.parse(blocksLines[0]!) as {
    header: { chainId: string; timestamp: number; difficulty: number };
  };
  const faucetRow = rows.find((row) => row.role === "faucet")!;
  let totalTarget = 0n;
  for (const row of rows) {
    if (row.role !== "faucet") totalTarget += parseUnits(row.amount_nightowl) * 2n;
  }
  const expectedAllocation = totalTarget + FAUCET_BUFFER;
  const expectedTotalSupply = expectedAllocation + BigInt(savedHeight) * UNIT;

  const config = defaultConfig();
  config.chainId = genesis.header.chainId;
  config.dataDir = join(outDir, "chain");
  config.genesis = {
    ...config.genesis,
    timestamp: genesis.header.timestamp,
    difficulty: genesis.header.difficulty,
    minDifficulty: 1,
    blockTimeMs: 1_000,
    retargetInterval: 1_000_000,
    blockReward: UNIT.toString(),
    halvingInterval: 0,
    allocations: [
      {
        address: faucetRow.nightowl_address,
        amount: expectedAllocation.toString(),
      },
    ],
  };

  const chain = await Chain.open(config, { log: silentLogger });
  try {
    assert.equal(chain.height, savedHeight, "reopened chain height matches the saved blocks");
    assert.ok(savedHeight > 0, "the saved chain must include mined blocks");
    for (const row of rows) {
      const nightowlBalance = chain.stateView.balance(row.nightowl_address);
      const evmChainBalance = chain.stateView.balance(row.evm_chain_address);
      if (row.role === "faucet") {
        assert.equal(
          nightowlBalance,
          FAUCET_BUFFER + BigInt(savedHeight) * UNIT,
          "faucet row NIGHTOWL balance",
        );
        assert.equal(evmChainBalance, 0n, "faucet row EVM chain balance");
      } else {
        const expected = parseUnits(row.amount_nightowl);
        assert.equal(nightowlBalance, expected, `${row.role} ${row.nightowl_address} NIGHTOWL balance`);
        assert.equal(evmChainBalance, expected, `${row.role} ${row.evm_chain_address} EVM chain balance`);
      }
    }
    assert.equal(chain.stateView.totalSupply(), expectedTotalSupply, "reopened chain total supply");
  } finally {
    await chain.close();
  }
});

test("derives every saved NIGHTOWL and EVM address and checks unique keys and addresses", async (t) => {
  const outDir = await mkdtemp(join(tmpdir(), "drughub-generator-keys-test-"));
  t.after(() => rm(outDir, { recursive: true, force: true }));

  await execFileAsync(
    process.execPath,
    [
      "scripts/generate-drughub-wallets.mjs",
      "--out",
      outDir,
      "--batch",
      "3",
      "--counts",
      "3,2,1,1,5",
    ],
    { cwd: CHAIN_DIR, timeout: 120_000, maxBuffer: 5 * 1024 * 1024 },
  );

  const repoRoot = resolve(CHAIN_DIR, "..");
  const lines = (await readFile(join(outDir, "index.csv"), "utf8")).trim().split("\n");
  const headers = lines[0]!.split(",");
  const rows = lines.slice(1).map((line) => {
    const cells = line.split(",");
    assert.equal(cells.length, headers.length, `index row column count: ${line}`);
    return Object.fromEntries(headers.map((header, position) => [header, cells[position]!])) as {
      role: string;
      label: string;
      nightowl_address: string;
      nightowl_file: string;
      evm_address: string;
      evm_file: string;
      evm_chain_address: string;
    };
  });
  assert.equal(rows.length, 3 + 2 + 1 + 1 + 5 + 1, "wallet rows plus the faucet row");

  function addUnique(set: Set<string>, value: string, label: string): void {
    const before = set.size;
    set.add(value);
    assert.equal(set.size, before + 1, `duplicate ${label}`);
  }

  const allKeys = new Set<string>();
  const nightowlAddresses = new Set<string>();
  const evmAddresses = new Set<string>();
  const evmChainAddresses = new Set<string>();
  const listedFiles = new Set<string>();

  for (const row of rows) {
    const nightowlPath = resolve(repoRoot, row.nightowl_file);
    const evmPath = resolve(repoRoot, row.evm_file);
    assert.ok(nightowlPath.startsWith(outDir), `index NIGHTOWL file is inside the output: ${row.nightowl_file}`);
    assert.ok(evmPath.startsWith(outDir), `index EVM file is inside the output: ${row.evm_file}`);
    listedFiles.add(nightowlPath);
    listedFiles.add(evmPath);

    const nightowl = JSON.parse(await readFile(nightowlPath, "utf8")) as {
      address?: unknown;
      publicKey?: unknown;
      privateKey?: unknown;
    };
    assert.equal(typeof nightowl.privateKey, "string", `${row.label} NIGHTOWL file has a private key`);
    assert.equal(typeof nightowl.publicKey, "string", `${row.label} NIGHTOWL file has a public key`);
    const nightowlPublicKey = publicKeyFromPrivate(nightowl.privateKey as string);
    assert.equal(nightowl.publicKey, nightowlPublicKey, `${row.label} saved NIGHTOWL public key`);
    const nightowlAddress = addressFromPublicKey(nightowlPublicKey);
    assert.equal(nightowl.address, nightowlAddress, `${row.label} saved NIGHTOWL address`);
    assert.equal(nightowlAddress, row.nightowl_address, `${row.label} index NIGHTOWL address`);

    const evm = JSON.parse(await readFile(evmPath, "utf8")) as {
      address?: unknown;
      privateKey?: unknown;
    };
    assert.equal(typeof evm.privateKey, "string", `${row.label} EVM file has a private key`);
    assert.match(evm.privateKey as string, /^0x[0-9a-fA-F]{64}$/, `${row.label} EVM private key format`);
    const evmWallet = new Wallet(evm.privateKey as string);
    assert.equal(evm.address, evmWallet.address, `${row.label} saved EVM address`);
    assert.equal(evmWallet.address, row.evm_address, `${row.label} index EVM address`);
    assert.equal(
      chainAddressOfEthAddress(evmWallet.address),
      row.evm_chain_address,
      `${row.label} index EVM chain address`,
    );

    addUnique(allKeys, nightowl.privateKey as string, `${row.label} NIGHTOWL private key`);
    addUnique(allKeys, (evm.privateKey as string).toLowerCase(), `${row.label} EVM private key`);
    addUnique(nightowlAddresses, nightowlAddress, `${row.label} NIGHTOWL address`);
    addUnique(evmAddresses, evmWallet.address.toLowerCase(), `${row.label} EVM address`);
    addUnique(
      evmChainAddresses,
      chainAddressOfEthAddress(evmWallet.address),
      `${row.label} EVM chain address`,
    );
  }

  assert.equal(allKeys.size, rows.length * 2, "one unique private key per NIGHTOWL and EVM wallet");
  assert.equal(nightowlAddresses.size, rows.length, "one unique NIGHTOWL address per row");
  assert.equal(evmAddresses.size, rows.length, "one unique EVM address per row");
  assert.equal(evmChainAddresses.size, rows.length, "one unique EVM chain address per row");

  const savedFiles = new Set<string>();
  async function collect(savedDir: string): Promise<void> {
    for (const entry of await readdir(savedDir, { withFileTypes: true })) {
      const path = join(savedDir, entry.name);
      if (entry.isDirectory()) {
        await collect(path);
      } else if (entry.name.endsWith(".json")) {
        savedFiles.add(path);
      }
    }
  }
  await collect(join(outDir, "nightowl"));
  await collect(join(outDir, "evm"));
  assert.deepEqual(
    [...savedFiles].sort(),
    [...listedFiles].sort(),
    "every saved wallet file must have an index row and every index file must exist",
  );
});

test("failed fill removes partial keys and leaves the output folder usable", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "drughub-generator-fail-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const outDir = join(root, "out");
  const args = [
    "scripts/generate-drughub-wallets.mjs",
    "--out",
    outDir,
    "--batch",
    "2",
    "--counts",
    "2,1,1,1,3",
  ];

  await assert.rejects(
    execFileAsync(process.execPath, args, {
      cwd: CHAIN_DIR,
      timeout: 60_000,
      maxBuffer: 5 * 1024 * 1024,
      env: { ...process.env, DRUGHUB_GENERATOR_TEST_FAIL_FILL: "1" },
    }),
    (error: Error & { code?: number; stderr?: string }) => {
      assert.equal(error.code, 1, "failed fill: exit code");
      assert.match(error.stderr ?? "", /simulated fill failure/, "failed fill: error message");
      return true;
    },
  );
  await assert.rejects(stat(outDir), { code: "ENOENT" }, "failed fill must not leave the output directory");
  assert.deepEqual(await readdir(root), [], "failed fill must remove every staged key file and folder");

  // A later run into the same path must succeed; no keys or folders block it.
  await execFileAsync(process.execPath, args, {
    cwd: CHAIN_DIR,
    timeout: 120_000,
    maxBuffer: 5 * 1024 * 1024,
  });
  assert.equal((await readdir(join(outDir, "nightowl", "operators"))).length, 2);
  const summary = JSON.parse(await readFile(join(outDir, "summary.json"), "utf8")) as {
    fill: { blocksMined: number };
  };
  assert.ok(summary.fill.blocksMined > 0, "the retry must fill the chain");
  await assertSecretModes(outDir);
});

test("removes staged output when stopped by SIGINT or SIGTERM", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "drughub-generator-signal-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cases: [string, number][] = [
    ["SIGTERM", 143],
    ["SIGINT", 130],
  ];

  for (const [signal, expectedCode] of cases) {
    const outDir = join(root, `out-${signal}`);
    const child = spawn(
      process.execPath,
      [
        "scripts/generate-drughub-wallets.mjs",
        "--out",
        outDir,
        "--batch",
        "4",
        "--counts",
        "4,4,4,4,120",
      ],
      { cwd: CHAIN_DIR, stdio: "ignore" },
    );
    let exitResult: { code: number | null; signal: string | null } | null = null;
    const exited = new Promise<{ code: number | null; signal: string | null }>((resolve) => {
      child.on("exit", (code, exitSignal) => {
        exitResult = { code, signal: exitSignal };
        resolve(exitResult);
      });
    });

    const deadline = Date.now() + 20_000;
    let stagingDir: string | null = null;
    while (Date.now() < deadline && exitResult === null) {
      const entries = await readdir(root);
      for (const entry of entries) {
        if (!entry.startsWith(`out-${signal}.staging-`)) continue;
        try {
          await stat(join(root, entry, "chain", "blocks.jsonl"));
          stagingDir = join(root, entry);
        } catch {
          // Not filled yet; keep polling.
        }
      }
      if (stagingDir !== null) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.ok(stagingDir !== null, `${signal}: staging folder with a saved chain must exist before the signal`);
    child.kill(signal as NodeJS.Signals);
    let timer: NodeJS.Timeout | undefined;
    const result = await Promise.race([
      exited,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`${signal}: generator did not exit after signal`)),
          10_000,
        );
      }),
    ]);
    clearTimeout(timer);
    assert.equal(result.code, expectedCode, `${signal}: exit code`);
    assert.equal(result.signal, null, `${signal}: process exits from its handler`);
    await assert.rejects(stat(outDir), { code: "ENOENT" }, `${signal}: final output must not exist`);
    assert.deepEqual(await readdir(root), [], `${signal}: staged keys and folders must be removed`);
  }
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

test("rejects missing values after generator options before creating output", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "drughub-generator-missing-value-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cases: { name: string; args: (outDir: string) => string[]; error: RegExp }[] = [
    {
      name: "missing batch value",
      args: (outDir) => ["--out", outDir, "--batch"],
      error: /--batch requires a positive integer/,
    },
    {
      name: "missing counts value",
      args: (outDir) => ["--out", outDir, "--counts"],
      error: /--counts requires five comma-separated counts for operators,admins,deployment,treasury,users/,
    },
    {
      name: "missing operator amount value",
      args: (outDir) => ["--out", outDir, "--operator-amount"],
      error: /--operator-amount requires a NIGHTOWL amount/,
    },
    {
      name: "missing out value",
      args: () => ["--out"],
      error: /--out requires a directory path/,
    },
  ];

  for (const [index, scenario] of cases.entries()) {
    const outDir = join(root, `out-${index}`);
    const args = scenario.args(outDir);
    await assert.rejects(
      execFileAsync(
        process.execPath,
        ["scripts/generate-drughub-wallets.mjs", ...args],
        { cwd: CHAIN_DIR, timeout: 30_000, maxBuffer: 5 * 1024 * 1024 },
      ),
      (error: Error & { code?: number; stderr?: string }) => {
        assert.equal(error.code, 1, `${scenario.name}: exit code`);
        assert.match(error.stderr ?? "", scenario.error, scenario.name);
        return true;
      },
    );
    if (args.includes(outDir)) {
      await assert.rejects(stat(outDir), { code: "ENOENT" }, `${scenario.name}: must not create output`);
    }
  }
});

test("rejects unknown and duplicate generator flags before creating output", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "drughub-generator-flags-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cases: {
    name: string;
    args: (outDir: string) => string[];
    error: RegExp;
  }[] = [
    {
      name: "unknown long flag",
      args: (outDir) => ["--out", outDir, "--bogus", "1"],
      error: /unknown generator flag --bogus/,
    },
    {
      name: "unknown near-match flag",
      args: (outDir) => ["--out", outDir, "--batches", "1"],
      error: /unknown generator flag --batches/,
    },
    {
      name: "unknown short flag",
      args: (outDir) => ["--out", outDir, "-x"],
      error: /unexpected generator argument -x/,
    },
    {
      name: "duplicate out flag",
      args: (outDir) => ["--out", outDir, "--out", outDir],
      error: /duplicate generator flag --out/,
    },
    {
      name: "duplicate batch flag",
      args: (outDir) => ["--out", outDir, "--batch", "1", "--batch", "2"],
      error: /duplicate generator flag --batch/,
    },
    {
      name: "duplicate counts flag",
      args: (outDir) => [
        "--out",
        outDir,
        "--counts",
        "1,1,1,1,1",
        "--counts",
        "1,1,1,1,2",
      ],
      error: /duplicate generator flag --counts/,
    },
    {
      name: "duplicate operator amount flag",
      args: (outDir) => [
        "--out",
        outDir,
        "--operator-amount",
        "10",
        "--operator-amount",
        "20",
      ],
      error: /duplicate generator flag --operator-amount/,
    },
  ];

  for (const [index, scenario] of cases.entries()) {
    const outDir = join(root, `out-${index}`);
    const args = scenario.args(outDir);
    await assert.rejects(
      execFileAsync(
        process.execPath,
        ["scripts/generate-drughub-wallets.mjs", ...args],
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
    await assertNoPrivateKeyLeak(outDir, stdout + stderr, keys);
    await assertSecretModes(outDir);
  });
}
