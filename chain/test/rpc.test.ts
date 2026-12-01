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
  const config = await testConfig({ mining: { enabled: true, minerKey: wallet.privateKey, shard: null } });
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

    const shardInfo = await getJson<{
      count: number;
      miningShard: number | null;
      particles: number;
      blocksMined: number;
      mempool: number[];
    }>(`${base}/api/shards`);
    assert.equal(shardInfo.count, 16);
    assert.equal(shardInfo.miningShard, null);
    assert.equal(shardInfo.particles, 0);
    assert.equal(shardInfo.mempool.length, 16);

    const health = await getJson<{ status: string }>(`${base}/health`);
    assert.equal(health.status, "ok");

    const mined = await postJson(`${base}/api/mine`, {});
    assert.equal(mined.status, 200);
    assert.equal((mined.body as { mined: boolean }).mined, true);

    const afterMining = await getJson<{ particles: number; blocksMined: number }>(`${base}/api/shards`);
    assert.ok(afterMining.particles > 0, "proof-of-work attempts are counted as particles");
    assert.equal(afterMining.blocksMined, 1);

    const block = await getJson<{ height: number; miner: string; confirmations: number }>(
      `${base}/api/block/1`,
    );
    assert.equal(block.height, 1);
    assert.equal(block.miner, wallet.address);
    assert.equal(block.confirmations, 1);

    const account = await getJson<{ balance: string; nonce: number; shards: number[] }>(
      `${base}/api/account/${wallet.address}`,
    );
    assert.equal(account.balance, "5000000000");
    assert.equal(account.nonce, 0);
    assert.ok(account.shards.length === 1 || account.shards.length === 2);
    for (const shard of account.shards) assert.ok(shard >= 0 && shard < 16);

    const page = await fetch(`${base}/`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /explorer/);
  } finally {
    await node.stop();
  }
});

test("accepts a signed transaction and confirms it in the next block", async () => {
  const funder = newWallet();
  const recipient = newWallet();
  const miner = newWallet();

  const config = await testConfig({ mining: { enabled: false, minerKey: miner.privateKey, shard: null } });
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
