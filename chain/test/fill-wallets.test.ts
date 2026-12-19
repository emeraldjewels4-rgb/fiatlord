import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import {
  FEE,
  fillWallets,
  MAX_EMPTY_SECONDS,
  REFILL_DELAY_MS,
  REFILL_DELAY_SECONDS,
  UNIT,
  waitForEmptyRefill,
} from "../src/fill-wallets.ts";
import type { RefillWaiter } from "../src/fill-wallets.ts";
import { createWallet } from "../src/wallet.ts";
import { tempDir } from "./helpers.ts";

test("fills every user wallet in small batches", async () => {
  const walletDir = await tempDir();
  await mkdir(join(walletDir, "operators"), { recursive: true });
  await mkdir(join(walletDir, "users"), { recursive: true });

  const admins = [createWallet("operator-01"), createWallet("operator-02")];
  const users = Array.from({ length: 5 }, (_, index) => createWallet(`user-${index + 1}`));
  for (const wallet of admins) {
    await writeFile(join(walletDir, "operators", `${wallet.label}.json`), JSON.stringify(wallet));
  }
  for (const wallet of users) {
    await writeFile(join(walletDir, "users", `${wallet.label}.json`), JSON.stringify(wallet));
  }

  const perWallet = UNIT / 10n; // 0.1 NIGHTOWL
  const result = await fillWallets({
    cap: 20n * UNIT,
    perWallet,
    batchSize: 2,
    userCount: 5,
    adminCount: 2,
    walletDir,
    dataDir: await tempDir(),
  });

  assert.equal(result.filled, 5);
  assert.equal(result.users.length, 5);
  for (const [index, balance] of result.balances.entries()) {
    assert.equal(balance, perWallet, `user ${index + 1} balance`);
  }
  // 5 users in batches of 2 need 3 batch blocks, plus the refill blocks.
  assert.ok(result.blocks >= 3, `expected at least 3 blocks, got ${result.blocks}`);
});

test("refill delay is 0.00001 seconds and less than one second", () => {
  assert.equal(REFILL_DELAY_SECONDS, 0.00001);
  assert.equal(MAX_EMPTY_SECONDS, 1);
  assert.ok(REFILL_DELAY_SECONDS > 0 && REFILL_DELAY_SECONDS < MAX_EMPTY_SECONDS);
});

test("nonzero top-ups do not wait and zero-balance refills wait 0.00001 seconds", async () => {
  const waits: number[] = [];
  const recordWait: RefillWaiter = async (delayMs) => {
    waits.push(delayMs);
  };

  await waitForEmptyRefill(1n, recordWait);
  await waitForEmptyRefill(100_000_000n, recordWait);
  assert.deepEqual(waits, [], "nonzero top-ups must not wait");

  await waitForEmptyRefill(0n, recordWait);
  assert.deepEqual(waits, [REFILL_DELAY_MS], "zero balance must schedule one wait");
  assert.equal(REFILL_DELAY_MS, 0.01);
  assert.equal(REFILL_DELAY_MS / 1000, 0.00001);
});

test("operator refill wait runs only at zero balance and nonzero top-ups skip it", async () => {
  const scenarios = [
    { name: "zero balance", initialBalance: 0n, expectedWaits: [REFILL_DELAY_MS] },
    { name: "nonzero short balance", initialBalance: UNIT, expectedWaits: [] },
  ];

  for (const scenario of scenarios) {
    const walletDir = await tempDir();
    await mkdir(join(walletDir, "operators"), { recursive: true });
    await mkdir(join(walletDir, "users"), { recursive: true });
    const operator = createWallet("operator-01");
    const user = createWallet("user-1");
    await writeFile(join(walletDir, "operators", `${operator.label}.json`), JSON.stringify(operator));
    await writeFile(join(walletDir, "users", `${user.label}.json`), JSON.stringify(user));

    const waits: number[] = [];
    const recordWait: RefillWaiter = async (delayMs) => {
      waits.push(delayMs);
    };
    const result = await fillWallets({
      perWallet: UNIT,
      batchSize: 1,
      userCount: 1,
      adminCount: 1,
      walletDir,
      dataDir: await tempDir(),
      initialBalances: { [operator.address]: scenario.initialBalance },
      wait: recordWait,
    });

    assert.deepEqual(waits, scenario.expectedWaits, scenario.name);
    assert.equal(result.refills, 1, scenario.name);
    assert.equal(result.balances[0], UNIT, scenario.name);
  }
});

test("keeps refilling continuously after many blocks", async () => {
  const walletDir = await tempDir();
  await mkdir(join(walletDir, "operators"), { recursive: true });
  await mkdir(join(walletDir, "users"), { recursive: true });

  const operator = createWallet("operator-01");
  const users = Array.from({ length: 2 }, (_, index) => createWallet(`user-${index + 1}`));
  await writeFile(join(walletDir, "operators", `${operator.label}.json`), JSON.stringify(operator));
  for (const wallet of users) {
    await writeFile(join(walletDir, "users", `${wallet.label}.json`), JSON.stringify(wallet));
  }

  const perWallet = 200n * UNIT;
  const result = await fillWallets({
    perWallet,
    batchSize: 1,
    userCount: 2,
    adminCount: 1,
    walletDir,
    dataDir: await tempDir(),
  });

  assert.equal(result.filled, 2);
  assert.ok(result.blocks > 100, `expected more than 100 blocks, got ${result.blocks}`);
  assert.equal(result.refills, 2, "refills continue after the old halving interval");
  assert.equal(result.adminBalances[0], 0n, "operator is empty after each batch");
  for (const [index, balance] of result.balances.entries()) {
    assert.equal(balance, perWallet, `user ${index + 1} balance`);
  }
});

test("tops an emptied operator up to its refill target", async () => {
  const walletDir = await tempDir();
  await mkdir(join(walletDir, "operators"), { recursive: true });
  await mkdir(join(walletDir, "users"), { recursive: true });

  const operator = createWallet("operator-01");
  const user = createWallet("user-1");
  await writeFile(join(walletDir, "operators", `${operator.label}.json`), JSON.stringify(operator));
  await writeFile(join(walletDir, "users", `${user.label}.json`), JSON.stringify(user));

  const refillTarget = 5n * UNIT;
  const result = await fillWallets({
    perWallet: UNIT,
    batchSize: 1,
    userCount: 1,
    adminCount: 1,
    walletDir,
    dataDir: await tempDir(),
    refillTarget,
  });

  assert.equal(result.filled, 1);
  assert.equal(result.refills, 1);
  assert.equal(result.adminBalances[0], refillTarget - UNIT - FEE);
  assert.equal(result.balances[0], UNIT);
});

test("refills an operator each time it is emptied, with no supply cap", async () => {
  const walletDir = await tempDir();
  await mkdir(join(walletDir, "operators"), { recursive: true });
  await mkdir(join(walletDir, "users"), { recursive: true });

  const operator = createWallet("operator-01");
  const users = Array.from({ length: 4 }, (_, index) => createWallet(`user-${index + 1}`));
  await writeFile(join(walletDir, "operators", `${operator.label}.json`), JSON.stringify(operator));
  for (const wallet of users) {
    await writeFile(join(walletDir, "users", `${wallet.label}.json`), JSON.stringify(wallet));
  }

  const result = await fillWallets({
    perWallet: UNIT,
    batchSize: 2,
    userCount: 4,
    adminCount: 1,
    walletDir,
    dataDir: await tempDir(),
  });

  assert.equal(result.filled, 4);
  assert.equal(result.refills, 2, "one refill per empty operator before each batch");
  assert.equal(result.adminBalances[0], 0n, "operator is empty after the last batch");
  assert.ok(result.supply >= 4n * UNIT, "uncapped chain keeps mining refill rewards");
  for (const [index, balance] of result.balances.entries()) {
    assert.equal(balance, UNIT, `user ${index + 1} balance`);
  }
});
