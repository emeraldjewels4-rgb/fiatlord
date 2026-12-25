import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { classifyConfigChanges, watchConfigFile } from "../src/config-watch.ts";
import { startNode } from "../src/node.ts";
import { newWallet, silentLogger, tempDir, testConfig, waitFor } from "./helpers.ts";

test("classifyConfigChanges separates safe fields from restart-only fields", async () => {
  const base = await testConfig();
  const wallet = newWallet();
  const next = structuredClone(base);
  next.rpc.faucetPrivateKey = wallet.privateKey;
  next.mining.enabled = true;
  next.genesis.difficulty = 99;
  next.p2p.port = 20199;
  next.evm.port = 8547;

  const result = classifyConfigChanges(base, next);
  assert.deepEqual(result.reloadable, ["mining.enabled", "rpc.faucetPrivateKey"]);
  assert.deepEqual(result.ignored, ["evm.port", "genesis.difficulty", "p2p.port"]);
  assert.equal(result.changes["rpc.faucetPrivateKey"], wallet.privateKey);
  assert.equal(result.changes["mining.enabled"], true);
  assert.equal(result.changes["mining.minerKey"], undefined);
});

test("classifyConfigChanges refuses mining fields held by command-line locks", async () => {
  const base = await testConfig();
  const wallet = newWallet();
  const next = structuredClone(base);
  next.mining.enabled = true;
  next.mining.minerKey = wallet.privateKey;

  const result = classifyConfigChanges(base, next, { miningEnabled: true, minerKey: true });
  assert.deepEqual(result.reloadable, []);
  assert.deepEqual(result.ignored, ["mining.enabled", "mining.minerKey"]);
  assert.deepEqual(result.changes, {});
});

test("reload applies the faucet key and refuses consensus and network fields", async () => {
  const config = await testConfig();
  const node = await startNode({ config, log: silentLogger });
  try {
    const wallet = newWallet();
    const next = structuredClone(node.config);
    next.rpc.faucetPrivateKey = wallet.privateKey;
    next.genesis.difficulty = 100;
    next.p2p.port = 20199;
    next.rpc.host = "10.0.0.1";

    const summary = await node.reloadConfig(next);
    assert.equal(summary.ok, true);
    assert.deepEqual(summary.applied, ["rpc.faucetPrivateKey"]);
    assert.deepEqual(summary.ignored, ["genesis.difficulty", "p2p.port", "rpc.host"]);
    assert.equal(node.config.rpc.faucetPrivateKey, wallet.privateKey);
    // The live settings stayed untouched.
    assert.equal(node.config.genesis.difficulty, config.genesis.difficulty);
    assert.equal(node.config.p2p.port, 0);
    assert.equal(node.config.rpc.host, "127.0.0.1");
  } finally {
    await node.stop();
  }
});

test("reload starts, swaps and stops the miner and rejects a bad key", async () => {
  const first = newWallet();
  const second = newWallet();
  const config = await testConfig({ mining: { enabled: false, minerKey: first.privateKey } });
  const node = await startNode({ config, log: silentLogger });
  try {
    assert.ok(node.miner, "a miner exists for the configured key");
    assert.equal(node.miner.mining, false);

    const enable = structuredClone(node.config);
    enable.mining.enabled = true;
    const started = await node.reloadConfig(enable);
    assert.equal(started.ok, true);
    assert.deepEqual(started.applied, ["mining.enabled"]);
    await waitFor(() => node.miner?.mining === true, "mining to start after reload");
    await waitFor(() => node.chain.height >= 1, "a block from the reloaded miner");

    const swap = structuredClone(node.config);
    swap.mining.minerKey = second.privateKey;
    const swapped = await node.reloadConfig(swap);
    assert.equal(swapped.ok, true);
    assert.deepEqual(swapped.applied, ["mining.minerKey"]);
    assert.equal(node.miner?.minerAddress, second.address);
    assert.equal(node.miner?.mining, true);

    const bad = structuredClone(node.config);
    bad.mining.minerKey = "not-a-valid-private-key";
    const rejected = await node.reloadConfig(bad);
    assert.equal(rejected.ok, false);
    assert.match(rejected.error ?? "", /key|private|base58/i);
    assert.equal(node.miner?.minerAddress, second.address);
    assert.equal(node.config.mining.minerKey, second.privateKey);

    const stopMining = structuredClone(node.config);
    stopMining.mining.enabled = false;
    const stopped = await node.reloadConfig(stopMining);
    assert.equal(stopped.ok, true);
    assert.deepEqual(stopped.applied, ["mining.enabled"]);
    await waitFor(() => node.miner?.mining === false, "mining to stop after reload");

    const removeKey = structuredClone(node.config);
    removeKey.mining.minerKey = null;
    const removed = await node.reloadConfig(removeKey);
    assert.equal(removed.ok, true);
    assert.deepEqual(removed.applied, ["mining.minerKey"]);
    assert.equal(node.miner, null);
    assert.equal(node.config.mining.minerKey, null);
  } finally {
    await node.stop();
  }
});

async function writeNodeConfig(path: string, dataDir: string, extra: Record<string, unknown>): Promise<void> {
  const body = {
    chainId: "loveriver-entangle-test-1",
    dataDir,
    genesis: {
      timestamp: Date.now() - 3_600_000,
      difficulty: 2,
      minDifficulty: 1,
      blockTimeMs: 1000,
      retargetInterval: 4,
      halvingInterval: 1_000_000,
      allocations: [],
    },
    p2p: { host: "127.0.0.1", port: 0, peers: [], maxPeers: 8 },
    rpc: { host: "127.0.0.1", port: 0, mineEnabled: true },
    mining: { enabled: false, minerKey: null },
    mempool: { maxTransactions: 100, maxBlockTransactions: 20 },
    fees: { enabled: false, wallets: { nightowl: newWallet().address } },
    ...extra,
  };
  await writeFile(path, JSON.stringify(body), "utf8");
}

test("the config file watcher reloads safe edits and ignores consensus edits", async () => {
  const directory = await tempDir();
  const dataDir = join(directory, "data");
  const path = join(directory, "chain.config.json");
  const wallet = newWallet();
  await writeNodeConfig(path, dataDir, {});

  const node = await startNode({
    configPath: path,
    watchConfig: true,
    configWatchIntervalMs: 25,
    log: silentLogger,
  });
  try {
    assert.equal(node.config.rpc.faucetPrivateKey, null);

    await writeNodeConfig(path, dataDir, {
      rpc: { host: "127.0.0.1", port: 0, mineEnabled: true, faucetPrivateKey: wallet.privateKey },
    });
    await waitFor(
      () => node.config.rpc.faucetPrivateKey === wallet.privateKey,
      "the watcher to apply the new faucet key",
    );

    await writeNodeConfig(path, dataDir, {
      rpc: { host: "127.0.0.1", port: 0, mineEnabled: true, faucetPrivateKey: wallet.privateKey },
      genesis: {
        timestamp: node.config.genesis.timestamp,
        difficulty: 77,
        minDifficulty: 1,
        blockTimeMs: 1000,
        retargetInterval: 4,
        halvingInterval: 1_000_000,
        allocations: [],
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 150));
    // A consensus field cannot change under a running node.
    assert.equal(node.config.genesis.difficulty, 2);
  } finally {
    await node.stop();
  }
});

test("watchConfigFile stops calling onChange after close", async () => {
  const directory = await tempDir();
  const path = join(directory, "watch.json");
  await writeFile(path, JSON.stringify({ value: 1 }), "utf8");

  let calls = 0;
  const watcher = watchConfigFile(path, () => {
    calls += 1;
  }, { intervalMs: 20 });
  try {
    // Let the initial stat land before changing the file.
    await new Promise((resolve) => setTimeout(resolve, 80));
    await writeFile(path, JSON.stringify({ value: 2 }), "utf8");
    await waitFor(() => calls >= 1, "the watcher to notice a change");
    watcher.close();
    const frozen = calls;
    await writeFile(path, JSON.stringify({ value: 3 }), "utf8");
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(calls, frozen, "no reload after close");
  } finally {
    watcher.close();
  }
});
