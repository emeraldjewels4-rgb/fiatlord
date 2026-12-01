import assert from "node:assert/strict";
import { test } from "node:test";
import { generateKeyPair } from "../src/crypto.ts";
import { State } from "../src/state.ts";
import {
  createTransaction,
  parseSignedTx,
  signTransaction,
  txHash,
  validateTransaction,
  verifyTransaction,
} from "../src/tx.ts";

const sender = generateKeyPair();
const recipient = generateKeyPair();

function fundedState(balance = 10_000_000_000n): State {
  return State.fromAllocations([{ address: sender.address, amount: balance.toString() }]);
}

test("signs a transfer that verifies and hashes deterministically", () => {
  const tx = createTransaction(
    { to: recipient.address, amount: 1_000_000n, fee: 10_000n, nonce: 0, timestamp: 1_700_000_000_000 },
    sender.privateKey,
  );

  assert.equal(verifyTransaction(tx), true);
  assert.equal(tx.from, sender.address);
  assert.equal(tx.amount, "1000000");
  assert.equal(txHash(tx), txHash({ ...tx }));
});

test("tampering with an amount breaks the signature", () => {
  const tx = createTransaction(
    { to: recipient.address, amount: 1_000_000n, fee: 10_000n, nonce: 0, timestamp: 1_700_000_000_000 },
    sender.privateKey,
  );
  assert.equal(verifyTransaction({ ...tx, amount: "2000000" }), false);
  assert.equal(verifyTransaction({ ...tx, to: recipient.address, memo: "changed" }), false);
});

test("refuses to sign for an address the key does not control", () => {
  assert.throws(() =>
    signTransaction(
      {
        version: 1,
        from: recipient.address,
        to: sender.address,
        amount: "1",
        fee: "0",
        nonce: 0,
        timestamp: Date.now(),
      },
      sender.privateKey,
    ),
  );
});

test("parses a signed transaction from JSON and rejects malformed input", () => {
  const tx = createTransaction(
    { to: recipient.address, amount: 5n, fee: 0n, nonce: 2, timestamp: Date.now(), memo: "hello" },
    sender.privateKey,
  );

  const parsed = parseSignedTx(JSON.parse(JSON.stringify(tx)));
  assert.deepEqual(parsed, tx);

  assert.throws(() => parseSignedTx({ ...tx, version: 99 }));
  assert.throws(() => parseSignedTx({ ...tx, to: "not-an-address" }));
  assert.throws(() => parseSignedTx({ ...tx, amount: 5 }));
  assert.throws(() => parseSignedTx({ ...tx, nonce: -1 }));
  assert.throws(() => parseSignedTx({ ...tx, signature: "00" }));
  assert.throws(() => parseSignedTx({ ...tx, memo: "x".repeat(257) }));
});

test("validates nonce, balance and signature against state", () => {
  const state = fundedState(1_000_000n);

  const good = createTransaction(
    { to: recipient.address, amount: 900_000n, fee: 1_000n, nonce: 0, timestamp: Date.now() },
    sender.privateKey,
  );
  assert.doesNotThrow(() => validateTransaction(good, state));

  const tooMuch = createTransaction(
    { to: recipient.address, amount: 5_000_000n, fee: 1_000n, nonce: 0, timestamp: Date.now() },
    sender.privateKey,
  );
  assert.throws(() => validateTransaction(tooMuch, state), /insufficient funds/);

  const wrongNonce = createTransaction(
    { to: recipient.address, amount: 1n, fee: 0n, nonce: 7, timestamp: Date.now() },
    sender.privateKey,
  );
  assert.throws(() => validateTransaction(wrongNonce, state), /nonce/);

  assert.throws(() => validateTransaction({ ...good, fee: "0" }, state), /signature/);
});
