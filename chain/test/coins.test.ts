import assert from "node:assert/strict";
import { test } from "node:test";
import { loadConfig } from "../src/config.ts";
import { generateKeyPair } from "../src/crypto.ts";
import { Mempool } from "../src/mempool.ts";
import { startNode } from "../src/node.ts";
import { State } from "../src/state.ts";
import { createTransaction, txHash } from "../src/tx.ts";
import type { Block } from "../src/types.ts";
import { openChain, silentLogger, tempDir, testConfig, newWallet } from "./helpers.ts";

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

async function getJson<T>(url: string): Promise<T> {
  const response = await fetch(url);
  assert.equal(response.status, 200, `GET ${url} returned ${response.status}`);
  return (await response.json()) as T;
}

async function postJson(url: string, body: unknown): Promise<{ status: number; body: unknown }> {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: (await response.json()) as unknown };
}

test("the shipped genesis creates the documented ZPC supply without a cap", async () => {
  const config = loadConfig("chain.config.json", {});
  const zpc = config.genesis.coins?.find((coin) => coin.symbol === "ZPC");
  assert.ok(zpc, "the shipped config has a ZPC genesis coin");
  assert.equal(zpc.maxSupply, null, "ZPC has no supply cap");
  assert.equal(zpc.decimals, 0);

  assert.equal(zpc.allocations.length, 10732);
  const expectedCoin = zpc.allocations.reduce((sum, allocation) => sum + BigInt(allocation.amount), 0n);
  const expectedNative = config.genesis.allocations.reduce(
    (sum, allocation) => sum + BigInt(allocation.amount),
    0n,
  );
  assert.equal(expectedCoin, 9_999_705_005_658n);
  // The 733 existing holders stay first; the 9999 new wallets follow them.
  assert.equal(zpc.allocations[0]!.amount, "1");
  assert.equal(zpc.allocations[733]!.amount, "1000000000");

  config.dataDir = await tempDir();
  config.p2p.port = 0;
  config.rpc.port = 0;
  const chain = await openChain(config);
  try {
    assert.equal(chain.stateView.coinSupply("ZPC"), expectedCoin);
    assert.equal(chain.stateView.totalSupply(), expectedNative, "ZPC is separate from NIGHTOWL supply");
    const sample = zpc.allocations[0]!;
    assert.equal(chain.stateView.coinBalance("ZPC", sample.address), BigInt(sample.amount));
    assert.equal(JSON.stringify(chain.status().coins).includes("ZPC"), true);
  } finally {
    await chain.close();
  }
});

test("ZPC genesis allocations set coin balances and coin supply apart from NIGHTOWL", () => {
  const holder = generateKeyPair();
  const other = generateKeyPair();
  const state = State.fromAllocations(
    [{ address: holder.address, amount: "100000000" }],
    [
      {
        symbol: "ZPC",
        allocations: [
          { address: holder.address, amount: "500" },
          { address: other.address, amount: "75" },
        ],
      },
    ],
  );

  assert.equal(state.coinSupply("ZPC"), 575n);
  assert.equal(state.coinBalance("ZPC", holder.address), 500n);
  assert.equal(state.coinBalance("ZPC", other.address), 75n);
  assert.deepEqual(state.coinsOf(holder.address), { ZPC: 500n });
  assert.equal(state.totalSupply(), 100_000_000n);
});

test("a signed ZPC transfer moves ZPC, refills the sender, and takes its fee in NIGHTOWL", () => {
  const sender = generateKeyPair();
  const recipient = generateKeyPair();
  const miner = generateKeyPair();
  const state = State.fromAllocations(
    [{ address: sender.address, amount: "100000000" }],
    [
      {
        symbol: "ZPC",
        allocations: [{ address: sender.address, amount: "1000" }],
      },
    ],
  );
  const tx = createTransaction(
    {
      to: recipient.address,
      amount: 250n,
      fee: 10_000n,
      nonce: 0,
      timestamp: Date.now(),
      coin: "ZPC",
    },
    sender.privateKey,
  );

  const applied = state.applyBlock(
    { header: headerFor(miner.address), transactions: [tx] },
    5_000_000_000n,
  );

  assert.equal(applied.fees, 10_000n);
  assert.equal(applied.state.coinBalance("ZPC", sender.address), 1_000n, "the spent ZPC is minted back");
  assert.equal(applied.state.coinBalance("ZPC", recipient.address), 250n);
  assert.equal(applied.state.coinSupply("ZPC"), 1_250n);
  assert.equal(applied.state.balance(sender.address), 100_000_000n - 10_000n, "only the fee leaves NIGHTOWL");
  assert.equal(applied.state.balance(miner.address), 5_000_010_000n);
  assert.equal(applied.state.nonce(sender.address), 1);
});

test("a ZPC transaction needs ZPC funds and a NIGHTOWL fee", () => {
  const sender = generateKeyPair();
  const recipient = generateKeyPair();
  const miner = generateKeyPair();
  const coinOnly = State.fromAllocations(
    [],
    [
      {
        symbol: "ZPC",
        allocations: [{ address: sender.address, amount: "1000" }],
      },
    ],
  );
  const withNative = State.fromAllocations(
    [{ address: sender.address, amount: "100000000" }],
    [
      {
        symbol: "ZPC",
        allocations: [{ address: sender.address, amount: "1000" }],
      },
    ],
  );
  const block = { header: headerFor(miner.address), transactions: [] as ReturnType<typeof createTransaction>[] };

  const noFee = createTransaction(
    { to: recipient.address, amount: 100n, fee: 10_000n, nonce: 0, timestamp: Date.now(), coin: "ZPC" },
    sender.privateKey,
  );
  assert.throws(
    () => coinOnly.applyBlock({ ...block, transactions: [noFee] }, 1n),
    /insufficient funds for the NIGHTOWL fee/,
  );

  const unknownCoin = createTransaction(
    { to: recipient.address, amount: 100n, fee: 10_000n, nonce: 0, timestamp: Date.now(), coin: "NOPE" },
    sender.privateKey,
  );
  assert.throws(
    () => withNative.applyBlock({ ...block, transactions: [unknownCoin] }, 1n),
    /unknown coin NOPE/,
  );

  const tooMuchCoin = createTransaction(
    { to: recipient.address, amount: 1_001n, fee: 10_000n, nonce: 0, timestamp: Date.now(), coin: "ZPC" },
    sender.privateKey,
  );
  assert.throws(
    () => withNative.applyBlock({ ...block, transactions: [tooMuchCoin] }, 1n),
    /insufficient ZPC funds/,
  );
});

test("a ZPC transfer pays the NIGHTOWL fee and the NIGHTOWL protocol surcharge", () => {
  const sender = generateKeyPair();
  const recipient = generateKeyPair();
  const miner = generateKeyPair();
  const feeWallet = generateKeyPair();
  const fee = 10_000n;
  const surcharge = 66_000_000n;
  const reward = 5_000_000_000n;
  const state = State.fromAllocations(
    [{ address: sender.address, amount: "100000000" }],
    [
      {
        symbol: "ZPC",
        allocations: [{ address: sender.address, amount: "1000" }],
      },
    ],
  );
  const tx = createTransaction(
    { to: recipient.address, amount: 250n, fee, nonce: 0, timestamp: Date.now(), coin: "ZPC" },
    sender.privateKey,
  );

  const applied = state.applyBlock(
    { header: headerFor(miner.address), transactions: [tx] },
    reward,
    { wallet: feeWallet.address, surcharge, activationHeight: 1 },
  );

  assert.equal(applied.fees, fee);
  assert.equal(applied.surcharge, surcharge);
  assert.equal(applied.state.balance(sender.address), 100_000_000n - fee - surcharge);
  assert.equal(applied.state.balance(feeWallet.address), surcharge);
  assert.equal(applied.state.balance(miner.address), reward + fee);
  assert.equal(applied.state.coinBalance("ZPC", recipient.address), 250n);
  assert.equal(applied.state.coinBalance("ZPC", sender.address), 1_000n);
});

test("mempool selection orders nonces and tracks each sender's coin budget", () => {
  const alice = generateKeyPair();
  const bob = generateKeyPair();
  const recipient = generateKeyPair();
  const state = State.fromAllocations(
    [
      { address: alice.address, amount: "100000000" },
      { address: bob.address, amount: "100000000" },
    ],
    [
      {
        symbol: "ZPC",
        allocations: [{ address: alice.address, amount: "1000" }],
      },
    ],
  );
  const mempool = new Mempool(10);

  const aliceFirst = createTransaction(
    { to: recipient.address, amount: 400n, fee: 10_000n, nonce: 0, timestamp: Date.now(), coin: "ZPC" },
    alice.privateKey,
  );
  const aliceSecond = createTransaction(
    { to: recipient.address, amount: 700n, fee: 20_000n, nonce: 1, timestamp: Date.now() + 1, coin: "ZPC" },
    alice.privateKey,
  );
  const bobFirst = createTransaction(
    { to: recipient.address, amount: 1_000n, fee: 50_000n, nonce: 0, timestamp: Date.now() + 2 },
    bob.privateKey,
  );

  mempool.add(aliceSecond, state);
  mempool.add(aliceFirst, state);
  mempool.add(bobFirst, state);

  const selected = mempool.selectForBlock(state, 10);
  assert.deepEqual(selected.map(txHash), [txHash(bobFirst), txHash(aliceFirst)]);
  assert.equal(mempool.has(txHash(aliceSecond)), true, "the unaffordable later nonce stays pending");
});

test("coin API endpoints report ZPC genesis supply and update after a ZPC transfer", async () => {
  const holder = newWallet();
  const recipient = newWallet();
  const miner = newWallet();
  const config = await testConfig({ mining: { enabled: false, minerKey: miner.privateKey } });
  config.genesis.allocations = [{ address: holder.address, amount: "100000000" }];
  config.genesis.coins = [
    {
      symbol: "ZPC",
      name: "ZipCoin",
      decimals: 0,
      maxSupply: null,
      allocations: [{ address: holder.address, amount: "1000" }],
    },
  ];

  const node = await startNode({
    config,
    mine: false,
    nodeId: "aaaaaaaaaaaaaaaa",
    log: silentLogger,
  });
  const base = `http://127.0.0.1:${node.ports.rpc}`;

  type ApiCoin = {
    symbol: string;
    name: string;
    decimals: number;
    native?: boolean;
    supply: string;
    maxSupply?: string;
  };

  try {
    const coins = await getJson<{ coins: ApiCoin[] }>(`${base}/api/coins`);
    const native = coins.coins.find((coin) => coin.symbol === "NIGHTOWL");
    const zpc = coins.coins.find((coin) => coin.symbol === "ZPC");
    assert.ok(native);
    assert.ok(zpc);
    assert.equal(native.native, true);
    assert.equal(native.supply, "100000000");
    assert.equal(zpc.native, false);
    assert.equal(zpc.name, "ZipCoin");
    assert.equal(zpc.decimals, 0);
    assert.equal(zpc.supply, "1000");
    assert.equal(Object.hasOwn(zpc, "maxSupply"), false, "the uncapped coin omits maxSupply");

    const status = await getJson<{ coins: ApiCoin[] }>(`${base}/api/status`);
    assert.equal(status.coins.find((coin) => coin.symbol === "ZPC")?.supply, "1000");

    const ranked = await getJson<{
      accounts: { address: string; balance: string; nonce: number }[];
    }>(`${base}/api/accounts?coin=ZPC`);
    assert.deepEqual(ranked.accounts, [{ address: holder.address, balance: "1000", nonce: 0 }]);

    const holderAccount = await getJson<{
      balance: string;
      nonce: number;
      coins: Record<string, string>;
    }>(`${base}/api/account/${holder.address}`);
    assert.equal(holderAccount.balance, "100000000");
    assert.deepEqual(holderAccount.coins, { ZPC: "1000" });

    const unknownCoin = await fetch(`${base}/api/accounts?coin=NOPE`);
    assert.equal(unknownCoin.status, 400);

    const tx = createTransaction(
      {
        to: recipient.address,
        amount: 250n,
        fee: 10_000n,
        nonce: 0,
        timestamp: Date.now(),
        coin: "ZPC",
      },
      holder.privateKey,
    );
    const submitted = await postJson(`${base}/api/tx`, tx);
    assert.equal(submitted.status, 202);

    const mined = await postJson(`${base}/api/mine`, {});
    assert.equal(mined.status, 200);

    const updatedCoins = await getJson<{ coins: ApiCoin[] }>(`${base}/api/coins`);
    assert.equal(updatedCoins.coins.find((coin) => coin.symbol === "ZPC")?.supply, "1250");

    const recipientAccount = await getJson<{ coins: Record<string, string> }>(
      `${base}/api/account/${recipient.address}`,
    );
    assert.deepEqual(recipientAccount.coins, { ZPC: "250" });

    const holderAfter = await getJson<{
      balance: string;
      coins: Record<string, string>;
    }>(`${base}/api/account/${holder.address}`);
    assert.equal(holderAfter.balance, "99990000");
    assert.deepEqual(holderAfter.coins, { ZPC: "1000" });
  } finally {
    await node.stop();
  }
});
