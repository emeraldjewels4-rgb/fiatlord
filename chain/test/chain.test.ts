import assert from "node:assert/strict";
import { test } from "node:test";
import {
  blockHash,
  blockRewardAt,
  BLOCK_VERSION,
  hashToBigInt,
  targetFromDifficulty,
  mineHeaderSync,
} from "../src/block.ts";
import { EMPTY_MERKLE_ROOT, ZERO_HASH } from "../src/crypto.ts";
import { Mempool } from "../src/mempool.ts";
import { createTransaction, txHash } from "../src/tx.ts";
import {
  mineBlocks,
  minerFor,
  newWallet,
  openChain,
  testConfig,
  waitFor,
} from "./helpers.ts";

test("bootstraps genesis, mines blocks, and reloads the same chain", async () => {
  const wallet = newWallet();
  const config = await testConfig();

  const chain = await openChain(config);
  assert.equal(chain.height, 0);
  assert.match(chain.genesisHash, /^[0-9a-f]{64}$/);

  await mineBlocks(chain, wallet.address, 3);
  assert.equal(chain.height, 3);
  assert.equal(chain.stateView.balance(wallet.address), 300_000_000n);
  const tipHash = chain.bestHash;

  await chain.close();

  const reopened = await openChain(config);
  assert.equal(reopened.height, 3);
  assert.equal(reopened.bestHash, tipHash);
  assert.equal(reopened.stateView.balance(wallet.address), 300_000_000n);
  await reopened.close();
});

test("refuses a data directory that belongs to another genesis", async () => {
  const config = await testConfig();
  const chain = await openChain(config);
  await chain.close();

  const other = {
    ...config,
    genesis: { ...config.genesis, timestamp: config.genesis.timestamp - 1000 },
  };
  await assert.rejects(() => openChain(other), /genesis/);
});

test("includes a signed transfer in a block and indexes it", async () => {
  const funder = newWallet();
  const recipient = newWallet();
  const miner = newWallet();

  const config = await testConfig();
  config.genesis.allocations = [{ address: funder.address, amount: "1000000000" }];

  const chain = await openChain(config);
  const mempool = new Mempool(100);

  const tx = createTransaction(
    { to: recipient.address, amount: 250_000_000n, fee: 1_000_000n, nonce: 0, timestamp: Date.now() },
    funder.privateKey,
  );
  mempool.add(tx, chain.stateView);

  const mined = await minerFor(chain, mempool, miner.address).mineOnce();
  assert.ok(mined);
  assert.equal(mined!.transactions.length, 1);
  assert.equal(chain.stateView.balance(recipient.address), 250_000_000n);
  assert.equal(chain.stateView.balance(funder.address), 1_000_000_000n - 251_000_000n);
  assert.equal(chain.stateView.balance(miner.address), 100_000_000n + 1_000_000n);

  const found = chain.transaction(txHash(tx));
  assert.ok(found);
  assert.equal(found!.location.height, 1);
  assert.equal(found!.location.index, 0);

  await chain.close();
});

test("does not reorganise onto a branch with less work", async () => {
  const wallet = newWallet();
  const configA = await testConfig();
  const chainA = await openChain(configA);
  await mineBlocks(chainA, wallet.address, 2);

  const chainB = await openChain(await testConfig({ genesis: configA.genesis }));
  await mineBlocks(chainB, wallet.address, 1);

  const result = await chainA.addBlock(chainB.blockAt(1)!);
  assert.equal(result.accepted, false);
  assert.equal(chainA.height, 2);
  assert.equal(chainA.bestHash, chainA.blockAt(2) ? blockHash(chainA.blockAt(2)!.header) : "");

  await chainA.close();
  await chainB.close();
});

test("adopts a heavier branch and replays state from the fork point", async () => {
  const wallet = newWallet();
  const configA = await testConfig();
  const chainA = await openChain(configA);
  await mineBlocks(chainA, wallet.address, 2);

  const chainB = await openChain(await testConfig({ genesis: configA.genesis }));
  await mineBlocks(chainB, wallet.address, 3);

  const branch = [chainB.blockAt(1)!, chainB.blockAt(2)!, chainB.blockAt(3)!];
  const result = await chainA.adoptCandidate(chainA.genesisHash, branch);

  assert.equal(result.adopted, true);
  assert.equal(result.removed, 2);
  assert.equal(result.added, 3);
  assert.equal(chainA.height, 3);
  assert.equal(chainA.bestHash, chainB.bestHash);
  assert.equal(chainA.stateView.balance(wallet.address), 300_000_000n);

  await chainA.close();
  await chainB.close();
});

test("rejects a block whose proof of work does not meet the target", async () => {
  const wallet = newWallet();
  const config = await testConfig();
  const chain = await openChain(config);
  await mineBlocks(chain, wallet.address, 1);

  const height = chain.height + 1;
  const difficulty = chain.expectedDifficulty();
  const reward = blockRewardAt(config, height);
  const header = {
    version: BLOCK_VERSION,
    chainId: config.chainId,
    height,
    prevHash: chain.bestHash,
    merkleRoot: EMPTY_MERKLE_ROOT,
    stateRoot: ZERO_HASH,
    timestamp: Date.now(),
    difficulty,
    nonce: 0,
    miner: wallet.address,
  };
  header.stateRoot = chain.stateView.applyBlock({ header, transactions: [] }, reward).state.root();

  const target = targetFromDifficulty(difficulty);
  let nonce = 0;
  while (true) {
    header.nonce = nonce;
    if (hashToBigInt(blockHash(header)) >= target) break;
    nonce += 1;
  }

  const result = await chain.addBlock({ header, transactions: [] });
  assert.equal(result.accepted, false);
  assert.match(result.reason ?? "", /difficulty/);
  await chain.close();
});

test("rejects a block that claims the wrong state root", async () => {
  const wallet = newWallet();
  const config = await testConfig();
  const chain = await openChain(config);
  await mineBlocks(chain, wallet.address, 1);

  const height = chain.height + 1;
  const header = mineHeaderSync(
    {
      version: BLOCK_VERSION,
      chainId: config.chainId,
      height,
      prevHash: chain.bestHash,
      merkleRoot: EMPTY_MERKLE_ROOT,
      stateRoot: ZERO_HASH,
      timestamp: Date.now(),
      difficulty: chain.expectedDifficulty(),
      nonce: 0,
      miner: wallet.address,
    },
    chain.expectedDifficulty(),
  );

  const result = await chain.addBlock({ header, transactions: [] });
  assert.equal(result.accepted, false);
  assert.match(result.reason ?? "", /state root/);
  await chain.close();
});

test("accepts blocks mined one after another and reports them as recent", async () => {
  const wallet = newWallet();
  const config = await testConfig();
  const chain = await openChain(config);

  for (let index = 0; index < 3; index += 1) {
    await mineBlocks(chain, wallet.address, 1);
    await waitFor(() => chain.height === index + 1, "height to advance");
  }

  const recent = chain.recentBlocks(10);
  assert.equal(recent.length, 4);
  assert.equal(recent[0]!.height, 3);
  assert.equal(recent[3]!.height, 0);
  await chain.close();
});


test("rejects a block with more transactions than the configured cap", async () => {
  const wallet = newWallet();
  const config = await testConfig();
  const chain = await openChain(config);
  await mineBlocks(chain, wallet.address, 1);

  const result = await chain.addBlock({
    header: {
      version: BLOCK_VERSION,
      chainId: config.chainId,
      height: chain.height + 1,
      prevHash: chain.bestHash,
      merkleRoot: EMPTY_MERKLE_ROOT,
      stateRoot: ZERO_HASH,
      timestamp: Date.now(),
      difficulty: chain.expectedDifficulty(),
      nonce: 0,
      miner: wallet.address,
    },
    transactions: new Array(config.mempool.maxBlockTransactions + 1),
  });

  assert.equal(result.accepted, false);
  assert.match(result.reason ?? "", /limit is/);
  await chain.close();
});
