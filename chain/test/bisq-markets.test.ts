import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import {
  BisqMarketsClient,
  bisqMarket,
  createBisqMarketsClient,
} from "../src/bisq-markets.ts";

const MARKET = "btc_aud";

test("Bisq Markets client uses the documented REST paths", async () => {
  const requests: string[] = [];
  const methods: string[] = [];
  const server = createServer((request, response) => {
    const url = request.url ?? "";
    requests.push(url);
    methods.push(request.method ?? "");
    response.setHeader("content-type", "application/json");

    if (url === "/api/trades?market=btc_aud&limit=20") {
      response.statusCode = 500;
      response.end("upstream failure");
      return;
    }

    const body = new Map<string, unknown>([
      ["/api/markets", { [MARKET]: { pair: MARKET, name: "Bitcoin/Australian Dollar" } }],
      ["/api/currencies", { BTC: { code: "BTC", precision: 8 } }],
      [`/api/ticker?market=${MARKET}`, { last: "90000.00", buy: null, sell: null }],
      [`/api/depth?market=${MARKET}`, { [MARKET]: { buys: [], sells: ["90000.00"] } }],
      [`/api/offers?market=${MARKET}`, { [MARKET]: { buys: [], sells: [] } }],
      [`/api/trades?market=${MARKET}&limit=5`, [{ price: "90000.00" }]],
      [`/api/hloc?market=${MARKET}`, [{ open: "80000.00", close: "90000.00" }]],
      ["/api/stats", { addresses: 1, minted: 2 }],
    ]);
    response.end(JSON.stringify(body.get(url) ?? { error: "unexpected path" }));
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address() as AddressInfo;

  try {
    const client = new BisqMarketsClient({
      baseUrl: `http://127.0.0.1:${address.port}/api/`,
    });

    assert.deepEqual(await client.markets(), {
      [MARKET]: { pair: MARKET, name: "Bitcoin/Australian Dollar" },
    });
    assert.deepEqual(await client.currencies(), { BTC: { code: "BTC", precision: 8 } });
    assert.deepEqual(await client.ticker("BTC_AUD"), {
      last: "90000.00",
      buy: null,
      sell: null,
    });
    assert.deepEqual(await client.depth(MARKET), {
      [MARKET]: { buys: [], sells: ["90000.00"] },
    });
    assert.deepEqual(await client.offers(MARKET), { [MARKET]: { buys: [], sells: [] } });
    assert.deepEqual(await client.trades(MARKET, 5), [{ price: "90000.00" }]);
    assert.deepEqual(await client.hloc(MARKET), [{ open: "80000.00", close: "90000.00" }]);
    assert.deepEqual(await client.stats(), { addresses: 1, minted: 2 });

    assert.deepEqual(requests, [
      "/api/markets",
      "/api/currencies",
      `/api/ticker?market=${MARKET}`,
      `/api/depth?market=${MARKET}`,
      `/api/offers?market=${MARKET}`,
      `/api/trades?market=${MARKET}&limit=5`,
      `/api/hloc?market=${MARKET}`,
      "/api/stats",
    ]);
    assert.ok(methods.length > 0 && methods.every((method) => method === "GET"));

    await assert.rejects(
      () => client.trades(MARKET, 20),
      (error: unknown) => {
        assert.equal((error as { code?: string }).code, "bisq_error");
        assert.match((error as Error).message, /HTTP 500: upstream failure/);
        return true;
      },
    );
  } finally {
    server.close();
    await once(server, "close");
  }
});

test("Bisq Markets configuration and arguments fail closed", async () => {
  assert.throws(
    () => new BisqMarketsClient({ baseUrl: "ftp://markets.example" }),
    /must use http or https/,
  );
  assert.throws(
    () => new BisqMarketsClient({ baseUrl: "https://user:pass@markets.example" }),
    /must not include credentials/,
  );
  assert.throws(
    () => new BisqMarketsClient({ baseUrl: "https://markets.example/?market=btc_aud" }),
    /must not include a query/,
  );
  assert.throws(() => bisqMarket("BTC-AUD"), /must look like btc_aud/);
  assert.throws(() => bisqMarket("btc"), /must look like btc_aud/);

  const client = new BisqMarketsClient({ baseUrl: "https://markets.example" });
  await assert.rejects(() => client.ticker("btc"), /must look like btc_aud/);
  await assert.rejects(() => client.trades("btc_aud", 0), /from 1 to 1000/);
});

test("Bisq Markets client reads BISQ_MARKETS_URL", () => {
  const env = { BISQ_MARKETS_URL: "https://markets.example/api/" } as NodeJS.ProcessEnv;
  const client = createBisqMarketsClient(env);
  assert.equal(client.baseUrl, "https://markets.example/api");
});
