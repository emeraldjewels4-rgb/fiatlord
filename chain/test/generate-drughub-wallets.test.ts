import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, cp, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Wallet } from "ethers";
import { Chain } from "../src/chain.ts";
import { defaultConfig, loadConfig } from "../src/config.ts";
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
  const candidates = new Set<string>();
  for (const key of keys) {
    candidates.add(key);
    candidates.add(key.toLowerCase());
    candidates.add(key.toUpperCase());
  }
  function containsKey(text: string): boolean {
    if (candidates.size <= 1000) {
      for (const key of candidates) if (text.includes(key)) return true;
      return false;
    }
    for (const match of text.matchAll(/(?:0x)?[0-9a-fA-F]{64}/g)) {
      const token = match[0];
      const bare = token.startsWith("0x") ? token.slice(2) : token;
      for (const value of [token, bare, token.toLowerCase(), bare.toLowerCase(), token.toUpperCase(), bare.toUpperCase()]) {
        if (candidates.has(value)) return true;
      }
    }
    for (const match of text.matchAll(/[1-9A-HJ-NP-Za-km-z]{40,}/g)) {
      const token = match[0];
      if (candidates.has(token) || candidates.has(token.toLowerCase()) || candidates.has(token.toUpperCase())) {
        return true;
      }
    }
    return false;
  }
  for (const [name, text] of sources) {
    assert.equal(text.includes("privateKey"), false, `${name} must not mention privateKey`);
    assert.equal(containsKey(text), false, `${name} must not include a private key`);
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

interface IndexRow {
  role: string;
  label: string;
  nightowl_address: string;
  nightowl_file: string;
  evm_address: string;
  evm_file: string;
  evm_chain_address: string;
  amount_nightowl: string;
}

async function readIndexRows(outDir: string): Promise<IndexRow[]> {
  const lines = (await readFile(join(outDir, "index.csv"), "utf8")).trim().split("\n");
  const headers = lines[0]!.split(",");
  return lines.slice(1).map((line) => {
    const cells = line.split(",");
    assert.equal(cells.length, headers.length, `index row column count: ${line}`);
    return Object.fromEntries(headers.map((header, position) => [header, cells[position]!])) as unknown as IndexRow;
  });
}

function addUnique(set: Set<string>, value: string, label: string): void {
  const before = set.size;
  set.add(value);
  assert.equal(set.size, before + 1, `duplicate ${label}`);
}

interface SavedKeyCheck {
  privateKeys: Set<string>;
  derivedNightowlAddresses: number;
  derivedEvmAddresses: number;
}

async function verifySavedWalletKeys(outDir: string, rows: IndexRow[]): Promise<SavedKeyCheck> {
  const repoRoot = resolve(CHAIN_DIR, "..");
  const allKeys = new Set<string>();
  const nightowlAddresses = new Set<string>();
  const evmAddresses = new Set<string>();
  const evmChainAddresses = new Set<string>();
  const listedFiles = new Set<string>();
  let derivedNightowlAddresses = 0;
  let derivedEvmAddresses = 0;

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
    derivedNightowlAddresses += 1;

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
    derivedEvmAddresses += 1;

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
  return { privateKeys: allKeys, derivedNightowlAddresses, derivedEvmAddresses };
}

async function verifyReopenedChainWithConfig(
  outDir: string,
  rows: IndexRow[],
  config: ReturnType<typeof defaultConfig>,
): Promise<void> {
  const FAUCET_BUFFER = 1_000n * UNIT;
  const blocksLines = (await readFile(join(outDir, "chain", "blocks.jsonl"), "utf8"))
    .trim()
    .split("\n");
  const savedHeight = blocksLines.length - 1;
  const faucetRow = rows.find((row) => row.role === "faucet");
  assert.ok(faucetRow, "index must include the faucet row");
  assert.equal(rows.filter((row) => row.role === "faucet").length, 1, "one faucet row");
  let totalTarget = 0n;
  for (const row of rows) {
    if (row.role !== "faucet") totalTarget += parseUnits(row.amount_nightowl) * 2n;
  }
  const expectedAllocation = totalTarget + FAUCET_BUFFER;
  const expectedTotalSupply = expectedAllocation + BigInt(savedHeight) * UNIT;

  // Independently rebuild every account balance and send counter from the
  // saved block transactions, block rewards and transaction fees.
  const EXPECTED_FEE = UNIT / 100n;
  interface SavedBlock {
    header: { height: number; miner: string };
    transactions: { from: string; to: string; amount: string; fee: string; nonce: number }[];
  }
  const blocks = blocksLines.map((line) => JSON.parse(line) as SavedBlock);
  const expectedBalances = new Map<string, bigint>();
  const expectedNonces = new Map<string, number>();
  expectedBalances.set(faucetRow.nightowl_address, expectedAllocation);
  let totalFees = 0n;
  let totalRewards = 0n;
  let transactionCount = 0;
  for (let height = 1; height <= savedHeight; height += 1) {
    const block = blocks[height]!;
    assert.equal(block.header.height, height, `saved block ${height} height`);
    assert.ok(Array.isArray(block.transactions), `saved block ${height} transactions`);
    let blockFees = 0n;
    for (const tx of block.transactions) {
      const amount = BigInt(tx.amount);
      const fee = BigInt(tx.fee);
      assert.equal(fee, EXPECTED_FEE, `saved block ${height} transaction fee`);
      const sendCount = expectedNonces.get(tx.from) ?? 0;
      assert.equal(tx.nonce, sendCount, `saved block ${height} sender ${tx.from} send counter`);
      expectedNonces.set(tx.from, sendCount + 1);
      const senderBalance = expectedBalances.get(tx.from) ?? 0n;
      assert.ok(
        senderBalance >= amount + fee,
        `saved block ${height} sender ${tx.from} has enough funds`,
      );
      expectedBalances.set(tx.from, senderBalance - amount - fee);
      expectedBalances.set(tx.to, (expectedBalances.get(tx.to) ?? 0n) + amount);
      blockFees += fee;
      totalFees += fee;
      transactionCount += 1;
    }
    totalRewards += UNIT;
    expectedBalances.set(
      block.header.miner,
      (expectedBalances.get(block.header.miner) ?? 0n) + UNIT + blockFees,
    );
  }
  assert.ok(transactionCount > 0, "saved chain must include transactions");
  assert.equal(totalFees, BigInt(transactionCount) * EXPECTED_FEE, "fees match 0.01 NIGHTOWL per transfer");
  assert.equal(totalRewards, BigInt(savedHeight) * UNIT, "block rewards match 1 NIGHTOWL per mined block");
  let expectedBalanceSum = 0n;
  for (const balance of expectedBalances.values()) expectedBalanceSum += balance;
  assert.equal(
    expectedBalanceSum,
    expectedAllocation + totalRewards,
    "independently computed balances sum to the expected supply",
  );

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
    assert.equal(
      chain.stateView.totalSupply() - expectedAllocation,
      totalRewards,
      "reopened supply growth matches independently computed block rewards",
    );

    const expectedAddresses = new Set<string>();
    for (const row of rows) {
      expectedAddresses.add(row.nightowl_address);
      expectedAddresses.add(row.evm_chain_address);
    }
    let reopenedBalanceSum = 0n;
    for (const [address, account] of chain.stateView.entries()) {
      assert.ok(expectedAddresses.has(address), `reopened chain has unexpected account ${address}`);
      reopenedBalanceSum += account.balance;
      assert.equal(
        account.balance,
        expectedBalances.get(address) ?? 0n,
        `reopened balance for ${address} matches saved blocks`,
      );
      assert.equal(
        account.nonce,
        expectedNonces.get(address) ?? 0,
        `reopened send counter for ${address} matches saved blocks`,
      );
    }
    assert.equal(
      reopenedBalanceSum,
      chain.stateView.totalSupply(),
      "sum of reopened account balances equals total supply",
    );
    assert.equal(
      reopenedBalanceSum,
      expectedAllocation + totalRewards,
      "sum of reopened account balances equals independently computed supply",
    );
    for (const row of rows) {
      for (const address of [row.nightowl_address, row.evm_chain_address]) {
        assert.equal(
          chain.stateView.balance(address),
          expectedBalances.get(address) ?? 0n,
          `reopened balance for ${address} matches saved blocks`,
        );
        assert.equal(
          chain.stateView.nonce(address),
          expectedNonces.get(address) ?? 0,
          `reopened send counter for ${address} matches saved blocks`,
        );
      }
    }
  } finally {
    await chain.close();
  }
}

async function verifyReopenedChainIndependent(outDir: string, rows: IndexRow[]): Promise<void> {
  // Read only public outputs and the saved block file. Do not use summary.json
  // for expected values; compute them from the index rows, the generator's
  // faucet buffer, and the block count.
  const FAUCET_BUFFER = 1_000n * UNIT;
  const blocksLines = (await readFile(join(outDir, "chain", "blocks.jsonl"), "utf8"))
    .trim()
    .split("\n");
  const genesis = JSON.parse(blocksLines[0]!) as {
    header: { chainId: string; timestamp: number; difficulty: number };
  };
  const faucetRow = rows.find((row) => row.role === "faucet");
  assert.ok(faucetRow, "index must include the faucet row");
  let totalTarget = 0n;
  for (const row of rows) {
    if (row.role !== "faucet") totalTarget += parseUnits(row.amount_nightowl) * 2n;
  }
  const expectedAllocation = totalTarget + FAUCET_BUFFER;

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
  await verifyReopenedChainWithConfig(outDir, rows, config);
}

test("generator refills wait at zero, skip wait on nonzero top-ups, and never halve past 100 blocks", async (t) => {
  const outDir = await mkdtemp(join(tmpdir(), "drughub-generator-test-"));
  t.after(() => rm(outDir, { recursive: true, force: true }));

  // One operator, 69 recipient entries, one entry per batch. Each batch spends
  // 1,999,999,998.02 NIGHTOWL; a 3,999,999,996.04 operator target empties every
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
      "3999999996.04",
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

test("uses --user-amount for every user row and balance while other roles keep their defaults", async (t) => {
  const outDir = await mkdtemp(join(tmpdir(), "drughub-generator-user-amount-test-"));
  t.after(() => rm(outDir, { recursive: true, force: true }));
  const userAmount = "9999999999";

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
      "--user-amount",
      userAmount,
    ],
    { cwd: CHAIN_DIR, timeout: 120_000, maxBuffer: 5 * 1024 * 1024 },
  );

  const rows = await readIndexRows(outDir);
  const userRows = rows.filter((row) => row.role === "users");
  assert.equal(userRows.length, 3, "all requested user rows are present");
  assert.ok(
    userRows.every((row) => row.amount_nightowl === userAmount),
    "every user row must use the requested amount",
  );
  const otherRoleRows = rows.filter((row) =>
    ["admins", "deployment", "treasury"].includes(row.role),
  );
  assert.equal(otherRoleRows.length, 3);
  assert.ok(
    otherRoleRows.every((row) => row.amount_nightowl === "999999999"),
    "other recipient roles must keep their default amount",
  );
  const operatorRows = rows.filter((row) => row.role === "operators");
  assert.equal(operatorRows.length, 2);
  assert.ok(
    operatorRows.every((row) => row.amount_nightowl === "999999999"),
    "operators must keep their default amount",
  );

  const summary = JSON.parse(await readFile(join(outDir, "summary.json"), "utf8")) as {
    amounts: { user: string; operator: string; admin: string; deployment: string; treasury: string };
  };
  assert.equal(summary.amounts.user, userAmount, "summary must record the requested user amount");
  assert.equal(summary.amounts.admin, "999999999");
  assert.equal(summary.amounts.deployment, "999999999");
  assert.equal(summary.amounts.treasury, "999999999");
  assert.equal(summary.amounts.operator, "999999999");

  await verifyReopenedChainIndependent(outDir, rows);
});

test("uses --user-amount with decimals for every user row and chain balance", async (t) => {
  const outDir = await mkdtemp(join(tmpdir(), "drughub-generator-user-amount-decimal-test-"));
  t.after(() => rm(outDir, { recursive: true, force: true }));
  const userAmount = "9999999999.5";
  const userAmountUnits = parseUnits(userAmount);

  await execFileAsync(
    process.execPath,
    [
      "scripts/generate-drughub-wallets.mjs",
      "--out",
      outDir,
      "--batch",
      "2",
      "--counts",
      "1,1,1,1,2",
      "--user-amount",
      userAmount,
    ],
    { cwd: CHAIN_DIR, timeout: 120_000, maxBuffer: 5 * 1024 * 1024 },
  );

  const rows = await readIndexRows(outDir);
  const userRows = rows.filter((row) => row.role === "users");
  assert.equal(userRows.length, 2);
  assert.ok(
    userRows.every((row) => row.amount_nightowl === userAmount),
    "every user row must keep the exact decimal amount",
  );

  const summary = JSON.parse(await readFile(join(outDir, "summary.json"), "utf8")) as {
    amounts: { user: string };
  };
  assert.equal(summary.amounts.user, userAmount, "summary must keep the exact decimal amount");

  const chain = await Chain.open(loadConfig(join(outDir, "chain.config.json")), {
    log: silentLogger,
  });
  try {
    for (const row of userRows) {
      assert.equal(
        chain.stateView.balance(row.nightowl_address),
        userAmountUnits,
        `${row.label} NIGHTOWL balance must equal the decimal amount`,
      );
      assert.equal(
        chain.stateView.balance(row.evm_chain_address),
        userAmountUnits,
        `${row.label} EVM chain balance must equal the decimal amount`,
      );
    }
  } finally {
    await chain.close();
  }

  await verifyReopenedChainIndependent(outDir, rows);
});

test("rejects --user-amount with --verify before creating output", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "drughub-generator-user-amount-verify-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const outDir = join(root, "unused");

  await assert.rejects(
    execFileAsync(
      process.execPath,
      [
        "scripts/generate-drughub-wallets.mjs",
        "--verify",
        "--user-amount",
        "9999999999",
        "--out",
        outDir,
      ],
      { cwd: CHAIN_DIR, timeout: 30_000, maxBuffer: 5 * 1024 * 1024 },
    ),
    (error: Error & { code?: number; stderr?: string }) => {
      assert.equal(error.code, 1);
      assert.match(error.stderr ?? "", /--user-amount cannot be used with --verify/);
      return true;
    },
  );
  await assert.rejects(stat(outDir), { code: "ENOENT" });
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

  const rows = await readIndexRows(outDir);
  assert.equal(rows.length, 2 + 1 + 1 + 1 + 3 + 1, "wallet rows plus the faucet row");
  await verifyReopenedChainIndependent(outDir, rows);
});

test("reopens the saved chain with the saved chain config", async (t) => {
  const outDir = await mkdtemp(join(tmpdir(), "drughub-generator-config-test-"));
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

  const config = loadConfig(join(outDir, "chain.config.json"));
  assert.equal(config.chainId, "drughub-local-1");
  assert.equal(config.dataDir, join(outDir, "chain"));
  assert.equal(config.genesis.blockReward, UNIT.toString());
  assert.equal(config.genesis.halvingInterval, 0);
  assert.equal(config.genesis.difficulty, 2);
  const rows = await readIndexRows(outDir);
  const faucetRow = rows.find((row) => row.role === "faucet");
  assert.ok(faucetRow, "index must include the faucet row");
  let totalTarget = 0n;
  for (const row of rows) {
    if (row.role !== "faucet") totalTarget += parseUnits(row.amount_nightowl) * 2n;
  }
  assert.deepEqual(config.genesis.allocations, [
    {
      address: faucetRow.nightowl_address,
      amount: (totalTarget + 1_000n * UNIT).toString(),
    },
  ]);
  const blocksLines = (await readFile(join(outDir, "chain", "blocks.jsonl"), "utf8"))
    .trim()
    .split("\n");
  const genesis = JSON.parse(blocksLines[0]!) as {
    header: { chainId: string; timestamp: number; difficulty: number };
  };
  assert.equal(config.genesis.timestamp, genesis.header.timestamp);
  assert.equal(config.genesis.difficulty, genesis.header.difficulty);
  assert.equal(config.chainId, genesis.header.chainId);
  await verifyReopenedChainWithConfig(outDir, rows, config);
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

  const rows = await readIndexRows(outDir);
  assert.equal(rows.length, 3 + 2 + 1 + 1 + 5 + 1, "wallet rows plus the faucet row");
  await verifySavedWalletKeys(outDir, rows);
});

async function snapshotTree(root: string, dir = root, out = new Map<string, string>()): Promise<Map<string, string>> {
  const info = await stat(dir);
  out.set(dir, `dir:${info.mode & 0o777}:mtime:${info.mtimeMs}`);
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      await snapshotTree(root, path, out);
    } else {
      const bytes = await readFile(path);
      const digest = createHash("sha256").update(bytes).digest("hex");
      const fileInfo = await stat(path);
      out.set(path, `file:${fileInfo.mode & 0o777}:${bytes.length}:${digest}:mtime:${fileInfo.mtimeMs}`);
    }
  }
  return out;
}

async function normalizeKeyModes(dir: string): Promise<void> {
  await chmod(dir, 0o700);
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      await normalizeKeyModes(path);
    } else if (entry.name.endsWith(".json")) {
      await chmod(path, 0o600);
    }
  }
}

test("verify mode passes without writing and rejects damaged output", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "drughub-generator-verify-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const outDir = join(root, "out");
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
  const before = await snapshotTree(outDir);
  const rootBefore = (await readdir(root)).sort();

  const { stdout } = await execFileAsync(
    process.execPath,
    ["scripts/generate-drughub-wallets.mjs", "--verify", "--out", outDir],
    { cwd: CHAIN_DIR, timeout: 60_000, maxBuffer: 5 * 1024 * 1024 },
  );
  assert.match(stdout, /verify PASS/);
  assert.match(stdout, /blocks\s+\d+ mined, work \d+/);
  assert.match(stdout, /keys\s+18 keys match addresses/);
  assert.deepEqual(await snapshotTree(outDir), before, "verify mode must not change the output");
  assert.deepEqual((await readdir(root)).sort(), rootBefore, "verify mode must not create files or folders");

  await assert.rejects(
    execFileAsync(
      process.execPath,
      ["scripts/generate-drughub-wallets.mjs", "--verify", "--batch", "1", "--out", join(root, "unused")],
      { cwd: CHAIN_DIR, timeout: 30_000, maxBuffer: 5 * 1024 * 1024 },
    ),
    (error: Error & { code?: number; stderr?: string }) => {
      assert.equal(error.code, 1);
      assert.match(error.stderr ?? "", /--batch cannot be used with --verify/);
      return true;
    },
  );
  await assert.rejects(stat(join(root, "unused")), { code: "ENOENT" });

  const repoRoot = resolve(CHAIN_DIR, "..");
  const outRel = relative(repoRoot, outDir).split("\\").join("/");
  async function damagedCopy(name: string): Promise<string> {
    const dir = join(root, name);
    await cp(outDir, dir, { recursive: true });
    const copyRel = relative(repoRoot, dir).split("\\").join("/");
    const indexPath = join(dir, "index.csv");
    await writeFile(indexPath, (await readFile(indexPath, "utf8")).replaceAll(outRel, copyRel));
    const configPath = join(dir, "chain.config.json");
    const savedConfig = JSON.parse(await readFile(configPath, "utf8")) as { dataDir: string };
    savedConfig.dataDir = join(dir, "chain");
    await writeFile(configPath, `${JSON.stringify(savedConfig, null, 2)}\n`);
    await normalizeKeyModes(join(dir, "nightowl"));
    await normalizeKeyModes(join(dir, "evm"));
    return dir;
  }

  async function expectVerifyFailure(dir: string, error: RegExp, name: string): Promise<void> {
    await assert.rejects(
      execFileAsync(
        process.execPath,
        ["scripts/generate-drughub-wallets.mjs", "--verify", "--out", dir],
        { cwd: CHAIN_DIR, timeout: 60_000, maxBuffer: 5 * 1024 * 1024 },
      ),
      (failure: Error & { code?: number; stderr?: string }) => {
        assert.equal(failure.code, 1, `${name}: exit code`);
        assert.match(failure.stderr ?? "", error, name);
        return true;
      },
    );
  }

  const badKey = await damagedCopy("bad-key");
  const faucetPath = join(badKey, "nightowl", "faucet.json");
  const faucet = JSON.parse(await readFile(faucetPath, "utf8")) as { address: string };
  faucet.address = "bad-address";
  await writeFile(faucetPath, `${JSON.stringify(faucet, null, 2)}\n`);
  await expectVerifyFailure(badKey, /NIGHTOWL address does not match its private key/, "changed address");

  const badMode = await damagedCopy("bad-mode");
  await chmod(join(badMode, "nightowl", "faucet.json"), 0o644);
  await expectVerifyFailure(badMode, /wallet file must be mode 0600/, "open file mode");

  const badLeak = await damagedCopy("bad-leak");
  const faucetKey = (JSON.parse(await readFile(join(badLeak, "nightowl", "faucet.json"), "utf8")) as {
    privateKey: string;
  }).privateKey;
  const summaryPath = join(badLeak, "summary.json");
  await writeFile(summaryPath, `${await readFile(summaryPath, "utf8")}${faucetKey}\n`);
  await expectVerifyFailure(badLeak, /public file must not contain a private key/, "key leak");

  const missingMeta = await damagedCopy("missing-meta");
  await rm(join(missingMeta, "chain", "meta"), { recursive: true, force: true });
  await expectVerifyFailure(
    missingMeta,
    /missing saved chain meta folder/,
    "missing chain meta folder",
  );
  await assert.rejects(
    stat(join(missingMeta, "chain", "meta")),
    { code: "ENOENT" },
    "verify mode must not create a missing chain meta folder",
  );

  const badBlock = await damagedCopy("bad-block");
  const blocksPath = join(badBlock, "chain", "blocks.jsonl");
  const blockLines = (await readFile(blocksPath, "utf8")).trim().split("\n");
  const firstMined = JSON.parse(blockLines[1]!) as { header: { prevHash: string } };
  firstMined.header.prevHash = "1".repeat(64);
  blockLines[1] = JSON.stringify(firstMined);
  await writeFile(blocksPath, `${blockLines.join("\n")}\n`);
  await expectVerifyFailure(badBlock, /block 1 hash does not (meet difficulty|match its parent)/, "changed block link");

  const badAmount = await damagedCopy("bad-amount");
  const indexPath = join(badAmount, "index.csv");
  const indexLines = (await readFile(indexPath, "utf8")).trim().split("\n");
  const cells = indexLines[1]!.split(",");
  cells[cells.length - 1] = "1";
  indexLines[1] = cells.join(",");
  await writeFile(indexPath, `${indexLines.join("\n")}\n`);
  await assert.rejects(
    execFileAsync(
      process.execPath,
      ["scripts/generate-drughub-wallets.mjs", "--verify", "--out", badAmount],
      { cwd: CHAIN_DIR, timeout: 60_000, maxBuffer: 5 * 1024 * 1024 },
    ),
    (failure: Error & { code?: number }) => {
      assert.equal(failure.code, 1, "changed index amount: exit code");
      return true;
    },
  );
});

test("creates a missing output parent before the staging folder", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "drughub-generator-parent-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const parentDir = join(root, "missing", "nested");
  const outDir = join(parentDir, "out");

  await execFileAsync(
    process.execPath,
    [
      "scripts/generate-drughub-wallets.mjs",
      "--out",
      outDir,
      "--batch",
      "2",
      "--counts",
      "1,0,0,0,1",
    ],
    { cwd: CHAIN_DIR, timeout: 120_000, maxBuffer: 5 * 1024 * 1024 },
  );

  assert.ok((await stat(parentDir)).isDirectory(), "missing parent folder must be created");
  assert.ok((await stat(outDir)).isDirectory(), "output folder must be created under the new parent");
  assert.ok((await stat(join(outDir, "index.csv"))).isFile(), "output must contain index.csv");
  assert.deepEqual(await readdir(parentDir), ["out"], "no staging folder may remain beside the output");
  const rows = await readIndexRows(outDir);
  assert.equal(rows.length, 3, "two wallet rows plus the faucet row");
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

test("SIGINT during key writing leaves no partial keys or staging folder", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "drughub-generator-key-signal-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const outDir = join(root, "out");
  const child = spawn(
    process.execPath,
    [
      "scripts/generate-drughub-wallets.mjs",
      "--out",
      outDir,
      "--batch",
      "4",
      "--counts",
      "2,1,1,1,200",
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

  async function countWalletFiles(dir: string): Promise<number> {
    let count = 0;
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        count += await countWalletFiles(path);
      } else if (entry.name.endsWith(".json")) {
        count += 1;
      }
    }
    return count;
  }

  const expectedWalletFiles = (2 + 1 + 1 + 1 + 200 + 1) * 2;
  let stagingDir: string | null = null;
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline && exitResult === null && stagingDir === null) {
    for (const entry of await readdir(root)) {
      if (!entry.startsWith("out.staging-")) continue;
      const stagePath = join(root, entry);
      try {
        const files =
          (await countWalletFiles(join(stagePath, "nightowl"))) +
          (await countWalletFiles(join(stagePath, "evm")));
        if (files > 0 && files < expectedWalletFiles) {
          stagingDir = stagePath;
          break;
        }
      } catch {
        // The staging folder may still be taking its first wallet folders.
      }
    }
    if (stagingDir === null) await new Promise((resolve) => setTimeout(resolve, 1));
  }
  assert.ok(stagingDir !== null, "generator must be writing key files when SIGINT is sent");
  child.kill("SIGINT");
  let timer: NodeJS.Timeout | undefined;
  const result = await Promise.race([
    exited,
    new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error("generator did not exit after SIGINT during key writing")),
        10_000,
      );
    }),
  ]);
  clearTimeout(timer);
  assert.equal(result.code, 130, "SIGINT during key writing: exit code");
  assert.equal(result.signal, null, "SIGINT during key writing: process exits from its handler");
  await assert.rejects(stat(outDir), { code: "ENOENT" }, "SIGINT during key writing: final output must not exist");
  assert.deepEqual(
    await readdir(root),
    [],
    "SIGINT during key writing must leave no partial key files or staging folder",
  );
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
        assert.match(entry, new RegExp(`^out-${signal}\\.staging-[a-f0-9]{32}$`), `${signal}: unpredictable unique staging name`);
        const stagePath = join(root, entry);
        assert.equal((await stat(stagePath)).mode & 0o777, 0o700, `${signal}: staging folder mode`);
        try {
          await stat(join(stagePath, "chain", "blocks.jsonl"));
          stagingDir = stagePath;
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
    { name: "negative user amount", args: ["--user-amount", "-1"], error: /invalid NIGHTOWL amount -1/ },
    { name: "too many user amount decimals", args: ["--user-amount", "1.000000001"], error: /invalid NIGHTOWL amount 1\.000000001/ },
    { name: "non-numeric user amount", args: ["--user-amount", "abc"], error: /invalid NIGHTOWL amount abc/ },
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
      name: "missing user amount value",
      args: (outDir) => ["--out", outDir, "--user-amount"],
      error: /--user-amount requires a NIGHTOWL amount/,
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
  test("full-scale default generator fills 6 operators and 10,023 wallet pairs", async (t) => {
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
      users: 9999,
      total: 10023,
      walletPairs: 10023,
      faucetWallets: 1,
      nightowlWallets: 10024,
      evmWallets: 10024,
    });
    assert.equal(fill.batchEntries, 24);
    assert.equal(fill.halvingInterval, 0);
    assert.equal(fill.refillTimerMs, REFILL_TIMER_MS);
    assert.equal(fill.filledNighowlWallets, 10023);
    assert.equal(fill.filledEvmChainAddresses, 10023);
    assert.equal(fill.blocksMined, 838);
    assert.equal(fill.operatorRefills, 2508);
    assert.equal(fill.finalOperatorTopUps, 6);
    assert.equal(fill.faucetTransfers, 2526);
    assert.equal(fill.operatorTransfers, 20034);
    assert.equal(fill.transfers, 22560);
    assert.equal(fill.zeroBalanceWaits, 2508);
    assert.equal(fill.nonzeroTopUps, 6);
    assert.ok(fill.zeroBalanceWaitMs > 0, "zero-balance refills must record elapsed time");
    assert.ok(fill.maxZeroBalanceWaitMs > 0);
    assert.ok(fill.maxZeroBalanceWaitMs < MAX_EMPTY_SECONDS * 1000);

    const rewards = parseUnits(fill.totalSupply) - parseUnits(fill.faucetAllocation);
    assert.equal(rewards, BigInt(fill.blocksMined) * UNIT);
    const keys = new Set<string>();
    await collectPrivateKeys(outDir, keys);
    assert.equal(keys.size, 20048, "six operators, 10,017 recipients and one faucet pair");
    await assertNoPrivateKeyLeak(outDir, stdout + stderr, keys);
    await assertSecretModes(outDir);

    const rows = await readIndexRows(outDir);
    assert.equal(rows.length, 10024, "10,023 wallet pairs plus the faucet row");
    const userRows = rows.filter((row) => row.role === "users");
    assert.equal(userRows.length, 9999);
    assert.equal(userRows[0]?.label, "user-00001");
    assert.equal(userRows.at(-1)?.label, "user-09999");
    assert.ok(userRows.every((row) => row.amount_nightowl === "999999999"));
    const operatorRows = rows.filter((row) => row.role === "operators");
    assert.equal(operatorRows.length, 6);
    assert.ok(operatorRows.every((row) => row.amount_nightowl === "999999999"));
    const keyCheck = await verifySavedWalletKeys(outDir, rows);
    assert.equal(keyCheck.derivedNightowlAddresses, 10024, "every saved NIGHTOWL address derives from its private key");
    assert.equal(keyCheck.derivedEvmAddresses, 10024, "every saved EVM address derives from its private key");
    assert.equal(keyCheck.privateKeys.size, 20048, "all 20,048 saved private keys are unique");
    assert.deepEqual(
      [...keyCheck.privateKeys].sort(),
      [...keys].sort(),
      "the 20,048 derived keys match the private keys collected from wallet files",
    );
    await verifyReopenedChainIndependent(outDir, rows);

    const verifyResult = await execFileAsync(
      process.execPath,
      ["scripts/generate-drughub-wallets.mjs", "--verify", "--out", outDir],
      { cwd: CHAIN_DIR, timeout: 120_000, maxBuffer: 5 * 1024 * 1024 },
    );
    assert.match(verifyResult.stdout, /verify PASS/, "full-scale saved output must pass verify mode");
    assert.match(
      verifyResult.stdout,
      /keys\s+20048 keys match addresses/,
      "full-scale verify must check all 20,048 keys",
    );
    assert.match(
      verifyResult.stdout,
      /blocks\s+838 mined, work \d+/,
      "full-scale verify must check all 838 mined blocks",
    );
  });
}
