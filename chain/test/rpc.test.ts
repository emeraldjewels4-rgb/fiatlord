import assert from "node:assert/strict";
import { test } from "node:test";
import { startNode } from "../src/node.ts";
import { createTransaction } from "../src/tx.ts";
import { newWallet, silentLogger, testConfig } from "./helpers.ts";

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

test("serves status, the explorer, mining and block lookup", async () => {
  const wallet = newWallet();
  const config = await testConfig({ mining: { enabled: true, minerKey: wallet.privateKey } });
  const node = await startNode({ config, mine: false, nodeId: "cccccccccccccccc", log: silentLogger });
  const base = `http://127.0.0.1:${node.ports.rpc}`;

  try {
    const status = await getJson<{ chainId: string; height: number; mempool: number; peers: number }>(
      `${base}/api/status`,
    );
    assert.equal(status.chainId, config.chainId);
    assert.equal(status.height, 0);
    assert.equal(status.mempool, 0);
    assert.equal(status.peers, 0);

    const mining = await getJson<{
      miner: { configured: boolean; running: boolean; address: string | null };
      chain: { chainId: string; height: number; head: string; difficulty: number };
      mempool: { size: number };
    }>(`${base}/api/mining`);
    assert.equal(mining.miner.configured, true);
    assert.equal(mining.miner.running, false);
    assert.equal(mining.miner.address, wallet.address);
    assert.equal(mining.chain.chainId, config.chainId);
    assert.equal(mining.chain.height, 0);
    assert.equal(mining.chain.head, node.chain.bestHash);
    assert.equal(mining.chain.difficulty, config.genesis.difficulty);
    assert.equal(mining.mempool.size, 0);

    const health = await getJson<{ status: string }>(`${base}/health`);
    assert.equal(health.status, "ok");

    const mined = await postJson(`${base}/api/mine`, {});
    assert.equal(mined.status, 200);
    assert.equal((mined.body as { mined: boolean }).mined, true);

    const block = await getJson<{ height: number; miner: string; confirmations: number }>(
      `${base}/api/block/1`,
    );
    assert.equal(block.height, 1);
    assert.equal(block.miner, wallet.address);
    assert.equal(block.confirmations, 1);

    const account = await getJson<{ balance: string; nonce: number }>(
      `${base}/api/account/${wallet.address}`,
    );
    assert.equal(account.balance, "100000000");
    assert.equal(account.nonce, 0);

    const page = await fetch(`${base}/`);
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, /explorer/);
    assert.match(html, /href="\/api\/ordiscan\/preview\.svg"/);
    assert.match(html, /Ordiscan movement preview/);
  } finally {
    await node.stop();
  }
});

test("mining status stays read-only when no miner is configured", async () => {
  const config = await testConfig();
  const node = await startNode({ config, mine: false, nodeId: "ffffffffffffffff", log: silentLogger });
  const base = `http://127.0.0.1:${node.ports.rpc}`;

  try {
    const mining = await getJson<{
      miner: { configured: boolean; running: boolean; address: string | null };
      chain: { height: number; head: string };
      mempool: { size: number };
    }>(`${base}/api/mining`);
    assert.equal(mining.miner.configured, false);
    assert.equal(mining.miner.running, false);
    assert.equal(mining.miner.address, null);
    assert.equal(mining.chain.height, node.chain.height);
    assert.equal(mining.chain.head, node.chain.bestHash);
    assert.equal(mining.mempool.size, 0);

    const post = await fetch(`${base}/api/mining`, { method: "POST" });
    assert.equal(post.status, 404, "the mining snapshot must not accept a request that could change state");
  } finally {
    await node.stop();
  }
});

test("does not clamp list limits to a maximum", async () => {
  const config = await testConfig();
  config.genesis.allocations = Array.from({ length: 250 }, () => ({
    address: newWallet().address,
    amount: "1000",
  }));

  const node = await startNode({ config, mine: false, nodeId: "eeeeeeeeeeeeeeee", log: silentLogger });
  const base = `http://127.0.0.1:${node.ports.rpc}`;

  try {
    const all = await getJson<{ accounts: unknown[] }>(`${base}/api/accounts?limit=250`);
    assert.equal(all.accounts.length, 250, "a limit above the old cap must be honoured");

    const capped = await getJson<{ accounts: unknown[] }>(`${base}/api/accounts?limit=200`);
    assert.equal(capped.accounts.length, 200);
  } finally {
    await node.stop();
  }
});

test("accepts a signed transaction and confirms it in the next block", async () => {
  const funder = newWallet();
  const recipient = newWallet();
  const miner = newWallet();

  const config = await testConfig({ mining: { enabled: false, minerKey: miner.privateKey } });
  config.genesis.allocations = [{ address: funder.address, amount: "10000000000" }];

  const node = await startNode({ config, mine: false, nodeId: "dddddddddddddddd", log: silentLogger });
  const base = `http://127.0.0.1:${node.ports.rpc}`;

  try {
    const tx = createTransaction(
      { to: recipient.address, amount: 1_000_000_000n, fee: 1_000_000n, nonce: 0, timestamp: Date.now() },
      funder.privateKey,
    );

    const submitted = await postJson(`${base}/api/tx`, tx);
    assert.equal(submitted.status, 202);

    const pending = await getJson<{ size: number }>(`${base}/api/mempool`);
    assert.equal(pending.size, 1);

    const mined = await postJson(`${base}/api/mine`, {});
    assert.equal(mined.status, 200);

    const block = await getJson<{ transactions: { hash: string }[] }>(`${base}/api/block/1`);
    assert.equal(block.transactions.length, 1);

    const account = await getJson<{ balance: string; nonce: number }>(
      `${base}/api/account/${recipient.address}`,
    );
    assert.equal(account.balance, "1000000000");
    assert.equal(account.nonce, 0);

    const senderAccount = await getJson<{ balance: string; nonce: number }>(
      `${base}/api/account/${funder.address}`,
    );
    assert.equal(senderAccount.balance, "8999000000");
    assert.equal(senderAccount.nonce, 1);
  } finally {
    await node.stop();
  }
});

test("reports the node version and upgrade planner boundary without auto-apply", async () => {
  const config = await testConfig();
  const node = await startNode({
    config,
    mine: false,
    nodeId: "1212121212121212",
    log: silentLogger,
    version: "9.9.9-test",
  });
  const base = `http://127.0.0.1:${node.ports.rpc}`;

  try {
    const result = await getJson<{
      ok: boolean;
      version: string;
      height: number;
      upgrade: {
        planner: string;
        version: number;
        autoApply: boolean;
        boundary: { automatic: string[]; requiresApproval: string[] };
        note: string;
      };
    }>(`${base}/api/upgrade`);
    assert.equal(result.ok, true);
    assert.equal(result.version, "9.9.9-test");
    assert.equal(result.height, 0);
    assert.equal(result.upgrade.planner, "loveriver-entangle-upgrade-planner");
    assert.equal(result.upgrade.version, 1);
    assert.equal(result.upgrade.autoApply, false);
    assert.deepEqual(result.upgrade.boundary, {
      automatic: [],
      requiresApproval: [
        "deploying or restarting chain code",
        "changing configuration or environment values",
        "activating a release from the manifest",
        "applying database migrations",
      ],
    });
    assert.match(result.upgrade.note, /readiness gate, not an automatic activation/);

    const writeAttempt = await postJson(`${base}/api/upgrade`, {});
    assert.equal(writeAttempt.status, 404);
  } finally {
    await node.stop();
  }
});

test("rejects malformed transactions and unknown routes", async () => {
  const config = await testConfig();
  const node = await startNode({ config, mine: false, nodeId: "eeeeeeeeeeeeeeee", log: silentLogger });
  const base = `http://127.0.0.1:${node.ports.rpc}`;

  try {
    const bad = await postJson(`${base}/api/tx`, { hello: "world" });
    assert.equal(bad.status, 400);

    const missing = await fetch(`${base}/api/block/999`);
    assert.equal(missing.status, 404);

    const badAddress = await fetch(`${base}/api/account/not-an-address`);
    assert.equal(badAddress.status, 400);
  } finally {
    await node.stop();
  }
});
