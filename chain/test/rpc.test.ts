import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createServer } from "node:http";
import type { IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { clientIp } from "../src/client-ip.ts";
import { defaultConfig } from "../src/config.ts";
import { ethAddressOfChainAddress } from "../src/evm-address.ts";
import { loadLiquidityWallets } from "../src/liquidity-wallets.ts";
import { startNode } from "../src/node.ts";
import { startQuoteServer } from "../src/quote-server.ts";
import type { QuoteService } from "../src/quote-service.ts";
import { createTransaction } from "../src/tx.ts";
import { newWallet, silentLogger, testConfig, waitFor } from "./helpers.ts";

async function getJson<T>(url: string): Promise<T> {
  const response = await fetch(url);
  assert.equal(response.status, 200, `GET ${url} returned ${response.status}`);
  return (await response.json()) as T;
}

async function postJson(
  url: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: unknown; headers: Headers }> {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  return {
    status: response.status,
    body: (await response.json()) as unknown,
    headers: response.headers,
  };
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

test("liquidity wallets fail closed for Ember and Tide", async () => {
  const samplePath = fileURLToPath(new URL("../config/liquidity-wallets.sample.json", import.meta.url));
  for (const profile of ["ember", "tide"] as const) {
    await assert.rejects(
      loadLiquidityWallets(samplePath, { profile }),
      new RegExp(`not supported for profile ${profile}`),
    );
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

test("clientIp trusts forwarded headers only from loopback and configured proxies", () => {
  const request = (remoteAddress: string, forwarded?: string): IncomingMessage =>
    ({
      socket: { remoteAddress },
      headers: forwarded ? { "x-forwarded-for": forwarded } : {},
    }) as unknown as IncomingMessage;
  const previous = process.env.CHAIN_TRUSTED_PROXIES;

  try {
    delete process.env.CHAIN_TRUSTED_PROXIES;
    assert.equal(clientIp(request("127.0.0.1", "203.0.113.7, 198.51.100.1")), "198.51.100.1");
    assert.equal(clientIp(request("172.18.0.1", "203.0.113.7, 198.51.100.1")), "172.18.0.1");

    process.env.CHAIN_TRUSTED_PROXIES = "172.18.0.1";
    assert.equal(clientIp(request("172.18.0.1", "203.0.113.7, 198.51.100.1")), "198.51.100.1");
    assert.equal(clientIp(request("::ffff:172.18.0.1", "198.51.100.2")), "198.51.100.2");
    assert.equal(clientIp(request("10.1.2.3", "8.8.8.8")), "10.1.2.3");
    assert.equal(clientIp(request("198.51.100.9", "203.0.113.7")), "198.51.100.9");
  } finally {
    if (previous === undefined) delete process.env.CHAIN_TRUSTED_PROXIES;
    else process.env.CHAIN_TRUSTED_PROXIES = previous;
  }
});

test("faucet rate limits proxied clients by the last X-Forwarded-For entry", async () => {
  const wallet = newWallet();
  const config = await testConfig({ mining: { enabled: false, minerKey: wallet.privateKey } });
  config.rpc.faucetPrivateKey = wallet.privateKey;
  config.genesis.allocations = [{ address: wallet.address, amount: "10000000000" }];
  const node = await startNode({ config, mine: false, nodeId: "b0b0b0b0b0b0b0b0", log: silentLogger });
  const base = `http://127.0.0.1:${node.ports.rpc}`;
  const recipient = newWallet();
  const other = newWallet();
  try {
    // Every attempt counts toward the IP limit, including ones refused by the recipient cooldown.
    for (let i = 0; i < 60; i += 1) {
      const res = await postJson(
        `${base}/api/faucet`,
        { address: recipient.address },
        { "x-forwarded-for": "198.51.100.1" },
      );
      assert.equal(res.status, i === 0 ? 202 : 429, JSON.stringify(res.body));
      if (i > 0) assert.equal((res.body as { code: string }).code, "faucet_cooldown");
    }
    // nginx appends the real client address, so a spoofed prefix is still the same bucket.
    const limited = await postJson(
      `${base}/api/faucet`,
      { address: recipient.address },
      { "x-forwarded-for": "203.0.113.7, 198.51.100.1" },
    );
    assert.equal(limited.status, 429, JSON.stringify(limited.body));
    assert.equal((limited.body as { code: string }).code, "rate_limited");
    assert.match(String((limited.body as { error: string }).error), /faucet rate limit exceeded/);
    assert.equal(limited.headers.get("x-ratelimit-limit"), "60");
    assert.equal(limited.headers.get("x-ratelimit-remaining"), "0");
    assert.match(limited.headers.get("x-ratelimit-reset") ?? "", /^\d+$/);

    const differentClient = await postJson(
      `${base}/api/faucet`,
      { address: other.address },
      { "x-forwarded-for": "198.51.100.2" },
    );
    assert.equal(differentClient.status, 202, JSON.stringify(differentClient.body));
  } finally {
    await node.stop();
  }
});

test("write and quote rate limits key on the real proxied client", async () => {
  const config = await testConfig({
    fiat: { ...defaultConfig().fiat, enabled: true, rateLimitPerMinute: 1 },
  });
  config.rpc.mineEnabled = false;
  const quoteService = {
    quote: async () => {
      throw new Error("quote service must not run for an invalid query");
    },
  } as unknown as QuoteService;
  const node = await startNode({
    config,
    mine: false,
    nodeId: "b1b1b1b1b1b1b1b1",
    log: silentLogger,
    quoteService,
  });
  const base = `http://127.0.0.1:${node.ports.rpc}`;
  try {
    // /api/tx shares the 120/min write limit; invalid bodies still count.
    for (let i = 0; i < 120; i += 1) {
      const res = await postJson(
        `${base}/api/tx`,
        {},
        { "x-forwarded-for": `203.0.113.${i + 1}, 198.51.100.10` },
      );
      assert.equal(res.status, 400, JSON.stringify(res.body));
    }
    const txLimited = await postJson(
      `${base}/api/tx`,
      {},
      { "x-forwarded-for": "203.0.113.250, 198.51.100.10" },
    );
    assert.equal(txLimited.status, 429, JSON.stringify(txLimited.body));
    assert.equal((txLimited.body as { code: string }).code, "rate_limited");
    assert.equal(txLimited.headers.get("retry-after"), "60");
    assert.equal(txLimited.headers.get("x-ratelimit-limit"), "120");
    assert.equal(txLimited.headers.get("x-ratelimit-remaining"), "0");
    assert.match(txLimited.headers.get("x-ratelimit-reset") ?? "", /^\d+$/);
    assert.match(
      txLimited.headers.get("access-control-expose-headers") ?? "",
      /x-ratelimit-limit/,
    );
    const txOther = await postJson(
      `${base}/api/tx`,
      {},
      { "x-forwarded-for": "203.0.113.251, 198.51.100.11" },
    );
    assert.equal(txOther.status, 400, JSON.stringify(txOther.body));

    // /api/mine shares the same write limiter, with its own bucket per client IP.
    for (let i = 0; i < 120; i += 1) {
      const res = await postJson(
        `${base}/api/mine`,
        {},
        { "x-forwarded-for": `203.0.113.${i + 1}, 198.51.100.12` },
      );
      assert.equal(res.status, 403, JSON.stringify(res.body));
      assert.equal((res.body as { code: string }).code, "mining_disabled");
    }
    const mineLimited = await postJson(
      `${base}/api/mine`,
      {},
      { "x-forwarded-for": "203.0.113.250, 198.51.100.12" },
    );
    assert.equal(mineLimited.status, 429, JSON.stringify(mineLimited.body));
    assert.equal((mineLimited.body as { code: string }).code, "rate_limited");
    assert.equal(mineLimited.headers.get("retry-after"), "60");
    assert.equal(mineLimited.headers.get("x-ratelimit-limit"), "120");
    assert.equal(mineLimited.headers.get("x-ratelimit-remaining"), "0");
    assert.match(mineLimited.headers.get("x-ratelimit-reset") ?? "", /^\d+$/);
    const mineOther = await postJson(
      `${base}/api/mine`,
      {},
      { "x-forwarded-for": "203.0.113.251, 198.51.100.13" },
    );
    assert.equal(mineOther.status, 403, JSON.stringify(mineOther.body));
    assert.equal((mineOther.body as { code: string }).code, "mining_disabled");

    // The quote guard has its own 1/min bucket for this test; malformed queries still count.
    const quoteUrl = `${base}/api/fiat/quote?from=BTC&to=AUD&amount=1`;
    const quote = (forwarded: string): Promise<Response> =>
      fetch(quoteUrl, { headers: { "x-forwarded-for": forwarded } });
    assert.equal((await quote("198.51.100.20")).status, 400);
    const quoteLimited = await quote("203.0.113.7, 198.51.100.20");
    assert.equal(quoteLimited.status, 429);
    assert.equal(quoteLimited.headers.get("retry-after"), "60");
    assert.equal(quoteLimited.headers.get("x-ratelimit-limit"), "1");
    assert.equal(quoteLimited.headers.get("x-ratelimit-remaining"), "0");
    assert.match(quoteLimited.headers.get("x-ratelimit-reset") ?? "", /^\d+$/);
    assert.match(
      quoteLimited.headers.get("access-control-expose-headers") ?? "",
      /x-ratelimit-limit/,
    );
    const quoteBody = (await quoteLimited.json()) as { code?: string; error?: string };
    assert.equal(quoteBody.code, "rate_limited");
    assert.match(quoteBody.error ?? "", /too many quote requests/);
    assert.equal((await quote("203.0.113.8, 198.51.100.21")).status, 400);

    // The standalone quote server shares the guard and must key on the same client IP.
    const standalone = await startQuoteServer({ fiat: config.fiat, port: 0, service: quoteService });
    try {
      const standaloneUrl = `http://127.0.0.1:${standalone.port}/quote?from=BTC&to=AUD&amount=1`;
      const standaloneQuote = (forwarded: string): Promise<Response> =>
        fetch(standaloneUrl, { headers: { "x-forwarded-for": forwarded } });
      assert.equal((await standaloneQuote("198.51.100.30")).status, 400);
      const standaloneLimited = await standaloneQuote("203.0.113.9, 198.51.100.30");
      assert.equal(standaloneLimited.status, 429);
      assert.equal(((await standaloneLimited.json()) as { code?: string }).code, "rate_limited");
      assert.equal((await standaloneQuote("203.0.113.10, 198.51.100.31")).status, 400);
    } finally {
      await standalone.stop();
    }
  } finally {
    await node.stop();
  }
  const statePath = join(config.dataDir, "quote-guard-state.json");
  assert.equal(existsSync(statePath), true, "quote guard state must be written under the data directory");
  const saved = JSON.parse(await readFile(statePath, "utf8")) as {
    buckets?: Record<string, { count?: number }>;
  };
  assert.equal(saved.buckets?.["198.51.100.20"]?.count, 1);
});

test("the node alerts ALERT_WEBHOOK_URL when a client is rate limited", async () => {
  const alerts: Array<{ client?: string; text?: string }> = [];
  const hook = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => {
      body += chunk;
    });
    request.on("end", () => {
      try {
        alerts.push(JSON.parse(body) as { client?: string; text?: string });
      } catch {
        // Ignore a malformed alert body.
      }
      response.writeHead(200).end("ok");
    });
  });
  await new Promise<void>((resolve) => hook.listen(0, "127.0.0.1", resolve));
  const hookPort = (hook.address() as AddressInfo).port;
  const previous = process.env.ALERT_WEBHOOK_URL;
  process.env.ALERT_WEBHOOK_URL = `http://127.0.0.1:${hookPort}/hook`;
  const config = await testConfig({
    fiat: { ...defaultConfig().fiat, enabled: true, rateLimitPerMinute: 1 },
  });
  config.rpc.mineEnabled = false;
  const quoteService = {
    quote: async () => {
      throw new Error("quote service must not run for an invalid query");
    },
  } as unknown as QuoteService;
  const node = await startNode({
    config,
    mine: false,
    nodeId: "b2b2b2b2b2b2b2b2",
    log: silentLogger,
    quoteService,
  });
  try {
    const url = `http://127.0.0.1:${node.ports.rpc}/api/fiat/quote?from=BTC&to=AUD&amount=1`;
    const id = { "x-forwarded-for": "198.51.100.56" };
    assert.equal((await fetch(url, { headers: id })).status, 400);
    assert.equal((await fetch(url, { headers: id })).status, 429);
    await waitFor(() => alerts.length > 0, "rate-limit alert webhook");
    assert.equal(alerts[0]?.client, "198.51.100.56");
    assert.match(alerts[0]?.text ?? "", /rate limit/);
  } finally {
    await node.stop();
    if (previous === undefined) delete process.env.ALERT_WEBHOOK_URL;
    else process.env.ALERT_WEBHOOK_URL = previous;
    hook.closeAllConnections();
    await new Promise<void>((resolve) => hook.close(() => resolve()));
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

test("faucet cooldown and idempotency survive a node restart", async () => {
  const wallet = newWallet();
  const config = await testConfig({ mining: { enabled: false, minerKey: wallet.privateKey } });
  config.rpc.faucetPrivateKey = wallet.privateKey;
  config.genesis.allocations = [{ address: wallet.address, amount: "10000000000" }];
  const recipient = newWallet();
  const other = newWallet();
  const nodeId = "abababababababab";

  const node1 = await startNode({ config, mine: false, nodeId, log: silentLogger });
  const base1 = `http://127.0.0.1:${node1.ports.rpc}`;
  let hash: string;
  try {
    const first = await postJson(`${base1}/api/faucet`, {
      address: recipient.address,
      idempotencyKey: "faucet-key-1",
    });
    assert.equal(first.status, 202, JSON.stringify(first.body));
    hash = (first.body as { hash: string }).hash;

    const statePath = join(config.dataDir, "faucet-state.json");
    assert.equal(existsSync(statePath), true, "faucet state file must be written under the data directory");
  } finally {
    await node1.stop();
  }

  const node2 = await startNode({ config, mine: false, nodeId, log: silentLogger });
  const base2 = `http://127.0.0.1:${node2.ports.rpc}`;
  try {
    // Same idempotency key and payload: replay the original response, no new dispense.
    const replay = await postJson(`${base2}/api/faucet`, {
      address: recipient.address,
      idempotencyKey: "faucet-key-1",
    });
    assert.equal(replay.status, 202, JSON.stringify(replay.body));
    assert.equal((replay.body as { hash: string }).hash, hash, "replay must return the original transaction hash");

    // Same key with a different payload is a conflict.
    const conflict = await postJson(`${base2}/api/faucet`, {
      address: other.address,
      idempotencyKey: "faucet-key-1",
    });
    assert.equal(conflict.status, 409, JSON.stringify(conflict.body));
    assert.equal((conflict.body as { code: string }).code, "idempotency_conflict");

    // The per-recipient cooldown was persisted, so a fresh request is refused.
    const afterRestart = await postJson(`${base2}/api/faucet`, { address: recipient.address });
    assert.equal(afterRestart.status, 429, JSON.stringify(afterRestart.body));
    assert.equal((afterRestart.body as { code: string }).code, "faucet_cooldown");
  } finally {
    await node2.stop();
  }
});

test("idempotency key works through the header and does not double-dispense", async () => {
  const wallet = newWallet();
  const config = await testConfig({ mining: { enabled: false, minerKey: wallet.privateKey } });
  config.rpc.faucetPrivateKey = wallet.privateKey;
  config.genesis.allocations = [{ address: wallet.address, amount: "10000000000" }];
  const recipient = newWallet();
  const node = await startNode({ config, mine: false, nodeId: "acacacacacacacac", log: silentLogger });
  const base = `http://127.0.0.1:${node.ports.rpc}`;
  try {
    const first = await postJson(`${base}/api/faucet`, { address: recipient.address }, { "Idempotency-Key": "header-key" });
    assert.equal(first.status, 202, JSON.stringify(first.body));
    const hash = (first.body as { hash: string }).hash;

    // A replay would otherwise hit the 60 s cooldown; it must return the stored result instead.
    const second = await postJson(`${base}/api/faucet`, { address: recipient.address }, { "Idempotency-Key": "header-key" });
    assert.equal(second.status, 202, JSON.stringify(second.body));
    assert.equal((second.body as { hash: string }).hash, hash);

    const account = await getJson<{ balance: string }>(`${base}/api/account/${recipient.address}`);
    assert.equal(account.balance, "1000000", "only one dispense may land");
  } finally {
    await node.stop();
  }
});

test("faucet refill tracking survives a node restart", async () => {
  const miner = newWallet();
  const faucetWallet = newWallet();
  const config = await testConfig({ mining: { enabled: false, minerKey: miner.privateKey } });
  config.rpc.faucetPrivateKey = faucetWallet.privateKey;
  const nodeId = "adadadadadadadad";

  const node1 = await startNode({ config, mine: false, nodeId, log: silentLogger });
  try {
    // The faucet wallet is empty and is not the miner, so the refill block cannot fund it.
    const first = await postJson(`http://127.0.0.1:${node1.ports.rpc}/api/faucet`, {
      address: newWallet().address,
    });
    assert.equal(first.status, 400, JSON.stringify(first.body));
    assert.equal((first.body as { code: string }).code, "faucet_empty");
    const saved = JSON.parse(await readFile(join(config.dataDir, "faucet-state.json"), "utf8")) as {
      refillGlobal: number[];
      lastGlobalRefill: number;
    };
    assert.equal(saved.refillGlobal.length, 1, "the refill attempt must be persisted");
    assert.ok(saved.lastGlobalRefill > 0);
  } finally {
    await node1.stop();
  }

  const node2 = await startNode({ config, mine: false, nodeId, log: silentLogger });
  try {
    const second = await postJson(`http://127.0.0.1:${node2.ports.rpc}/api/faucet`, {
      address: newWallet().address,
    });
    assert.equal(second.status, 429, JSON.stringify(second.body));
    assert.match(String((second.body as { error: string }).error), /global cooldown/);
  } finally {
    await node2.stop();
  }
});

test("faucet enforces per-recipient and global daily caps", async () => {
  const wallet = newWallet();
  const config = await testConfig({ mining: { enabled: false, minerKey: wallet.privateKey } });
  config.rpc.faucetPrivateKey = wallet.privateKey;
  config.genesis.allocations = [{ address: wallet.address, amount: "10000000000" }];

  const previous = {
    cooldown: process.env.FAUCET_COOLDOWN_MS,
    recipient: process.env.FAUCET_RECIPIENT_DAILY_MAX,
    global: process.env.FAUCET_GLOBAL_DAILY_MAX,
  };
  process.env.FAUCET_COOLDOWN_MS = "0";
  process.env.FAUCET_RECIPIENT_DAILY_MAX = "2";
  process.env.FAUCET_GLOBAL_DAILY_MAX = "3";
  try {
    const node = await startNode({ config, mine: false, nodeId: "aeaeaeaeaeaeaeae", log: silentLogger });
    const base = `http://127.0.0.1:${node.ports.rpc}`;
    try {
      const recipient = newWallet();
      for (let i = 0; i < 2; i += 1) {
        const res = await postJson(`${base}/api/faucet`, { address: recipient.address });
        assert.equal(res.status, 202, JSON.stringify(res.body));
      }
      const capped = await postJson(`${base}/api/faucet`, { address: recipient.address });
      assert.equal(capped.status, 429, JSON.stringify(capped.body));
      assert.match(String((capped.body as { error: string }).error), /daily limit reached for this address/);

      // Two other recipients bring the global daily total to 3; the next one is refused.
      const second = newWallet();
      const third = newWallet();
      const fourth = newWallet();
      assert.equal((await postJson(`${base}/api/faucet`, { address: second.address })).status, 202);
      const globalCap = await postJson(`${base}/api/faucet`, { address: third.address });
      assert.equal(globalCap.status, 429, JSON.stringify(globalCap.body));
      assert.match(String((globalCap.body as { error: string }).error), /global daily limit reached/);
      assert.equal((await postJson(`${base}/api/faucet`, { address: fourth.address })).status, 429);
    } finally {
      await node.stop();
    }
  } finally {
    for (const [key, value] of [
      ["FAUCET_COOLDOWN_MS", previous.cooldown],
      ["FAUCET_RECIPIENT_DAILY_MAX", previous.recipient],
      ["FAUCET_GLOBAL_DAILY_MAX", previous.global],
    ] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("search and address history return indexed transactions", async () => {
  const funder = newWallet();
  const recipient = newWallet();
  const miner = newWallet();
  const config = await testConfig({ mining: { enabled: false, minerKey: miner.privateKey } });
  config.genesis.allocations = [{ address: funder.address, amount: "10000000000" }];
  const node = await startNode({ config, mine: false, nodeId: "afafafafafafafaf", log: silentLogger });
  const base = `http://127.0.0.1:${node.ports.rpc}`;
  try {
    const tx = createTransaction(
      { to: recipient.address, amount: 1_000_000_000n, fee: 1_000_000n, nonce: 0, timestamp: Date.now() },
      funder.privateKey,
    );
    const submitted = await postJson(`${base}/api/tx`, tx);
    assert.equal(submitted.status, 202);
    const hash = (submitted.body as { hash: string }).hash;
    assert.equal((await postJson(`${base}/api/mine`, {})).status, 200);

    const byHeight = await getJson<{ type: string; result: { height: number } }>(`${base}/api/search?q=1`);
    assert.equal(byHeight.type, "block");
    assert.equal(byHeight.result.height, 1);

    const byTx = await getJson<{ type: string; result: { hash: string; tx: { to: string } } }>(
      `${base}/api/search?q=${hash}`,
    );
    assert.equal(byTx.type, "transaction");
    assert.equal(byTx.result.hash, hash);
    assert.equal(byTx.result.tx.to, recipient.address);

    const byAddress = await getJson<{
      type: string;
      result: { address: string; transactions: { hash: string; direction: string }[] };
    }>(`${base}/api/search?q=${recipient.address}`);
    assert.equal(byAddress.type, "address");
    assert.equal(byAddress.result.address, recipient.address);
    assert.equal(byAddress.result.transactions.length, 1);
    assert.equal(byAddress.result.transactions[0]!.hash, hash);
    assert.equal(byAddress.result.transactions[0]!.direction, "in");

    const byEth = await getJson<{ type: string; result: { address: string } }>(
      `${base}/api/search?q=${ethAddressOfChainAddress(recipient.address)}`,
    );
    assert.equal(byEth.type, "address");
    assert.equal(byEth.result.address, recipient.address);

    const history = await getJson<{ transactions: { hash: string; direction: string }[] }>(
      `${base}/api/address/${funder.address}/transactions?limit=1`,
    );
    assert.equal(history.transactions.length, 1);
    assert.equal(history.transactions[0]!.direction, "out");

    const older = await getJson<{ transactions: unknown[] }>(
      `${base}/api/address/${funder.address}/transactions?before=1`,
    );
    assert.equal(older.transactions.length, 0, "before must filter out newer transactions");

    const ethHistory = await getJson<{ address: string; transactions: { hash: string }[] }>(
      `${base}/api/address/${ethAddressOfChainAddress(recipient.address)}/transactions`,
    );
    assert.equal(ethHistory.address, recipient.address);
    assert.equal(ethHistory.transactions[0]!.hash, hash);

    const missing = await fetch(`${base}/api/search?q=not-a-real-query`);
    assert.equal(missing.status, 404);
    assert.equal(existsSync(join(config.dataDir, "tx-index.json")), true, "the index must be persisted");
  } finally {
    await node.stop();
  }
});
