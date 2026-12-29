import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  BASE_COINS,
  BASE_MARKET,
  POLYGON_MARKET,
  buildReport,
  fetchCoinSpot,
} from "./check-desk-prices.mjs";

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "check-desk-prices.mjs");
const UNIT = 10n ** 18n;
const DESK_OF = "0xdaaf8f73";
const DESK_AUD = "0x56f564eb";

const PRICES = {
  btc: { desk: "100000", last: "120000" },
  eth: { desk: "3000", last: "3000" },
  sol: { desk: "150", last: "150.5" },
  bnb: { desk: "600" },
  xrp: { desk: "2", last: "1.8" },
  ada: { desk: "0.5", bid: "0.4", ask: "0.6" },
  doge: { desk: "0.1", last: "0.08" },
  dot: { desk: "7" },
  avax: { desk: "40" },
  ltc: { desk: "100", last: "90" },
};

function units(decimal) {
  const [whole, fraction = ""] = String(decimal).split(".");
  return BigInt(whole) * UNIT + BigInt(`${fraction}${"0".repeat(18)}`.slice(0, 18));
}

function word(value) {
  return value.toString(16).padStart(64, "0");
}

function sendJson(response, body, status = 200) {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
}

function listen(handler) {
  return new Promise((done, fail) => {
    const server = createServer(handler);
    server.once("error", fail);
    server.listen(0, "127.0.0.1", () => {
      done({
        server,
        url: `http://127.0.0.1:${server.address().port}`,
        close: () => new Promise((closed) => server.close(closed)),
      });
    });
  });
}

async function bodyOf(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

async function startFixture(overrides = {}) {
  const calls = { base: [], polygon: [], coinspot: [] };
  const addresses = new Map(BASE_COINS.map((coin) => [coin.address, coin.id]));

  const rpcHandler = (label, chainId, handler) => async (request, response) => {
    const text = await bodyOf(request);
    let body;
    try {
      body = JSON.parse(text);
    } catch {
      sendJson(response, { error: "bad JSON" }, 400);
      return;
    }
    calls[label].push(body);
    if (body.method === "eth_chainId") {
      sendJson(response, { jsonrpc: "2.0", id: body.id, result: chainId });
      return;
    }
    if (body.method !== "eth_call") {
      sendJson(response, {
        jsonrpc: "2.0",
        id: body.id,
        error: { code: -32601, message: `unexpected method ${body.method}` },
      });
      return;
    }
    const call = body.params?.[0] ?? {};
    const result = handler(call);
    if (result.error) {
      sendJson(response, {
        jsonrpc: "2.0",
        id: body.id,
        error: { code: -32000, message: result.error },
      });
      return;
    }
    sendJson(response, { jsonrpc: "2.0", id: body.id, result: result.data });
  };

  const baseHandler = (call) => {
    if (call.to !== BASE_MARKET) return { error: "wrong market" };
    if (!call.data.startsWith(DESK_OF) || call.data.length !== 10 + 64) {
      return { error: "wrong deskOf call" };
    }
    const address = `0x${call.data.slice(-40)}`.toLowerCase();
    const id = addresses.get(address);
    if (!id) return { error: "unknown coin" };
    if (overrides.failCoin === id) return { error: "desk read failed" };
    const price = units(PRICES[id].desk);
    return { data: `0x${word(price)}${word(UNIT)}` };
  };

  const polygonHandler = (call) => {
    if (call.to !== POLYGON_MARKET) return { error: "wrong market" };
    if (call.data !== DESK_AUD) return { error: "wrong deskAud call" };
    if (overrides.polygonError) return { error: "float read failed" };
    return { data: `0x${word(units(overrides.polygonFloat ?? "1234.56"))}` };
  };

  const base = await listen(
    rpcHandler("base", overrides.baseChainId ?? "0x2105", baseHandler),
  );
  const polygon = await listen(
    rpcHandler("polygon", overrides.polygonChainId ?? "0x89", polygonHandler),
  );
  const coinspot = await listen(async (request, response) => {
    calls.coinspot.push(request.url);
    if (overrides.feedStatus && overrides.feedStatus !== 200) {
      response.writeHead(overrides.feedStatus);
      response.end("down");
      return;
    }
    const prices = {};
    for (const [id, item] of Object.entries(PRICES)) {
      if (item.last !== undefined) prices[id] = { last: item.last };
      else if (item.bid !== undefined) prices[id] = { bid: item.bid, ask: item.ask };
    }
    prices.btc_usdt = { last: "999999" };
    sendJson(response, { status: "ok", prices });
  });

  return {
    calls,
    env: {
      BASE_RPC_URL: `${base.url}/rpc/secret-base-key`,
      POLYGON_RPC_URL: `${polygon.url}/rpc/secret-polygon-key`,
      COINSPOT_PRICES_URL: `${coinspot.url}/ticker`,
    },
    close: async () => {
      await Promise.all([base.close(), polygon.close(), coinspot.close()]);
    },
  };
}

function runScript(args = [], env = {}) {
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, [SCRIPT, ...args], {
      env: { PATH: process.env.PATH, ...env },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.once("error", fail);
    child.once("close", (status) => done({ status, stdout, stderr }));
  });
}

test("it shows all ten Base desks, skips unquoted coins, and reads Polygon float", async () => {
  const fixture = await startFixture();
  try {
    const result = await runScript([], {
      ...fixture.env,
      PRIVATE_KEY: "0xprivate-key-must-not-appear",
      DEPLOYER_PRIVATE_KEY: "0xdeployer-key-must-not-appear",
    });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(result.stderr, "");

    assert.match(result.stdout, /Read-only desk check/);
    assert.match(result.stdout, /BTC\s+A\$100,000\.00\s+A\$120,000\.00\s+-16\.67%\s+stale/);
    assert.match(result.stdout, /ETH\s+A\$3,000\.00\s+A\$3,000\.00\s+0\.00%\s+ok/);
    assert.match(result.stdout, /SOL\s+A\$150\.00\s+A\$150\.50\s+-0\.33%\s+ok/);
    assert.match(result.stdout, /BNB\s+A\$600\.00\s+no quote\s+-\s+no quote/);
    assert.match(result.stdout, /XRP\s+A\$2\.00\s+A\$1\.80\s+\+11\.11%\s+stale/);
    assert.match(result.stdout, /ADA\s+A\$0\.50\s+A\$0\.50\s+0\.00%\s+ok/);
    assert.match(result.stdout, /DOGE\s+A\$0\.10\s+A\$0\.08\s+\+25\.00%\s+stale/);
    assert.match(result.stdout, /DOT\s+A\$7\.00\s+no quote\s+-\s+no quote/);
    assert.match(result.stdout, /AVAX\s+A\$40\.00\s+no quote\s+-\s+no quote/);
    assert.match(result.stdout, /LTC\s+A\$100\.00\s+A\$90\.00\s+\+11\.11%\s+stale/);
    assert.match(result.stdout, /Polygon shared AUD float: A\$1,234\.56/);

    assert.equal(result.stdout.includes("999,999"), false, "btc_usdt must not be used as AUD");
    assert.equal(result.stdout.includes("secret"), false, "endpoints and env values must not be printed");
    assert.equal(result.stdout.includes("private-key"), false);

    const baseMethods = fixture.calls.base.map((call) => call.method);
    assert.equal(baseMethods.filter((method) => method === "eth_chainId").length, 1);
    const baseDeskCalls = fixture.calls.base.filter((call) => call.method === "eth_call");
    assert.equal(baseDeskCalls.length, 10);
    assert.equal(baseDeskCalls.every((call) => call.params[0].to === BASE_MARKET), true);
    assert.equal(baseDeskCalls.every((call) => call.params[0].data.startsWith(DESK_OF)), true);
    assert.equal(new Set(baseDeskCalls.map((call) => call.params[0].data.slice(10))).size, 10);
    assert.deepEqual(
      [...new Set(fixture.calls.polygon.map((call) => call.method))].sort(),
      ["eth_call", "eth_chainId"],
    );
    const polygonCall = fixture.calls.polygon.find((call) => call.method === "eth_call");
    assert.equal(polygonCall.params[0].to, POLYGON_MARKET);
    assert.equal(polygonCall.params[0].data, DESK_AUD);
  } finally {
    await fixture.close();
  }
});

test("a failed desk read and float read exit 1 and still show the other results", async () => {
  const fixture = await startFixture({ failCoin: "bnb", polygonError: true });
  try {
    const result = await runScript([], fixture.env);
    assert.equal(result.status, 1);
    assert.match(result.stdout, /BTC\s+A\$100,000\.00/);
    assert.match(result.stdout, /BNB\s+error\s+no quote\s+-\s+error/);
    assert.match(result.stdout, /Polygon shared AUD float: unavailable/);
    assert.match(result.stdout, /Errors:\n- BNB desk: RPC error -32000: desk read failed/);
    assert.match(
      result.stdout,
      /- Polygon shared AUD float: RPC error -32000: float read failed/,
    );
  } finally {
    await fixture.close();
  }
});

test("a wrong Polygon chain id is refused before deskAud is called", async () => {
  const fixture = await startFixture({ polygonChainId: "0x1" });
  try {
    const result = await runScript([], fixture.env);
    assert.equal(result.status, 1);
    assert.match(
      result.stdout,
      /Polygon RPC: chain id is 0x1, expected 0x89 \(Polygon\)/,
    );
    assert.equal(fixture.calls.polygon.filter((call) => call.method === "eth_call").length, 0);
    assert.match(result.stdout, /Polygon shared AUD float: unavailable/);
  } finally {
    await fixture.close();
  }
});

test("a wrong Base chain id is refused before any desk is read", async () => {
  const fixture = await startFixture({ baseChainId: "0x1" });
  try {
    const result = await runScript([], fixture.env);
    assert.equal(result.status, 1);
    assert.match(result.stdout, /Base RPC: chain id is 0x1, expected 0x2105 \(Base\)/);
    assert.equal(fixture.calls.base.filter((call) => call.method === "eth_call").length, 0);
    assert.match(result.stdout, /BTC\s+error\s+A\$120,000\.00\s+-\s+error/);
    assert.match(result.stdout, /Polygon shared AUD float: A\$1,234\.56/);
  } finally {
    await fixture.close();
  }
});

test("CoinSpot falls back to the next ticker URL when the first fails", async () => {
  let firstHits = 0;
  let secondHits = 0;
  const first = await listen((request, response) => {
    firstHits += 1;
    response.writeHead(503);
    response.end("down");
  });
  const second = await listen((request, response) => {
    secondHits += 1;
    sendJson(response, { status: "ok", prices: { btc: { last: "42.5" } } });
  });
  try {
    const quotes = await fetchCoinSpot([`${first.url}/v2`, `${second.url}/v1`]);
    assert.equal(quotes.get("btc"), units("42.5"));
    assert.equal(firstHits, 1);
    assert.equal(secondHits, 1);
  } finally {
    await Promise.all([first.close(), second.close()]);
  }
});

test("the printed percentage and stale status agree at the 0.50% boundary", () => {
  const report = (desk) =>
    buildReport({
      rows: [{ symbol: "BTC", desk: units(desk), feed: units("1000") }],
      feedAvailable: true,
      polygonFloat: 0n,
      errors: [],
    });

  assert.match(report("1005.04"), /A\$1,005\.04\s+A\$1,000\.00\s+\+0\.50%\s+ok/);
  assert.match(report("1005.1"), /A\$1,005\.10\s+A\$1,000\.00\s+\+0\.51%\s+stale/);
  assert.match(report("994.96"), /A\$994\.96\s+A\$1,000\.00\s+-0\.50%\s+ok/);
  assert.match(report("994.9"), /A\$994\.90\s+A\$1,000\.00\s+-0\.51%\s+stale/);
});

test("a CoinSpot failure exits 1 but still prints Base desks and Polygon float", async () => {
  const fixture = await startFixture({ feedStatus: 503 });
  try {
    const result = await runScript([], fixture.env);
    assert.equal(result.status, 1);
    assert.match(result.stdout, /BTC\s+A\$100,000\.00\s+unavailable\s+-\s+feed error/);
    assert.match(result.stdout, /Polygon shared AUD float: A\$1,234\.56/);
    assert.match(result.stdout, /Errors:\n- CoinSpot: HTTP 503/);
  } finally {
    await fixture.close();
  }
});

test("help and bad options use the documented exit codes", async () => {
  const help = await runScript(["--help"]);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /Usage: node \.scripts\/check-desk-prices\.mjs/);

  const bad = await runScript(["--nope"]);
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /unknown option --nope/);
});
