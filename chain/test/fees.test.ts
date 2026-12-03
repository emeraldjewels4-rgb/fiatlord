import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { defaultConfig } from "../src/config.ts";
import { generateKeyPair } from "../src/crypto.ts";
import {
  createFeeWallet,
  feeWalletPath,
  listFeeWallets,
  readFeeWallet,
} from "../src/fee-wallet.ts";
import { assetFee, evmFeeBps, feeUnits, feeWalletFor } from "../src/fees.ts";
import { Mempool } from "../src/mempool.ts";
import { State } from "../src/state.ts";
import type { FeePolicy } from "../src/state.ts";
import { createTransaction } from "../src/tx.ts";
import type { Block } from "../src/types.ts";
import { testConfig, tempDir } from "./helpers.ts";

const ZERO = "0".repeat(64);

function headerFor(miner: string, height = 1): Block["header"] {
  return {
    version: 1,
    chainId: "test",
    height,
    prevHash: ZERO,
    merkleRoot: ZERO,
    stateRoot: ZERO,
    timestamp: Date.now(),
    difficulty: 1,
    nonce: 0,
    miner,
  };
}

test("the LVR protocol fee is a fixed 0.66 LVR", () => {
  const fees = { ...defaultConfig().fees, enabled: true };
  assert.equal(feeUnits(fees, 8), 66_000_000n);
  assert.equal(feeUnits(fees, 6), 660_000n);
  assert.equal(feeUnits(fees, 0), 0n, "a fee below one whole unit is zero at zero decimals");
});

test("EVM fees are basis points of the source amount", () => {
  const wallet = "0x00000000000000000000000000000000000000aa";
  const daiWallet = "0x00000000000000000000000000000000000000bb";
  const fees = {
    ...defaultConfig().fees,
    enabled: true,
    evm: { defaultBps: 10, assetBps: { dai: 25 } },
    wallets: { usdc: wallet, dai: daiWallet },
  };

  assert.equal(evmFeeBps(fees, "USDC"), 10);
  assert.equal(evmFeeBps(fees, "DAI"), 25);
  assert.equal(
    feeWalletFor(fees, "USDC"),
    wallet,
  );
  assert.deepEqual(assetFee(fees, "USDC", 10_000_000n), {
    asset: "usdc",
    amount: "10000",
    wallet,
    bps: 10,
  });
  assert.deepEqual(assetFee(fees, "DAI", 10_000_000n), {
    asset: "dai",
    amount: "25000",
    wallet: daiWallet,
    bps: 25,
  });
  assert.equal(assetFee(fees, "USDC", 999n), null, "a fee that floors to zero is no fee");
  assert.equal(assetFee({ ...fees, wallets: {} }, "USDC", 10_000_000n), null, "no wallet means no collectable fee");
});

test("an active protocol fee is deducted and credited to the fee wallet", () => {
  const sender = generateKeyPair();
  const recipient = generateKeyPair();
  const miner = generateKeyPair();
  const feeWallet = generateKeyPair();

  const state = State.fromAllocations([{ address: sender.address, amount: "100000000" }]);
  const tx = createTransaction(
    { to: recipient.address, amount: 250_000n, fee: 10_000n, nonce: 0, timestamp: Date.now() },
    sender.privateKey,
  );
  const policy: FeePolicy = {
    wallet: feeWallet.address,
    surcharge: 66_000_000n,
    activationHeight: 1,
  };

  const applied = state.applyBlock(
    { header: headerFor(miner.address), transactions: [tx] },
    5_000_000_000n,
    policy,
  );

  assert.equal(applied.fees, 10_000n);
  assert.equal(applied.surcharge, 66_000_000n);
  assert.equal(applied.state.balance(sender.address), 33_740_000n);
  assert.equal(applied.state.balance(recipient.address), 250_000n);
  assert.equal(applied.state.balance(miner.address), 5_000_010_000n);
  assert.equal(applied.state.balance(feeWallet.address), 66_000_000n);
  assert.equal(applied.state.totalSupply(), 5_100_000_000n);
});

test("the protocol fee is not charged before its activation height", () => {
  const sender = generateKeyPair();
  const recipient = generateKeyPair();
  const miner = generateKeyPair();
  const feeWallet = generateKeyPair();

  const state = State.fromAllocations([{ address: sender.address, amount: "100000000" }]);
  const tx = createTransaction(
    { to: recipient.address, amount: 250_000n, fee: 10_000n, nonce: 0, timestamp: Date.now() },
    sender.privateKey,
  );
  const applied = state.applyBlock(
    { header: headerFor(miner.address), transactions: [tx] },
    5_000_000_000n,
    { wallet: feeWallet.address, surcharge: 66_000_000n, activationHeight: 2 },
  );

  assert.equal(applied.surcharge, 0n);
  assert.equal(applied.state.balance(sender.address), 99_740_000n);
  assert.equal(applied.state.balance(feeWallet.address), 0n);
});

test("a transfer to the configured LVR burn address destroys supply and pays no surcharge", () => {
  const sender = generateKeyPair();
  const miner = generateKeyPair();
  const feeWallet = generateKeyPair();
  const burn = generateKeyPair();

  const state = State.fromAllocations([{ address: sender.address, amount: "100000000" }]);
  const tx = createTransaction(
    { to: burn.address, amount: 99_990_000n, fee: 10_000n, nonce: 0, timestamp: Date.now() },
    sender.privateKey,
  );
  const applied = state.applyBlock(
    { header: headerFor(miner.address), transactions: [tx] },
    5_000_000_000n,
    {
      wallet: feeWallet.address,
      surcharge: 66_000_000n,
      activationHeight: 1,
      burnAddress: burn.address,
    },
  );

  assert.equal(applied.state.balance(sender.address), 0n);
  assert.equal(applied.state.balance(burn.address), 0n);
  assert.equal(applied.state.balance(feeWallet.address), 0n);
  assert.equal(applied.state.totalSupply(), 5_000_010_000n);
});

test("block selection will not include a transaction that cannot pay the surcharge", () => {
  const sender = generateKeyPair();
  const recipient = generateKeyPair();

  const state = State.fromAllocations([{ address: sender.address, amount: "260000" }]);
  const tx = createTransaction(
    { to: recipient.address, amount: 250_000n, fee: 10_000n, nonce: 0, timestamp: Date.now() },
    sender.privateKey,
  );
  const mempool = new Mempool(10);
  assert.doesNotThrow(() => mempool.add(tx, state));

  assert.equal(mempool.selectForBlock(state, 10).length, 1);
  assert.equal(mempool.selectForBlock(state, 10, 66_000_000n).length, 0);
});

test("block selection exempts the burn address from the surcharge", () => {
  const sender = generateKeyPair();
  const burn = generateKeyPair();

  const state = State.fromAllocations([{ address: sender.address, amount: "260000" }]);
  const tx = createTransaction(
    { to: burn.address, amount: 250_000n, fee: 10_000n, nonce: 0, timestamp: Date.now() },
    sender.privateKey,
  );
  const mempool = new Mempool(10);
  mempool.add(tx, state);

  assert.equal(mempool.selectForBlock(state, 10, 66_000_000n, burn.address).length, 1);
});

test("fee wallets are stored per asset and readable without exposing keys in summaries", async () => {
  const config = await testConfig();
  config.fees.dir = join(await tempDir(), "fee-wallets");

  const created = await createFeeWallet(config, "LVR");
  assert.equal(created.asset, "lvr");
  assert.equal(created.kind, "lvr");
  assert.equal(created.path, feeWalletPath(config, "lvr"));

  const wallet = await readFeeWallet(config, "lvr");
  assert.equal(wallet.address, created.address);
  assert.ok(wallet.privateKey.length > 0);

  const listed = await listFeeWallets(config);
  assert.equal(listed.length, 1);
  assert.equal(listed[0]!.address, created.address);
  assert.equal("privateKey" in listed[0]!, false);

  await assert.rejects(() => createFeeWallet(config, "btc"), /no BTC signer/);
});
