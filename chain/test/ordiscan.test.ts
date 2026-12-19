import assert from "node:assert/strict";
import { readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { createAiAdvisor } from "../src/advisor.mjs";
import { ChainError } from "../src/errors.ts";
import { startNode } from "../src/node.ts";
import {
  ORDISCAN_CATALOG,
  ORDISCAN_LEDGER_FILE,
  ORDISCAN_RARITIES,
  ORDISCAN_RARITY_COLORS,
  ORDISCAN_SHARDS,
  ORDISCAN_UNIT_MAX,
  ORDISCAN_WALLET_SUMMARY_LIMIT,
  OrdiscanLedger,
  openOrdiscanLedger,
  parseOrdiscanUnits,
} from "../src/ordiscan.ts";
import { newWallet, removeDir, silentLogger, tempDir, testConfig } from "./helpers.ts";

async function getJson<T>(url: string): Promise<{ status: number; body: T }> {
  const response = await fetch(url);
  return { status: response.status, body: (await response.json()) as T };
}

async function postJson(
  url: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: any }> {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

test("Ordiscan catalog lists the coin, minerals and shards with rarity colours and movement", () => {
  assert.ok(ORDISCAN_CATALOG.some((entry) => entry.kind === "coin" && entry.wrapped));
  assert.ok(ORDISCAN_CATALOG.some((entry) => entry.kind === "mineral"));
  assert.equal(ORDISCAN_SHARDS.length, 4);
  assert.deepEqual(
    ORDISCAN_SHARDS.map((entry) => entry.rarity),
    [...ORDISCAN_RARITIES],
  );
  for (const entry of ORDISCAN_CATALOG) {
    assert.equal(entry.color, ORDISCAN_RARITY_COLORS[entry.rarity]);
    assert.equal(entry.movement.color, entry.color);
    assert.ok(entry.movement.speed > 0);
    assert.ok(entry.movement.amplitude > 0);
  }
  for (const shard of ORDISCAN_SHARDS) {
    assert.ok(BigInt(shard.liquidityPerParticle) > 0n);
    assert.ok(BigInt(shard.tradeValueUnits) > 0n);
  }
  assert.equal(parseOrdiscanUnits("999999999999999999"), ORDISCAN_UNIT_MAX);
  assert.throws(() => parseOrdiscanUnits("1000000000000000000"), /999999999999999999/);
  assert.throws(() => parseOrdiscanUnits("-1"), /integer from 0/);
  assert.throws(() => parseOrdiscanUnits(1.5), /integer from 0/);
});

test("Ordiscan movement preview SVG is public and renders mineral and shard metadata", async () => {
  const config = await testConfig();
  const node = await startNode({
    config,
    nodeId: "0101010101010101",
    log: silentLogger,
  });
  const base = `http://127.0.0.1:${node.ports.rpc}`;
  try {
    const previewItems = ORDISCAN_CATALOG.filter(
      (entry) => entry.kind === "mineral" || entry.kind === "shard",
    );
    assert.equal(previewItems.length, 7);
    for (const path of ["/api/ordiscan/preview.svg", "/api/ordiscan/movement.svg"]) {
      const response = await fetch(`${base}${path}`);
      assert.equal(response.status, 200);
      assert.match(response.headers.get("content-type") ?? "", /^image\/svg\+xml/);
      const svg = await response.text();
      assert.match(svg, /^<svg\b/);
      assert.ok(svg.includes('xmlns="http://www.w3.org/2000/svg"'));
      assert.ok(svg.includes("Ordiscan Movement Preview"));
      assert.equal(svg.includes('data-id="ordiscan-coin"'), false);
      for (const item of previewItems) {
        assert.ok(svg.includes(`data-id="${item.id}"`));
        assert.ok(svg.includes(item.name));
        assert.ok(svg.includes(item.color));
        assert.ok(svg.includes(`data-pattern="${item.movement.pattern}"`));
        assert.ok(
          svg.includes(
            `speed ${item.movement.speed} | amplitude ${item.movement.amplitude} | phase ${item.movement.phase}`,
          ),
        );
        assert.ok(
          svg.includes(`value ${item.tradeValueUnits} | liquidity ${item.liquidityPerParticle}`),
        );
      }
    }
  } finally {
    await node.stop();
    await removeDir(config.dataDir);
  }
});

test("Ordiscan ledger assigns starter shards, places currency and shards, and persists", async () => {
  const dir = await tempDir();
  try {
    const ledger = await openOrdiscanLedger(dir);
    const address = newWallet().address;
    const registered = await ledger.registerWallet(address);
    assert.equal(registered.created, true);
    assert.equal(registered.wallet.address, address);
    assert.equal(registered.wallet.shardParticles.length, 4);
    for (const rarity of ORDISCAN_RARITIES) {
      assert.ok(BigInt(registered.wallet.rarityParticles[rarity]) >= 1n);
    }
    for (const holding of registered.wallet.shardParticles) {
      assert.equal(holding.color, ORDISCAN_RARITY_COLORS[holding.rarity]);
      assert.equal(holding.movement.color, holding.color);
      assert.ok(BigInt(holding.particles) >= 1n);
    }
    assert.ok(BigInt(registered.wallet.liquidityUnits) > 0n);
    assert.equal(registered.summary.totals.wallets, 1);
    assert.equal(registered.summary.rules.internalAccountingOnly, true);
    assert.equal(registered.summary.rules.externalTransfers, false);
    assert.equal(registered.summary.rules.fiatBacking, "none");

    const again = await ledger.registerWallet(address);
    assert.equal(again.created, false);
    assert.deepEqual(again.wallet, registered.wallet);

    const placedCurrency = await ledger.placeCurrency(address, "xmr", "42");
    assert.equal(placedCurrency.placement.currency, "XMR");
    assert.equal(placedCurrency.placement.balance, "42");
    assert.equal(placedCurrency.wallet.currencies.XMR, "42");
    assert.equal(placedCurrency.summary.totals.currencies.XMR, "42");

    const beforeShard = placedCurrency.wallet.liquidityUnits;
    const beforeValue = placedCurrency.wallet.tradeValueUnits;
    const placedShards = await ledger.placeShards(address, "shard-amber", "4");
    assert.equal(placedShards.placement.shardId, "shard-amber");
    assert.equal(placedShards.placement.rarity, "uncommon");
    assert.equal(placedShards.placement.color, ORDISCAN_RARITY_COLORS.uncommon);
    assert.equal(
      BigInt(placedShards.wallet.liquidityUnits),
      BigInt(beforeShard) + 4n * 3n,
    );
    assert.equal(
      BigInt(placedShards.wallet.tradeValueUnits),
      BigInt(beforeValue) + 4n * 120n,
    );

    const file = join(dir, ORDISCAN_LEDGER_FILE);
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    const saved = JSON.parse(await readFile(file, "utf8"));
    assert.equal(saved.wallets.length, 1);
    assert.equal(saved.wallets[0].currencies.XMR, "42");

    const reopened = await openOrdiscanLedger(dir);
    const summary = reopened.summary();
    assert.equal(summary.totals.wallets, 1);
    assert.equal(summary.totals.currencies.XMR, "42");
    assert.equal(summary.wallets[0]!.address, address);
    assert.equal(summary.wallets[0]!.currencies.XMR, "42");
    assert.deepEqual(summary.wallets[0]!.shardParticles, placedShards.wallet.shardParticles);

    await assert.rejects(ledger.registerWallet("not-an-address"), (error: any) => error.code === "bad_address");
    await assert.rejects(ledger.placeCurrency(address, "XMR", "0"), /positive/);
    await assert.rejects(ledger.placeCurrency(address, "XMR", "1000000000000000000"), /999999999999999999/);
    await assert.rejects(ledger.placeShards(address, "shard-unknown", "1"), /catalog shard/);
    await assert.rejects(ledger.placeShards(address, "shard-amber", "1.5"), /integer from 0/);
  } finally {
    await removeDir(dir);
  }
});

test("Ordiscan wallet summary returns the latest capped wallets while totals cover all", async () => {
  const ledger = new OrdiscanLedger();
  const total = ORDISCAN_WALLET_SUMMARY_LIMIT + 3;
  const addresses: string[] = [];
  for (let index = 0; index < total; index += 1) {
    const address = newWallet().address;
    addresses.push(address);
    await ledger.registerWallet(address);
  }
  const summary = ledger.summary();
  assert.equal(summary.wallets.length, ORDISCAN_WALLET_SUMMARY_LIMIT);
  assert.equal(summary.walletLimit, ORDISCAN_WALLET_SUMMARY_LIMIT);
  assert.equal(summary.walletsTruncated, true);
  assert.equal(summary.totals.wallets, total);
  assert.equal(summary.wallets[0]!.address, addresses.at(-1));
  assert.equal(summary.wallets.at(-1)!.address, addresses[3]);
  assert.equal(ledger.wallet(addresses[0])?.address, addresses[0]);
  assert.equal(ledger.summary(2).wallets.length, 2);
});

test("Ordiscan RPC and advisor context cap wallet summaries while lookup finds any wallet", async () => {
  const ledger = new OrdiscanLedger();
  const total = ORDISCAN_WALLET_SUMMARY_LIMIT + 2;
  const addresses: string[] = [];
  for (let index = 0; index < total; index += 1) {
    const address = newWallet().address;
    addresses.push(address);
    await ledger.registerWallet(address);
  }
  const oldest = addresses[0]!;
  const latest = addresses.at(-1)!;
  const calls: { url: string; init: RequestInit }[] = [];
  const advisor = createAiAdvisor(
    { AI_API_KEY: "paid-key" },
    {
      fetchImpl: async (input, init) => {
        calls.push({ url: String(input), init: init ?? {} });
        return new Response(
          JSON.stringify({ choices: [{ message: { content: "Ordiscan answer." } }] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    },
  );
  const config = await testConfig({ rpc: { advisorEnabled: true } });
  const node = await startNode({
    config,
    nodeId: "0d0d0d0d0d0d0d0d",
    log: silentLogger,
    advisor,
    ordiscan: ledger,
  });
  const base = `http://127.0.0.1:${node.ports.rpc}`;
  try {
    const response = await getJson<any>(`${base}/api/ordiscan`);
    assert.equal(response.status, 200);
    assert.equal(response.body.wallets.length, ORDISCAN_WALLET_SUMMARY_LIMIT);
    assert.equal(response.body.walletLimit, ORDISCAN_WALLET_SUMMARY_LIMIT);
    assert.equal(response.body.walletsTruncated, true);
    assert.equal(response.body.totals.wallets, total);
    assert.equal(JSON.stringify(response.body).includes(oldest), false);
    assert.equal(JSON.stringify(response.body).includes(latest), true);

    const lookup = await getJson<any>(`${base}/api/ordiscan/wallets/${oldest}`);
    assert.equal(lookup.status, 200);
    assert.equal(lookup.body.wallet.address, oldest);

    const answer = await postJson(`${base}/api/ai/advisor`, { question: "What is in Ordiscan?" });
    assert.equal(answer.status, 200);
    const sent = JSON.parse(String(calls[0]!.init.body));
    const prompt = String(sent.messages[1].content);
    assert.equal(prompt.includes(latest), true);
    assert.equal(prompt.includes(oldest), false);
  } finally {
    await node.stop();
    await removeDir(config.dataDir);
  }
});

test("Ordiscan RPC is public for reads and gated for writes, and survives restart", async () => {
  const wallet = newWallet().address;
  const lockedConfig = await testConfig();
  assert.equal(lockedConfig.rpc.ordiscanEnabled, false);
  let tokenConfig: Awaited<ReturnType<typeof testConfig>> | null = null;
  let node: Awaited<ReturnType<typeof startNode>> | null = null;
  try {
    node = await startNode({
      config: lockedConfig,
      nodeId: "0a0a0a0a0a0a0a0a",
      log: silentLogger,
    });
    let base = `http://127.0.0.1:${node.ports.rpc}`;
    const catalog = await getJson<any>(`${base}/api/ordiscan/catalog`);
    assert.equal(catalog.status, 200);
    assert.ok(catalog.body.catalog.some((entry: any) => entry.kind === "shard"));
    assert.equal((await getJson<any>(`${base}/api/ordiscan`)).status, 200);
    const denied = await postJson(`${base}/api/ordiscan/wallets`, { address: wallet });
    assert.equal(denied.status, 403);
    assert.equal(denied.body.code, "ordiscan_disabled");
    await node.stop();
    node = null;

    tokenConfig = await testConfig();
    node = await startNode({
      config: tokenConfig,
      nodeId: "0b0b0b0b0b0b0b0b",
      log: silentLogger,
      operatorToken: "ordiscan-operator-token",
    });
    base = `http://127.0.0.1:${node.ports.rpc}`;
    const wrong = await postJson(
      `${base}/api/ordiscan/wallets`,
      { address: wallet },
      { authorization: "Bearer wrong-token" },
    );
    assert.equal(wrong.status, 401);
    assert.equal(wrong.body.code, "operator_auth_required");
    const registered = await postJson(
      `${base}/api/ordiscan/wallets`,
      { address: wallet },
      { authorization: "Bearer ordiscan-operator-token" },
    );
    assert.equal(registered.status, 200);
    assert.equal(registered.body.wallet.shardParticles.length, 4);

    const placed = await postJson(
      `${base}/api/ordiscan/place`,
      { address: wallet, currency: "aud", amount: "500" },
      { authorization: "Bearer ordiscan-operator-token" },
    );
    assert.equal(placed.status, 200);
    assert.equal(placed.body.placement.currency, "AUD");
    assert.equal(placed.body.wallet.currencies.AUD, "500");

    const shards = await postJson(
      `${base}/api/ordiscan/place-shards`,
      { address: wallet, shardId: "shard-void", particles: "2" },
      { authorization: "Bearer ordiscan-operator-token" },
    );
    assert.equal(shards.status, 200);
    assert.equal(shards.body.placement.rarity, "epic");

    const lookup = await getJson<any>(`${base}/api/ordiscan/wallets/${wallet}`);
    assert.equal(lookup.status, 200);
    assert.equal(lookup.body.wallet.currencies.AUD, "500");
    assert.deepEqual(lookup.body.wallet.shardParticles, shards.body.wallet.shardParticles);

    await node.stop();
    node = null;
    node = await startNode({
      config: tokenConfig,
      nodeId: "0b0b0b0b0b0b0b0b",
      log: silentLogger,
      operatorToken: "ordiscan-operator-token",
    });
    base = `http://127.0.0.1:${node.ports.rpc}`;
    const afterRestart = await getJson<any>(`${base}/api/ordiscan/wallets/${wallet}`);
    assert.equal(afterRestart.status, 200);
    assert.equal(afterRestart.body.wallet.currencies.AUD, "500");
    assert.equal(
      afterRestart.body.wallet.rarityParticles.epic,
      shards.body.wallet.rarityParticles.epic,
    );
  } finally {
    if (node) await node.stop();
    await removeDir(lockedConfig.dataDir);
    if (tokenConfig) await removeDir(tokenConfig.dataDir);
  }
});

test("Ordiscan operator flag allows writes without a token", async () => {
  const config = await testConfig({ rpc: { ordiscanEnabled: true } });
  const node = await startNode({
    config,
    nodeId: "0c0c0c0c0c0c0c0c",
    log: silentLogger,
  });
  const base = `http://127.0.0.1:${node.ports.rpc}`;
  try {
    const address = newWallet().address;
    const placed = await postJson(`${base}/api/ordiscan/place`, {
      address,
      currency: "BTC",
      amount: 7,
    });
    assert.equal(placed.status, 200);
    assert.equal(placed.body.wallet.currencies.BTC, "7");
    assert.equal(placed.body.wallet.shardParticles.length, 4);
  } finally {
    await node.stop();
    await removeDir(config.dataDir);
  }
});

test("corrupt Ordiscan ledger files fail closed without changing the file", async () => {
  const config = await testConfig();
  const file = join(config.dataDir, ORDISCAN_LEDGER_FILE);
  const address = newWallet().address;
  try {
    await writeFile(file, "{not json\n", "utf8");
    await assert.rejects(
      openOrdiscanLedger(config.dataDir),
      (error: any) => error.code === "bad_ordiscan_state" && /not valid JSON/.test(error.message),
    );
    assert.equal(await readFile(file, "utf8"), "{not json\n");

    const corruptStates = [
      { version: 2, wallets: [] },
      {
        version: 1,
        wallets: [
          { address, currencies: { AUD: "0" }, particles: {} },
          { address, currencies: {}, particles: {} },
        ],
      },
      { version: 1, wallets: [{ address, currencies: { AUD: "1000000000000000000" }, particles: {} }] },
      { version: 1, wallets: [{ address, currencies: {}, particles: { "shard-unknown": "1" } }] },
    ];
    for (const state of corruptStates) {
      const text = JSON.stringify(state);
      await writeFile(file, text, "utf8");
      await assert.rejects(
        openOrdiscanLedger(config.dataDir),
        (error: any) => error.code === "bad_ordiscan_state",
      );
      assert.equal(await readFile(file, "utf8"), text);
    }

    await writeFile(file, "{broken", "utf8");
    await assert.rejects(
      startNode({
        config,
        nodeId: "0e0e0e0e0e0e0e0e",
        log: silentLogger,
      }),
      (error: any) => error.code === "bad_ordiscan_state",
    );
    assert.equal(await readFile(file, "utf8"), "{broken");
  } finally {
    await removeDir(config.dataDir);
  }
});

test("Ordiscan ledger failed saves keep state unchanged and recover", async () => {
  const address = newWallet().address;
  const newAddress = newWallet().address;
  const initial = {
    version: 1 as const,
    wallets: [{ address, currencies: { AUD: "5" }, particles: {} }],
  };
  let failSave = true;
  const saves: unknown[] = [];
  const ledger = new OrdiscanLedger(initial, async (state) => {
    if (failSave) {
      throw new ChainError("could not save Ordiscan state", "ordiscan_store_failed");
    }
    saves.push(state);
  });
  const before = ledger.state;
  await assert.rejects(
    ledger.registerWallet(newAddress),
    (error: any) => error.code === "ordiscan_store_failed",
  );
  assert.deepEqual(ledger.state, before);
  assert.equal(ledger.wallet(newAddress), null);
  await assert.rejects(
    ledger.placeCurrency(address, "AUD", "7"),
    (error: any) => error.code === "ordiscan_store_failed",
  );
  assert.deepEqual(ledger.state, before);
  assert.equal(ledger.wallet(address)?.currencies.AUD, "5");
  await assert.rejects(
    ledger.placeShards(address, "shard-amber", "2"),
    (error: any) => error.code === "ordiscan_store_failed",
  );
  assert.deepEqual(ledger.state, before);
  assert.equal(ledger.wallet(address)?.shardParticles.find((entry) => entry.shardId === "shard-amber")?.particles, "0");
  assert.equal(saves.length, 0);

  failSave = false;
  const placed = await ledger.placeCurrency(address, "AUD", "7");
  assert.equal(placed.placement.balance, "12");
  assert.equal(ledger.wallet(address)?.currencies.AUD, "12");
  assert.equal(saves.length, 1);
});

test("Ordiscan RPC save failure returns 500 without changing state or lookups", async () => {
  const address = newWallet().address;
  const newAddress = newWallet().address;
  let failSave = true;
  const saves: unknown[] = [];
  const ledger = new OrdiscanLedger(
    { version: 1, wallets: [{ address, currencies: { AUD: "5" }, particles: {} }] },
    async (state) => {
      if (failSave) {
        throw new ChainError("could not save Ordiscan state", "ordiscan_store_failed");
      }
      saves.push(state);
    },
  );
  const config = await testConfig({ rpc: { ordiscanEnabled: true } });
  const node = await startNode({
    config,
    nodeId: "0f0f0f0f0f0f0f0f",
    log: silentLogger,
    ordiscan: ledger,
  });
  const base = `http://127.0.0.1:${node.ports.rpc}`;
  try {
    const before = ledger.state;
    const register = await postJson(`${base}/api/ordiscan/wallets`, { address: newAddress });
    assert.equal(register.status, 500);
    assert.equal(register.body.code, "ordiscan_store_failed");
    assert.deepEqual(ledger.state, before);
    assert.equal((await getJson<any>(`${base}/api/ordiscan/wallets/${newAddress}`)).status, 404);

    const place = await postJson(`${base}/api/ordiscan/place`, {
      address,
      currency: "AUD",
      amount: "7",
    });
    assert.equal(place.status, 500);
    assert.equal(place.body.code, "ordiscan_store_failed");
    assert.deepEqual(ledger.state, before);

    const shards = await postJson(`${base}/api/ordiscan/place-shards`, {
      address,
      shardId: "shard-amber",
      particles: "2",
    });
    assert.equal(shards.status, 500);
    assert.equal(shards.body.code, "ordiscan_store_failed");
    assert.deepEqual(ledger.state, before);

    const summary = await getJson<any>(`${base}/api/ordiscan`);
    assert.equal(summary.status, 200);
    assert.equal(summary.body.totals.wallets, 1);
    assert.equal(summary.body.totals.currencies.AUD, "5");
    assert.equal(summary.body.totals.shardParticles, "0");
    assert.equal(saves.length, 0);

    failSave = false;
    const recovered = await postJson(`${base}/api/ordiscan/place`, {
      address,
      currency: "AUD",
      amount: "7",
    });
    assert.equal(recovered.status, 200);
    assert.equal(recovered.body.wallet.currencies.AUD, "12");
    assert.equal(saves.length, 1);
  } finally {
    await node.stop();
    await removeDir(config.dataDir);
  }
});
