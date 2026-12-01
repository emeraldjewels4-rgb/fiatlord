import assert from "node:assert/strict";
import { test } from "node:test";
import { startNode } from "../src/node.ts";
import { newWallet, silentLogger, testConfig, waitFor } from "./helpers.ts";

test("the node mines when the config enables it and no override is passed", async () => {
  const wallet = newWallet();
  const config = await testConfig({
    mining: { enabled: true, minerKey: wallet.privateKey, shard: null },
  });

  const node = await startNode({ config, nodeId: "abababababababab", log: silentLogger });
  try {
    assert.ok(node.miner, "a miner is configured");
    await waitFor(() => node.chain.height >= 1, "the miner to produce a block");
  } finally {
    await node.stop();
  }
});
