import assert from "node:assert/strict";
import { test } from "node:test";
import { generateKeyPair } from "../src/crypto.ts";
import { Mempool } from "../src/mempool.ts";
import { State } from "../src/state.ts";
import { createTransaction, txHash } from "../src/tx.ts";

const sender = generateKeyPair();
const other = generateKeyPair();
const recipient = generateKeyPair();

function funded(amount = 1_000_000n): State {
  return State.fromAllocations([
    { address: sender.address, amount: amount.toString() },
    { address: other.address, amount: amount.toString() },
  ]);
}

function transfer(key: string, nonce: number, fee: bigint, amount = 1_000n, stamp = 0) {
  return createTransaction(
    { to: recipient.address, amount, fee, nonce, timestamp: 1_700_000_000_000 + nonce * 1000 + stamp },
    key,
  );
}

test("rejects duplicates and unfunded transactions", () => {
  const mempool = new Mempool(10);
  const state = funded();

  const tx = transfer(sender.privateKey, 0, 1n);
  mempool.add(tx, state);

  assert.throws(() => mempool.add(tx, state), /already in the mempool/);
  assert.throws(() => mempool.add(transfer(sender.privateKey, 1, 1n, 5_000_000n), state), /insufficient funds/);
  assert.equal(mempool.size, 1);
});

test("selects transactions in nonce order even when they arrive backwards", () => {
  const mempool = new Mempool(10);
  const state = funded();

  const second = transfer(sender.privateKey, 1, 5n);
  const first = transfer(sender.privateKey, 0, 5n);
  mempool.add(second, state);
  mempool.add(first, state);

  const selected = mempool.selectForBlock(state, 10);
  assert.deepEqual(
    selected.map((tx) => tx.nonce),
    [0, 1],
  );
});

test("prefers the higher fee when a block can only hold one transaction", () => {
  const mempool = new Mempool(10);
  const state = funded();

  mempool.add(transfer(sender.privateKey, 0, 10n), state);
  const rich = transfer(other.privateKey, 0, 100n);
  mempool.add(rich, state);

  const selected = mempool.selectForBlock(state, 1);
  assert.equal(selected.length, 1);
  assert.equal(txHash(selected[0]!), txHash(rich));
});

test("limits selection to eligible senders", () => {
  const mempool = new Mempool(10);
  const state = funded();

  mempool.add(transfer(sender.privateKey, 0, 5n), state);
  mempool.add(transfer(other.privateKey, 0, 50n), state);

  const selected = mempool.selectForBlock(state, 10, (tx) => tx.from === sender.address);
  assert.equal(selected.length, 1);
  assert.equal(selected[0]!.from, sender.address);
});

test("stops selecting a sender whose next nonce cannot be funded", () => {
  const mempool = new Mempool(10);
  const state = funded(10_000n);

  mempool.add(transfer(sender.privateKey, 0, 0n, 9_000n), state);
  mempool.add(transfer(sender.privateKey, 1, 0n, 9_000n), state);

  const selected = mempool.selectForBlock(state, 10);
  assert.equal(selected.length, 1);
  assert.equal(selected[0]!.nonce, 0);
});

test("replaces a pending transaction only with a higher fee", () => {
  const mempool = new Mempool(10);
  const state = funded();

  const cheap = transfer(sender.privateKey, 0, 10n);
  mempool.add(cheap, state);

  assert.throws(() => mempool.add(transfer(sender.privateKey, 0, 10n, 1_000n, 1), state), /equal or higher fee/);

  const expensive = transfer(sender.privateKey, 0, 50n, 1_000n, 2);
  mempool.add(expensive, state);

  assert.equal(mempool.size, 1);
  assert.equal(mempool.has(txHash(cheap)), false);
  assert.equal(mempool.has(txHash(expensive)), true);
});

test("purges transactions whose nonce the chain has passed", () => {
  const mempool = new Mempool(10);
  const state = funded();

  const tx = transfer(sender.privateKey, 0, 1n);
  mempool.add(tx, state);

  const advanced = state.clone();
  advanced.applyTx(tx);

  assert.equal(mempool.purge(advanced), 1);
  assert.equal(mempool.size, 0);
});
