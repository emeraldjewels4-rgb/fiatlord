import assert from "node:assert/strict";
import { test } from "node:test";
import { startNode } from "../src/node.ts";
import { createTransaction } from "../src/tx.ts";
import {
  mineBlocks,
  newWallet,
  silentLogger,
  tempDir,
  testConfig,
  waitFor,
} from "./helpers.ts";

test("a fresh node syncs blocks and then receives relayed transactions", async () => {
  const miner = newWallet();
  const recipient = newWallet();

  const configA = await testConfig();
  const nodeA = await startNode({
    config: configA,
    mine: false,
    nodeId: "aaaaaaaaaaaaaaaa",
    log: silentLogger,
  });

  let nodeB: Awaited<ReturnType<typeof startNode>> | null = null;
  try {
    await mineBlocks(nodeA.chain, miner.address, 2);

    const configB = {
      ...configA,
      dataDir: await tempDir(),
      p2p: { ...configA.p2p, peers: [`127.0.0.1:${nodeA.ports.p2p}`] },
    };
    nodeB = await startNode({
      config: configB,
      nodeId: "bbbbbbbbbbbbbbbb",
      log: silentLogger,
    });

    await waitFor(() => nodeB!.chain.height === 2, "B to sync two blocks");
    assert.equal(nodeB.chain.bestHash, nodeA.chain.bestHash);
    assert.equal(nodeB.p2p.peerCount, 1);

    const tx = createTransaction(
      { to: recipient.address, amount: 1_000_000n, fee: 10_000n, nonce: 0, timestamp: Date.now() },
      miner.privateKey,
    );
    const response = await fetch(`http://127.0.0.1:${nodeA.ports.rpc}/api/tx`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(tx),
    });
    assert.equal(response.status, 202);

    await waitFor(() => nodeB!.mempool.size === 1, "B to receive the transaction");
  } finally {
    await nodeB?.stop();
    await nodeA.stop();
  }
});

test("a node on a different genesis is disconnected instead of followed", async () => {
  const configA = await testConfig();
  const nodeA = await startNode({ config: configA, mine: false, nodeId: "1111111111111111", log: silentLogger });

  const configC = {
    ...configA,
    dataDir: await tempDir(),
    genesis: { ...configA.genesis, timestamp: configA.genesis.timestamp - 5000 },
    p2p: { ...configA.p2p, peers: [`127.0.0.1:${nodeA.ports.p2p}`] },
  };
  const nodeC = await startNode({ config: configC, nodeId: "2222222222222222", log: silentLogger });

  try {
    await new Promise((resolve) => setTimeout(resolve, 800));
    assert.notEqual(nodeC.chain.genesisHash, nodeA.chain.genesisHash);
    assert.equal(nodeC.chain.height, 0);
    assert.equal(nodeC.p2p.peerCount, 0);
    assert.equal(nodeA.p2p.peerCount, 0);
  } finally {
    await nodeC.stop();
    await nodeA.stop();
  }
});
