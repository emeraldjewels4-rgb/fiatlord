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

type TestNode = Awaited<ReturnType<typeof startNode>>;

interface FakePeer {
  send(message: unknown): void;
  /** every message the node sent, in arrival order, with its arrival time */
  messages: { message: { t?: string }; at: number }[];
  close(): void;
}

/**
 * Opens a raw peer connection, completes the handshake as `nodeId`, and records
 * every message the node sends. The node exposes no hook for its outbound
 * traffic, so tests read that from the socket.
 */
async function connectFakePeer(
  node: TestNode,
  nodeId: string,
  agent: string,
  onMessage?: (message: { t?: string }, peer: FakePeer) => void,
): Promise<FakePeer> {
  const socket = connect(node.ports.p2p, "127.0.0.1");
  socket.setEncoding("utf8");

  let buffer = "";
  const messages: { message: { t?: string }; at: number }[] = [];

  const peer: FakePeer = {
    send: (message: unknown) => socket.write(`${JSON.stringify(message)}\n`),
    messages,
    close: () => socket.destroy(),
  };

  socket.on("connect", () => {
    peer.send({
      t: "hello",
      protocol: 1,
      chainId: node.chain.chainId,
      genesisHash: node.chain.genesisHash,
      height: 0,
      work: "0",
      nodeId,
      listenPort: 0,
      agent,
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
      messages.push({ message, at: Date.now() });
      onMessage?.(message, peer);
    }
  });

  await waitFor(
    () => node.p2p.peers().some((existing) => existing.id === nodeId),
    `the fake peer ${nodeId} to handshake`,
  );
  return peer;
}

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

  let blockRequests = 0;
  const peer = await connectFakePeer(node, "aaaabbbbccccdddd", "flood-test", (message, self) => {
    if (message.t !== "getblocks") return;
    blockRequests += 1;
    // An empty batch ends the sync without moving the chain: exactly what a peer
    // that lies about its height sends back.
    self.send({ t: "blocks", blocks: [] });
  });

  try {
    // One status every few milliseconds, each claiming a chain far ahead of us.
    const claim = { t: "status", height: 1_000_000, work: "9".repeat(60) };
    for (let index = 0; index < 50; index += 1) peer.send(claim);

    await waitFor(() => blockRequests >= 1, "the first sync request");
    await new Promise((resolve) => setTimeout(resolve, 250));
    assert.equal(blockRequests, 1, "50 statuses inside the cooldown must not add requests");
    assert.equal(node.chain.height, 0, "the empty batch left the chain alone");
    assert.equal(node.p2p.peers()[0]!.height, 1_000_000, "the peer's claim is still recorded");

    // A cooldown, not a ban: once it passes, a new status is followed again.
    await new Promise((resolve) => setTimeout(resolve, 900));
    peer.send(claim);
    await waitFor(() => blockRequests >= 2, "a second request after the cooldown");
  } finally {
    peer.close();
    await node.stop();
  }
});

test("a status inside the cooldown is queued, not dropped, and fires exactly once", async () => {
  const config = await testConfig();
  const node = await startNode({ config, mine: false, nodeId: "7777777777777777", log: silentLogger });

  let blockRequests = 0;
  let firstRequestAt = 0;
  let secondRequestAt = 0;
  let messagesAfterQueuedSync = 0;
  const peer = await connectFakePeer(node, "eeeebbbbccccdddd", "queue-test", (message, self) => {
    if (message.t === "getblocks") {
      blockRequests += 1;
      if (blockRequests === 1) firstRequestAt = Date.now();
      if (blockRequests === 2) secondRequestAt = Date.now();
      // An empty batch ends the sync without moving the chain, so the next
      // status arrives while the node is idle but still cooling down.
      self.send({ t: "blocks", blocks: [] });
      return;
    }
    if (blockRequests >= 2) messagesAfterQueuedSync += 1;
  });

  try {
    const claim = { t: "status", height: 1_000_000, work: "9".repeat(60) };
    peer.send(claim);
    await waitFor(() => blockRequests === 1, "the first sync request");

    // The empty batch ends that sync. The short pause is what keeps this status
    // inside the cooldown and past the in-flight window; the node exposes no sync
    // state to wait on, so the timing is the mechanism here.
    await new Promise((resolve) => setTimeout(resolve, 50));
    const elapsed = Date.now() - firstRequestAt;
    assert.ok(elapsed < 500, `the second status must arrive inside the cooldown, was ${elapsed}ms after the first request`);
    peer.send(claim);

    // Queued, not dropped: nothing fires inside the cooldown...
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(blockRequests, 1, "the second status must not request blocks inside the cooldown");

    // ...then exactly one request fires when the cooldown expires.
    await waitFor(() => blockRequests >= 2, "the queued sync to fire after the cooldown");
    assert.equal(blockRequests, 2, "the initial status and the queued one must produce exactly two requests");

    // When it fires matters too: at the end of the cooldown, not on a fraction of it.
    const gap = secondRequestAt - firstRequestAt;
    assert.ok(gap >= 700, `the queued request must wait out the cooldown, came after ${gap}ms`);

    // A queued trigger is consumed once: no repeat on the next cooldown, and no
    // other message from the node either.
    await new Promise((resolve) => setTimeout(resolve, 1300));
    assert.equal(blockRequests, 2, "the queued trigger must fire exactly once");
    assert.equal(messagesAfterQueuedSync, 0, "the node must send nothing after the queued sync");
    assert.equal(node.chain.height, 0, "the empty batches left the chain alone");
  } finally {
    peer.close();
    await node.stop();
  }
});

test("answers a bounded number of getblocks per peer and holds the rest", async () => {
  const config = await testConfig();
  const node = await startNode({ config, mine: false, nodeId: "5555555555555555", log: silentLogger });

  const answers = (peer: FakePeer): number =>
    peer.messages.filter((entry) => entry.message.t === "blocks").length;

  const spammer = await connectFakePeer(node, "aaaabbbbccccdd11", "getblocks-limit-test");
  const bystander = await connectFakePeer(node, "aaaabbbbccccdd12", "getblocks-limit-test");
  const request = { t: "getblocks", locators: [], limit: 200 };

  try {
    for (let index = 0; index < 40; index += 1) spammer.send(request);
    await waitFor(() => answers(spammer) >= 16, "the first window's answers");
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(answers(spammer), 16, "40 requests in one window are answered only 16 times");

    bystander.send(request);
    await waitFor(() => answers(bystander) === 1, "the second peer to be answered");
    assert.equal(answers(spammer), 16, "one peer's requests must not spend another peer's budget");

    // The window lasts a second. Requests over the budget were held rather than
    // dropped, and the burst collapses into a single held request that is
    // answered when the window resets.
    await new Promise((resolve) => setTimeout(resolve, 1150));
    await waitFor(() => answers(spammer) >= 17, "the held request to be answered");
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(answers(spammer), 17, "the held burst is one request, not a replay of every message");

    // That answer spent one slot of the new window, which still allows 15 more.
    for (let index = 0; index < 20; index += 1) spammer.send(request);
    await waitFor(() => answers(spammer) >= 32, "the second window's answers");
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(answers(spammer), 32, "the next window allows the same budget again");
  } finally {
    spammer.close();
    bystander.close();
    await node.stop();
  }
});

test("refuses peers on the deny list by address and by node id", async () => {
  const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

  // An inbound peer whose address is denied is dropped on accept.
  const configA = await testConfig({
    p2p: { host: "127.0.0.1", port: 0, peers: [], maxPeers: 8, deny: ["127.0.0.1"] },
  });
  const nodeA = await startNode({ config: configA, mine: false, nodeId: "dededededededede", log: silentLogger });
  try {
    const configB = {
      ...configA,
      dataDir: await tempDir(),
      p2p: { ...configA.p2p, port: 0, peers: [`127.0.0.1:${nodeA.ports.p2p}`], deny: [] },
    };
    const nodeB = await startNode({ config: configB, mine: false, nodeId: "0000000000000001", log: silentLogger });
    try {
      await wait(700);
      assert.equal(nodeB.p2p.peerCount, 0, "a denied inbound peer must not stay connected");
      assert.equal(nodeA.p2p.peerCount, 0);
    } finally {
      await nodeB.stop();
    }
  } finally {
    await nodeA.stop();
  }

  // A denied seed address is never dialled.
  const configTarget = await testConfig();
  const target = await startNode({ config: configTarget, mine: false, nodeId: "0000000000000002", log: silentLogger });
  try {
    const configDialer = {
      ...configTarget,
      dataDir: await tempDir(),
      p2p: { ...configTarget.p2p, port: 0, peers: [`127.0.0.1:${target.ports.p2p}`], deny: ["127.0.0.1"] },
    };
    const dialer = await startNode({ config: configDialer, mine: false, nodeId: "0000000000000003", log: silentLogger });
    try {
      await wait(700);
      assert.equal(dialer.p2p.peerCount, 0, "a denied address must not be dialled");
      assert.equal(target.p2p.peerCount, 0);
    } finally {
      await dialer.stop();
    }
  } finally {
    await target.stop();
  }

  // A denied node id is dropped during the handshake, even though its address
  // is allowed.
  const configC = await testConfig({
    p2p: { host: "127.0.0.1", port: 0, peers: [], maxPeers: 8, deny: ["0000000000000005"] },
  });
  const nodeC = await startNode({ config: configC, mine: false, nodeId: "0000000000000004", log: silentLogger });
  try {
    const configD = {
      ...configC,
      dataDir: await tempDir(),
      p2p: { ...configC.p2p, port: 0, peers: [`127.0.0.1:${nodeC.ports.p2p}`], deny: [] },
    };
    const nodeD = await startNode({ config: configD, mine: false, nodeId: "0000000000000005", log: silentLogger });
    try {
      await wait(700);
      assert.equal(nodeD.p2p.peerCount, 0, "a denied node id must be dropped in the handshake");
      assert.equal(nodeC.p2p.peerCount, 0);
    } finally {
      await nodeD.stop();
    }
  } finally {
    await nodeC.stop();
  }
});

test("a follower catches up past the per-peer block request budget", async () => {
  const miner = newWallet();

  const configA = await testConfig();
  // Keep the difficulty fixed: the default retarget escalates during a tight
  // mining loop and would turn this into minutes of proof of work.
  configA.genesis.retargetInterval = 1_000_000;

  const nodeA = await startNode({ config: configA, mine: false, nodeId: "aaaaaaaaaaaaaaa1", log: silentLogger });
  try {
    await mineBlocks(nodeA.chain, miner.address, 1_700);
    assert.equal(nodeA.chain.height, 1_700);

    const configB = {
      ...configA,
      dataDir: await tempDir(),
      p2p: { ...configA.p2p, port: 0, peers: [`127.0.0.1:${nodeA.ports.p2p}`] },
    };
    const nodeB = await startNode({ config: configB, mine: false, nodeId: "bbbbbbbbbbbbbbbb", log: silentLogger });
    try {
      // 1,700 blocks is 17 batches of 100 — one more than a peer may be answered
      // per window, so this only finishes if the extra request is held and then
      // answered instead of being dropped and left to time out.
      await waitFor(() => nodeB.chain.height === nodeA.chain.height, "the follower to reach the tip", 20_000);
      assert.equal(nodeB.chain.bestHash, nodeA.chain.bestHash, "the follower adopted the same tip");
    } finally {
      await nodeB.stop();
    }
  } finally {
    await nodeA.stop();
  }
});
