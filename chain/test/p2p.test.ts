import assert from "node:assert/strict";
import { connect } from "node:net";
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

test("peer info reports the peer's live height and work", async () => {
  const miner = newWallet();
  const configA = await testConfig();
  const nodeA = await startNode({ config: configA, mine: false, nodeId: "3333333333333333", log: silentLogger });

  let nodeB: Awaited<ReturnType<typeof startNode>> | null = null;
  try {
    const configB = {
      ...configA,
      dataDir: await tempDir(),
      p2p: { ...configA.p2p, peers: [`127.0.0.1:${nodeA.ports.p2p}`] },
    };
    nodeB = await startNode({ config: configB, nodeId: "4444444444444444", log: silentLogger });

    await waitFor(() => nodeA.p2p.peerCount === 1 && nodeB!.p2p.peerCount === 1, "nodes to connect");

    const connected = nodeB.p2p.peers()[0]!;
    assert.equal(connected.height, 0);
    assert.equal(connected.direction, "out");
    assert.equal(typeof connected.connectedAt, "number");
    assert.match(connected.work, /^\d+$/);

    await mineBlocks(nodeA.chain, miner.address, 2);
    nodeA.p2p.broadcastBlock(nodeA.chain.tip);

    await waitFor(() => {
      const peer = nodeB!.p2p.peers()[0];
      return peer?.height === 2 && peer.work === nodeA.chain.totalWork.toString();
    }, "peer tip and work to follow the announcement");

    await waitFor(() => nodeB!.chain.height === 2, "B to sync the announced blocks");

    const response = await fetch(`http://127.0.0.1:${nodeB.ports.rpc}/api/peers`);
    const body = (await response.json()) as {
      peers: { height: number; work: string; direction: string }[];
    };
    assert.equal(body.peers[0]!.height, 2);
    assert.equal(body.peers[0]!.direction, "out");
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

test("a status flood cannot drive more than one block request per cooldown", async () => {
  const config = await testConfig();
  const node = await startNode({ config, mine: false, nodeId: "9999999999999999", log: silentLogger });
  const socket = connect(node.ports.p2p, "127.0.0.1");
  socket.setEncoding("utf8");

  let buffer = "";
  let blockRequests = 0;
  const send = (message: unknown): void => {
    socket.write(`${JSON.stringify(message)}\n`);
  };

  try {
    socket.on("connect", () => {
      send({
        t: "hello",
        protocol: 1,
        chainId: node.chain.chainId,
        genesisHash: node.chain.genesisHash,
        height: 0,
        work: "0",
        nodeId: "aaaabbbbccccdddd",
        listenPort: 0,
        agent: "flood-test",
      });
    });

    socket.on("data", (chunk: string) => {
      buffer += chunk;
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf("\n");
        if (line.trim().length === 0) continue;

        const message = JSON.parse(line) as { t?: string };
        if (message.t === "getblocks") {
          blockRequests += 1;
          // An empty batch ends the sync without moving the chain: exactly what
          // a peer that lies about its height sends back.
          send({ t: "blocks", blocks: [] });
        }
      }
    });

    await waitFor(() => node.p2p.peerCount === 1, "the fake peer to handshake");

    // One status every few milliseconds, each claiming a chain far ahead of us.
    const claim = { t: "status", height: 1_000_000, work: "9".repeat(60) };
    for (let index = 0; index < 50; index += 1) send(claim);

    await waitFor(() => blockRequests >= 1, "the first sync request");
    await new Promise((resolve) => setTimeout(resolve, 250));
    assert.equal(blockRequests, 1, "50 statuses inside the cooldown must not add requests");
    assert.equal(node.chain.height, 0, "the empty batch left the chain alone");
    assert.equal(node.p2p.peers()[0]!.height, 1_000_000, "the peer's claim is still recorded");

    // A cooldown, not a ban: once it passes, a new status is followed again.
    await new Promise((resolve) => setTimeout(resolve, 900));
    send(claim);
    await waitFor(() => blockRequests >= 2, "a second request after the cooldown");
  } finally {
    socket.destroy();
    await node.stop();
  }
});
