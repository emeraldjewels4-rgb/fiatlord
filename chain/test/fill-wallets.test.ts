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
