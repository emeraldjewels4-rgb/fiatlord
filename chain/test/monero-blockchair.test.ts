import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  MoneroBlockchairClient,
  createMoneroBlockchairClient,
  evaluateMoneroSupply,
  formatPiconero,
  latestHistoryEvaluation,
  parseMoneroBlockchairStats,
  readSupplyHistory,
  recordMoneroSupply,
  xmrToPiconero,
} from "../src/monero-blockchair.ts";

const PAYLOAD = {
  ok: true,
  ts: 1797614376,
  source: "blockchair",
  symbol: "XMR",
  name: "Monero",
  coin: { price: 363.46, price_btc: 0.008, market_cap_usd: 6849584474 },
  chain: {
    height: 3830762,
    best_block_height: 3830761,
    transactions: 66605029,
    mempool_transactions: 62,
    mempool_bytes: 130629000,
    circulation_xmr: 18845631.389131,
    difficulty: 758341626217,
    hashrate_24h: 6319513551,
  },
  upstream: { api_version: "2.0.95-ie", cache_live: false, keyed: false },
};

test("Monero Blockchair client reads the web9999 stats endpoint", async () => {
  const requests: string[] = [];
  const server = createServer((request, response) => {
    requests.push(request.url ?? "");
    if (request.url !== "/api/monero/stats.php") {
      response.statusCode = 404;
      response.end("not found");
      return;
    }
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify(PAYLOAD));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address() as AddressInfo;

  try {
    const client = new MoneroBlockchairClient({
      url: `http://127.0.0.1:${address.port}/api/monero/stats.php`,
    });
    const stats = await client.stats();
    assert.deepEqual(requests, ["/api/monero/stats.php"]);
    assert.equal(stats.ok, true);
    assert.equal(stats.source, "blockchair");
    assert.equal(stats.ts, 1797614376);
    assert.equal(stats.stale, false);
    assert.equal(stats.coin.price, 363.46);
    assert.equal(stats.coin.market_cap_usd, 6849584474);
    assert.equal(stats.chain.height, 3830762);
    assert.equal(stats.chain.best_block_height, 3830761);
    assert.equal(stats.chain.transactions, 66605029);
    assert.equal(stats.chain.mempool_transactions, 62);
    assert.equal(stats.chain.mempool_bytes, 130629000);
    assert.equal(stats.chain.difficulty, 758341626217);
    assert.equal(stats.chain.hashrate_24h, 6319513551);
    assert.equal(stats.chain.circulation_xmr, 18845631.389131);
    assert.equal(stats.chain.circulation_piconero, "18845631389131000000");
    assert.equal(stats.upstream.api_version, "2.0.95-ie");
  } finally {
    server.close();
    await once(server, "close");
  }
});

test("Monero Blockchair client accepts a host root and fails closed", async () => {
  assert.throws(
    () => new MoneroBlockchairClient({ url: "ftp://blockchair.example" }),
    /must use http or https/,
  );
  assert.throws(
    () => new MoneroBlockchairClient({ url: "https://user:pass@blockchair.example" }),
    /must not include credentials/,
  );
  assert.throws(
    () => new MoneroBlockchairClient({ url: "https://blockchair.example/?x=1" }),
    /must not include a query/,
  );

  const client = createMoneroBlockchairClient({
    MONERO_BLOCKCHAIR_URL: "https://fiatgod.x10.mx",
  } as NodeJS.ProcessEnv);
  assert.equal(client.url, "https://fiatgod.x10.mx/api/monero/stats.php");
  assert.equal(client.path, "/api/monero/stats.php");

  const failed = createMoneroBlockchairClient({}, {
    fetchImpl: async () =>
      new Response(JSON.stringify({ ok: false, error: "upstream timeout" }), {
        headers: { "content-type": "application/json" },
      }),
  });
  await assert.rejects(() => failed.stats(), /Monero Blockchair: upstream timeout/);

  assert.throws(
    () => parseMoneroBlockchairStats({ ok: true, ts: 1, chain: {} }),
    /no circulation_xmr/,
  );
  assert.throws(
    () => parseMoneroBlockchairStats({ ok: true, ts: 0, chain: { circulation_xmr: 1 } }),
    /no valid ts/,
  );
});

test("Monero XMR supply converts exactly and evaluates inflation or deflation", () => {
  assert.equal(xmrToPiconero("18845631.389131"), 18_845_631_389_131_000_000n);
  assert.equal(xmrToPiconero(1.5), 1_500_000_000_000n);
  assert.equal(formatPiconero(18_845_631_389_131_000_000n), "18845631.389131");
  assert.throws(() => xmrToPiconero("1.1234567890123"), /more than 12 decimal places/);

  const inflation = evaluateMoneroSupply(100_000_000_000_000n, 105_000_000_000_000n);
  assert.deepEqual(
    {
      previousXmr: inflation.previousXmr,
      currentXmr: inflation.currentXmr,
      changeXmr: inflation.changeXmr,
      changePiconero: inflation.changePiconero,
      changeBps: inflation.changeBps,
      direction: inflation.direction,
    },
    {
      previousXmr: "100",
      currentXmr: "105",
      changeXmr: "5",
      changePiconero: "5000000000000",
      changeBps: "500",
      direction: "inflation",
    },
  );

  const deflation = evaluateMoneroSupply(100_000_000_000_000n, 99_000_000_000_000n);
  assert.equal(deflation.changePiconero, "-1000000000000");
  assert.equal(deflation.changeXmr, "-1");
  assert.equal(deflation.changeBps, "-100");
  assert.equal(deflation.direction, "deflation");

  const unchanged = evaluateMoneroSupply(100_000_000_000_000n, 100_000_000_000_000n);
  assert.equal(unchanged.changeBps, "0");
  assert.equal(unchanged.direction, "unchanged");
  assert.throws(() => evaluateMoneroSupply(0n, 1n), /greater than zero/);
});

test("Monero supply history records samples and evaluates the last two", async () => {
  const directory = await mkdtemp(join(tmpdir(), "monero-history-"));
  const path = join(directory, "history.json");
  try {
    const first = await recordMoneroSupply(
      path,
      parseMoneroBlockchairStats(PAYLOAD),
    );
    assert.equal(first.recorded, true);
    assert.equal(first.history.samples.length, 1);
    assert.equal(first.evaluation, null);

    const secondPayload = {
      ...PAYLOAD,
      ts: 1797614476,
      chain: {
        ...PAYLOAD.chain,
        height: 3830763,
        circulation_xmr: 18845640.389131,
      },
    };
    const second = await recordMoneroSupply(
      path,
      parseMoneroBlockchairStats(secondPayload),
    );
    assert.equal(second.recorded, true);
    assert.equal(second.history.samples.length, 2);
    assert.equal(second.evaluation?.direction, "inflation");
    assert.equal(second.evaluation?.changePiconero, "9000000000000");
    assert.equal(second.evaluation?.changeBps, "0");

    const duplicate = await recordMoneroSupply(
      path,
      parseMoneroBlockchairStats(secondPayload),
    );
    assert.equal(duplicate.recorded, false);
    assert.equal(duplicate.history.samples.length, 2);
    assert.equal(duplicate.evaluation?.direction, "inflation");

    const loaded = await readSupplyHistory(path);
    assert.equal(loaded.samples.length, 2);
    assert.equal(latestHistoryEvaluation(loaded)?.direction, "inflation");
    const stored = JSON.parse(await readFile(path, "utf8")) as {
      version: number;
      symbol: string;
      samples: unknown[];
    };
    assert.equal(stored.version, 1);
    assert.equal(stored.symbol, "XMR");
    assert.equal(stored.samples.length, 2);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
