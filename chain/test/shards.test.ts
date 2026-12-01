import assert from "node:assert/strict";
import { test } from "node:test";
import { Mempool } from "../src/mempool.ts";
import { Miner } from "../src/miner.ts";
import {
  addressShards,
  mempoolShardCounts,
  transactionBelongsToShard,
  validateShard,
  validateShardCount,
} from "../src/shards.ts";
import { createTransaction } from "../src/tx.ts";
import { newWallet, openChain, silentLogger, testConfig } from "./helpers.ts";

const COUNT = 16;

test("maps a wallet to one or two stable, distinct shards", () => {
  for (let index = 0; index < 40; index += 1) {
    const { address } = newWallet();
    const shards = addressShards(address, COUNT);

    assert.deepEqual(addressShards(address, COUNT), shards, "assignment must be deterministic");
    assert.ok(shards.length === 1 || shards.length === 2, `got ${shards.length} shards`);
    assert.equal(new Set(shards).size, shards.length, "shards must be distinct");
    for (const shard of shards) {
      assert.ok(Number.isInteger(shard) && shard >= 0 && shard < COUNT, `shard ${shard} out of range`);
    }
  }
});

test("one shard puts every wallet in shard 0", () => {
  assert.deepEqual(addressShards(newWallet().address, 1), [0]);
});

test("spreads wallets across the shards", () => {
  const seen = new Set<number>();
  for (let index = 0; index < 200; index += 1) {
    seen.add(addressShards(newWallet().address, COUNT)[0]!);
  }
  assert.ok(seen.size >= 12, `expected most shards to be used, saw ${seen.size}`);
});

test("rejects impossible shard configurations", () => {
  const address = newWallet().address;

  assert.throws(() => addressShards(address, 0), /shard count/);
  assert.throws(() => validateShardCount(1025), /shard count/);
  assert.throws(() => validateShard(COUNT, COUNT), /shard must be/);
  assert.throws(() => addressShards("not-an-address", 4), /invalid address/);
});

test("a transaction belongs to its sender's shards exactly", () => {
  const wallet = newWallet();
  const tx = createTransaction(
    { to: newWallet().address, amount: 1n, fee: 0n, nonce: 0 },
    wallet.privateKey,
  );
  const shards = addressShards(wallet.address, COUNT);

  for (let shard = 0; shard < COUNT; shard += 1) {
    assert.equal(
      transactionBelongsToShard(tx, shard, COUNT),
      shards.includes(shard),
      `shard ${shard}`,
    );
  }
});

test("counts pending work once, under the primary shard", () => {
  const wallet = newWallet();
  const tx = createTransaction(
    { to: newWallet().address, amount: 1n, fee: 0n, nonce: 0 },
    wallet.privateKey,
  );

  const counts = mempoolShardCounts([tx], COUNT);
  assert.equal(counts.length, COUNT);
  assert.equal(counts.reduce((total, value) => total + value, 0), 1, "a transaction counts once");
  assert.equal(counts[addressShards(wallet.address, COUNT)[0]!], 1);
});

test("a shard miner includes only its shard and every node accepts the block", async () => {
  const shardWallet = newWallet();
  const otherWallet = newWallet();

  // Pick a shard the first wallet has that the second does not, so the test
  // proves filtering rather than luck.
  const otherShards = addressShards(otherWallet.address, COUNT);
  const shard = addressShards(shardWallet.address, COUNT).find((value) => !otherShards.includes(value));
  assert.ok(shard !== undefined, "the two wallets share the same set of shards");

  const config = await testConfig();
  config.shards = { count: COUNT };
  config.genesis.allocations = [
    { address: shardWallet.address, amount: "1000000000" },
    { address: otherWallet.address, amount: "1000000000" },
  ];

  const chain = await openChain(config);
  try {
    const recipient = newWallet();
    const mempool = new Mempool(10);
    const inShard = createTransaction(
      { to: recipient.address, amount: 1n, fee: 1n, nonce: 0 },
      shardWallet.privateKey,
    );
    const outOfShard = createTransaction(
      { to: recipient.address, amount: 1n, fee: 1n, nonce: 0 },
      otherWallet.privateKey,
    );
    mempool.add(inShard, chain.stateView);
    mempool.add(outOfShard, chain.stateView);

    const miner = new Miner(chain, mempool, shardWallet.address, { log: silentLogger, shard });
    const block = await miner.mineOnce();

    assert.ok(block, "the shard miner produced a block");
    assert.deepEqual(block.transactions.map((tx) => tx.from), [shardWallet.address]);
    assert.equal(miner.stats().shard, shard);
    assert.equal(miner.stats().blocksMined, 1);
    assert.ok(miner.stats().hashes > 0, "mining power is counted");
    assert.equal(mempool.size, 1, "the other shard's transaction stays pending");

    // A miner with no shard takes the remaining transaction. The shard block is
    // an ordinary block: nothing about it needed the other node's cooperation.
    const plain = new Miner(chain, mempool, otherWallet.address, { log: silentLogger });
    const next = await plain.mineOnce();
    assert.ok(next, "the following block was mined");
    assert.deepEqual(next.transactions.map((tx) => tx.from), [otherWallet.address]);
  } finally {
    await chain.close();
  }
});
