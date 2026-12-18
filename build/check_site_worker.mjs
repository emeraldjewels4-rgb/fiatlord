// Behavioural checks for build/site-fiatlord.worker.js.
//
// The worker is what makes the published page work at all: the prices route the
// dashboard polls, the 501 JSON that stops it parsing the SPA shell as an
// answer, and the cache headers that keep a hashed bundle from being re-fetched
// while the shell stays revalidated. None of that is visible in the staged tree,
// so staging alone cannot catch a regression in it. These checks run from
// build/make_site_fiatlord.py --check and fail the staging run when the worker
// stops behaving the way the deployed page depends on.
//
// Also runnable on its own:
//     node build/check_site_worker.mjs
//
// Each case imports the worker afresh under a cache-busting query, so every case
// gets its own module scope and one case's carried snapshot cannot leak into the
// next. The only things stubbed are what the worker reaches outside itself: the
// upstream ticker (global fetch), env.ASSETS.fetch, the D1 binding, and the
// execution context whose waitUntil carries the background snapshot mirror.
// Nothing here touches the network or the project files beyond importing the
// worker.

import { createHash, createHmac } from "node:crypto";
import { readFileSync } from "node:fs";

import { computeWorkerId } from "./worker-id.mjs";

const WORKER = new URL("./site-fiatlord.worker.js", import.meta.url);

const SHELL = "<!doctype html><title>FiatLord live crypto dashboard</title>";
const IMMUTABLE = "public, max-age=31536000, immutable";
const SHELL_CACHE = "no-cache";
const UNIMPLEMENTED = "CoinSpot signing is not available on this host";
const TICKER_V2 = "https://www.coinspot.com.au/pubapi/v2/latest";
const TICKER_V1 = "https://www.coinspot.com.au/pubapi/latest";

const failures = [];
let checks = 0;

function check(name, ok, detail = "") {
  checks += 1;
  // Plain ASCII punctuation on purpose: this text is printed through the
  // Windows console code page by the staging script, which mangles dashes.
  if (!ok) failures.push(`${name}: ${detail || "failed"}`);
}

function eq(name, actual, expected) {
  check(name, Object.is(actual, expected),
    `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

function num(name, actual, expected) {
  check(name, actual === expected && typeof actual === "number",
    `expected number ${expected}, got ${typeof actual} ${JSON.stringify(actual)}`);
}

function isJson(res) {
  return (res.headers.get("content-type") || "").startsWith("application/json");
}

// What the deployed host does: a file it has is served with its own headers,
// and anything else comes back as the SPA shell with a 200. The shell-under-an-
// asset-URL case is real, not a contrivance, so the stub reproduces it.
function host(routes = {}) {
  const calls = [];
  return {
    calls,
    ASSETS: {
      async fetch(request) {
        const { pathname } = new URL(request.url);
        calls.push(pathname);
        const hit = routes[pathname];
        if (!hit) {
          return new Response(SHELL, {
            status: 200,
            headers: { "content-type": "text/html; charset=utf-8" },
          });
        }
        return new Response(hit.body ?? null, {
          status: hit.status ?? 200,
          headers: hit.headers ?? {},
        });
      },
    },
  };
}

// The site's D1 binding, as much of it as the worker uses: prepare().bind().run()
// and prepare().first(). `row` is what the snapshot table holds, or null for an
// empty table. It is a small table, not a canned answer: an INSERT updates the
// row, which is what lets the worker's read-after-write see what it just wrote.
// Every statement is recorded so a test can assert the write.
function storage(row = null) {
  const calls = [];
  const state = { row };
  const db = {
    prepare(sql) {
      const call = { sql, args: null };
      calls.push(call);
      const statement = {
        bind(...args) {
          call.args = args;
          return statement;
        },
        async run() {
          if (/INSERT (OR REPLACE )?INTO price_snapshot/.test(sql) && call.args) {
            state.row = { fetched_at: call.args[0], prices: call.args[1] };
          }
          return { success: true, meta: { changes: 1 } };
        },
        async first() {
          return state.row;
        },
      };
      return statement;
    },
  };
  return { db, calls, state };
}

// A tiny D1 stand-in for the hub tables. It records every statement and returns
// the configured hub row from the latest-snapshot query; writes are accepted so
// the scheduled capture can be exercised without a database.
function hubStorage(row = null, priceRow = null) {
  const calls = [];
  const state = { row, priceRow, batches: 0, rates: new Map(), budget: new Map() };
  const db = {
    prepare(sql) {
      const call = { sql, args: null };
      calls.push(call);
      const statement = {
        bind(...args) {
          call.args = args;
          return statement;
        },
        async run() {
          if (/INSERT INTO ai_advisor_rate/.test(sql) && call.args) {
            const [client, now, windowMs] = call.args;
            const current = state.rates.get(client);
            if (!current || now - current.window_start >= windowMs) {
              state.rates.set(client, { window_start: now, count: 1 });
            } else {
              current.count += 1;
            }
          }
          return { success: true, meta: { changes: 1 } };
        },
        async first() {
          if (/FROM price_snapshot/.test(sql)) return state.priceRow;
          if (/INSERT INTO ai_advisor_rate/.test(sql) && /RETURNING count, window_start/.test(sql) && call.args) {
            const [client, now, windowMs] = call.args;
            const current = state.rates.get(client);
            const row = !current || now - current.window_start >= windowMs
              ? { window_start: now, count: 1 }
              : { window_start: current.window_start, count: current.count + 1 };
            state.rates.set(client, row);
            return { ...row };
          }
          if (/INSERT INTO ai_advisor_budget/.test(sql) && /RETURNING count/.test(sql) && call.args) {
            const day = String(call.args[0]);
            const count = (state.budget.get(day) || 0) + 1;
            state.budget.set(day, count);
            return { count };
          }
          if (/FROM hub_snapshots/.test(sql)) return state.row;
          return null;
        },
      };
      return statement;
    },
    async batch(statements) {
      state.batches += 1;
      for (const statement of statements) await statement.run();
      return [];
    },
  };
  return { db, calls, state };
}

function ticker(body) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

const realFetch = globalThis.fetch;
const realNow = Date.now;
let fakeNow = null;   // null follows the wall clock; a number pins it
Date.now = () => (fakeNow === null ? realNow() : fakeNow);

let loads = 0;
async function load() {
  loads += 1;
  const mod = await import(`${WORKER.href}?case=${loads}`);
  return mod.default;
}

function fetching(handler) {
  globalThis.fetch = handler;
  return () => { globalThis.fetch = realFetch; };
}

// The worker schedules its D1 mirror through ctx.waitUntil. The test holds those
// promises instead of settling them inside call(), because whether the answer
// arrived before the mirror finished is exactly what the latency checks measure.
async function call(worker, path, { method = "GET", env = host({}), ctx, body, headers = {} } = {}) {
  const init = { method, headers };
  if (body !== undefined) init.body = typeof body === "string" ? body : JSON.stringify(body);
  const response = await worker.fetch(
    new Request(`https://fiatlord.example${path}`, init),
    env,
    ctx,
  );
  return { response, body: await response.text() };
}

function execution() {
  const pending = [];
  return {
    ctx: {
      waitUntil(promise) {
        pending.push(Promise.resolve(promise));
      },
    },
    pending,
    async settle() {
      while (pending.length > 0) await pending.shift();
    },
  };
}

// Parsing is the assertion here: the whole point of the 501 and 502 branches is
// that the dashboard never gets HTML where it expects JSON, so a body that will
// not parse fails a check instead of aborting the run with a stack trace.
function jsonBody(name, response, text) {
  try {
    return JSON.parse(text);
  } catch {
    check(`${name}: answer is JSON`, false, `${response.status} ` +
      `${response.headers.get("content-type")} ${JSON.stringify(text.slice(0, 40))}`);
    return {};
  }
}

const CHECKED_TICKER = {
  status: "ok",
  prices: {
    btc: { bid: "93000", ask: "93100", last: "93050" },
    sol: { bid: "100", ask: "102" },
    eth: { last: "0" },                       // no usable number, must be skipped
    xrp: { bid: "1.40", ask: "1.42", last: "1.41" },
  },
};

// --- prices -----------------------------------------------------------------

{
  const worker = await load();
  const seen = [];
  const restore = fetching(async (url, init) => {
    seen.push({ url: String(url), accept: init?.headers?.accept });
    return ticker(CHECKED_TICKER);
  });
  const { response, body: text } = await call(worker, "/api/coinspot/prices");
  restore();

  const body = jsonBody("prices", response, text);
  eq("prices status", response.status, 200);
  check("prices content type", isJson(response), response.headers.get("content-type"));
  eq("prices cache", response.headers.get("cache-control"), "no-store");
  eq("prices ok", body.ok, true);
  check("prices missing is empty", Array.isArray(body.missing) && body.missing.length === 0,
    JSON.stringify(body.missing));
  check("prices fetchedAt is a number", typeof body.fetchedAt === "number" && body.fetchedAt > 0,
    String(body.fetchedAt));

  num("prices btc last", body.prices?.btc?.last, 93050);
  num("prices btc bid", body.prices?.btc?.bid, 93000);
  num("prices btc ask", body.prices?.btc?.ask, 93100);
  num("prices sol last is the midpoint", body.prices?.sol?.last, 101);
  num("prices sol bid", body.prices?.sol?.bid, 100);
  num("prices sol ask", body.prices?.sol?.ask, 102);
  check("prices drop a quote with no usable number", body.prices?.eth === undefined,
    JSON.stringify(body.prices?.eth));
  check("prices are keyed by lower-case code", body.prices?.BTC === undefined &&
    body.prices?.btc !== undefined);
  eq("an ordinary answer carries no diagnostic", body.diag, undefined);

  eq("prices ask the v2 ticker", seen[0]?.url, TICKER_V2);
  eq("prices ask for JSON", seen[0]?.accept, "application/json");
  eq("prices call the ticker once", seen.length, 1);
}

{
  // The price route must be answered here and never handed to the assets
  // binding. If it were, the host would answer with the shell and a 200, the
  // page would fail to parse prices, and the live dashboard would quietly fall
  // back to its simulated feed. The stub counts the fallback rather than just
  // returning the shell, so a regression is named instead of inferred.
  const worker = await load();
  let fallbacks = 0;
  const env = {
    ASSETS: {
      async fetch() {
        fallbacks += 1;
        return new Response(SHELL, {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      },
    },
  };
  const restore = fetching(async () => ticker(CHECKED_TICKER));
  const { response, body: text } = await call(worker, "/api/coinspot/prices", { env });
  restore();

  eq("prices are served by the worker, not the fallback", fallbacks, 0);
  eq("prices never fall through status", response.status, 200);
  check("prices never fall through is JSON", isJson(response),
    response.headers.get("content-type"));
  const body = jsonBody("prices never fall through", response, text);
  eq("prices never fall through ok", body.ok, true);
  num("prices never fall through btc", body.prices?.btc?.last, 93050);
}

{
  // A ticker that answers 5xx falls through to the next one rather than failing.
  const worker = await load();
  const seen = [];
  const restore = fetching(async (url) => {
    seen.push(String(url));
    if (String(url) === TICKER_V2) return new Response("down", { status: 503 });
    return ticker(CHECKED_TICKER);
  });
  const { response, body: text } = await call(worker, "/api/coinspot/prices");
  restore();

  eq("prices fall back to the v1 ticker", seen[1], TICKER_V1);
  eq("prices survive one dead ticker", response.status, 200);
  eq("prices survive with a body", jsonBody("prices fallback", response, text).ok, true);
}

{
  // Within FRESH_MS the previous answer is reused: this is what keeps a 15 s
  // poll from spending a request upstream every tick.
  const worker = await load();
  let upstream = 0;
  const restore = fetching(async () => {
    upstream += 1;
    return ticker(CHECKED_TICKER);
  });
  const a = await call(worker, "/api/coinspot/prices");
  const first = jsonBody("prices first", a.response, a.body);
  fakeNow = first.fetchedAt + 5_000;
  const b = await call(worker, "/api/coinspot/prices");
  const second = jsonBody("prices reused", b.response, b.body);
  eq("prices reuse a fresh snapshot", upstream, 1);
  eq("prices reuse keeps fetchedAt", second.fetchedAt, first.fetchedAt);

  fakeNow = first.fetchedAt + 11_000;
  const c = await call(worker, "/api/coinspot/prices");
  const third = jsonBody("prices refreshed", c.response, c.body);
  eq("prices refresh a stale snapshot", upstream, 2);
  check("prices refresh moves fetchedAt", third.fetchedAt > first.fetchedAt);
  restore();
}

{
  // Upstream gone, snapshot still held: the route replays it and says so, which
  // is how the page tells stale-but-real prices from nothing at all.
  const worker = await load();
  let restore = fetching(async () => ticker(CHECKED_TICKER));
  const firstCall = await call(worker, "/api/coinspot/prices");
  const first = jsonBody("carried first", firstCall.response, firstCall.body);
  restore();

  restore = fetching(async () => { throw new Error("offline"); });
  fakeNow = first.fetchedAt + 60_000;
  const { response, body: text } = await call(worker, "/api/coinspot/prices");
  restore();

  const body = jsonBody("carried", response, text);
  eq("carried status", response.status, 200);
  eq("carried ok", body.ok, true);
  eq("carried marked as carried", body.prices?.btc?.source, "carried");
  eq("carried at the snapshot time", body.prices?.btc?.carriedAt, first.fetchedAt);
  num("carried keeps the last price", body.prices?.btc?.last, 93050);
}

{
  // A cold start is a fresh module scope: nothing carried in memory and the
  // upstream gone. What an earlier isolate wrote to the site's database is then
  // the only thing that can keep real prices on a just-booted page.
  const stored = {
    fetched_at: Date.now() - 30_000,
    prices: JSON.stringify({ btc: { last: 90000, bid: 89900, ask: 90100 } }),
  };
  const store = storage(stored);
  const worker = await load();
  const restore = fetching(async () => { throw new Error("offline"); });
  const { response, body: text } = await call(worker, "/api/coinspot/prices",
    { env: { ...host({}), DB: store.db } });
  restore();

  const body = jsonBody("cold carried", response, text);
  eq("cold start answers from storage", response.status, 200);
  eq("cold start marks the price carried", body.prices?.btc?.source, "carried");
  eq("cold start keeps the stored time", body.prices?.btc?.carriedAt, stored.fetched_at);
  num("cold start keeps the stored price", body.prices?.btc?.last, 90000);
  check("cold start reads the snapshot table",
    store.calls.some((c) => /SELECT fetched_at, prices FROM price_snapshot/.test(c.sql)),
    JSON.stringify(store.calls.map((c) => c.sql)));
  // Table creation is part of the background mirror, not the read: a cold start
  // must not spend a schema round trip only to find the table empty.
  check("cold start does not create the snapshot table",
    !store.calls.some((c) => /CREATE TABLE/.test(c.sql)),
    JSON.stringify(store.calls.map((c) => c.sql)));
  eq("cold start reads before anything else", /^SELECT/.test(store.calls[0]?.sql ?? ""), true);
}

{
  // What a curl cannot otherwise see: a host that already holds a price never
  // reads the stored row, so its 200 proves nothing about storage. The probe
  // forces exactly the cold-start steps and answers what a just-booted host
  // would serve, with the age it would have carried.
  // Pinned, so the reported age is the arithmetic and not however many
  // milliseconds the test itself took.
  fakeNow = realNow();
  const stored = {
    fetched_at: fakeNow - 45_000,
    prices: JSON.stringify({ btc: { last: 90000, bid: 89900, ask: 90100 } }),
  };
  const store = storage(stored);
  const worker = await load();
  let upstream = 0;
  const restore = fetching(async () => {
    upstream += 1;
    return ticker(CHECKED_TICKER);
  });
  const { response, body: text } = await call(worker, "/api/coinspot/prices?diag=stored",
    { env: { ...host({}), DB: store.db } });
  restore();

  const body = jsonBody("stored probe", response, text);
  eq("stored probe status", response.status, 200);
  eq("stored probe is the diagnostic", body.diag, "stored");
  eq("stored probe names its source", body.source, "stored");
  eq("stored probe reports an empty host", body.isolate, "cold");
  eq("stored probe does not poll the ticker", upstream, 0);
  num("stored probe keeps the stored price", body.prices?.btc?.last, 90000);
  eq("stored probe marks the price carried", body.prices?.btc?.source, "carried");
  eq("stored probe keeps the stored time", body.carriedAt, stored.fetched_at);
  eq("stored probe keeps the stored age", body.ageMs, 45_000);
  eq("stored probe reports the row it read", body.stored?.present, true);
  eq("stored probe reports the row's age", body.stored?.ageMs, 45_000);
  check("stored probe reads the snapshot table",
    store.calls.some((c) => /SELECT fetched_at, prices FROM price_snapshot/.test(c.sql)),
    JSON.stringify(store.calls.map((c) => c.sql)));
  check("stored probe writes nothing",
    !store.calls.some((c) => /^\s*(INSERT|CREATE|DELETE|UPDATE)/i.test(c.sql)),
    JSON.stringify(store.calls.map((c) => c.sql)));
}

{
  // The probe reads storage even when the host already holds a price, which is
  // what makes it a storage check rather than a replay of memory: the row's
  // 90000 differs from the ticker's 93050, and the host reports itself warm.
  fakeNow = null;
  const stored = {
    fetched_at: Date.now() - 20_000,
    prices: JSON.stringify({ btc: { last: 90000, bid: 89900, ask: 90100 } }),
  };
  const store = storage(stored);
  const worker = await load();
  let restore = fetching(async () => ticker(CHECKED_TICKER));
  await call(worker, "/api/coinspot/prices", { env: host({}) });
  restore();

  const { response, body: text } = await call(worker, "/api/coinspot/prices?diag=stored",
    { env: { ...host({}), DB: store.db } });
  const body = jsonBody("warm stored probe", response, text);
  eq("a warm host still answers the probe", response.status, 200);
  eq("a warm host is reported as such", body.isolate, "warm");
  num("a warm host's probe reads the row, not memory", body.prices?.btc?.last, 90000);
  eq("a warm host's probe says stored", body.source, "stored");
}

{
  // The reproducible half of the same question. Which host answers is routing's
  // business, so `?diag=cold` drops the module snapshot first and then takes the
  // cold-start branch: one request always exercises the path a newly booted
  // isolate takes. The row says 90000 where the ticker said 93050, so memory
  // cannot be what answers, and no write may happen.
  fakeNow = realNow();
  const stored = {
    fetched_at: fakeNow - 20_000,
    prices: JSON.stringify({ btc: { last: 90000, bid: 89900, ask: 90100 } }),
  };
  const store = storage(stored);
  const worker = await load();
  const restore = fetching(async () => ticker(CHECKED_TICKER));
  await call(worker, "/api/coinspot/prices", { env: host({}) });
  restore();

  const { response, body: text } = await call(worker, "/api/coinspot/prices?diag=cold",
    { env: { ...host({}), DB: store.db } });
  const body = jsonBody("cold diag", response, text);
  eq("a cold diag answers", response.status, 200);
  eq("a cold diag names itself", body.diag, "cold");
  eq("a cold diag reports a cold host", body.isolate, "cold");
  eq("a cold diag says it dropped memory", body.cleared, true);
  eq("a cold diag reads the row", body.source, "stored");
  num("a cold diag carries the stored price", body.prices?.btc?.last, 90000);
  eq("a cold diag keeps the stored time", body.carriedAt, stored.fetched_at);
  num("a cold diag keeps the stored age", body.ageMs, 20_000);
  check("a cold diag reads the snapshot table",
    store.calls.some((c) => /SELECT fetched_at, prices FROM price_snapshot/.test(c.sql)),
    JSON.stringify(store.calls.map((c) => c.sql)));
  check("a cold diag writes nothing",
    !store.calls.some((c) => /^\s*(INSERT|CREATE|DELETE|UPDATE)/i.test(c.sql)),
    JSON.stringify(store.calls.map((c) => c.sql)));

  const after = await call(worker, "/api/coinspot/prices?diag=stored",
    { env: { ...host({}), DB: store.db } });
  const afterBody = jsonBody("stored probe after a cold diag", after.response, after.body);
  eq("a dropped snapshot leaves the host cold", afterBody.isolate, "cold");
  eq("an ordinary probe reports no clearing", afterBody.cleared, false);
}

{
  // The same branch the live host answered once the row had aged out, pinned
  // byte for byte: the cold read found the row, refused it on age, and said so
  // with its presence and age. The age is just past the window, so the boundary
  // itself is tested rather than a row that merely looks old.
  fakeNow = realNow();
  const staleRow = {
    fetched_at: fakeNow - 300_325,
    prices: JSON.stringify({ btc: { last: 90000, bid: 89900, ask: 90100 } }),
  };
  const store = storage(staleRow);
  const worker = await load();
  const restore = fetching(async () => ticker(CHECKED_TICKER));
  const { response, body: text } = await call(worker, "/api/coinspot/prices?diag=cold",
    { env: { ...host({}), DB: store.db } });
  restore();

  const PINNED = '{"ok":false,"diag":"cold","source":"none","isolate":"cold",'
    + '"cleared":true,"error":"stored row is older than 5 minutes",'
    + '"stored":{"present":true,"ageMs":300325},"snapshot":{"state":"idle"}}';
  eq("an expired cold diag answers 502", response.status, 502);
  eq("an expired cold diag is the body the live host served", text, PINNED);
  check("an expired cold diag is JSON", isJson(response),
    response.headers.get("content-type"));
  eq("an expired cold diag keeps no-store", response.headers.get("cache-control"), "no-store");
  check("an expired cold diag reads only",
    store.calls.every((c) => /^\s*SELECT/i.test(c.sql)),
    JSON.stringify(store.calls.map((c) => c.sql)));
  eq("an expired cold diag leaves the row untouched", store.state.row?.fetched_at,
    staleRow.fetched_at);
  fakeNow = null;
}

{
  // Nothing to probe with: the probe has to say which of the two reasons it is,
  // since "no row" and "no database" are different things to fix.
  fakeNow = null;
  const worker = await load();
  const restore = fetching(async () => ticker(CHECKED_TICKER));

  const empty = storage(null);
  const none = await call(worker, "/api/coinspot/prices?diag=stored",
    { env: { ...host({}), DB: empty.db } });
  const noneBody = jsonBody("empty stored probe", none.response, none.body);
  eq("a probe with no row answers 502", none.response.status, 502);
  eq("a probe with no row names its source", noneBody.source, "none");
  eq("a probe with no row says there is no row", noneBody.error, "no stored row");
  eq("a probe with no row reports no row", noneBody.stored?.present, false);
  eq("a probe with no row reports no age", noneBody.stored?.ageMs, null);
  eq("a probe with no row carries no prices", noneBody.prices, undefined);
  check("an empty probe reads only",
    empty.calls.every((c) => /^\s*SELECT/i.test(c.sql)),
    JSON.stringify(empty.calls.map((c) => c.sql)));

  const unbound = await call(worker, "/api/coinspot/prices?diag=stored", { env: host({}) });
  const unboundBody = jsonBody("unbound stored probe", unbound.response, unbound.body);
  eq("a probe without a database answers 502", unbound.response.status, 502);
  eq("a probe without a database says so", unboundBody.error, "no DB binding");

  restore();
}

{
  // An expired row and an empty table both answer 502, but they are different
  // states: the row is still there, only ignored. The probe has to say which one
  // it found, because "the window is doing its job" and "nothing was ever
  // stored" cannot be told apart from the outside otherwise.
  fakeNow = realNow();
  const staleRow = {
    fetched_at: fakeNow - 10 * 60_000,
    prices: JSON.stringify({ btc: { last: 90000 } }),
  };
  const stale = storage(staleRow);
  const worker = await load();
  const restore = fetching(async () => ticker(CHECKED_TICKER));
  const old = await call(worker, "/api/coinspot/prices?diag=stored",
    { env: { ...host({}), DB: stale.db } });
  restore();

  const oldBody = jsonBody("stale stored probe", old.response, old.body);
  eq("a probe ignores a row outside the window", old.response.status, 502);
  eq("an expired probe names its source", oldBody.source, "none");
  eq("an expired probe still sees the row", oldBody.stored?.present, true);
  eq("an expired probe reports the row's age", oldBody.stored?.ageMs, 10 * 60_000);
  eq("an expired probe says the age is the reason", oldBody.error,
    "stored row is older than 5 minutes");
  eq("an expired probe carries no prices", oldBody.prices, undefined);
  eq("an expired probe carries no stored time", oldBody.carriedAt, undefined);
  check("an expired probe reads only",
    stale.calls.every((c) => /^\s*SELECT/i.test(c.sql)),
    JSON.stringify(stale.calls.map((c) => c.sql)));
  eq("an expired probe leaves the row untouched", stale.state.row?.fetched_at,
    staleRow.fetched_at);
  eq("an expired probe writes no snapshot", oldBody.snapshot?.state, "idle");
  check("an expired probe does not create the table",
    !stale.calls.some((c) => /CREATE TABLE/.test(c.sql)),
    JSON.stringify(stale.calls.map((c) => c.sql)));
  fakeNow = null;
}

{
  // A mistyped flag must not look like a working probe: the answer names the one
  // value it knows instead of falling through to a live 200.
  const worker = await load();
  let upstream = 0;
  const restore = fetching(async () => {
    upstream += 1;
    return ticker(CHECKED_TICKER);
  });
  const { response, body: text } = await call(worker, "/api/coinspot/prices?diag=store",
    { env: host({}) });
  restore();

  const body = jsonBody("unknown diag", response, text);
  eq("an unknown diag is refused", response.status, 400);
  eq("an unknown diag names the accepted values", JSON.stringify(body.accepted),
    JSON.stringify(["stored", "cold"]));
  eq("an unknown diag does not poll", upstream, 0);
}

{
  // A stored row can be any age, and a revived isolate has no way to tell a row
  // written seconds ago from one written before a long outage. Old prices shown
  // as real are worse than no prices, so the window is checked at both ends; the
  // exact limit belongs to the worker, so this pins "a few minutes" loosely.
  const prices = JSON.stringify({ btc: { last: 90000, bid: 89900, ask: 90100 } });
  for (const { label, age, carried } of [
    { label: "two-minute", age: 2 * 60_000, carried: true },
    { label: "ten-minute", age: 10 * 60_000, carried: false },
    { label: "week", age: 7 * 24 * 60 * 60_000, carried: false },
  ]) {
    const store = storage({ fetched_at: Date.now() - age, prices });
    const worker = await load();
    const restore = fetching(async () => { throw new Error("offline"); });
    const { response, body: text } = await call(worker, "/api/coinspot/prices",
      { env: { ...host({}), DB: store.db } });
    restore();
    const body = jsonBody(`row aged ${label}`, response, text);

    if (carried) {
      eq(`a ${label}-old row is carried`, response.status, 200);
      eq(`a ${label}-old row is marked carried`, body.prices?.btc?.source, "carried");
      num(`a ${label}-old row keeps its price`, body.prices?.btc?.last, 90000);
    } else {
      eq(`a ${label}-old row is ignored`, response.status, 502);
      eq(`a ${label}-old row states why`, body.error, "price feed unavailable");
      eq(`a ${label}-old row carries no prices`, body.prices, undefined);
    }
    // Ignored means ignored, not cleaned up: the row belongs to the mirror, and
    // deleting it would mean a second write behind a request that failed.
    check(`a ${label}-old row is left in storage`,
      !store.calls.some((c) => /^\s*(DELETE|UPDATE)/i.test(c.sql)),
      JSON.stringify(store.calls.map((c) => c.sql)));
  }
}

{
  // Nothing stored and nothing to ask: still the JSON 502 the page expects.
  const store = storage(null);
  const worker = await load();
  const restore = fetching(async () => { throw new Error("offline"); });
  const { response, body: text } = await call(worker, "/api/coinspot/prices",
    { env: { ...host({}), DB: store.db } });
  restore();

  eq("cold start without storage answers 502", response.status, 502);
  eq("cold start without storage says why",
    jsonBody("cold unpriced", response, text).error, "price feed unavailable");
}

{
  // Storage that fails is a lost fallback, not a broken feed: the route still
  // has to answer JSON rather than throwing.
  const worker = await load();
  const restore = fetching(async () => { throw new Error("offline"); });
  const { response, body: text } = await call(worker, "/api/coinspot/prices",
    { env: { ...host({}), DB: { prepare() { throw new Error("no such binding"); } } } });
  restore();

  eq("a failing snapshot store still answers 502", response.status, 502);
  eq("a failing snapshot store answers JSON",
    jsonBody("broken store", response, text).ok, false);
}

{
  // A good fetch is written through, which is what gives the next cold isolate
  // something to carry. The write is scheduled after the answer, so the test
  // settles the context before looking for it, then asks again to read what the
  // answer can report: the mirror's outcome lives in the `snapshot` field.
  fakeNow = null;
  const store = storage(null);
  const exec = execution();
  const worker = await load();
  const env = { ...host({}), DB: store.db };
  const restore = fetching(async () => ticker(CHECKED_TICKER));
  const { response, body: text } = await call(worker, "/api/coinspot/prices",
    { env, ctx: exec.ctx });

  const first = jsonBody("write-through", response, text);
  eq("a good fetch schedules one mirror", exec.pending.length, 1);
  eq("the answer admits the mirror is still running", first.snapshot?.state, "pending");
  await exec.settle();

  const write = store.calls.find((c) => /INSERT (OR REPLACE )?INTO price_snapshot/.test(c.sql));
  check("a good fetch is written to storage", Boolean(write),
    JSON.stringify(store.calls.map((c) => c.sql)));
  check("the mirror creates the table it writes",
    store.calls.some((c) => /CREATE TABLE IF NOT EXISTS price_snapshot/.test(c.sql)),
    JSON.stringify(store.calls.map((c) => c.sql)));
  eq("the write carries the fetch time", write?.args?.[0], first.fetchedAt);
  check("the write carries the prices", String(write?.args?.[1] ?? "").includes('"btc"'),
    String(write?.args?.[1] ?? "").slice(0, 60));
  eq("the stored row holds the fetch time", store.state.row?.fetched_at, first.fetchedAt);
  check("the mirror reads the row back",
    store.calls.some((c) => /SELECT fetched_at, prices FROM price_snapshot/.test(c.sql)),
    JSON.stringify(store.calls.map((c) => c.sql)));

  const again = await call(worker, "/api/coinspot/prices", { env, ctx: exec.ctx });
  const reported = jsonBody("write-through reported", again.response, again.body);
  restore();
  eq("the next answer reports the write", reported.snapshot?.state, "written");
  eq("the report names the stored time", reported.snapshot?.fetchedAt, first.fetchedAt);
  eq("the report counts the row", reported.snapshot?.changes, 1);
  eq("the report does not invent an error", reported.snapshot?.error, undefined);
}

{
  // Polling must not spend the write allowance: a row younger than a minute is
  // left alone, and the answer says so rather than claiming a write. Storage is
  // read to decide, so the skip is judged on the row's age, not this host's.
  fakeNow = realNow();
  const fresh = {
    fetched_at: fakeNow - 30_000,
    prices: JSON.stringify({ btc: { last: 90000, bid: 89900, ask: 90100 } }),
  };
  const store = storage(fresh);
  const exec = execution();
  const worker = await load();
  const env = { ...host({}), DB: store.db };
  const restore = fetching(async () => ticker(CHECKED_TICKER));
  await call(worker, "/api/coinspot/prices", { env, ctx: exec.ctx });
  await exec.settle();
  const again = await call(worker, "/api/coinspot/prices", { env, ctx: exec.ctx });
  restore();

  const body = jsonBody("fresh row skip", again.response, again.body);
  eq("a fresh row is not rewritten", body.snapshot?.state, "fresh");
  eq("the skip names the stored time", body.snapshot?.storedAt, fresh.fetched_at);
  eq("the skip names the stored age", body.snapshot?.ageMs, 30_000);
  eq("the skip carries no error", body.snapshot?.error, undefined);
  check("a fresh row costs no write",
    !store.calls.some((c) => /INSERT/i.test(c.sql)),
    JSON.stringify(store.calls.map((c) => c.sql)));
  check("a fresh row is not rewritten by hand either",
    store.state.row?.fetched_at === fresh.fetched_at,
    JSON.stringify(store.state.row));
}

{
  // Past the threshold the row is replaced, so a page left open for hours still
  // keeps the carry current and the window never expires while the feed is up.
  fakeNow = realNow();
  const old = {
    fetched_at: fakeNow - 90_000,
    prices: JSON.stringify({ btc: { last: 90000, bid: 89900, ask: 90100 } }),
  };
  const store = storage(old);
  const exec = execution();
  const worker = await load();
  const env = { ...host({}), DB: store.db };
  const restore = fetching(async () => ticker(CHECKED_TICKER));
  const { response, body: text } = await call(worker, "/api/coinspot/prices",
    { env, ctx: exec.ctx });
  await exec.settle();
  const again = await call(worker, "/api/coinspot/prices", { env, ctx: exec.ctx });
  restore();

  const first = jsonBody("stale row write", response, text);
  const body = jsonBody("stale row written", again.response, again.body);
  check("a row past a minute is rewritten",
    store.calls.some((c) => /INSERT/i.test(c.sql)),
    JSON.stringify(store.calls.map((c) => c.sql)));
  eq("the rewrite is reported as written", body.snapshot?.state, "written");
  eq("the rewrite stores the new fetch time", store.state.row?.fetched_at, first.fetchedAt);
}

{
  // Without a binding there is nothing to mirror into, and the answer has to say
  // so rather than looking exactly like a successful write.
  fakeNow = null;
  const worker = await load();
  const restore = fetching(async () => ticker(CHECKED_TICKER));
  const { response, body: text } = await call(worker, "/api/coinspot/prices");
  restore();

  const body = jsonBody("unbound", response, text);
  eq("no binding still answers prices", response.status, 200);
  eq("no binding is reported", body.snapshot?.state, "unbound");
}

{
  // The swallowed failure, now reported: a database that throws leaves the feed
  // untouched but the answer says the row was not written, and why.
  fakeNow = null;
  const exec = execution();
  const worker = await load();
  const env = { ...host({}), DB: { prepare() { throw new Error("no such binding"); } } };
  const restore = fetching(async () => ticker(CHECKED_TICKER));
  const { response, body: text } = await call(worker, "/api/coinspot/prices",
    { env, ctx: exec.ctx });
  const first = jsonBody("failing write", response, text);
  await exec.settle();
  const again = await call(worker, "/api/coinspot/prices", { env, ctx: exec.ctx });
  restore();

  const body = jsonBody("failing write reported", again.response, again.body);
  eq("a failing write still serves prices", response.status, 200);
  eq("a failing write starts as pending", first.snapshot?.state, "pending");
  eq("a failing write is reported", body.snapshot?.state, "failed");
  check("the failure keeps its reason",
    String(body.snapshot?.error ?? "").includes("no such binding"),
    JSON.stringify(body.snapshot?.error));
}

{
  // A run() that resolves is not a row. The mirror reads the row back, so a
  // statement the engine accepted but did not store is reported as a failure.
  fakeNow = null;
  const exec = execution();
  const worker = await load();
  const db = {
    prepare() {
      const statement = {
        bind() { return statement; },
        async run() { return { success: true, meta: { changes: 1 } }; },
        async first() { return null; },
      };
      return statement;
    },
  };
  const env = { ...host({}), DB: db };
  const restore = fetching(async () => ticker(CHECKED_TICKER));
  await call(worker, "/api/coinspot/prices", { env, ctx: exec.ctx });
  await exec.settle();
  const again = await call(worker, "/api/coinspot/prices", { env, ctx: exec.ctx });
  restore();

  const body = jsonBody("unconfirmed write reported", again.response, again.body);
  eq("an unconfirmed write is reported as failed", body.snapshot?.state, "failed");
  check("an unconfirmed write says the row is missing",
    String(body.snapshot?.error ?? "").includes("no row"),
    JSON.stringify(body.snapshot?.error));
}

{
  // A cold 502 has nothing to report yet, and has to say that rather than
  // pretend: the field is always present, so a reader can tell "no attempt"
  // apart from "wrote" without the key vanishing on one branch.
  fakeNow = null;
  const worker = await load();
  const restore = fetching(async () => { throw new Error("offline"); });
  const { response, body: text } = await call(worker, "/api/coinspot/prices",
    { env: { ...host({}), DB: { prepare() { throw new Error("no such binding"); } } } });
  restore();

  const body = jsonBody("cold unpriced report", response, text);
  eq("the 502 is still a 502", response.status, 502);
  eq("the 502 says no write was attempted", body.snapshot?.state, "idle");
  eq("the 502 invents no error", body.snapshot?.error, undefined);
}

{
  // The point of scheduling the mirror: a database that never answers must never
  // hold an answer back. The store blocks until the test opens it, so a worker
  // that awaited the write could not produce a response at all.
  const worker = await load();
  const exec = execution();
  const restore = fetching(async () => ticker(CHECKED_TICKER));
  const seen = [];
  let open;
  const gate = new Promise((resolve) => { open = resolve; });
  const db = {
    prepare(sql) {
      seen.push(sql);
      const statement = {
        bind() { return statement; },
        async run() { await gate; return { success: true }; },
        async first() { await gate; return null; },
      };
      return statement;
    },
  };

  let slow = false;
  const timer = setTimeout(() => { slow = true; open(); }, 1000);
  const { response, body: text } = await call(worker, "/api/coinspot/prices",
    { env: { ...host({}), DB: db }, ctx: exec.ctx });
  clearTimeout(timer);
  const body = jsonBody("blocked store", response, text);

  check("a blocked database does not delay the answer", !slow,
    "the price response waited on the snapshot mirror");
  eq("a blocked database still answers prices", response.status, 200);
  num("a blocked database still returns the quote", body.prices?.btc?.last, 93050);
  eq("the blocked mirror is still held for completion", exec.pending.length, 1);

  open();
  await exec.settle();
  restore();
  check("the mirror writes once the database answers",
    seen.some((sql) => /INSERT (OR REPLACE )?INTO price_snapshot/.test(sql)),
    JSON.stringify(seen));
}

{
  // A database that fails has to cost the carry-over and nothing else: the feed
  // answers first regardless, and the scheduled work must not turn into an
  // unhandled rejection after the response is gone.
  const worker = await load();
  const exec = execution();
  const restore = fetching(async () => ticker(CHECKED_TICKER));
  const { response, body: text } = await call(worker, "/api/coinspot/prices", {
    env: { ...host({}), DB: { prepare() { throw new Error("no such binding"); } } },
    ctx: exec.ctx,
  });
  restore();

  eq("a failing mirror still answers prices", response.status, 200);
  eq("a failing mirror still answers ok", jsonBody("failing mirror", response, text).ok, true);
  let settled = false;
  try {
    await exec.settle();
    settled = true;
  } catch {
    // reported below
  }
  check("a failing mirror does not reject the scheduled work", settled);
}

{
  // Without an execution context (a plain fetch, as some local tooling does) the
  // mirror still runs; only the guarantee of finishing after the response goes.
  const store = storage(null);
  const worker = await load();
  const restore = fetching(async () => ticker(CHECKED_TICKER));
  await call(worker, "/api/coinspot/prices", { env: { ...host({}), DB: store.db } });
  restore();
  await new Promise((resolve) => setTimeout(resolve, 0));

  check("a mirror without an execution context still writes",
    store.calls.some((c) => /INSERT (OR REPLACE )?INTO price_snapshot/.test(c.sql)),
    JSON.stringify(store.calls.map((c) => c.sql)));
}

{
  // No upstream and no snapshot: 502 JSON, so the page falls back to its
  // simulated feed instead of parsing HTML.
  const worker = await load();
  const restore = fetching(async () => { throw new Error("offline"); });
  const { response, body: text } = await call(worker, "/api/coinspot/prices");
  restore();

  const body = jsonBody("unpriced", response, text);
  eq("unpriced status", response.status, 502);
  check("unpriced content type", isJson(response), response.headers.get("content-type"));
  eq("unpriced cache", response.headers.get("cache-control"), "no-store");
  eq("unpriced ok", body.ok, false);
  eq("unpriced error", body.error, "price feed unavailable");
  check("unpriced is not the shell", !text.startsWith("<!doctype"), text.slice(0, 40));
}

{
  const worker = await load();
  let upstream = 0;
  const restore = fetching(async () => {
    upstream += 1;
    return ticker(CHECKED_TICKER);
  });
  const { response, body: text } = await call(worker, "/api/coinspot/prices", { method: "POST" });
  restore();

  const body = jsonBody("prices refusal", response, text);
  eq("prices refuse other methods", response.status, 405);
  eq("prices refusal is JSON", body.error, "method not allowed");
  eq("prices refusal does not poll", upstream, 0);

  const probe = await call(worker, "/api/coinspot/prices?diag=stored", { method: "POST" });
  eq("the probe keeps the method refusal", probe.response.status, 405);
}

// --- build identity ----------------------------------------------------------

{
  // The other half of the diagnostic pair: `?diag=stored` says where the prices
  // came from, this says what is serving them. The worker cannot know its own
  // commit -- a deployment uploads the file verbatim -- so it carries a hash of
  // its own source, and reports the shell's hash for the page it serves. Both
  // are recomputed from the clone, so one call compares deployment with source.
  const source = readFileSync(WORKER, "utf8");
  const expected = computeWorkerId(source);
  const shellHash = createHash("sha256").update(SHELL, "utf8").digest("hex").slice(0, 12);

  // A fresh isolate: pageId caches per module scope, so this would otherwise
  // see the value the next block computes.
  const bare = await call(await load(), "/api/version", { env: {} });
  const bareBody = jsonBody("version without assets", bare.response, bare.body);
  eq("version without an assets binding still answers", bare.response.status, 200);
  eq("version without assets reports no page id", bareBody.assets, null);
  eq("version without assets keeps the worker id", bareBody.worker, expected);
  eq("version without a database says unbound", bareBody.db, "unbound");

  const worker = await load();
  const store = storage(null);
  const env = { ...host({}), DB: store.db };
  let upstream = 0;
  const restore = fetching(async () => {
    upstream += 1;
    return ticker(CHECKED_TICKER);
  });
  const first = await call(worker, "/api/version", { env });
  const second = await call(worker, "/api/version", { env });
  restore();

  const body = jsonBody("version", first.response, first.body);
  eq("version answers 200 rather than the 501", first.response.status, 200);
  eq("version says ok", body.ok, true);
  eq("version reports the worker's content id", body.worker, expected);
  check("the worker id looks like a content id",
    /^[0-9a-f]{12}$/.test(String(body.worker)), JSON.stringify(body.worker));
  eq("version reports the shell's hash", body.assets, shellHash);
  eq("version reports the database binding", body.db, "bound");
  eq("version does not poll the ticker", upstream, 0);
  eq("version does not touch the database", store.calls.length, 0);
  check("version reads the shell once per isolate",
    env.calls.filter((p) => p === "/index.html").length === 1, JSON.stringify(env.calls));
  const again = jsonBody("version repeat", second.response, second.body);
  eq("version repeats the same page id", again.assets, shellHash);

  const post = await call(worker, "/api/version", { method: "POST" });
  eq("version keeps the method refusal", post.response.status, 405);
}

// --- /api/health -------------------------------------------------------------

{
  const now = "2026-12-18T12:00:00.000Z";
  fakeNow = Date.parse(now);
  let upstream = 0;
  const restore = fetching(async () => {
    upstream += 1;
    throw new Error("health must not fetch upstream");
  });
  try {
    const worker = await load();
    const freshHub = { asOf: "2026-12-18T11:55:00.000Z", sources: {} };
    const priceRow = {
      fetched_at: fakeNow - 120_000,
      prices: JSON.stringify({ btc: { last: 90000, bid: 89900, ask: 90100 } }),
    };
    const store = hubStorage({
      id: "snap-health",
      as_of: freshHub.asOf,
      payload_json: JSON.stringify(freshHub),
      created_at: "2026-12-18T11:55:10.000Z",
    }, priceRow);
    const env = {
      ...host({}),
      DB: store.db,
      AI_API_KEY: "test-health-key",
      AI_MODEL: "health-model",
      AI_DAILY_BUDGET: "42",
    };
    const res = await call(worker, "/api/health", { env });
    const body = jsonBody("health", res.response, res.body);
    eq("health status", res.response.status, 200);
    eq("health is JSON", isJson(res.response), true);
    eq("health cache", res.response.headers.get("cache-control"), "no-store");
    eq("health ok", body.ok, true);
    eq("health checkedAt", body.checkedAt, now);
    eq("health price available", body.priceSnapshot?.available, true);
    eq("health price source", body.priceSnapshot?.source, "stored");
    eq("health price age", body.priceSnapshot?.age, 120);
    eq("health price stale", body.priceSnapshot?.stale, false);
    eq("health price fetchedAt", body.priceSnapshot?.fetchedAt, "2026-12-18T11:58:00.000Z");
    eq("health hub available", body.hubSnapshot?.available, true);
    eq("health hub age", body.hubSnapshot?.age, 300);
    eq("health hub stale", body.hubSnapshot?.stale, false);
    eq("health hub asOf", body.hubSnapshot?.asOf, freshHub.asOf);
    eq("health d1 bound", body.d1?.bound, true);
    eq("health d1 ok", body.d1?.ok, true);
    eq("health advisor configured", body.aiAdvisor?.configured, true);
    eq("health advisor model", body.aiAdvisor?.model, "health-model");
    eq("health advisor daily budget", body.aiAdvisor?.dailyBudget, 42);
    eq("health does not call upstream", upstream, 0);
    check("health does not leak the AI key", !res.body.includes("test-health-key"), res.body);

    const post = await call(worker, "/api/health", { method: "POST", env });
    eq("health POST status", post.response.status, 405);
    eq("health POST allow", post.response.headers.get("allow"), "GET, HEAD");
  } finally {
    restore();
    fakeNow = null;
  }
}

{
  const now = "2026-12-18T12:00:00.000Z";
  fakeNow = Date.parse(now);
  try {
    const worker = await load();
    const oldHub = { asOf: "2026-12-18T10:00:00.000Z", sources: {} };
    const oldStore = hubStorage({
      id: "snap-old-health",
      as_of: oldHub.asOf,
      payload_json: JSON.stringify(oldHub),
      created_at: "2026-12-18T10:00:05.000Z",
    }, {
      fetched_at: fakeNow - 600_000,
      prices: JSON.stringify({ btc: { last: 90000, bid: 89900, ask: 90100 } }),
    });
    const oldRes = await call(worker, "/api/health", {
      env: { ...host({}), DB: oldStore.db },
    });
    const oldBody = jsonBody("old health", oldRes.response, oldRes.body);
    eq("old health status", oldRes.response.status, 200);
    eq("old health price age", oldBody.priceSnapshot?.age, 600);
    eq("old health price stale", oldBody.priceSnapshot?.stale, true);
    eq("old health hub age", oldBody.hubSnapshot?.age, 7200);
    eq("old health hub stale", oldBody.hubSnapshot?.stale, true);
    eq("old health d1 bound", oldBody.d1?.bound, true);
    eq("old health d1 ok", oldBody.d1?.ok, true);
    eq("old health advisor configured without a key", oldBody.aiAdvisor?.configured, false);
    eq("old health advisor default model", oldBody.aiAdvisor?.model, "gpt-4o-mini");
    eq("old health advisor default budget", oldBody.aiAdvisor?.dailyBudget, 200);

    const bareWorker = await load();
    const bareRes = await call(bareWorker, "/api/health", { env: host({}) });
    const bareBody = jsonBody("bare health", bareRes.response, bareRes.body);
    eq("bare health status", bareRes.response.status, 200);
    eq("bare health price available", bareBody.priceSnapshot?.available, false);
    eq("bare health price age", bareBody.priceSnapshot?.age, null);
    eq("bare health price stale", bareBody.priceSnapshot?.stale, true);
    eq("bare health hub available", bareBody.hubSnapshot?.available, false);
    eq("bare health hub age", bareBody.hubSnapshot?.age, null);
    eq("bare health hub stale", bareBody.hubSnapshot?.stale, true);
    eq("bare health d1 bound", bareBody.d1?.bound, false);
    eq("bare health d1 ok", bareBody.d1?.ok, false);
    eq("bare health d1 error", bareBody.d1?.error, "no database binding");
    eq("bare health advisor configured", bareBody.aiAdvisor?.configured, false);
  } finally {
    fakeNow = null;
  }
}

{
  // A live price in isolate memory is newer evidence than the stored price row.
  const now = "2026-12-18T12:00:00.000Z";
  fakeNow = Date.parse(now);
  const restore = fetching(async () => ticker(CHECKED_TICKER));
  try {
    const worker = await load();
    await call(worker, "/api/coinspot/prices");
    fakeNow += 5_000;
    const res = await call(worker, "/api/health", {
      env: { ...host({}), DB: hubStorage({
        id: "snap-memory",
        as_of: "2026-12-18T11:58:00.000Z",
        payload_json: JSON.stringify({ asOf: "2026-12-18T11:58:00.000Z", sources: {} }),
        created_at: "2026-12-18T11:58:05.000Z",
      }).db },
    });
    const body = jsonBody("memory health", res.response, res.body);
    eq("memory health price source", body.priceSnapshot?.source, "memory");
    eq("memory health price age", body.priceSnapshot?.age, 5);
    eq("memory health price stale", body.priceSnapshot?.stale, false);
    eq("memory health hub age", body.hubSnapshot?.age, 125);
    eq("memory health hub stale", body.hubSnapshot?.stale, false);
  } finally {
    restore();
    fakeNow = null;
  }
}

// --- /api/networks proxy -----------------------------------------------------

{
  // The shell used to pre-fill a dead endpoint, so these three sentences are the
  // page's whole error surface. They are checked by value, not shape: a changed
  // sentence is a changed product message.
  const worker = await load();
  let upstream = 0;
  const restore = fetching(async () => {
    upstream += 1;
    return ticker({ ok: true });
  });

  for (const [name, path, message] of [
    [
      "no endpoint",
      "/api/networks",
      "Add the fiatgod.x10.mx API endpoint first.",
    ],
    [
      "trailing slash",
      "/api/networks/",
      "Add the fiatgod.x10.mx API endpoint first.",
    ],
    [
      "unrelated query",
      "/api/networks?chain=0x1",
      "Add the fiatgod.x10.mx API endpoint first.",
    ],
    [
      "bad scheme",
      "/api/networks?endpoint=http%3A%2F%2Ffiatgod.x10.mx%2Fapi%2Fnetworks",
      "Only https://fiatgod.x10.mx endpoints can be loaded.",
    ],
    [
      "lookalike host",
      "/api/networks?endpoint=https%3A%2F%2Ffiatgod.x10.mx.evil.example%2Fapi%2Fnetworks",
      "Only https://fiatgod.x10.mx endpoints can be loaded.",
    ],
    [
      "embedded credentials",
      "/api/networks?endpoint=https%3A%2F%2Fuser%3Apass%40fiatgod.x10.mx%2Fapi%2Fnetworks",
      "Only https://fiatgod.x10.mx endpoints can be loaded.",
    ],
    [
      "non-443 port",
      "/api/networks?endpoint=" +
        encodeURIComponent("https://fiatgod.x10.mx:8443/api/networks"),
      "Only the default https port on fiatgod.x10.mx can be loaded.",
    ],
    [
      "encoded traversal",
      "/api/networks?endpoint=" +
        encodeURIComponent("https://fiatgod.x10.mx/api/foo/%2e%2e/admin"),
      "The endpoint path must not contain encoded traversal.",
    ],
    [
      "double-encoded traversal",
      "/api/networks?endpoint=" +
        encodeURIComponent("https://fiatgod.x10.mx/api/foo/%252e%252e/admin"),
      "The endpoint path must not contain encoded traversal.",
    ],
    [
      "encoded slash traversal",
      "/api/networks?endpoint=" +
        encodeURIComponent("https://fiatgod.x10.mx/api/foo%2f..%2fadmin"),
      "The endpoint path must not contain encoded traversal.",
    ],
    [
      "non-api path",
      "/api/networks?endpoint=https%3A%2F%2Ffiatgod.x10.mx%2Fweb9999%2Fnetworks.json",
      "The endpoint must be an /api/ path on fiatgod.x10.mx.",
    ],
  ]) {
    const { response, body: text } = await call(worker, path);
    const body = jsonBody(`networks ${name}`, response, text);
    eq(`networks ${name} status`, response.status, 400);
    eq(`networks ${name} ok`, body.ok, false);
    eq(`networks ${name} message`, body.error, message);
    eq(`networks ${name} cache`, response.headers.get("cache-control"), "no-store");
  }
  eq("networks refusals never call upstream", upstream, 0);
  restore();
}

{
  // A valid endpoint is proxied with only accept and authorization. The upstream
  // 404 is passed through as HTML, which is what the live host answered and what
  // lets the page distinguish a dead API from a wrong route here.
  const worker = await load();
  const seen = [];
  const restore = fetching(async (url, init) => {
    seen.push({
      url: String(url),
      accept: init?.headers?.accept,
      authorization: init?.headers?.authorization,
      cookie: init?.headers?.cookie,
      redirect: init?.redirect,
    });
    return new Response("<html>not found</html>", {
      status: 404,
      headers: { "content-type": "text/html; charset=iso-8859-1" },
    });
  });
  const path = "/api/networks?endpoint=" +
    encodeURIComponent("https://fiatgod.x10.mx:443/api/networks?chain=0x1");
  const { response, body } = await call(worker, path, {
    headers: { authorization: "Bearer test-key", cookie: "session=secret" },
  });
  restore();

  eq("networks proxy status", response.status, 404);
  eq("networks proxy passes the body", body, "<html>not found</html>");
  eq("networks proxy passes content type", response.headers.get("content-type"),
    "text/html; charset=iso-8859-1");
  eq("networks proxy keeps no-store", response.headers.get("cache-control"), "no-store");
  eq("networks proxy calls the endpoint", seen[0]?.url,
    "https://fiatgod.x10.mx/api/networks?chain=0x1");
  eq("networks proxy asks for JSON", seen[0]?.accept, "application/json");
  eq("networks proxy forwards authorization", seen[0]?.authorization, "Bearer test-key");
  eq("networks proxy does not forward cookies", seen[0]?.cookie, undefined);
  eq("networks proxy refuses to follow redirects", seen[0]?.redirect, "manual");
}

{
  // Encoded dots in the query are data, not traversal: the raw-path gate must
  // not turn a legitimate filter value into a refusal.
  const worker = await load();
  const endpoint = "https://fiatgod.x10.mx/api/networks?filter=%2e%2e";
  let seen = null;
  const restore = fetching(async (url) => {
    seen = String(url);
    return new Response("{}", {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  });
  const { response } = await call(worker, "/api/networks?endpoint=" +
    encodeURIComponent(endpoint));
  restore();

  eq("networks allows encoded data in the query", response.status, 200);
  eq("networks keeps the query unchanged", seen, endpoint);
}

{
  const worker = await load();
  const restore = fetching(async () => {
    throw new Error("offline");
  });
  const path = "/api/networks?endpoint=" +
    encodeURIComponent("https://fiatgod.x10.mx/api/networks");
  const { response, body: text } = await call(worker, path);
  restore();

  const body = jsonBody("networks offline", response, text);
  eq("networks transport failure status", response.status, 502);
  eq("networks transport failure ok", body.ok, false);
  check("networks transport failure names the endpoint",
    String(body.error).includes("did not answer"), JSON.stringify(body.error));
  eq("networks transport failure cache", response.headers.get("cache-control"), "no-store");
}

{
  const worker = await load();
  const path = "/api/networks?endpoint=" +
    encodeURIComponent("https://fiatgod.x10.mx/api/networks");

  let restore = fetching(async () => new Response(null, {
    status: 302,
    headers: { location: "https://evil.example/api/networks" },
  }));
  const redirected = await call(worker, path);
  restore();

  eq("networks redirect is refused", redirected.response.status, 502);
  const redirectedBody = jsonBody("networks redirect", redirected.response, redirected.body);
  check("networks redirect says why",
    String(redirectedBody.error).includes("refusing to follow"),
    JSON.stringify(redirectedBody.error));

  const seen = [];
  restore = fetching(async (url, init) => {
    seen.push({ url: String(url), accept: init?.headers?.accept });
    return new Response("<html>not found</html>", {
      status: 404,
      headers: { "content-type": "text/html; charset=iso-8859-1" },
    });
  });
  const head = await call(worker, path, { method: "HEAD" });
  const options = await call(worker, "/api/networks", { method: "OPTIONS" });
  restore();
  eq("networks HEAD keeps the upstream status", head.response.status, 404);
  eq("networks HEAD sends no body", head.body, "");
  eq("networks HEAD keeps no-store", head.response.headers.get("cache-control"), "no-store");
  eq("networks HEAD asks upstream once", seen.length, 1);
  eq("networks OPTIONS without an endpoint status", options.response.status, 400);
  const optionsBody = jsonBody("networks OPTIONS", options.response, options.body);
  eq("networks OPTIONS keeps the message", optionsBody.error,
    "Add the fiatgod.x10.mx API endpoint first.");

  const missing = await call(worker, "/api/networks/foo");
  const post = await call(worker, path, { method: "POST" });
  eq("networks POST status", post.response.status, 405);
  eq("networks POST allow", post.response.headers.get("allow"), "GET, HEAD, OPTIONS");
  eq("networks subpath keeps the generic 501", missing.response.status, 501);
}

// --- unimplemented /api paths -----------------------------------------------

{
  const worker = await load();
  for (const path of [
    "/api",
    "/api/",
    "/api/coinspot/balance",
    "/api/coinspot/sell",
    "/api/coinspot/sell-quote",
    "/api/coinspot/deposit",
    "/api/whatever",
  ]) {
    const { response, body: text } = await call(worker, path);
    const body = jsonBody(path, response, text);
    eq(`${path} status`, response.status, 501);
    check(`${path} content type`, isJson(response), response.headers.get("content-type"));
    eq(`${path} cache`, response.headers.get("cache-control"), "no-store");
    eq(`${path} ok`, body.ok, false);
    eq(`${path} error reads plainly`, body.error, UNIMPLEMENTED);
    check(`${path} keeps its reason`,
      typeof body.reason === "string" && body.reason.length > 0, JSON.stringify(body.reason));
    check(`${path} is not the shell`, !text.startsWith("<!doctype"), text.slice(0, 40));
  }
}

{
  // A path does not stop being an API call because it is spelled with capitals.
  // The dashboard's own requests are lower case, so this is about every other
  // way the URL can arrive: a hand-typed one, a rewritten one, a redirect that
  // normalises case. None of them may be answered with the shell.
  const worker = await load();
  const restore = fetching(async () => ticker(CHECKED_TICKER));
  for (const path of ["/API", "/Api/", "/Api/coinspot/sell", "/Api/Coinspot/Balance"]) {
    const { response, body: text } = await call(worker, path);
    const body = jsonBody(path, response, text);
    eq(`${path} status`, response.status, 501);
    check(`${path} content type`, isJson(response), response.headers.get("content-type"));
    eq(`${path} error reads plainly`, body.error, UNIMPLEMENTED);
    check(`${path} is not the shell`, !text.startsWith("<!doctype"), text.slice(0, 40));
  }
  const upper = await call(worker, "/API/COINSPOT/PRICES");
  restore();
  const body = jsonBody("upper-case prices", upper.response, upper.body);
  eq("upper-case prices status", upper.response.status, 200);
  check("upper-case prices is JSON", isJson(upper.response),
    upper.response.headers.get("content-type"));
  num("upper-case prices btc", body.prices?.btc?.last, 93050);
}

// --- cache headers ----------------------------------------------------------

{
  const bundle = "console.log('bundle');\n";
  const env = host({
    "/assets/index-cb7e60f392d3.js": {
      body: bundle,
      headers: {
        "content-type": "text/javascript; charset=utf-8",
        "cache-control": "max-age=0",
      },
    },
  });
  const worker = await load();
  const { response, body } = await call(worker, "/assets/index-cb7e60f392d3.js", { env });

  eq("asset status", response.status, 200);
  eq("asset cache", response.headers.get("cache-control"), IMMUTABLE);
  eq("asset content type", response.headers.get("content-type"), "text/javascript; charset=utf-8");
  eq("asset bytes are untouched", body, bundle);
}

{
  // The live host answers a missing /assets/ URL with the shell and a 200. The
  // header rewrite has to notice it is HTML before it notices the path, or the
  // shell gets pinned as immutable for a year under an asset URL.
  const worker = await load();
  const { response, body } = await call(worker, "/assets/index-missing.js");

  eq("shell under an asset URL status", response.status, 200);
  eq("shell under an asset URL is not immutable", response.headers.get("cache-control"), SHELL_CACHE);
  eq("shell under an asset URL is the shell", body, SHELL);
}

{
  const env = host({
    "/ads.html": {
      body: "<!doctype html><title>ad</title>",
      headers: { "content-type": "text/html; charset=utf-8", "cache-control": "max-age=600" },
    },
  });
  const worker = await load();
  for (const path of ["/", "/market/btc", "/balance", "/ads.html"]) {
    const { response, body } = await call(worker, path, { env });
    eq(`${path} status`, response.status, 200);
    eq(`${path} is revalidated`, response.headers.get("cache-control"), SHELL_CACHE);
    check(`${path} still carries a body`, body.length > 0, `${body.length} bytes`);
  }
}

{
  // Everything that is neither HTML nor a hashed asset keeps what the host gave
  // it: a redirect must not become a cached document, and a not-modified
  // plain-text file must not be relabelled.
  const env = host({
    "/robots.txt": {
      body: "User-agent: *\n",
      headers: { "content-type": "text/plain", "cache-control": "max-age=300" },
    },
    "/ads.html": {
      status: 307,
      headers: { location: "/ads", "content-type": "text/html" },
    },
    "/assets/old.js": {
      status: 304,
      headers: {
        "content-type": "text/javascript",
        "cache-control": "public, max-age=0, must-revalidate",
        etag: "\"a1b2c3\"",
      },
    },
  });
  const worker = await load();

  const robots = await call(worker, "/robots.txt", { env });
  eq("plain text keeps its status", robots.response.status, 200);
  eq("plain text keeps its cache header", robots.response.headers.get("cache-control"), "max-age=300");
  eq("plain text keeps its body", robots.body, "User-agent: *\n");

  const redirect = await call(worker, "/ads.html", { env });
  eq("redirect keeps its status", redirect.response.status, 307);
  eq("redirect keeps its target", redirect.response.headers.get("location"), "/ads");
  eq("redirect is not cached by us", redirect.response.headers.get("cache-control"), null);

  // A 304 replaces the headers the browser has stored for that URL, so the
  // immutable lifetime has to be restated on it. The host answers a conditional
  // request for an asset with `max-age=0, must-revalidate`; passed through, that
  // downgrade would undo the year the 200 granted and put every later visit back
  // to revalidating the bundle.
  const notModified = await call(worker, "/assets/old.js", { env });
  eq("not-modified keeps its status", notModified.response.status, 304);
  eq("not-modified restates the immutable lifetime",
    notModified.response.headers.get("cache-control"), IMMUTABLE);
  eq("not-modified keeps its etag", notModified.response.headers.get("etag"), "\"a1b2c3\"");

  // A 304 outside /assets/ is left exactly as the host sent it.
  const plainNotModified = await call(worker, "/robots.txt", {
    env: host({
      "/robots.txt": { status: 304, headers: { "cache-control": "max-age=300" } },
    }),
  });
  eq("plain-text not-modified keeps its status", plainNotModified.response.status, 304);
  eq("plain-text not-modified keeps its cache header",
    plainNotModified.response.headers.get("cache-control"), "max-age=300");
}

// --- unified data hub --------------------------------------------------------

const HUB_SNAPSHOT = {
  asOf: "2026-12-02T12:00:00.000Z",
  sources: {
    bitcoin: {
      ok: true,
      data: { tip: { height: 840000, hash: "a".repeat(64) }, fees: { blocks: 2, btcPerKB: 0.0001, satPerVByte: 10 } },
      latencyMs: 12,
    },
    bisq: {
      ok: true,
      data: [
        { market: "BTC/USD", quote: { code: "USD" }, bid: 90000, ask: 90100, spreadBps: 11, quoteVolume: 12.5, twoSided: true },
        { market: "BTC/EUR", quote: { code: "EUR" }, bid: 82000, ask: 82100, spreadBps: 12, quoteVolume: 4.5, twoSided: false },
      ],
      latencyMs: 5,
    },
    p2pool: { ok: false, error: { code: "p2pool_unreachable", message: "p2pool is offline" }, latencyMs: 7 },
    ord: { ok: true, data: { chain: "mainnet" }, latencyMs: 4 },
    monero: { ok: true, data: { height: 3000000 }, latencyMs: 3 },
    blink: { ok: true, data: { price: 1 }, latencyMs: 2 },
  },
};

{
  const worker = await load();
  const env = { ...host({}), DB: hubStorage(null).db };
  const empty = await call(worker, "/api/hub", { env });
  const body = jsonBody("empty hub", empty.response, empty.body);
  eq("empty hub status", empty.response.status, 502);
  eq("empty hub is JSON", isJson(empty.response), true);
  eq("empty hub cache", empty.response.headers.get("cache-control"), "no-store");
  eq("empty hub ok", body.ok, false);
  check("empty hub explains itself", typeof body.error === "string" && body.error.length > 0, empty.body);
}

{
  const worker = await load();
  const env = { ...host({}), DB: hubStorage({ id: "snap-1", as_of: HUB_SNAPSHOT.asOf, payload_json: JSON.stringify(HUB_SNAPSHOT) }).db };

  const hub = await call(worker, "/api/hub", { env });
  const hubBody = jsonBody("hub snapshot", hub.response, hub.body);
  eq("hub status", hub.response.status, 200);
  eq("hub is JSON", isJson(hub.response), true);
  eq("hub cache", hub.response.headers.get("cache-control"), "no-store");
  eq("hub asOf", hubBody.asOf, HUB_SNAPSHOT.asOf);
  eq("hub bitcoin height", hubBody.sources.bitcoin.data.tip.height, 840000);

  const health = await call(worker, "/api/hub/health", { env });
  const healthBody = jsonBody("hub health", health.response, health.body);
  eq("hub health status", health.response.status, 200);
  eq("hub health asOf", healthBody.asOf, HUB_SNAPSHOT.asOf);
  eq("hub health bitcoin", healthBody.sources.bitcoin.ok, true);
  eq("hub health p2pool", healthBody.sources.p2pool.ok, false);
  eq("hub health p2pool code", healthBody.sources.p2pool.error.code, "p2pool_unreachable");
  eq("hub health p2pool message", healthBody.sources.p2pool.error.message, "p2pool is offline");
  eq("hub health hides source data", "data" in healthBody.sources.bitcoin, false);

  const source = await call(worker, "/api/hub/sources/bitcoin", { env });
  const sourceBody = jsonBody("hub source", source.response, source.body);
  eq("hub source status", source.response.status, 200);
  eq("hub source envelope", sourceBody.ok, true);
  eq("hub source data", sourceBody.data.tip.height, 840000);

  const markets = await call(worker, "/api/hub/markets?currency=usd&limit=1", { env });
  const marketsBody = jsonBody("hub markets", markets.response, markets.body);
  eq("hub markets status", markets.response.status, 200);
  eq("hub markets currency", marketsBody.currency, "usd");
  eq("hub markets limit", marketsBody.limit, 1);
  eq("hub markets length", marketsBody.markets.length, 1);
  eq("hub markets quote", marketsBody.markets[0].market, "BTC/USD");

  const other = await call(worker, "/api/hub/markets?currency=eur", { env });
  const otherBody = jsonBody("hub markets eur", other.response, other.body);
  eq("hub markets eur status", other.response.status, 200);
  eq("hub markets eur length", otherBody.markets.length, 1);
  eq("hub markets eur quote", otherBody.markets[0].market, "BTC/EUR");

  const missingSource = await call(worker, "/api/hub/sources/nope", { env });
  eq("hub unknown source status", missingSource.response.status, 404);
  check("hub unknown source is JSON", isJson(missingSource.response), missingSource.response.headers.get("content-type"));

  const missingPath = await call(worker, "/api/hub/nope", { env });
  eq("hub unknown path status", missingPath.response.status, 404);

  const post = await call(worker, "/api/hub", { method: "POST", env });
  eq("hub POST status", post.response.status, 405);
  eq("hub POST allow", post.response.headers.get("allow"), "GET, HEAD");
}

{
  // Fresh and old snapshots: age is whole seconds since the stored snapshot
  // time, and stale turns true after 30 minutes without a new capture.
  const now = "2026-12-18T12:00:00.000Z";
  fakeNow = Date.parse(now);
  try {
    const worker = await load();
    const freshSnapshot = { ...HUB_SNAPSHOT, asOf: "2026-12-18T11:55:00.000Z" };
    const freshStore = hubStorage({
      id: "snap-fresh",
      as_of: freshSnapshot.asOf,
      payload_json: JSON.stringify(freshSnapshot),
      created_at: "2026-12-18T11:55:10.000Z",
    });
    const freshEnv = { ...host({}), DB: freshStore.db };

    const freshHub = await call(worker, "/api/hub", { env: freshEnv });
    const freshHubBody = jsonBody("fresh hub", freshHub.response, freshHub.body);
    eq("fresh hub age", freshHubBody.age, 300);
    eq("fresh hub stale", freshHubBody.stale, false);
    check("hub query reads the stored snapshot time",
      freshStore.calls.some((call) => /SELECT .*as_of.*created_at.* FROM hub_snapshots/.test(call.sql)),
      JSON.stringify(freshStore.calls.map((call) => call.sql)));

    const freshSnapshotRoute = await call(worker, "/api/hub/snapshot", { env: freshEnv });
    const freshSnapshotBody = jsonBody("fresh snapshot route", freshSnapshotRoute.response, freshSnapshotRoute.body);
    eq("fresh snapshot route age", freshSnapshotBody.age, 300);
    eq("fresh snapshot route stale", freshSnapshotBody.stale, false);

    const freshHealth = await call(worker, "/api/hub/health", { env: freshEnv });
    const freshHealthBody = jsonBody("fresh hub health", freshHealth.response, freshHealth.body);
    eq("fresh health age", freshHealthBody.age, 300);
    eq("fresh health stale", freshHealthBody.stale, false);

    const freshSource = await call(worker, "/api/hub/sources/bitcoin", { env: freshEnv });
    const freshSourceBody = jsonBody("fresh hub source", freshSource.response, freshSource.body);
    eq("fresh source age", freshSourceBody.age, 300);
    eq("fresh source stale", freshSourceBody.stale, false);

    const freshMarkets = await call(worker, "/api/hub/markets?currency=usd&limit=1", { env: freshEnv });
    const freshMarketsBody = jsonBody("fresh hub markets", freshMarkets.response, freshMarkets.body);
    eq("fresh markets age", freshMarketsBody.age, 300);
    eq("fresh markets stale", freshMarketsBody.stale, false);

    const oldSnapshot = { ...HUB_SNAPSHOT, asOf: "2026-12-18T10:00:00.000Z" };
    const oldEnv = {
      ...host({}),
      DB: hubStorage({
        id: "snap-old",
        as_of: oldSnapshot.asOf,
        payload_json: JSON.stringify(oldSnapshot),
        created_at: "2026-12-18T10:00:05.000Z",
      }).db,
    };
    const oldHub = await call(worker, "/api/hub", { env: oldEnv });
    const oldHubBody = jsonBody("old hub", oldHub.response, oldHub.body);
    eq("old hub status", oldHub.response.status, 200);
    eq("old hub age", oldHubBody.age, 7200);
    eq("old hub stale", oldHubBody.stale, true);

    const oldSnapshotRoute = await call(worker, "/api/hub/snapshot", { env: oldEnv });
    const oldSnapshotBody = jsonBody("old snapshot route", oldSnapshotRoute.response, oldSnapshotRoute.body);
    eq("old snapshot route age", oldSnapshotBody.age, 7200);
    eq("old snapshot route stale", oldSnapshotBody.stale, true);

    const oldHealth = await call(worker, "/api/hub/health", { env: oldEnv });
    const oldHealthBody = jsonBody("old hub health", oldHealth.response, oldHealth.body);
    eq("old health age", oldHealthBody.age, 7200);
    eq("old health stale", oldHealthBody.stale, true);

    const oldSource = await call(worker, "/api/hub/sources/bitcoin", { env: oldEnv });
    const oldSourceBody = jsonBody("old hub source", oldSource.response, oldSource.body);
    eq("old source age", oldSourceBody.age, 7200);
    eq("old source stale", oldSourceBody.stale, true);

    const oldMarkets = await call(worker, "/api/hub/markets?currency=usd&limit=1", { env: oldEnv });
    const oldMarketsBody = jsonBody("old hub markets", oldMarkets.response, oldMarkets.body);
    eq("old markets age", oldMarketsBody.age, 7200);
    eq("old markets stale", oldMarketsBody.stale, true);

    // A row without a usable as_of falls back to its stored created_at time.
    const fallbackSnapshot = { ...HUB_SNAPSHOT, asOf: "not-a-time" };
    const fallbackEnv = {
      ...host({}),
      DB: hubStorage({
        id: "snap-fallback",
        as_of: "",
        payload_json: JSON.stringify(fallbackSnapshot),
        created_at: "2026-12-18T11:50:00.000Z",
      }).db,
    };
    const fallbackHub = await call(worker, "/api/hub", { env: fallbackEnv });
    const fallbackBody = jsonBody("fallback hub", fallbackHub.response, fallbackHub.body);
    eq("fallback hub age uses created_at", fallbackBody.age, 600);
    eq("fallback hub stale", fallbackBody.stale, false);
  } finally {
    fakeNow = null;
  }
}

const HUB_CAPTURE_TOKEN = "a".repeat(64);

{
  const worker = await load();
  let fetched = 0;
  const restore = fetching(async () => {
    fetched += 1;
    throw new Error("unconfigured capture must not fetch");
  });
  try {
    const unconfigured = await call(worker, "/api/hub/capture", {
      method: "POST",
      env: { ...host({}), DB: hubStorage(null).db },
    });
    eq("hub capture unconfigured status", unconfigured.response.status, 503);
    eq("hub capture unconfigured is JSON", isJson(unconfigured.response), true);
    eq("hub capture unconfigured does not fetch", fetched, 0);

    const shortToken = await call(worker, "/api/hub/capture", {
      method: "POST",
      env: { ...host({}), DB: hubStorage(null).db, HUB_API_URL: "https://hub.example", HUB_CAPTURE_TOKEN: "short" },
      headers: { authorization: "Bearer short" },
    });
    eq("hub capture short token status", shortToken.response.status, 503);
    eq("hub capture short token does not fetch", fetched, 0);
  } finally {
    restore();
  }
}

{
  const worker = await load();
  let fetched = 0;
  const restore = fetching(async () => {
    fetched += 1;
    throw new Error("unauthorized capture must not fetch");
  });
  const env = {
    ...host({}),
    DB: hubStorage(null).db,
    HUB_API_URL: "https://hub.example",
    HUB_CAPTURE_TOKEN,
  };
  try {
    const missing = await call(worker, "/api/hub/capture", { method: "POST", env });
    eq("hub capture missing token status", missing.response.status, 401);

    const wrong = await call(worker, "/api/hub/capture", {
      method: "POST",
      env,
      headers: { authorization: `Bearer ${HUB_CAPTURE_TOKEN}x` },
    });
    eq("hub capture wrong token status", wrong.response.status, 401);
    eq("hub capture unauthorized does not fetch", fetched, 0);

    const get = await call(worker, "/api/hub/capture", { env });
    eq("hub capture GET status", get.response.status, 405);
    eq("hub capture GET allow", get.response.headers.get("allow"), "POST");
    eq("hub capture GET does not fetch", fetched, 0);
  } finally {
    restore();
  }
}

{
  const worker = await load();
  const storage = hubStorage(null);
  const requests = [];
  const restore = fetching(async (url, init) => {
    requests.push({ url: String(url), init });
    return ticker(HUB_SNAPSHOT);
  });
  try {
    const res = await call(worker, "/api/hub/capture", {
      method: "POST",
      env: {
        ...host({}),
        DB: storage.db,
        HUB_API_URL: "https://hub.example/",
        HUB_CAPTURE_TOKEN,
      },
      headers: { authorization: `Bearer ${HUB_CAPTURE_TOKEN}` },
      body: {},
    });
    const body = jsonBody("hub capture", res.response, res.body);
    eq("hub capture status", res.response.status, 200);
    eq("hub capture is JSON", isJson(res.response), true);
    eq("hub capture cache", res.response.headers.get("cache-control"), "no-store");
    eq("hub capture ok", body.ok, true);
    eq("hub capture asOf", body.asOf, HUB_SNAPSHOT.asOf);
    check("hub capture does not echo the token", !res.body.includes(HUB_CAPTURE_TOKEN), res.body);
    eq("hub capture fetches one snapshot", requests.length, 1);
    eq("hub capture strips the base trailing slash",
      requests[0]?.url, "https://hub.example/api/hub");
    eq("hub capture asks for JSON",
      requests[0]?.init?.headers?.accept, "application/json");
    eq("hub capture commits one batch", storage.state.batches, 1);

    const snapshots = storage.calls.filter((call) => /INTO hub_snapshots/.test(call.sql));
    eq("hub capture writes one snapshot", snapshots.length, 1);
    const statuses = storage.calls.filter((call) => /INTO hub_source_status/.test(call.sql));
    eq("hub capture writes every source status", statuses.length, 6);
    const markets = storage.calls.filter((call) => /INTO bisq_markets/.test(call.sql));
    eq("hub capture writes Bisq markets", markets.length, 2);
    check("hub capture also cleans advisor rows",
      storage.calls.some((call) => /DELETE FROM ai_advisor_rate WHERE window_start <= \?/.test(call.sql)) &&
        storage.calls.some((call) => /DELETE FROM ai_advisor_budget WHERE day < \?/.test(call.sql)),
      JSON.stringify(storage.calls.map((call) => call.sql)));
  } finally {
    restore();
  }
}

{
  const worker = await load();
  const storage = hubStorage(null);
  const restore = fetching(async () => new Response("upstream down", { status: 502 }));
  try {
    const res = await call(worker, "/api/hub/capture", {
      method: "POST",
      env: {
        ...host({}),
        DB: storage.db,
        HUB_API_URL: "https://hub.example",
        HUB_CAPTURE_TOKEN,
      },
      headers: { authorization: `Bearer ${HUB_CAPTURE_TOKEN}` },
      body: {},
    });
    const body = jsonBody("failed hub capture", res.response, res.body);
    eq("failed hub capture status", res.response.status, 502);
    eq("failed hub capture ok", body.ok, false);
    check("failed hub capture writes no hub snapshot",
      !storage.calls.some((call) => /INSERT (OR REPLACE )?INTO (hub_snapshots|hub_source_status|bisq_markets)/.test(call.sql)),
      JSON.stringify(storage.calls.map((call) => call.sql)));
  } finally {
    restore();
  }
}

{
  const worker = await load();
  let fetched = 0;
  const restore = fetching(async () => {
    fetched += 1;
    throw new Error("scheduled no-op must not fetch");
  });
  try {
    await worker.scheduled({}, { DB: hubStorage(null).db });
    eq("hub scheduled no-op does not fetch", fetched, 0);
  } finally {
    restore();
  }
}

{
  const worker = await load();
  const storage = hubStorage(null);
  const requests = [];
  const restore = fetching(async (url, init) => {
    requests.push({ url: String(url), init });
    return ticker(HUB_SNAPSHOT);
  });
  try {
    await worker.scheduled({ cron: "*/15 * * * *" }, {
      HUB_API_URL: "https://hub.example/",
      DB: storage.db,
    });

    eq("hub scheduled fetches one snapshot", requests.length, 1);
    eq("hub scheduled strips the base trailing slash",
      requests[0]?.url, "https://hub.example/api/hub");
    eq("hub scheduled asks for JSON",
      requests[0]?.init?.headers?.accept, "application/json");
    eq("hub scheduled commits one batch", storage.state.batches, 1);

    const snapshots = storage.calls.filter((call) => /INTO hub_snapshots/.test(call.sql));
    eq("hub scheduled writes one snapshot", snapshots.length, 1);
    const snapshot = snapshots[0];
    const id = snapshot?.args?.[0];
    check("hub scheduled snapshot id is a UUID",
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(String(id)),
      String(id));
    eq("hub scheduled snapshot as_of", snapshot?.args?.[1], HUB_SNAPSHOT.asOf);
    eq("hub scheduled snapshot payload", snapshot?.args?.[2], JSON.stringify(HUB_SNAPSHOT));
    check("hub scheduled snapshot created_at is ISO",
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(String(snapshot?.args?.[3])),
      String(snapshot?.args?.[3]));

    const statuses = storage.calls.filter((call) => /INTO hub_source_status/.test(call.sql));
    eq("hub scheduled writes every source status", statuses.length, 6);
    check("hub scheduled status rows share the snapshot id",
      statuses.every((call) => call.args?.[0] === id));
    const status = (name) => statuses.find((call) => call.args?.[1] === name);
    eq("hub scheduled bitcoin ok", status("bitcoin")?.args?.[2], 1);
    eq("hub scheduled bitcoin latency", status("bitcoin")?.args?.[3], 12);
    eq("hub scheduled p2pool failure", status("p2pool")?.args?.[2], 0);
    eq("hub scheduled p2pool code", status("p2pool")?.args?.[4], "p2pool_unreachable");
    eq("hub scheduled p2pool message", status("p2pool")?.args?.[5], "p2pool is offline");
    eq("hub scheduled writes only known sources",
      statuses.some((call) => !(call.args?.[1] in HUB_SNAPSHOT.sources)), false);

    const markets = storage.calls.filter((call) => /INTO bisq_markets/.test(call.sql));
    eq("hub scheduled writes Bisq markets", markets.length, 2);
    const usd = markets.find((call) => call.args?.[1] === "BTC/USD");
    eq("hub scheduled market quote", usd?.args?.[2], "usd");
    eq("hub scheduled market bid", usd?.args?.[3], 90000);
    eq("hub scheduled market ask", usd?.args?.[4], 90100);
    eq("hub scheduled market spread", usd?.args?.[5], 11);
    eq("hub scheduled market volume", usd?.args?.[6], 12.5);
    eq("hub scheduled market two-sided", usd?.args?.[7], 1);
  } finally {
    restore();
  }
}

{
  const worker = await load();
  const storage = hubStorage(null);
  const restore = fetching(async () => new Response("upstream down", { status: 502 }));
  try {
    await worker.scheduled({}, { HUB_API_URL: "https://hub.example", DB: storage.db });
    check("failed hub capture writes no hub snapshot",
      !storage.calls.some((call) => /INSERT (OR REPLACE )?INTO (hub_snapshots|hub_source_status|bisq_markets)/.test(call.sql)),
      JSON.stringify(storage.calls.map((call) => call.sql)));
  } finally {
    restore();
  }
}

{
  // The cron trigger and variable live in the Wrangler clone configuration. A
  // Sites deployment gets HUB_API_URL from its site variables instead: the
  // manifest schema is strict, so adding either key there would reject a deploy.
  const wrangler = readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8");
  const cron = /"crons"\s*:\s*\[\s*"([^"]+)"\s*\]/.exec(wrangler);
  check("wrangler config declares a cron trigger", Boolean(cron), "no crons array");
  eq("wrangler cron runs every fifteen minutes", cron?.[1], "*/15 * * * *");
  const hubUrl = /"HUB_API_URL"\s*:\s*"([^"]+)"/.exec(wrangler);
  check("wrangler config binds HUB_API_URL", Boolean(hubUrl), "no HUB_API_URL");
  check("wrangler HUB_API_URL is an http(s) origin",
    /^https?:\/\/[^/]+/.test(hubUrl?.[1] ?? ""), hubUrl?.[1]);

  const manifest = JSON.parse(
    readFileSync(new URL("./site-fiatlord.deploy.json", import.meta.url), "utf8"),
  );
  check("Sites manifest has no Wrangler-only trigger or vars fields",
    !("triggers" in manifest) && !("vars" in manifest),
    "triggers/vars must be configured in Sites, not the manifest");
}

// The hub schema bootstrap. The worker carries build/site-fiatlord.schema.sql
// because it has no filesystem, and Sites has no migration step; this holds the
// copy to the file and exercises the guarded route that applies it.
{
  const normal = (sql) => sql
    .replace(/\s+/g, " ")
    .replace(/\s*([(),])\s*/g, "$1")
    .trim();
  // Comments come out before the split: a semicolon inside one would otherwise
  // leave half a sentence at the head of the next statement.
  const file = readFileSync(new URL("./site-fiatlord.schema.sql", import.meta.url), "utf8");
  const fromFile = file.replace(/--[^\n]*/g, " ").split(";").map(normal).filter(Boolean);
  const { HUB_SCHEMA } = await import(`${WORKER.href}?schema=${loads}`);
  check("hub schema carries the schema file statement for statement",
    JSON.stringify(HUB_SCHEMA.map(normal)) === JSON.stringify(fromFile),
    `worker ${JSON.stringify(HUB_SCHEMA.map(normal))} file ${JSON.stringify(fromFile)}`);

  const worker = await load();
  const bearer = { authorization: `Bearer ${HUB_CAPTURE_TOKEN}` };
  const env = { ...host({}), DB: hubStorage(null).db, HUB_CAPTURE_TOKEN };

  const get = await call(worker, "/api/hub/migrate", { env });
  eq("hub migrate GET status", get.response.status, 405);
  eq("hub migrate GET allow", get.response.headers.get("allow"), "POST");

  const unconfigured = await call(worker, "/api/hub/migrate", {
    method: "POST",
    env: { ...host({}), DB: hubStorage(null).db },
  });
  eq("hub migrate unconfigured status", unconfigured.response.status, 503);
  eq("hub migrate unconfigured is JSON", isJson(unconfigured.response), true);

  const wrong = await call(worker, "/api/hub/migrate", {
    method: "POST",
    env,
    headers: { authorization: `Bearer ${HUB_CAPTURE_TOKEN}x` },
  });
  eq("hub migrate wrong token status", wrong.response.status, 401);

  const storage = hubStorage(null);
  const applied = await call(worker, "/api/hub/migrate", {
    method: "POST",
    env: { ...host({}), DB: storage.db, HUB_CAPTURE_TOKEN },
    headers: bearer,
  });
  const appliedBody = jsonBody("hub migrate", applied.response, applied.body);
  eq("hub migrate status", applied.response.status, 200);
  eq("hub migrate ok", appliedBody.ok, true);
  eq("hub migrate applies every schema statement",
    storage.calls.filter((call) => /^CREATE (TABLE|INDEX) IF NOT EXISTS /.test(call.sql)).length,
    HUB_SCHEMA.length);
  check("hub migrate reports a table list", Array.isArray(appliedBody.tables), applied.body);

  const seeded = hubStorage(null);
  const seedEnv = { ...host({}), DB: seeded.db, HUB_CAPTURE_TOKEN };
  const written = await call(worker, "/api/hub/migrate", {
    method: "POST",
    env: seedEnv,
    headers: bearer,
    body: { snapshot: HUB_SNAPSHOT },
  });
  const writtenBody = jsonBody("hub migrate seed", written.response, written.body);
  eq("hub migrate seed status", written.response.status, 200);
  eq("hub migrate seed asOf", writtenBody.seededAsOf, HUB_SNAPSHOT.asOf);
  eq("hub migrate seed writes one snapshot",
    seeded.calls.filter((call) => /INSERT OR REPLACE INTO hub_snapshots/.test(call.sql)).length, 1);
  eq("hub migrate seed writes every source status",
    seeded.calls.filter((call) => /INSERT OR REPLACE INTO hub_source_status/.test(call.sql)).length,
    Object.keys(HUB_SNAPSHOT.sources).length);
  eq("hub migrate seed writes every bisq market",
    seeded.calls.filter((call) => /INSERT OR REPLACE INTO bisq_markets/.test(call.sql)).length,
    HUB_SNAPSHOT.sources.bisq.data.length);

  // Both snapshot paths answer from the row the seed wrote. The stand-in D1 does
  // not replay inserts, so the row the write produced is handed back here; the
  // deployed check is the same call against the real database.
  seeded.state.row = {
    id: "seed-1",
    as_of: HUB_SNAPSHOT.asOf,
    payload_json: JSON.stringify(HUB_SNAPSHOT),
  };
  const snapshotRoute = await call(worker, "/api/hub/snapshot", { env: seedEnv });
  const snapshotBody = jsonBody("hub snapshot route", snapshotRoute.response, snapshotRoute.body);
  eq("hub snapshot route status", snapshotRoute.response.status, 200);
  eq("hub snapshot route asOf", snapshotBody.asOf, HUB_SNAPSHOT.asOf);

  const hubAgain = await call(worker, "/api/hub", { env: seedEnv });
  const hubAgainBody = jsonBody("hub after seed", hubAgain.response, hubAgain.body);
  eq("hub after seed serves the written snapshot", hubAgainBody.asOf, HUB_SNAPSHOT.asOf);

  const badBody = await call(worker, "/api/hub/migrate", {
    method: "POST",
    env,
    headers: bearer,
    body: { snapshot: { asOf: "2026-12-05T00:00:00.000Z" } },
  });
  eq("hub migrate rejects a snapshot without sources", badBody.response.status, 400);

  const future = { ...HUB_SNAPSHOT, asOf: "2999-01-01T00:00:00.000Z" };
  const futureStorage = hubStorage(null);
  const futureResponse = await call(worker, "/api/hub/migrate", {
    method: "POST",
    env: { ...host({}), DB: futureStorage.db, HUB_CAPTURE_TOKEN },
    headers: bearer,
    body: { snapshot: future },
  });
  eq("hub migrate rejects a far-future asOf", futureResponse.response.status, 400);
  eq("hub migrate far-future writes no snapshot",
    futureStorage.calls.filter((call) => /INSERT OR REPLACE INTO hub_snapshots/.test(call.sql)).length,
    0);
}

// --- AI advisor --------------------------------------------------------------

{
  const hubStore = hubStorage({
    id: "snap-1",
    as_of: HUB_SNAPSHOT.asOf,
    payload_json: JSON.stringify(HUB_SNAPSHOT),
  });
  const worker = await load();
  const env = { ...host({}), DB: hubStore.db, AI_API_KEY: "test-ai-key" };
  const upstream = [];
  const restore = fetching(async (url, init) => {
    upstream.push({ url: String(url), init });
    return ticker({ choices: [{ message: { content: "The hub snapshot is from " + HUB_SNAPSHOT.asOf + "." } }] });
  });
  try {
    const res = await call(worker, "/api/ai/advisor", {
      method: "POST",
      env,
      body: { question: "When is the hub snapshot from?" },
    });
    const body = jsonBody("advisor", res.response, res.body);
    eq("advisor status", res.response.status, 200);
    check("advisor is JSON", isJson(res.response), res.response.headers.get("content-type"));
    eq("advisor cache", res.response.headers.get("cache-control"), "no-store");
    eq("advisor ok", body.ok, true);
    eq("advisor answer", body.answer, "The hub snapshot is from " + HUB_SNAPSHOT.asOf + ".");
    eq("advisor model default", body.model, "gpt-4o-mini");
    eq("advisor returns the hub snapshot time", body.snapshotTimes?.hubAt, HUB_SNAPSHOT.asOf);
    eq("advisor reports no price time without prices", body.snapshotTimes?.pricesAt, null);
    check("advisor does not echo the key", !res.body.includes("test-ai-key"), res.body);
    eq("advisor calls the default endpoint", upstream[0]?.url,
      "https://api.openai.com/v1/chat/completions");
    eq("advisor uses POST", upstream[0]?.init?.method, "POST");
    eq("advisor sends the key", upstream[0]?.init?.headers?.authorization,
      "Bearer test-ai-key");
    eq("advisor sends a user agent", upstream[0]?.init?.headers?.["user-agent"],
      "fiatlord-dashboard/1.0");
    const sent = JSON.parse(upstream[0]?.init?.body ?? "{}");
    eq("advisor model in request", sent.model, "gpt-4o-mini");
    eq("advisor sends two messages", sent.messages?.length, 2);
    check("advisor system prompt is present",
      String(sent.messages?.[0]?.content).includes("FiatLord AI advisor"),
      JSON.stringify(sent.messages?.[0]));
    check("advisor context carries the question",
      String(sent.messages?.[1]?.content).includes("When is the hub snapshot from?"),
      String(sent.messages?.[1]?.content));
    check("advisor context carries the hub time",
      String(sent.messages?.[1]?.content).includes(HUB_SNAPSHOT.asOf),
      String(sent.messages?.[1]?.content));
    check("advisor context hides source data",
      !String(sent.messages?.[1]?.content).includes('"tip"'),
      String(sent.messages?.[1]?.content));
  } finally {
    restore();
  }
}

{
  const worker = await load();
  const env = { ...host({}), AI_API_KEY: "test-ai-key", AI_API_BASE: "https://ai.example/v1/", AI_MODEL: "custom-model" };
  const upstream = [];
  const restore = fetching(async (url, init) => {
    upstream.push({ url: String(url), init });
    return ticker({ choices: [{ message: { content: "Custom answer." } }] });
  });
  try {
    const res = await call(worker, "/api/ai/advisor", {
      method: "POST",
      env,
      body: { question: "Hello" },
    });
    const body = jsonBody("advisor custom", res.response, res.body);
    eq("advisor custom status", res.response.status, 200);
    eq("advisor custom answer", body.answer, "Custom answer.");
    eq("advisor custom model", body.model, "custom-model");
    eq("advisor custom endpoint", upstream[0]?.url, "https://ai.example/v1/chat/completions");
    eq("advisor custom model in request", JSON.parse(upstream[0]?.init?.body ?? "{}").model,
      "custom-model");
  } finally {
    restore();
  }
}

{
  const worker = await load();
  let fetched = 0;
  const restore = fetching(async () => {
    fetched += 1;
    throw new Error("must not fetch");
  });
  try {
    const get = await call(worker, "/api/ai/advisor");
    eq("advisor GET status", get.response.status, 405);
    eq("advisor GET allow", get.response.headers.get("allow"), "POST");

    const noKey = await call(worker, "/api/ai/advisor", {
      method: "POST",
      env: host({}),
      body: { question: "Hello" },
    });
    const noKeyBody = jsonBody("advisor no key", noKey.response, noKey.body);
    eq("advisor without a key status", noKey.response.status, 503);
    eq("advisor without a key error", noKeyBody.error, "AI advisor is not configured");

    const env = { ...host({}), AI_API_KEY: "test-ai-key" };
    const empty = await call(worker, "/api/ai/advisor", { method: "POST", env });
    eq("advisor empty body status", empty.response.status, 400);
    eq("advisor empty body error", jsonBody("advisor empty", empty.response, empty.body).error,
      "question is required");

    const bad = await call(worker, "/api/ai/advisor", { method: "POST", env, body: "{" });
    eq("advisor bad JSON status", bad.response.status, 400);
    eq("advisor bad JSON error", jsonBody("advisor bad", bad.response, bad.body).error,
      "body must be JSON");

    const blank = await call(worker, "/api/ai/advisor", {
      method: "POST",
      env,
      body: { question: "   " },
    });
    eq("advisor blank question status", blank.response.status, 400);

    const longQuestion = "x".repeat(1001);
    const long = await call(worker, "/api/ai/advisor", {
      method: "POST",
      env,
      body: { question: longQuestion },
    });
    eq("advisor long question status", long.response.status, 400);
    eq("advisor long question error", jsonBody("advisor long", long.response, long.body).error,
      "question must be 1000 characters or fewer");

    const huge = await call(worker, "/api/ai/advisor", {
      method: "POST",
      env,
      body: "x".repeat(8 * 1024 + 1),
    });
    eq("advisor oversized body status", huge.response.status, 413);
    eq("advisor oversized body error", jsonBody("advisor huge", huge.response, huge.body).error,
      "request body is too large");

    eq("advisor refusals never call upstream", fetched, 0);
  } finally {
    restore();
  }
}

{
  const worker = await load();
  const env = { ...host({}), AI_API_KEY: "test-ai-key" };
  const restore = fetching(async () => new Response("upstream failed", { status: 500 }));
  try {
    const res = await call(worker, "/api/ai/advisor", {
      method: "POST",
      env,
      body: { question: "Hello" },
    });
    const body = jsonBody("advisor upstream failure", res.response, res.body);
    eq("advisor upstream failure status", res.response.status, 502);
    eq("advisor upstream failure ok", body.ok, false);
    eq("advisor upstream failure keeps its sentence", body.error, "AI advisor could not answer");
  } finally {
    restore();
  }
}

{
  fakeNow = realNow();
  const worker = await load();
  const env = { ...host({}), AI_API_KEY: "test-ai-key" };
  const headers = { "cf-connecting-ip": "203.0.113.5" };
  const upstream = [];
  const restore = fetching(async (url, init) => {
    upstream.push({ url: String(url), init });
    return ticker({ choices: [{ message: { content: "Allowed answer." } }] });
  });
  try {
    for (let index = 0; index < 10; index += 1) {
      const ok = await call(worker, "/api/ai/advisor", {
        method: "POST",
        env,
        headers,
        body: { question: `Question ${index}` },
      });
      eq(`advisor rate limit allows request ${index + 1}`, ok.response.status, 200);
    }
    eq("advisor rate limit spends one upstream call per allowed request", upstream.length, 10);

    const limited = await call(worker, "/api/ai/advisor", {
      method: "POST",
      env,
      headers,
      body: { question: "One more" },
    });
    const limitedBody = jsonBody("advisor rate limited", limited.response, limited.body);
    eq("advisor rate limit answers 429", limited.response.status, 429);
    check("advisor rate limit is JSON", isJson(limited.response),
      limited.response.headers.get("content-type"));
    eq("advisor rate limit cache", limited.response.headers.get("cache-control"), "no-store");
    eq("advisor rate limit ok", limitedBody.ok, false);
    eq("advisor rate limit error reads plainly", limitedBody.error,
      "Too many AI advisor requests. Try again in 60 seconds.");
    eq("advisor rate limit retryAfter", limitedBody.retryAfter, 60);
    eq("advisor rate limit Retry-After header",
      limited.response.headers.get("retry-after"), "60");
    eq("advisor rate limit does not call upstream", upstream.length, 10);

    const other = await call(worker, "/api/ai/advisor", {
      method: "POST",
      env,
      headers: { "cf-connecting-ip": "198.51.100.9" },
      body: { question: "From another visitor" },
    });
    eq("advisor rate limit keeps separate visitor buckets", other.response.status, 200);

    fakeNow += 60_000;
    const after = await call(worker, "/api/ai/advisor", {
      method: "POST",
      env,
      headers,
      body: { question: "After the window" },
    });
    eq("advisor rate limit resets after a minute", after.response.status, 200);
    eq("advisor rate limit allows upstream again after reset", upstream.length, 12);
  } finally {
    restore();
    fakeNow = null;
  }
}

{
  // The schedule cleans both advisory tables. Use a fixed clock so the delete
  // cutoffs are exact.
  fakeNow = Date.UTC(2026, 11, 18, 12, 0, 0);
  const store = hubStorage(null);
  const worker = await load();
  let fetched = 0;
  const restore = fetching(async () => {
    fetched += 1;
    throw new Error("no hub URL must not fetch");
  });
  try {
    await worker.scheduled({}, { DB: store.db });
    eq("scheduled advisor cleanup does not fetch without a hub URL", fetched, 0);
    const rate = store.calls.filter((call) => /DELETE FROM ai_advisor_rate/.test(call.sql));
    const budget = store.calls.filter((call) => /DELETE FROM ai_advisor_budget/.test(call.sql));
    eq("scheduled advisor cleanup deletes expired rate rows once", rate.length, 1);
    eq("scheduled advisor cleanup rate cutoff", rate[0]?.args?.[0], fakeNow - 60_000);
    eq("scheduled advisor cleanup deletes past budget rows once", budget.length, 1);
    eq("scheduled advisor cleanup budget cutoff", budget[0]?.args?.[0], "2026-12-18");
  } finally {
    restore();
    fakeNow = null;
  }
}

{
  // The shared counter lives in D1, so a fresh isolate (worker2) still sees the
  // requests another isolate (worker1) already allowed for the same visitor.
  fakeNow = realNow();
  const store = hubStorage(null);
  const env = { ...host({}), DB: store.db, AI_API_KEY: "test-ai-key", AI_RATE_SALT: "test-rate-salt" };
  const headers = { "cf-connecting-ip": "192.0.2.44" };
  const upstream = [];
  const restore = fetching(async () => {
    upstream.push(1);
    return ticker({ choices: [{ message: { content: "Shared answer." } }] });
  });
  try {
    const worker1 = await load();
    for (let index = 0; index < 10; index += 1) {
      const ok = await call(worker1, "/api/ai/advisor", {
        method: "POST",
        env,
        headers,
        body: { question: `Shared question ${index}` },
      });
      eq(`advisor shared limit allows request ${index + 1}`, ok.response.status, 200);
    }
    eq("advisor shared limit spends one upstream call per allowed request", upstream.length, 10);
    check("advisor shared limit creates its table",
      store.calls.some((call) => /CREATE TABLE IF NOT EXISTS ai_advisor_rate/.test(call.sql)),
      JSON.stringify(store.calls.map((call) => call.sql)));
    check("advisor shared limit updates and reads in one statement",
      store.calls.some((call) => /INSERT INTO ai_advisor_rate/.test(call.sql) &&
        /RETURNING count, window_start/.test(call.sql)) &&
        !store.calls.some((call) => /SELECT count, window_start FROM ai_advisor_rate/.test(call.sql)),
      JSON.stringify(store.calls.map((call) => call.sql)));
    const clientHash = createHmac("sha256", "test-rate-salt").update("192.0.2.44").digest("hex");
    check("advisor shared limit stores the salted client hash",
      store.state.rates.has(clientHash),
      JSON.stringify([...store.state.rates.keys()]));
    check("advisor shared limit does not store the raw IP",
      !store.state.rates.has("192.0.2.44") &&
        store.calls.every((call) => !JSON.stringify(call.args || []).includes("192.0.2.44")),
      JSON.stringify(store.calls.map((call) => call.args)));

    // A second load has empty module memory but shares the same database.
    const worker2 = await load();
    const limited = await call(worker2, "/api/ai/advisor", {
      method: "POST",
      env,
      headers,
      body: { question: "One more from a new isolate" },
    });
    const limitedBody = jsonBody("advisor shared rate limited", limited.response, limited.body);
    eq("advisor shared limit answers 429 from a new isolate", limited.response.status, 429);
    check("advisor shared limit 429 is JSON", isJson(limited.response),
      limited.response.headers.get("content-type"));
    eq("advisor shared limit 429 cache", limited.response.headers.get("cache-control"), "no-store");
    eq("advisor shared limit 429 ok", limitedBody.ok, false);
    eq("advisor shared limit 429 error reads plainly", limitedBody.error,
      "Too many AI advisor requests. Try again in 60 seconds.");
    eq("advisor shared limit 429 retryAfter", limitedBody.retryAfter, 60);
    eq("advisor shared limit 429 Retry-After header",
      limited.response.headers.get("retry-after"), "60");
    eq("advisor shared limit 429 does not call upstream", upstream.length, 10);

    const other = await call(worker2, "/api/ai/advisor", {
      method: "POST",
      env,
      headers: { "cf-connecting-ip": "192.0.2.45" },
      body: { question: "Another visitor" },
    });
    eq("advisor shared limit separates visitors", other.response.status, 200);
    const otherHash = createHmac("sha256", "test-rate-salt").update("192.0.2.45").digest("hex");
    check("advisor shared limit stores a different hash for another visitor",
      otherHash !== clientHash && store.state.rates.has(otherHash) &&
        !store.state.rates.has("192.0.2.45"),
      JSON.stringify([...store.state.rates.keys()]));

    fakeNow += 60_000;
    const after = await call(worker2, "/api/ai/advisor", {
      method: "POST",
      env,
      headers,
      body: { question: "After the shared window" },
    });
    eq("advisor shared limit resets after a minute", after.response.status, 200);
    eq("advisor shared limit calls upstream again after reset", upstream.length, 12);
  } finally {
    restore();
    fakeNow = null;
  }
}

{
  // When the database is unavailable the route still limits the visitor in
  // memory rather than letting the AI key be spent without a cap.
  fakeNow = realNow();
  const worker = await load();
  const brokenDb = { prepare() { throw new Error("no such binding"); } };
  const env = { ...host({}), DB: brokenDb, AI_API_KEY: "test-ai-key" };
  const headers = { "cf-connecting-ip": "198.51.100.77" };
  const restore = fetching(async () => ticker({ choices: [{ message: { content: "Fallback answer." } }] }));
  try {
    for (let index = 0; index < 10; index += 1) {
      const ok = await call(worker, "/api/ai/advisor", {
        method: "POST",
        env,
        headers,
        body: { question: `Fallback question ${index}` },
      });
      eq(`advisor broken DB fallback allows request ${index + 1}`, ok.response.status, 200);
    }
    const limited = await call(worker, "/api/ai/advisor", {
      method: "POST",
      env,
      headers,
      body: { question: "Fallback limit" },
    });
    eq("advisor broken DB fallback still answers 429", limited.response.status, 429);
    eq("advisor broken DB fallback keeps the clear error",
      jsonBody("advisor broken DB", limited.response, limited.body).error,
      "Too many AI advisor requests. Try again in 60 seconds.");
  } finally {
    restore();
    fakeNow = null;
  }
}

{
  // A fresh isolate has empty Worker memory but can still use the recent price
  // snapshot stored in D1 by an earlier isolate.
  fakeNow = realNow();
  const priceRow = {
    fetched_at: fakeNow - 30_000,
    prices: JSON.stringify({ btc: { last: 91000, bid: 90900, ask: 91100 } }),
  };
  const store = hubStorage({
    id: "snap-1",
    as_of: HUB_SNAPSHOT.asOf,
    payload_json: JSON.stringify(HUB_SNAPSHOT),
  }, priceRow);
  const env = { ...host({}), DB: store.db, AI_API_KEY: "test-ai-key", AI_RATE_SALT: "test-rate-salt" };
  const upstream = [];
  const restore = fetching(async (url, init) => {
    upstream.push({ url: String(url), init });
    return ticker({ choices: [{ message: { content: "Stored price answer." } }] });
  });
  try {
    const worker = await load();
    const res = await call(worker, "/api/ai/advisor", {
      method: "POST",
      env,
      headers: { "cf-connecting-ip": "203.0.113.30" },
      body: { question: "What is the BTC price?" },
    });
    const body = jsonBody("advisor cold isolate", res.response, res.body);
    eq("advisor cold isolate status", res.response.status, 200);
    eq("advisor cold isolate answer", body.answer, "Stored price answer.");
    eq("advisor cold isolate returns the price snapshot time",
      body.snapshotTimes?.pricesAt, new Date(priceRow.fetched_at).toISOString());
    eq("advisor cold isolate returns the hub snapshot time",
      body.snapshotTimes?.hubAt, HUB_SNAPSHOT.asOf);
    check("advisor cold isolate reads the price snapshot from D1",
      store.calls.some((call) => /SELECT fetched_at, prices FROM price_snapshot/.test(call.sql)),
      JSON.stringify(store.calls.map((call) => call.sql)));
    const sent = JSON.parse(upstream[0]?.init?.body ?? "{}");
    const context = String(sent.messages?.[1]?.content ?? "");
    check("advisor cold isolate sends the stored price",
      context.includes('"btc"') && context.includes("91000"), context);
    check("advisor cold isolate sends the stored price time",
      context.includes(new Date(priceRow.fetched_at).toISOString()), context);
    check("advisor cold isolate sends the hub snapshot time",
      context.includes(HUB_SNAPSHOT.asOf), context);
    check("advisor cold isolate does not write the price snapshot",
      !store.calls.some((call) => /INSERT (OR REPLACE )?INTO price_snapshot/.test(call.sql)),
      JSON.stringify(store.calls.map((call) => call.sql)));
  } finally {
    restore();
    fakeNow = null;
  }
}

{
  // A stored row past the five-minute window is stale and must not be sent as
  // current prices, even on a cold isolate.
  fakeNow = realNow();
  const staleRow = {
    fetched_at: fakeNow - 10 * 60_000,
    prices: JSON.stringify({ btc: { last: 77000 } }),
  };
  const store = hubStorage(null, staleRow);
  const env = { ...host({}), DB: store.db, AI_API_KEY: "test-ai-key", AI_RATE_SALT: "test-rate-salt" };
  const upstream = [];
  const restore = fetching(async (url, init) => {
    upstream.push({ url: String(url), init });
    return ticker({ choices: [{ message: { content: "No current price." } }] });
  });
  try {
    const worker = await load();
    const res = await call(worker, "/api/ai/advisor", {
      method: "POST",
      env,
      headers: { "cf-connecting-ip": "203.0.113.31" },
      body: { question: "What is the BTC price?" },
    });
    eq("advisor cold isolate ignores an expired price row", res.response.status, 200);
    check("advisor cold isolate still reads the price snapshot",
      store.calls.some((call) => /SELECT fetched_at, prices FROM price_snapshot/.test(call.sql)),
      JSON.stringify(store.calls.map((call) => call.sql)));
    const sent = JSON.parse(upstream[0]?.init?.body ?? "{}");
    const context = String(sent.messages?.[1]?.content ?? "");
    check("advisor cold isolate does not send an expired price",
      !context.includes("77000") && context.includes("unavailable"), context);
  } finally {
    restore();
    fakeNow = null;
  }
}

{
  fakeNow = Date.UTC(2026, 11, 18, 12, 0, 0);
  const store = hubStorage(null);
  const env = {
    ...host({}),
    DB: store.db,
    AI_API_KEY: "test-ai-key",
    AI_RATE_SALT: "test-rate-salt",
    AI_DAILY_BUDGET: "2",
  };
  const upstream = [];
  const restore = fetching(async () => {
    upstream.push(1);
    return ticker({ choices: [{ message: { content: "Budget answer." } }] });
  });
  try {
    const worker = await load();

    const invalid = await call(worker, "/api/ai/advisor", {
      method: "POST",
      env,
      headers: { "cf-connecting-ip": "203.0.113.20" },
      body: { question: "" },
    });
    eq("advisor daily budget ignores invalid requests", invalid.response.status, 400);

    for (const [index, ip] of ["203.0.113.20", "203.0.113.21"].entries()) {
      const ok = await call(worker, "/api/ai/advisor", {
        method: "POST",
        env,
        headers: { "cf-connecting-ip": ip },
        body: { question: `Budget question ${index}` },
      });
      eq(`advisor daily budget allows visitor ${index + 1}`, ok.response.status, 200);
    }
    eq("advisor daily budget spends one upstream call per allowed request", upstream.length, 2);
    check("advisor daily budget creates its table",
      store.calls.some((call) => /CREATE TABLE IF NOT EXISTS ai_advisor_budget/.test(call.sql)),
      JSON.stringify(store.calls.map((call) => call.sql)));
    check("advisor daily budget updates and reads in one statement",
      store.calls.some((call) => /INSERT INTO ai_advisor_budget/.test(call.sql) &&
        /RETURNING count/.test(call.sql)) &&
        !store.calls.some((call) => /SELECT count FROM ai_advisor_budget/.test(call.sql)),
      JSON.stringify(store.calls.map((call) => call.sql)));

    const limited = await call(worker, "/api/ai/advisor", {
      method: "POST",
      env,
      headers: { "cf-connecting-ip": "203.0.113.22" },
      body: { question: "A third visitor" },
    });
    const limitedBody = jsonBody("advisor daily budget", limited.response, limited.body);
    eq("advisor daily budget answers 429 for a new IP", limited.response.status, 429);
    check("advisor daily budget 429 is JSON", isJson(limited.response),
      limited.response.headers.get("content-type"));
    eq("advisor daily budget 429 cache", limited.response.headers.get("cache-control"), "no-store");
    eq("advisor daily budget 429 ok", limitedBody.ok, false);
    eq("advisor daily budget 429 error reads plainly", limitedBody.error,
      "The AI advisor has reached its daily budget. Try again tomorrow (UTC).");
    eq("advisor daily budget 429 retryAfter", limitedBody.retryAfter, 43_200);
    eq("advisor daily budget 429 resetsAt", limitedBody.resetsAt,
      "2026-12-19T00:00:00.000Z");
    eq("advisor daily budget 429 Retry-After header",
      limited.response.headers.get("retry-after"), "43200");
    eq("advisor daily budget 429 does not call upstream", upstream.length, 2);
    check("advisor daily budget shares the day count", store.state.budget.get("2026-12-18") === 3,
      JSON.stringify([...store.state.budget]));

    fakeNow += 86_400_000;
    const nextDay = await call(worker, "/api/ai/advisor", {
      method: "POST",
      env,
      headers: { "cf-connecting-ip": "203.0.113.22" },
      body: { question: "Next UTC day" },
    });
    eq("advisor daily budget resets on the next UTC day", nextDay.response.status, 200);
    eq("advisor daily budget calls upstream again on the next day", upstream.length, 3);
  } finally {
    restore();
    fakeNow = null;
  }
}

{
  const worker = await load();
  const env = { ...host({}), AI_API_KEY: "test-ai-key" };
  const restore = fetching(async () => ticker({ choices: [{ message: { content: "" } }] }));
  try {
    const res = await call(worker, "/api/ai/advisor", {
      method: "POST",
      env,
      body: { question: "Hello" },
    });
    eq("advisor empty answer status", res.response.status, 502);
    eq("advisor empty answer error",
      jsonBody("advisor empty answer", res.response, res.body).error,
      "AI advisor returned an empty answer");
  } finally {
    restore();
  }
}

{
  const worker = await load();
  const storage = hubStorage(null);
  const bearer = { authorization: `Bearer ${HUB_CAPTURE_TOKEN}` };
  const res = await call(worker, "/api/hub/migrate", {
    method: "POST",
    env: { ...host({}), DB: storage.db, HUB_CAPTURE_TOKEN },
    headers: bearer,
    body: "x".repeat(1024 * 1024 + 1),
  });
  eq("hub migrate oversized body status", res.response.status, 413);
  eq("hub migrate oversized body error", jsonBody("hub migrate huge", res.response, res.body).error,
    "body is too large");
  eq("hub migrate oversized body writes nothing", storage.calls.length, 0);
}

// ---------------------------------------------------------------------------

globalThis.fetch = realFetch;
Date.now = realNow;

if (failures.length > 0) {
  console.error(`${failures.length} of ${checks} checks failed:`);
  for (const line of failures) console.error(`  ${line}`);
  process.exit(1);
}
console.log(`all ${checks} checks passed`);
