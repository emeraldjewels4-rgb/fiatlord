/**
 * The split on the block after the fork, not only at the boundary. The mined
 * version-2 test proves the first mined version-2 block pays 20/80; a split
 * that was special-cased for the fork height, or that drifted on the next
 * block, would still pass it. This mines a second consecutive version-2 block
 * on the same chain and checks both the per-block deltas and the cumulative
 * balances.
 *
 * Both blocks carry a fee-paying transfer at the policy minimum and are mined
 * by the same miner, so the only value that moves the miner and the treasury is
 * the block reward and the split itself.
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { blockHash, blockRewardAt } from "../src/block.ts";
import { generateKeyPair } from "../src/crypto.ts";
import {
  NIGHTOWL_BLOCK_VERSION,
  NIGHTOWL_MINIMUM_FEE,
  NIGHTOWL_MINER_BPS,
  NIGHTOWL_TREASURY_BPS,
  nightowlFeePolicy,
  setNightowlForkHeightForTests,
} from "../src/nightowl-fork.ts";
import { Mempool } from "../src/mempool.ts";
import { createTransaction, txHash } from "../src/tx.ts";
import { minerFor, openChain, testConfig } from "./helpers.ts";

test("consecutive mined version-2 blocks keep paying the 20/80 split", async () => {
  const sender = generateKeyPair();
  const recipient = generateKeyPair();
  const secondRecipient = generateKeyPair();
  const blockMiner = generateKeyPair();
  const treasury = generateKeyPair();
  const starting = 1_000_000_000n; // 10 NIGHTOWL
  const amount = 500_000_000n; // 5 NIGHTOWL
  const secondAmount = 100_000_000n; // 1 NIGHTOWL
  const fee = NIGHTOWL_MINIMUM_FEE; // 0.66 NIGHTOWL, the policy minimum

  const config = await testConfig();
  config.genesis.allocations = [{ address: sender.address, amount: starting.toString() }];
  config.fees.wallets.nightowl = treasury.address;

  // The approved fork is 172,800 blocks away; the test does not mine them.
  setNightowlForkHeightForTests(1);
  const chain = await openChain(config);
  try {
    const policyHash = nightowlFeePolicy(treasury.address).policyHash;
    const treasuryShare = (fee * BigInt(NIGHTOWL_TREASURY_BPS)) / 10_000n;
    const minerShare = (fee * BigInt(NIGHTOWL_MINER_BPS)) / 10_000n;
    assert.equal(minerShare + treasuryShare, fee, "the split loses no unit");
    assert.equal(treasuryShare, minerShare * 4n, "20/80 at the policy minimum");

    const mempool = new Mempool(config.mempool.maxTransactions);

    // Block 1: the first version-2 block, mined by the chain itself.
    const tx = createTransaction(
      { to: recipient.address, amount, fee, nonce: 0, timestamp: Date.now() },
      sender.privateKey,
    );
    mempool.add(tx, chain.stateView);
    const first = await minerFor(chain, mempool, blockMiner.address).mineOnce();
    assert.ok(first, "the miner produced the first block");
    assert.equal(chain.height, 1);
    assert.equal(first.header.version, NIGHTOWL_BLOCK_VERSION);
    assert.equal(first.header.feePolicyHash, policyHash);

    const reward1 = blockRewardAt(config, 1);
    const minerAfterFirst = chain.stateView.balance(blockMiner.address);
    const treasuryAfterFirst = chain.stateView.balance(treasury.address);
    assert.equal(minerAfterFirst, reward1 + minerShare);
    assert.equal(treasuryAfterFirst, treasuryShare);

    // Block 2: the very next block, still version 2. A fresh transfer from the
    // same sender (nonce 1) pays the same minimum fee into the same split.
    const tx2 = createTransaction(
      {
        to: secondRecipient.address,
        amount: secondAmount,
        fee,
        nonce: 1,
        timestamp: Date.now() + 1_000,
      },
      sender.privateKey,
    );
    mempool.add(tx2, chain.stateView);
    const second = await minerFor(chain, mempool, blockMiner.address).mineOnce();
    assert.ok(second, "the miner produced the second block");
    assert.equal(chain.height, 2);
    assert.equal(second.header.height, 2);
    assert.equal(second.header.version, NIGHTOWL_BLOCK_VERSION, "the next block is still version 2");
    assert.equal(second.header.feePolicyHash, policyHash);
    assert.equal(second.header.prevHash, blockHash(first.header), "the second block builds on the first");
    assert.deepEqual(second.transactions.map(txHash), [txHash(tx2)]);
    assert.equal(mempool.size, 0, "the second block left nothing in the mempool");

    const reward2 = blockRewardAt(config, 2);
    const minerAfterSecond = chain.stateView.balance(blockMiner.address);
    const treasuryAfterSecond = chain.stateView.balance(treasury.address);

    // Per-block deltas: the second block paid the same 20/80 again.
    assert.equal(minerAfterSecond - minerAfterFirst, reward2 + minerShare);
    assert.equal(treasuryAfterSecond - treasuryAfterFirst, treasuryShare);

    // Cumulative: two blocks, two rewards, two splits.
    assert.equal(minerAfterSecond, reward1 + reward2 + minerShare * 2n);
    assert.equal(treasuryAfterSecond, treasuryShare * 2n);
    assert.equal(chain.stateView.balance(sender.address), starting - fee - fee);
    assert.equal(chain.stateView.balance(recipient.address), amount);
    assert.equal(chain.stateView.balance(secondRecipient.address), secondAmount);

    // Both blocks together add their rewards plus the refilled transfer amounts.
    const total = [...chain.stateView.accounts.values()].reduce(
      (sum, account) => sum + account.balance,
      0n,
    );
    assert.equal(total, starting + reward1 + reward2 + amount + secondAmount);
  } finally {
    await chain.close();
    setNightowlForkHeightForTests(null);
  }
});
