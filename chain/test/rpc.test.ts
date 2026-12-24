import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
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
    assert.match(await page.text(), /explorer/);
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

test("serves the liquidity wallet sample and returns 404 when the file is missing", async () => {
  const samplePath = fileURLToPath(new URL("../config/liquidity-wallets.sample.json", import.meta.url));
  const rawSample = JSON.parse(await readFile(samplePath, "utf8")) as {
    count: number;
    wallets: Record<string, unknown>[];
  };
  assert.equal(rawSample.count, rawSample.wallets.length, "sample count must equal the wallet list length");
  assert.ok(rawSample.wallets.length > 0, "sample must include at least one wallet");
  const fieldNames = new Set<string>();
  for (const wallet of rawSample.wallets) {
    for (const field of Object.keys(wallet)) fieldNames.add(field);
  }
  for (const field of fieldNames) {
    assert.equal(
      /private|secret|mnemonic|seed/i.test(field),
      false,
      `sample wallet must not have a key field: ${field}`,
    );
  }
  const rawText = await readFile(samplePath, "utf8");
  assert.equal(/privateKey|secretKey|mnemonic|seedPhrase/i.test(rawText), false, "sample must not mention a key field");

  const sampleConfig = await testConfig();
  const sampleNode = await startNode({
    config: sampleConfig,
    mine: false,
    nodeId: "1111111111111111",
    log: silentLogger,
    liquidityWalletsPath: samplePath,
  });
  try {
    const response = await fetch(`http://127.0.0.1:${sampleNode.ports.rpc}/api/liquidity/wallets`);
    assert.equal(response.status, 200);
    const body = (await response.json()) as {
      ok: boolean;
      count: number;
      publicAddressesOnly: boolean;
      wallets: { label: string }[];
    };
    assert.equal(body.ok, true);
    assert.equal(body.count, 2);
    assert.equal(body.publicAddressesOnly, true);
    assert.equal(body.wallets.length, 2);
    assert.equal(body.count, body.wallets.length, "response count must equal the wallet list length");
    assert.equal(body.wallets[0]!.label, "user-00001");
  } finally {
    await sampleNode.stop();
  }

  const missingConfig = await testConfig();
  const missingPath = join(missingConfig.dataDir, "missing-liquidity-wallets.json");
  const missingNode = await startNode({
    config: missingConfig,
    mine: false,
    nodeId: "2222222222222222",
    log: silentLogger,
    liquidityWalletsPath: missingPath,
  });
  try {
    const response = await fetch(`http://127.0.0.1:${missingNode.ports.rpc}/api/liquidity/wallets`);
    assert.equal(response.status, 404);
    const body = (await response.json()) as { code: string; error: string };
    assert.equal(body.code, "liquidity_wallets_unavailable");
    assert.match(body.error, /missing-liquidity-wallets\.json/);
  } finally {
    await missingNode.stop();
  }
});

test("faucet refills via mining and dispenses funds", async () => {
  const wallet = newWallet();
  const config = await testConfig({ mining: { enabled: false, minerKey: wallet.privateKey } });
  config.rpc.faucetPrivateKey = wallet.privateKey;
  const node = await startNode({ config, mine: false, nodeId: "aaaaaaaaaaaaaaaa", log: silentLogger });
  const base = `http://127.0.0.1:${node.ports.rpc}`;
  const recipient = newWallet();
  try {
    const res = await postJson(`${base}/api/faucet`, { address: recipient.address });
    assert.equal(res.status, 202, JSON.stringify(res.body));
    const body = res.body as { accepted: boolean; from: string };
    assert.equal(body.accepted, true);
    assert.equal(body.from, wallet.address);
  } finally {
    await node.stop();
  }
});

test("faucet enforces per-recipient cooldown", async () => {
  const wallet = newWallet();
  const config = await testConfig({ mining: { enabled: false, minerKey: wallet.privateKey } });
  config.rpc.faucetPrivateKey = wallet.privateKey;
  config.genesis.allocations = [{ address: wallet.address, amount: "10000000000" }];
  const node = await startNode({ config, mine: false, nodeId: "bbbbbbbbbbbbbbbb", log: silentLogger });
  const base = `http://127.0.0.1:${node.ports.rpc}`;
  const recipient = newWallet();
  try {
    const first = await postJson(`${base}/api/faucet`, { address: recipient.address });
    assert.equal(first.status, 202, JSON.stringify(first.body));
    const second = await postJson(`${base}/api/faucet`, { address: recipient.address });
    assert.equal(second.status, 429, JSON.stringify(second.body));
  } finally {
    await node.stop();
  }
});

test("assistant reports chain status", async () => {
  const wallet = newWallet();
  const config = await testConfig({ mining: { enabled: false, minerKey: wallet.privateKey } });
  config.genesis.allocations = [{ address: wallet.address, amount: "10000000000" }];
  const node = await startNode({ config, mine: false, nodeId: "cccccccccccccccc", log: silentLogger });
  const base = `http://127.0.0.1:${node.ports.rpc}`;
  try {
    const height = await postJson(`${base}/api/assistant`, { question: "height" });
    assert.equal(height.status, 200);
    assert.match(String((height.body as { answer: string }).answer), /Current height/);
    const supply = await postJson(`${base}/api/assistant`, { question: "supply" });
    assert.equal(supply.status, 200);
    assert.match(String((supply.body as { answer: string }).answer), /Total supply/);
    const mempool = await postJson(`${base}/api/assistant`, { question: "mempool" });
    assert.equal(mempool.status, 200);
    assert.match(String((mempool.body as { answer: string }).answer), /Mempool size/);
    const bal = await postJson(`${base}/api/assistant`, { question: `balance ${wallet.address}` });
    assert.equal(bal.status, 200);
    assert.match(String((bal.body as { answer: string }).answer), /Balance of/);
  } finally {
    await node.stop();
  }
});

test("faucet disabled when no key configured", async () => {
  const config = await testConfig();
  const node = await startNode({ config, mine: false, nodeId: "dddddddddddddddd", log: silentLogger });
  const base = `http://127.0.0.1:${node.ports.rpc}`;
  const recipient = newWallet();
  try {
    const res = await postJson(`${base}/api/faucet`, { address: recipient.address });
    assert.equal(res.status, 400);
    assert.equal((res.body as { code: string }).code, "faucet_disabled");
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
