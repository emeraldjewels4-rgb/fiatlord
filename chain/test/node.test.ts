import assert from "node:assert/strict";
import { test } from "node:test";
import { loadConfig } from "../src/config.ts";
import { startNode } from "../src/node.ts";
import { newWallet, silentLogger, tempDir, testConfig, waitFor } from "./helpers.ts";

test("the checked-in default config starts before the fork without a treasury", async () => {
  const config = loadConfig("chain.config.json", {});
  config.dataDir = await tempDir();
  config.p2p.port = 0;
  config.rpc.port = 0;

  const node = await startNode({
    config,
    nodeId: "abababababababac",
    log: silentLogger,
  });
  try {
    assert.equal(node.chain.height, 0);
  } finally {
    await node.stop();
  }
});

test("the node mines when the config enables it and no override is passed", async () => {
  const wallet = newWallet();
  const config = await testConfig({
    mining: { enabled: true, minerKey: wallet.privateKey },
  });

  const node = await startNode({ config, nodeId: "abababababababab", log: silentLogger });
  try {
    assert.ok(node.miner, "a miner is configured");
    await waitFor(() => node.chain.height >= 1, "the miner to produce a block");
  } finally {
    await node.stop();
  }
});
