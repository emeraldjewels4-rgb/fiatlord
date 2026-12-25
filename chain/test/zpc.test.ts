import assert from "node:assert/strict";
import { test } from "node:test";
import { blockRewardAt } from "../src/block.ts";
import { loadConfig } from "../src/config.ts";
import { generateKeyPair, sha256Hex } from "../src/crypto.ts";
import { Mempool } from "../src/mempool.ts";
import { secp256k1AddressFromPrivate } from "../src/secp256k1.ts";
import { State } from "../src/state.ts";
import type { GenesisCoinConfig } from "../src/config.ts";
import {
  minimumFeeForDecimals,
  NIGHTOWL_BLOCK_VERSION,
  NIGHTOWL_MINIMUM_FEE,
  nightowlFeePolicy,
  setNightowlForkHeightForTests,
} from "../src/nightowl-fork.ts";
import {
  createSecp256k1Transaction,
  createTransaction,
  txHash,
  validateTransaction,
} from "../src/tx.ts";
import { minerFor, openChain, testConfig } from "./helpers.ts";
import type { Block } from "../src/types.ts";

const ZERO = "0".repeat(64);

function zpcCoin(allocations: { address: string; amount: string }[]): GenesisCoinConfig {
  return {
    symbol: "ZPC",
    name: "ZipCoin",
    decimals: 0,
    maxSupply: "1000000000",
    allocations,
  };
}

function headerFor(miner: string): Block["header"] {
  return {
    version: 1,
    chainId: "test",
    height: 1,
    prevHash: ZERO,
    merkleRoot: ZERO,
    stateRoot: ZERO,
    timestamp: 1_700_000_000_000,
    difficulty: 1,
    nonce: 0,
    miner,
  };
}

test("ZPC genesis supply matches its allocations", () => {
  const config = loadConfig("chain.config.json", {});
  const zpc = (config.genesis.coins ?? []).find((coin) => coin.symbol === "ZPC");
  assert.ok(zpc, "the shipped genesis must include ZPC");
  assert.equal(zpc.name, "ZipCoin");
  assert.equal(zpc.decimals, 0);
  assert.equal(zpc.maxSupply, "1000000000");

  const allocated = zpc.allocations.reduce((sum, entry) => sum + BigInt(entry.amount), 0n);
  assert.equal(allocated, 705_005_658n);

  const state = State.fromAllocations(config.genesis.allocations, config.genesis.coins ?? []);
  assert.equal(state.coinSupply("ZPC"), allocated);
  const first = zpc.allocations[0]!;
  const last = zpc.allocations[zpc.allocations.length - 1]!;
  assert.equal(state.coinBalance("ZPC", first.address), BigInt(first.amount));
  assert.equal(state.coinBalance("ZPC", last.address), BigInt(last.amount));
});

test("the shipped fork policy gives ZPC its own minimum and fee wallet", () => {
  const config = loadConfig("chain.config.json", {});
  const zpc = (config.genesis.coins ?? []).find((coin) => coin.symbol === "ZPC");
  assert.ok(zpc, "the shipped genesis must include ZPC");
  const nightowl = config.fees.wallets.nightowl;
  const zpcWallet = config.fees.wallets.zpc;
  assert.ok(nightowl, "the shipped config must keep the NIGHTOWL fee wallet");
  assert.ok(zpcWallet, "the shipped config must include a ZPC fee wallet");
  assert.notEqual(zpcWallet, nightowl, "the coin fee wallet is separate from the NIGHTOWL wallet");

  const policy = nightowlFeePolicy(nightowl, config.genesis.coins ?? [], config.fees.wallets);
  assert.equal(zpc.allocations.length, 733);
  assert.equal(policy.minimumFee, NIGHTOWL_MINIMUM_FEE);
  assert.equal(policy.coinMinimumFees.ZPC, 1n);
  assert.equal(policy.coinFeeWallets.ZPC, zpcWallet);
  assert.equal(policy.minerBps, 0);
  assert.equal(policy.treasuryBps, 10_000);
  assert.equal(minimumFeeForDecimals(0), 1n);
  assert.equal(minimumFeeForDecimals(2), 66n);
  assert.equal(minimumFeeForDecimals(8), 66_000_000n);
});

test("before the fork a secp256k1 owner transfers ZPC and pays the fee in NIGHTOWL", () => {
  const senderKey = `0x${sha256Hex("loveriver-zpc-test-sender")}`;
  const sender = secp256k1AddressFromPrivate(senderKey);
  const recipient = generateKeyPair().address;
  const blockMiner = generateKeyPair();

  const state = State.fromAllocations(
    [{ address: sender, amount: "10000" }],
    [{ symbol: "ZPC", allocations: [{ address: sender, amount: "100" }] }],
  );
  const tx = createSecp256k1Transaction(
    {
      to: recipient,
      amount: 25n,
      fee: 1000n,
      nonce: 0,
      timestamp: 1_700_000_000_000,
      coin: "ZPC",
    },
    senderKey,
  );

  validateTransaction(tx, state);
  const applied = state.applyBlock(
    { header: headerFor(blockMiner.address), transactions: [tx] },
    0n,
  );

  assert.equal(applied.fees, 1000n);
  assert.equal(applied.state.coinBalance("ZPC", sender), 75n, "the amount leaves the sender's ZPC balance");
  assert.equal(applied.state.coinBalance("ZPC", recipient), 25n);
  assert.equal(applied.state.balance(sender), 9000n);
  assert.equal(applied.state.balance(recipient), 0n);
  assert.equal(applied.state.balance(blockMiner.address), 1000n);
  assert.equal(applied.state.nonce(sender), 1);
  assert.equal(applied.state.coinSupply("ZPC"), 100n, "a ZPC transfer does not mint new ZPC");
  assert.equal(applied.state.totalSupply(), 10000n);
});

test("a block cannot take a genesis coin past its maxSupply", async () => {
  const holder = generateKeyPair();
  const miner = generateKeyPair();
  const config = await testConfig();
  config.genesis.allocations = [];
  config.genesis.coins = [
    {
      symbol: "ZPC",
      name: "ZipCoin",
      decimals: 0,
      maxSupply: "100",
      allocations: [{ address: holder.address, amount: "101" }],
    },
  ];
  const chain = await openChain(config);
  try {
    const block = await minerFor(chain, new Mempool(10), miner.address).mineOnce();
    assert.equal(block, null, "a block that leaves ZPC above its maxSupply is rejected");
    assert.equal(chain.height, 0);
    assert.equal(chain.stateView.coinSupply("ZPC"), 101n);
  } finally {
    await chain.close();
  }
});

test("a post-fork ZPC transfer pays its fee in ZPC, minimum to NIGHTOWL wallet and excess to ZPC wallet", () => {
  const importedKey = `0x${sha256Hex("loveriver-post-fork-imported")}`;
  const imported = secp256k1AddressFromPrivate(importedKey);
  const recipient = generateKeyPair();
  const blockMiner = generateKeyPair();
  const nightowlWallet = generateKeyPair().address;
  const zpcWallet = generateKeyPair().address;
  const coins = [zpcCoin([{ address: imported, amount: "100" }])];
  const state = State.fromAllocations([], coins);
  const policy = nightowlFeePolicy(nightowlWallet, coins, {
    nightowl: nightowlWallet,
    zpc: zpcWallet,
  });
  assert.equal(state.balance(imported), 0n);
  assert.equal(state.coinBalance("ZPC", imported), 100n);

  const zeroFee = createSecp256k1Transaction(
    { to: recipient.address, amount: 25n, fee: 0n, nonce: 0, timestamp: Date.now(), coin: "ZPC" },
    importedKey,
  );
  assert.throws(
    () => state.applyBlock(
      { header: headerFor(blockMiner.address), transactions: [zeroFee] },
      0n,
      policy,
    ),
    /below the 1 ZPC minimum/,
  );

  const fee = 3n;
  const tx = createSecp256k1Transaction(
    { to: recipient.address, amount: 25n, fee, nonce: 0, timestamp: Date.now(), coin: "ZPC" },
    importedKey,
  );
  assert.equal(tx.from, imported);
  assert.equal(tx.scheme, "secp256k1");
  const applied = state.applyBlock(
    { header: headerFor(blockMiner.address), transactions: [tx] },
    0n,
    policy,
  );

  assert.equal(applied.fees, fee);
  assert.equal(applied.treasury, 0n, "the coin fee is not a NIGHTOWL balance");
  assert.equal(applied.state.balance(imported), 0n, "the sender needs no NIGHTOWL");
  assert.equal(applied.state.balance(nightowlWallet), 0n);
  assert.equal(applied.state.balance(zpcWallet), 0n);
  assert.equal(applied.state.balance(blockMiner.address), 0n, "the miner gets the block reward only");
  assert.equal(applied.state.balance(recipient.address), 0n);
  assert.equal(applied.state.coinBalance("ZPC", imported), 72n, "amount plus fee leave the ZPC balance");
  assert.equal(applied.state.coinBalance("ZPC", recipient.address), 25n);
  assert.equal(applied.state.coinBalance("ZPC", nightowlWallet), 1n, "the 1 ZPC minimum goes to the NIGHTOWL fee wallet");
  assert.equal(applied.state.coinBalance("ZPC", zpcWallet), 2n, "the extra 2 ZPC go to the ZPC fee wallet");
  assert.equal(applied.state.coinSupply("ZPC"), 100n);
  assert.equal(applied.state.totalSupply(), 0n);
  assert.equal(applied.state.nonce(imported), 1);

  // At the minimum, all of it goes to the NIGHTOWL fee wallet and nothing to
  // the coin wallet.
  const minimumState = State.fromAllocations([], coins);
  const minimumTx = createSecp256k1Transaction(
    { to: recipient.address, amount: 25n, fee: 1n, nonce: 0, timestamp: Date.now(), coin: "ZPC" },
    importedKey,
  );
  const atMinimum = minimumState.applyBlock(
    { header: headerFor(blockMiner.address), transactions: [minimumTx] },
    0n,
    policy,
  );
  assert.equal(atMinimum.state.coinBalance("ZPC", nightowlWallet), 1n);
  assert.equal(atMinimum.state.coinBalance("ZPC", zpcWallet), 0n);
  assert.equal(atMinimum.state.coinBalance("ZPC", imported), 74n);
});

test("the post-fork minimum applies to native NIGHTOWL transfers and pays the NIGHTOWL fee wallet", () => {
  const sender = generateKeyPair();
  const recipient = generateKeyPair();
  const blockMiner = generateKeyPair();
  const feeWallet = generateKeyPair();
  const state = State.fromAllocations([
    { address: sender.address, amount: "1000000000" },
  ]);
  const policy = nightowlFeePolicy(feeWallet.address);

  const lowFee = createTransaction(
    {
      to: recipient.address,
      amount: 1000n,
      fee: NIGHTOWL_MINIMUM_FEE - 1n,
      nonce: 0,
      timestamp: Date.now(),
    },
    sender.privateKey,
  );
  assert.throws(
    () => state.applyBlock({ header: headerFor(blockMiner.address), transactions: [lowFee] }, 0n, policy),
    /below the .* NIGHTOWL minimum/,
  );

  const fee = NIGHTOWL_MINIMUM_FEE + 7n;
  const tx = createTransaction(
    { to: recipient.address, amount: 1000n, fee, nonce: 0, timestamp: Date.now() },
    sender.privateKey,
  );
  const applied = state.applyBlock(
    { header: headerFor(blockMiner.address), transactions: [tx] },
    100n,
    policy,
  );
  assert.equal(applied.state.balance(feeWallet.address), fee);
  assert.equal(applied.state.balance(blockMiner.address), 100n, "the miner gets the block reward only");
  assert.equal(applied.state.balance(sender.address), 1_000_000_000n - 1000n - fee);
});

test("another genesis coin also pays its own fee and splits it with its own wallet", () => {
  const holderKey = `0x${sha256Hex("loveriver-post-fork-other-coin")}`;
  const holder = secp256k1AddressFromPrivate(holderKey);
  const recipient = generateKeyPair();
  const blockMiner = generateKeyPair();
  const nightowlWallet = generateKeyPair().address;
  const fooWallet = generateKeyPair().address;
  const coins: GenesisCoinConfig[] = [
    {
      symbol: "FOO",
      name: "FooCoin",
      decimals: 0,
      maxSupply: "1000",
      allocations: [{ address: holder, amount: "100" }],
    },
  ];
  const state = State.fromAllocations([], coins);
  const policy = nightowlFeePolicy(nightowlWallet, coins, {
    nightowl: nightowlWallet,
    foo: fooWallet,
  });
  assert.equal(policy.coinMinimumFees.FOO, 1n);
  assert.equal(policy.coinFeeWallets.FOO, fooWallet);

  const lowFee = createSecp256k1Transaction(
    { to: recipient.address, amount: 10n, fee: 0n, nonce: 0, timestamp: Date.now(), coin: "FOO" },
    holderKey,
  );
  assert.throws(
    () => state.applyBlock({ header: headerFor(blockMiner.address), transactions: [lowFee] }, 0n, policy),
    /below the 1 FOO minimum/,
  );

  const tx = createSecp256k1Transaction(
    { to: recipient.address, amount: 10n, fee: 2n, nonce: 0, timestamp: Date.now(), coin: "FOO" },
    holderKey,
  );
  const applied = state.applyBlock(
    { header: headerFor(blockMiner.address), transactions: [tx] },
    0n,
    policy,
  );
  assert.equal(applied.state.coinBalance("FOO", holder), 88n);
  assert.equal(applied.state.coinBalance("FOO", recipient.address), 10n);
  assert.equal(applied.state.coinBalance("FOO", nightowlWallet), 1n);
  assert.equal(applied.state.coinBalance("FOO", fooWallet), 1n);
  assert.equal(applied.state.coinBalance("FOO", blockMiner.address), 0n);
});

test("a post-fork minimum-fee ZPC transfer mines through the chain without NIGHTOWL", async () => {
  const senderKey = `0x${sha256Hex("loveriver-own-coin-chain-sender")}`;
  const sender = secp256k1AddressFromPrivate(senderKey);
  const recipient = generateKeyPair();
  const blockMiner = generateKeyPair();
  const nightowlWallet = generateKeyPair().address;
  const zpcWallet = generateKeyPair().address;
  const config = await testConfig();
  config.genesis.allocations = [];
  config.genesis.coins = [zpcCoin([{ address: sender, amount: "100" }])];
  config.fees.wallets.nightowl = nightowlWallet;
  config.fees.wallets.zpc = zpcWallet;

  setNightowlForkHeightForTests(1);
  const chain = await openChain(config);
  try {
    const mempool = new Mempool(config.mempool.maxTransactions);
    const tx = createSecp256k1Transaction(
      { to: recipient.address, amount: 25n, fee: 1n, nonce: 0, timestamp: Date.now(), coin: "ZPC" },
      senderKey,
    );
    mempool.add(tx, chain.stateView, { feeInCoin: true });

    const block = await minerFor(chain, mempool, blockMiner.address).mineOnce();
    assert.ok(block, "the miner produced a block");
    assert.equal(chain.height, 1);
    assert.equal(block.header.version, NIGHTOWL_BLOCK_VERSION);
    assert.deepEqual(block.transactions.map(txHash), [txHash(tx)]);

    const reward = blockRewardAt(config, 1);
    assert.equal(chain.stateView.balance(blockMiner.address), reward, "the miner gets the reward only");
    assert.equal(chain.stateView.balance(nightowlWallet), 0n);
    assert.equal(chain.stateView.balance(sender), 0n, "the sender needs no NIGHTOWL");
    assert.equal(chain.stateView.coinBalance("ZPC", sender), 74n);
    assert.equal(chain.stateView.coinBalance("ZPC", recipient.address), 25n);
    assert.equal(chain.stateView.coinBalance("ZPC", nightowlWallet), 1n);
    assert.equal(chain.stateView.coinBalance("ZPC", zpcWallet), 0n);
    assert.equal(chain.stateView.coinSupply("ZPC"), 100n);
  } finally {
    await chain.close();
    setNightowlForkHeightForTests(null);
  }
});
