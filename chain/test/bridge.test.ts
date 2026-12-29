import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { State } from "../src/state.ts";
import { createTransaction } from "../src/tx.ts";

const wallet = JSON.parse(readFileSync("keys/bridge.json", "utf8"));
const bridgeAddr = wallet.address;

test("bridge mint credits coin", () => {
  const recipient = "flVFSok9KZq14wkXarRVpcLTS8eKAdCCLX9v";
  const state = State.fromAllocations(
    [{ address: bridgeAddr, amount: "100000000" }],
    [{ symbol: "KLDA", name: "Kloud Angel", decimals: 8, allocations: [] }],
    bridgeAddr,
  );

  const mintTx = createTransaction(
    { to: recipient, amount: 50000000n, fee: 0n, nonce: 0, coin: "KLDA", bridge: "mint" },
    wallet.privateKey,
  );
  state.applyTx(mintTx, null);
  assert.equal(state.coinBalance("KLDA", recipient), 50000000n);
});

test("bridge burn destroys coin", () => {
  const state = State.fromAllocations(
    [{ address: bridgeAddr, amount: "100000000" }],
    [{ symbol: "KLDA", name: "Kloud Angel", decimals: 8, allocations: [{ address: bridgeAddr, amount: "30000000" }] }],
    bridgeAddr,
  );

  const burnTx = createTransaction(
    { to: bridgeAddr, amount: 10000000n, fee: 1000n, nonce: 0, coin: "KLDA", bridge: "burn" },
    wallet.privateKey,
  );
  state.applyTx(burnTx, null);
  assert.equal(state.coinBalance("KLDA", bridgeAddr), 20000000n);
});

test("non-authority cannot mint", () => {
  const state = State.fromAllocations(
    [{ address: bridgeAddr, amount: "100000000" }],
    [{ symbol: "KLDA", name: "Kloud Angel", decimals: 8, allocations: [] }],
    bridgeAddr,
  );
  assert.throws(() => {
    const tx = createTransaction(
      { to: bridgeAddr, amount: 1000n, fee: 0n, nonce: 0, coin: "KLDA", bridge: "mint" },
      wallet.privateKey,
    );
    // tamper from to a different address
    (tx as any).from = "flVFSok9KZq14wkXarRVpcLTS8eKAdCCLX9v";
    // re-sign not possible; applyTx validates signature -> throws
    state.applyTx(tx, null);
  });
});