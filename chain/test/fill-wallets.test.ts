import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fillWallets, UNIT } from "../src/fill-wallets.ts";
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

test("stops refilling when the block reward reaches 0", async () => {
  const walletDir = await tempDir();
  await mkdir(join(walletDir, "operators"), { recursive: true });
  await mkdir(join(walletDir, "users"), { recursive: true });

  const operator = createWallet("operator-01");
  const users = Array.from({ length: 4 }, (_, index) => createWallet(`user-${index + 1}`));
  await writeFile(join(walletDir, "operators", `${operator.label}.json`), JSON.stringify(operator));
  for (const wallet of users) {
    await writeFile(join(walletDir, "users", `${wallet.label}.json`), JSON.stringify(wallet));
  }

  await assert.rejects(
    fillWallets({
      perWallet: UNIT,
      batchSize: 2,
      userCount: 4,
      adminCount: 1,
      walletDir,
      dataDir: await tempDir(),
      halvingInterval: 1,
    }),
    /block reward reached 0/,
  );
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
