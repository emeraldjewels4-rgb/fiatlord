import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import {
  BisqMarketsClient,
  bisqMarket,
  createBisqMarketsClient,
  summarizeBisqMarkets,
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
      [
        "/api/markets?basecurrency=BTC",
        { [MARKET]: { pair: MARKET, name: "Bitcoin/Australian Dollar" } },
      ],
      [
        "/api/currencies?type=all",
        { BTC: { code: "BTC", precision: 8, _type: "crypto" } },
      ],
      [`/api/ticker?market=${MARKET}`, { last: "90000.00", buy: null, sell: null }],
      ["/api/ticker", { [MARKET]: { last: "90000.00", buy: null, sell: null } }],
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
    assert.deepEqual(await client.currencies(), {
      BTC: { code: "BTC", precision: 8, _type: "crypto" },
    });
    assert.deepEqual(await client.ticker("BTC_AUD"), {
      last: "90000.00",
      buy: null,
      sell: null,
    });
    assert.deepEqual(await client.tickers(), {
      [MARKET]: { last: "90000.00", buy: null, sell: null },
    });
    assert.deepEqual(await client.depth(MARKET), {
      [MARKET]: { buys: [], sells: ["90000.00"] },
    });
    assert.deepEqual(await client.offers(MARKET), { [MARKET]: { buys: [], sells: [] } });
    assert.deepEqual(await client.trades(MARKET, 5), [{ price: "90000.00" }]);
    assert.deepEqual(await client.hloc(MARKET), [{ open: "80000.00", close: "90000.00" }]);
    assert.deepEqual(await client.stats(), { addresses: 1, minted: 2 });

    assert.deepEqual(requests, [
      "/api/markets?basecurrency=BTC",
      "/api/currencies?type=all",
      `/api/ticker?market=${MARKET}`,
      "/api/ticker",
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

test("Bisq overview joins markets, currencies and tickers across quotes", async () => {
  const requests: string[] = [];
  const markets = {
    btc_aud: {
      pair: "btc_aud",
      name: "Bitcoin/Australian Dollar",
      lsymbol: "BTC",
      lname: "Bitcoin",
      lprecision: 8,
      ltype: "crypto",
      rsymbol: "AUD",
      rname: "Australian Dollar",
      rprecision: 2,
      rtype: "fiat",
    },
    btc_usd: {
      pair: "btc_usd",
      name: "Bitcoin/US Dollar",
      lsymbol: "BTC",
      lname: "Bitcoin",
      lprecision: 8,
      ltype: "crypto",
      rsymbol: "USD",
      rname: "US Dollar",
      rprecision: 2,
      rtype: "fiat",
    },
    btc_nzd: {
      pair: "btc_nzd",
      name: "Bitcoin/New Zealand Dollar",
      lsymbol: "BTC",
      lname: "Bitcoin",
      lprecision: 8,
      ltype: "crypto",
      rsymbol: "NZD",
      rname: "New Zealand Dollar",
      rprecision: 2,
      rtype: "fiat",
    },
    eth_btc: {
      pair: "eth_btc",
      name: "Ether/Bitcoin",
      lsymbol: "ETH",
      lname: "Ether",
      lprecision: 8,
      ltype: "crypto",
      rsymbol: "BTC",
      rname: "Bitcoin",
      rprecision: 8,
      rtype: "crypto",
    },
  };
  const currencies = {
      AUD: { code: "AUD", name: "Australian Dollar", precision: 8, _type: "fiat" },
      USD: { code: "USD", name: "US Dollar", precision: 8, _type: "fiat" },
      NZD: { code: "NZD", name: "New Zealand Dollar", precision: 8, _type: "fiat" },
      BTC: { code: "BTC", name: "Bitcoin", precision: 8, _type: "crypto" },
  };
  const tickers = {
    btc_aud: {
      last: "90000.00",
      high: "91000.00",
      low: "89000.00",
      volume_left: "0.5",
      volume_right: "45000.00",
      buy: "89900.00",
      sell: "90100.00",
    },
    btc_usd: {
      last: "58000.00",
      high: "59000.00",
      low: "57000.00",
      volume_left: "0.5",
      volume_right: "29000.00",
      buy: "58000.00",
      sell: "59000.00",
    },
    btc_nzd: {
      last: "113000.00",
      high: "113000.00",
      low: "113000.00",
      volume_left: "0",
      volume_right: "0",
      buy: null,
      sell: "113000.00",
    },
    eth_btc: {
      last: "0.028",
      high: "0.029",
      low: "0.027",
      volume_left: "2",
      volume_right: "0.056",
      buy: "0.027",
      sell: "0.029",
    },
  };

  const server = createServer((request, response) => {
    const url = request.url ?? "";
    requests.push(url);
    response.setHeader("content-type", "application/json");
    if (url === "/api/markets?basecurrency=BTC") {
      response.end(JSON.stringify(markets));
    } else if (url === "/api/currencies?type=fiat") {
      response.end(JSON.stringify(currencies));
    } else if (url === "/api/currencies?type=all") {
      response.end(JSON.stringify(currencies));
    } else if (url === "/api/ticker") {
      response.end(JSON.stringify(tickers));
    } else {
      response.end(JSON.stringify({ error: "unexpected path" }));
    }
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address() as AddressInfo;

  try {
    const client = new BisqMarketsClient({
      baseUrl: `http://127.0.0.1:${address.port}/api`,
    });

    const rows = await client.overview();
    assert.equal(rows.length, 3);
    assert.deepEqual(rows.map((row) => row.market), ["btc_aud", "btc_usd", "btc_nzd"]);
    assert.deepEqual(rows[0], {
      market: "btc_aud",
      name: "Bitcoin/Australian Dollar",
      base: { symbol: "BTC", name: "Bitcoin", type: "crypto", precision: 8 },
      quote: { symbol: "AUD", name: "Australian Dollar", type: "fiat", precision: 2 },
      last: 90_000,
      bid: 89_900,
      ask: 90_100,
      high: 91_000,
      low: 89_000,
      baseVolume: 0.5,
      quoteVolume: 45_000,
      spreadBps: 22,
      twoSided: true,
    });
    assert.equal(rows[1]!.spreadBps, 171);
    assert.equal(rows[2]!.twoSided, false);
    assert.equal(rows[2]!.spreadBps, null);

    const usd = await client.overview({ currency: "usd" });
    assert.deepEqual(usd.map((row) => row.market), ["btc_usd"]);

    const all = await client.overview({ type: "all", limit: 1 });
    assert.deepEqual(all.map((row) => row.market), ["btc_aud"]);

    const laterRequests = requests.slice(3).sort();
    assert.deepEqual(laterRequests, [
      "/api/currencies?type=all",
      "/api/currencies?type=fiat",
      "/api/markets?basecurrency=BTC",
      "/api/markets?basecurrency=BTC",
      "/api/ticker",
      "/api/ticker",
    ]);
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
  await assert.rejects(() => client.markets("BTC$"), /base currency/);
  await assert.rejects(() => client.currencies("bonds" as "fiat"), /currency type/);
  await assert.rejects(() => client.overview({ limit: 0 }), /overview limit/);
  await assert.rejects(() => client.overview({ currency: "US$" }), /quote currency/);
  assert.throws(
    () => summarizeBisqMarkets(undefined as never, {}, {}, {}),
    /invalid market list/,
  );
});

test("Bisq Markets client reads BISQ_MARKETS_URL", () => {
  const env = { BISQ_MARKETS_URL: "https://markets.example/api/" } as NodeJS.ProcessEnv;
  const client = createBisqMarketsClient(env);
  assert.equal(client.baseUrl, "https://markets.example/api");
});
