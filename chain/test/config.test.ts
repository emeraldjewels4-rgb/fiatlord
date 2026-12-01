import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { loadConfig } from "../src/config.ts";
import { tempDir } from "./helpers.ts";

async function writeConfig(body: unknown): Promise<string> {
  const directory = await tempDir();
  const path = join(directory, "chain.config.json");
  await writeFile(path, JSON.stringify(body), "utf8");
  return path;
}

test("reads an ISO-8601 genesis timestamp as epoch milliseconds", async () => {
  const directory = await tempDir();
  const path = await writeConfig({
    chainId: "loveriver-entangle-test-1",
    dataDir: directory,
    genesis: { timestamp: "2026-12-01T00:00:00.000Z" },
  });

  const config = loadConfig(path, {});
  assert.equal(config.genesis.timestamp, 1796083200000);
});

test("rejects a genesis timestamp that is not a date", async () => {
  const path = await writeConfig({
    chainId: "loveriver-entangle-test-1",
    genesis: { timestamp: "someday" },
  });

  assert.throws(() => loadConfig(path, {}), /genesis\.timestamp/);
});

test("the shipped config loads and pins the documented genesis instant", () => {
  const config = loadConfig("chain.config.json", {});

  assert.equal(config.chainId, "loveriver-entangle-1");
  assert.equal(config.genesis.timestamp, 1796083200000);
  assert.equal(config.p2p.port, 20100);
  assert.equal(config.rpc.port, 8545);
  assert.equal(config.mining.enabled, false);
});

test("environment overrides win over the file", async () => {
  const path = await writeConfig({ chainId: "loveriver-entangle-test-1" });
  const config = loadConfig(path, {
    CHAIN_P2P_PORT: "21000",
    CHAIN_RPC_PORT: "8600",
    CHAIN_MINE: "1",
    CHAIN_P2P_PEERS: "10.0.0.1:20100, 10.0.0.2:20100",
    CHAIN_P2P_DENY: "127.0.0.1, aaaabbbbccccdddd",
  });

  assert.equal(config.p2p.port, 21000);
  assert.equal(config.rpc.port, 8600);
  assert.equal(config.mining.enabled, true);
  assert.deepEqual(config.p2p.peers, ["10.0.0.1:20100", "10.0.0.2:20100"]);
  assert.deepEqual(config.p2p.deny, ["127.0.0.1", "aaaabbbbccccdddd"]);
});

test("rejects an empty peer deny entry", async () => {
  const path = await writeConfig({ chainId: "loveriver-entangle-test-1", p2p: { deny: [""] } });

  assert.throws(() => loadConfig(path, {}), /p2p\.deny/);
});
