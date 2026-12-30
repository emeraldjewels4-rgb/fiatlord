import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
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

test("repairs a duplicate-height tail on startup instead of refusing to load", async () => {
  const wallet = newWallet();
  const config = await testConfig();
  const chain = await openChain(config);
  await mineBlocks(chain, wallet.address, 3);
  const tipHash = chain.bestHash;
  await chain.close();

  const path = join(config.dataDir, "blocks.jsonl");
  const text = readFileSync(path, "utf8");
  const lines = text.trimEnd().split("\n");
  // Two blocks appended twice: the valid prefix is heights 0..3, and the
  // duplicated tail repeats heights 2 and 3.
  writeFileSync(path, `${text}${lines[2]}\n${lines[3]}\n${lines[3]}\n`, "utf8");

  const reopened = await openChain(config);
  assert.equal(reopened.height, 3);
  assert.equal(reopened.bestHash, tipHash);
  assert.equal(readFileSync(path, "utf8"), text, "the duplicate tail is removed from disk");
  await reopened.close();
});

test("serializes concurrent tip and sync writes without duplicate block heights", async () => {
  const wallet = newWallet();
  const config = await testConfig();
  const donorConfig = await testConfig({ genesis: config.genesis });
  const chain = await openChain(config);
  const donor = await openChain(donorConfig);
  await mineBlocks(donor, wallet.address, 3);

  const block1 = donor.blockAt(1)!;
  const block2 = donor.blockAt(2)!;
  const block3 = donor.blockAt(3)!;
  assert.equal((await chain.addBlock(block1)).accepted, true);

  await Promise.all([
    chain.addBlock(block2),
    chain.adoptCandidate(blockHash(block1.header), [block2, block3]),
    chain.addBlock(block2),
  ]);

  assert.equal(chain.height, 3);
  const lines = readFileSync(join(config.dataDir, "blocks.jsonl"), "utf8").trimEnd().split("\n");
  assert.equal(lines.length, 4, "the block file has one line per height");
  lines.forEach((line, index) => {
    assert.equal(JSON.parse(line).header.height, index, `line ${index + 1} height`);
  });
  await chain.close();

  const reopened = await openChain(config);
  assert.equal(reopened.height, 3);
  assert.equal(reopened.bestHash, donor.bestHash);
  await reopened.close();
  await donor.close();
});

test("repairs duplicate block lines on restart instead of crash-looping", async () => {
  const wallet = newWallet();
  const config = await testConfig();
  const chain = await openChain(config);
  await mineBlocks(chain, wallet.address, 2);
  const tipHash = chain.bestHash;
  await chain.close();

  const path = join(config.dataDir, "blocks.jsonl");
  const lines = readFileSync(path, "utf8").trimEnd().split("\n");
  writeFileSync(path, `${lines[0]}\n${lines[1]}\n${lines[1]}\n${lines[2]}\n`, "utf8");

  const reopened = await openChain(config);
  assert.equal(reopened.height, 2, "the follower restarts at the saved height");
  assert.equal(reopened.bestHash, tipHash);
  const repaired = readFileSync(path, "utf8").trimEnd().split("\n");
  assert.equal(repaired.length, 3, "the duplicate line is removed from disk");
  await reopened.close();
});
