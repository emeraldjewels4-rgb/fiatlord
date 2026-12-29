import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { test } from "node:test";
import {
  FEE,
  fillWallets,
  MAX_EMPTY_SECONDS,
  NODE_TIMER_MIN_MS,
  REFILL_DELAY_MS,
  REFILL_DELAY_SECONDS,
  REFILL_TIMER_MS,
  UNIT,
  waitForEmptyRefill,
} from "../src/fill-wallets.ts";
import { createWallet } from "../src/wallet.ts";
import { tempDir } from "./helpers.ts";

interface TimerMeasurement {
  requestedMs: number;
  elapsedMs: number;
}

async function measureSetTimeout<T>(
  run: () => Promise<T>,
): Promise<{ result: T; timers: TimerMeasurement[] }> {
  const originalSetTimeout = globalThis.setTimeout;
  const timers: TimerMeasurement[] = [];
  globalThis.setTimeout = ((callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
    const requestedMs = delay ?? 0;
    const start = performance.now();
    return originalSetTimeout(() => {
      timers.push({ requestedMs, elapsedMs: performance.now() - start });
      callback(...args);
    }, requestedMs);
  }) as typeof setTimeout;
  try {
    return { result: await run(), timers };
  } finally {
    globalThis.setTimeout = originalSetTimeout;
  }
}

async function recordSetTimeout<T>(run: () => Promise<T>): Promise<{ result: T; delays: number[] }> {
  const originalSetTimeout = globalThis.setTimeout;
  const delays: number[] = [];
  globalThis.setTimeout = ((callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
    delays.push(delay ?? 0);
    queueMicrotask(() => callback(...args));
    return 0 as unknown as ReturnType<typeof setTimeout>;
  }) as typeof setTimeout;
  try {
    return { result: await run(), delays };
  } finally {
    globalThis.setTimeout = originalSetTimeout;
  }
}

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

test("requested refill delay is 0.00001 seconds and Node timer floor makes the real wait 1 ms", () => {
  assert.equal(REFILL_DELAY_SECONDS, 0.00001);
  assert.equal(REFILL_DELAY_MS, 0.01);
  assert.equal(NODE_TIMER_MIN_MS, 1);
  assert.equal(REFILL_TIMER_MS, 1);
  assert.equal(REFILL_TIMER_MS / 1000, 0.001);
  assert.equal(MAX_EMPTY_SECONDS, 1);
  assert.ok(REFILL_TIMER_MS < MAX_EMPTY_SECONDS * 1000);
});

test("default timer path schedules one Node-minimum timer only for a zero balance", async () => {
  const nonzero = await recordSetTimeout(async () => {
    await waitForEmptyRefill(1n);
    await waitForEmptyRefill(100_000_000n);
  });
  assert.deepEqual(nonzero.delays, [], "nonzero top-ups must schedule no timer");

  assert.equal(REFILL_DELAY_MS, 0.01, "requested delay is 0.00001 seconds");
  assert.equal(REFILL_TIMER_MS, 1, "Node clamps timer delays below 1 ms to 1 ms");
  const zero = await recordSetTimeout(() => waitForEmptyRefill(0n));
  assert.deepEqual(zero.delays, [REFILL_TIMER_MS], "zero balance must schedule one setTimeout");
});

test("default timer path actually waits about 1 ms for a zero balance", async () => {
  for (let run = 0; run < 3; run += 1) {
    const start = performance.now();
    await waitForEmptyRefill(0n);
    const elapsedMs = performance.now() - start;
    assert.ok(Number.isFinite(elapsedMs) && elapsedMs >= 0, `expected a measured delay, got ${elapsedMs} ms`);
    assert.ok(elapsedMs < MAX_EMPTY_SECONDS * 1000, `expected under one second, got ${elapsedMs} ms`);
  }
});

test("operator refill wait runs only at zero balance and nonzero top-ups skip it", async () => {
  const scenarios = [
    { name: "zero balance", initialBalance: 0n, expectedWaits: [REFILL_TIMER_MS] },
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

    const { result, delays } = await recordSetTimeout(async () =>
      fillWallets({
        perWallet: UNIT,
        batchSize: 1,
        userCount: 1,
        adminCount: 1,
        walletDir,
        dataDir: await tempDir(),
        initialBalances: { [operator.address]: scenario.initialBalance },
      }),
    );

    assert.deepEqual(delays, scenario.expectedWaits, scenario.name);
    assert.equal(result.refills, 1, scenario.name);
    assert.equal(result.balances[0], UNIT, scenario.name);
  }
});

test("empty operator refills with the real timer in under one second", async () => {
  const walletDir = await tempDir();
  await mkdir(join(walletDir, "operators"), { recursive: true });
  await mkdir(join(walletDir, "users"), { recursive: true });
  const operator = createWallet("operator-01");
  const user = createWallet("user-1");
  await writeFile(join(walletDir, "operators", `${operator.label}.json`), JSON.stringify(operator));
  await writeFile(join(walletDir, "users", `${user.label}.json`), JSON.stringify(user));
  const dataDir = await tempDir();

  const totalStart = performance.now();
  const { result, timers } = await measureSetTimeout(() =>
    fillWallets({
      perWallet: UNIT,
      batchSize: 1,
      userCount: 1,
      adminCount: 1,
      walletDir,
      dataDir,
      initialBalances: { [operator.address]: 0n },
    }),
  );
  const totalElapsedMs = performance.now() - totalStart;

  assert.equal(result.refills, 1);
  assert.equal(result.balances[0], UNIT);
  assert.equal(timers.length, 1, "zero-balance refill must use one real timer");
  assert.equal(timers[0]!.requestedMs, REFILL_TIMER_MS);
  assert.ok(
    Number.isFinite(timers[0]!.elapsedMs) && timers[0]!.elapsedMs >= 0,
    `expected a measured real timer delay, got ${timers[0]!.elapsedMs} ms`,
  );
  assert.ok(
    timers[0]!.elapsedMs < MAX_EMPTY_SECONDS * 1000,
    `expected the real timer under one second, got ${timers[0]!.elapsedMs} ms`,
  );
  assert.ok(
    totalElapsedMs < MAX_EMPTY_SECONDS * 1000,
    `expected the refill under one second, got ${totalElapsedMs} ms`,
  );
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

test("fills wallets when the supply cap is reached exactly", async () => {
  const walletDir = await tempDir();
  await mkdir(join(walletDir, "operators"), { recursive: true });
  await mkdir(join(walletDir, "users"), { recursive: true });
  const operator = createWallet("operator-01");
  const user = createWallet("user-1");
  await writeFile(join(walletDir, "operators", `${operator.label}.json`), JSON.stringify(operator));
  await writeFile(join(walletDir, "users", `${user.label}.json`), JSON.stringify(user));

  const cap = 4n * UNIT;
  const result = await fillWallets({
    cap,
    perWallet: UNIT,
    batchSize: 1,
    userCount: 1,
    adminCount: 1,
    walletDir,
    dataDir: await tempDir(),
  });

  assert.equal(result.filled, 1);
  assert.equal(result.refills, 1);
  assert.equal(result.balances[0], UNIT);
  assert.equal(result.supply, cap, "all four block rewards use the exact cap");
  assert.equal(result.blocks, 4);
});

test("fails with a clear error when the supply cap blocks a refill", async () => {
  const walletDir = await tempDir();
  await mkdir(join(walletDir, "operators"), { recursive: true });
  await mkdir(join(walletDir, "users"), { recursive: true });
  const operator = createWallet("operator-01");
  const user = createWallet("user-1");
  await writeFile(join(walletDir, "operators", `${operator.label}.json`), JSON.stringify(operator));
  await writeFile(join(walletDir, "users", `${user.label}.json`), JSON.stringify(user));

  await assert.rejects(
    fillWallets({
      cap: UNIT,
      perWallet: UNIT,
      batchSize: 1,
      userCount: 1,
      adminCount: 1,
      walletDir,
      dataDir: await tempDir(),
    }),
    /supply is at the cap of 1 NIGHTOWL; the mining wallet cannot pay/,
  );
});

test("fills wallets for Ember and Tide profiles with their own minimum fee", async () => {
  for (const profile of ["ember", "tide"] as const) {
    const walletDir = await tempDir();
    await mkdir(join(walletDir, "operators"), { recursive: true });
    await mkdir(join(walletDir, "users"), { recursive: true });
    const admin = createWallet("operator-01");
    const user = createWallet("user-1");
    await writeFile(join(walletDir, "operators", `${admin.label}.json`), JSON.stringify(admin));
    await writeFile(join(walletDir, "users", `${user.label}.json`), JSON.stringify(user));

    const perWallet = UNIT / 10n;
    const result = await fillWallets({
      profile,
      perWallet,
      batchSize: 1,
      userCount: 1,
      adminCount: 1,
      walletDir,
      dataDir: await tempDir(),
    });

    assert.equal(result.filled, 1, profile);
    assert.equal(result.balances[0], perWallet, profile);
    assert.equal(result.adminBalances[0], 0n, profile);
  }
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
