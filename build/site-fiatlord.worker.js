import { createClient } from "@supabase/supabase-js";
import {
  AiAdvisor,
  AI_QUESTION_MAX_CHARS,
  advisorSettings,
} from "../chain/src/advisor.mjs";

// Static host for the FiatLord shell, plus the prices route and a build-identity
// answer.
//
// The dashboard polls GET /api/coinspot/prices every 15 s (60 s while hidden)
// and expects {ok: true, prices: {<code>: {last, bid, ask}}, missing: [...]}.
// That route is served from CoinSpot's public ticker here, not from the
// fiatgod.x10.mx PHP host (unreachable) and not from the SPA fallback.
//
// If the upstream is down, the last good snapshot is replayed with every entry
// marked {source: "carried", carriedAt: <ms>}, which is how the dashboard tells
// stale-but-real prices from nothing at all. That snapshot is kept in module
// scope for a warm isolate and in the site's D1 database for a cold one, though
// only a recent row is honoured there: an isolate revived after days offline
// must not present last week's prices as this minute's. With neither, the route
// answers 502 and the page falls back to its simulated feed. The database is
// written after the answer, never before it: a quote must not wait on a table
// creation or a write it does not need. That leaves the write's outcome out of
// sight, so every prices answer reports the last mirror attempt in a `snapshot`
// field (`idle`/`pending`/`written`/`failed`/`unbound`, with the failure reason),
// which is how a write that never lands is noticed from outside.
// Every other /api/* path is deliberately unimplemented on this static host:
// /api/coinspot/balance, /sell and /deposit need a server that can sign CoinSpot
// requests, which this Worker cannot do. They answer JSON 501 rather than falling
// through to the SPA shell, because the dashboard parses every /api/ response as
// JSON and would otherwise report "this host answered without JSON" instead of
// a plain reason. The default cache binding is not permitted on this host; the
// snapshot is kept in module scope and mirrored into D1 instead.
// /api/version is the one other answer: it reports which worker and which page
// this host is running, so a deployment can be compared with a clone in one call.
// /api/networks is a narrow proxy for the fiatgod.x10.mx API: the endpoint must
// be an HTTPS /api/ path on that exact host, and only authorization is forwarded.
// A missing or invalid endpoint is a JSON 400 with a sentence the page can show;
// the observed upstream 404 is passed through unchanged so a dead endpoint looks
// like an upstream failure rather than a missing route here.

let lastSnapshot = null; // { prices, fetchedAt }

// The last good snapshot is also written to the site's D1 database, because
// module scope is per isolate: a fresh one starts empty, and on a cold start
// with CoinSpot unreachable that used to mean nothing but the simulated feed.
// The database is a fallback, never the primary: every call to it is best-effort
// and wrapped, so a missing or failing binding costs the carry-over and nothing
// else. Module scope stays in front of it so a warm isolate never pays a query,
// and the mirror itself is scheduled off the request path (see mirror()). A
// stored row is only honoured while it is recent (STORED_MAX_AGE_MS): a revived
// isolate must not present last week's prices as this minute's.
const SNAPSHOT_CREATE =
  "CREATE TABLE IF NOT EXISTS price_snapshot " +
  "(id INTEGER PRIMARY KEY CHECK (id = 1), fetched_at INTEGER NOT NULL, prices TEXT NOT NULL)";
const SNAPSHOT_READ = "SELECT fetched_at, prices FROM price_snapshot WHERE id = 1";
// One row, replaced in place. INSERT OR REPLACE is the oldest spelling of this
// and needs nothing from the engine beyond a primary key.
const SNAPSHOT_WRITE =
  "INSERT OR REPLACE INTO price_snapshot (id, fetched_at, prices) VALUES (1, ?, ?)";
// Shared advisor rate-limit rows. One row per client records the start of its
// current window and how many questions it has used in that window.
const AI_RATE_CREATE =
  "CREATE TABLE IF NOT EXISTS ai_advisor_rate " +
  "(client TEXT PRIMARY KEY, window_start INTEGER NOT NULL, count INTEGER NOT NULL)";
// Shared daily advisor budget. One row per UTC day so many visitors cannot
// spend the whole AI key.
const AI_BUDGET_CREATE =
  "CREATE TABLE IF NOT EXISTS ai_advisor_budget " +
  "(day TEXT PRIMARY KEY, count INTEGER NOT NULL)";

// Created once per isolate, by the first mirror, and only there: the read path
// must not pay for a table creation it is about to query anyway. Reset on
// failure so a later mirror can try again rather than inheriting a rejected
// promise.
let schemaReady = null;
function schema(db) {
  if (!schemaReady) {
    schemaReady = db.prepare(SNAPSHOT_CREATE).run().catch((error) => {
      schemaReady = null;
      throw error;
    });
  }
  return schemaReady;
}

// A stored row can be any age -- isolates die, the upstream can be unreachable
// for days, and the row simply stays where it was. Carrying a week-old price is
// worse than showing none: the page presents a carried price as real, so a
// revived isolate that reads back something ancient would quote stale numbers as
// if they were current. Anything older than this is treated as absent.
const STORED_MAX_AGE_MS = 5 * 60_000;

// Writing on every poll would spend the database's monthly write allowance for
// nothing: the row only has to be recent enough to carry, not as new as the
// answer. A row younger than this is left alone, so a dashboard polling every
// 15 s costs about one write a minute instead of four, and the carry window is
// still five minutes. The threshold is the row's age, not this isolate's, so a
// fresh row written elsewhere counts too.
const MIRROR_MIN_INTERVAL_MS = 60_000;

// The read is the one database call that has to happen before an answer: on a
// cold start with the upstream down it is the only thing that can. It does not
// create the table, because a missing table means nothing was ever written, and
// the failure costs a caught exception rather than a schema round trip. An old
// row is not deleted, only ignored: the mirror owns the row and the next good
// fetch replaces it.
// One read of the row, without the age gate. The probe needs the row's age even
// when it is too old to carry, because "expired and ignored" and "never written"
// are different states that used to answer identically. Everything else goes
// through readSnapshot, which is this plus the gate.
async function storedRow(db) {
  if (!db) return { state: "unbound" };
  try {
    const row = await db.prepare(SNAPSHOT_READ).first();
    if (!row) return { state: "empty" };
    const prices = JSON.parse(row.prices);
    const fetchedAt = Number(row.fetched_at);
    if (!prices || typeof prices !== "object" || !Number.isFinite(fetchedAt)) {
      return { state: "unreadable" };
    }
    return { state: "present", snapshot: { prices, fetchedAt }, ageMs: Date.now() - fetchedAt };
  } catch (error) {
    return { state: "failed", error: message(error) };
  }
}

async function readSnapshot(db) {
  const row = await storedRow(db);
  if (row.state !== "present" || row.ageMs > STORED_MAX_AGE_MS) return null;
  return row.snapshot;
}

function message(error) {
  const text = error instanceof Error ? error.message : String(error);
  return text.slice(0, 160);
}

// Returns what happened instead of swallowing it: the outcome is what the
// prices answer reports, so a write that never lands is visible from outside
// rather than only in a missing carry-over weeks later.
async function writeSnapshot(db, snapshot) {
  if (!db) return { ok: false, error: "no DB binding" };
  try {
    await schema(db);
    const result = await db
      .prepare(SNAPSHOT_WRITE)
      .bind(snapshot.fetchedAt, JSON.stringify(snapshot.prices))
      .run();
    const changes = Number(result?.meta?.changes ?? result?.changes);
    return { ok: true, changes: Number.isFinite(changes) ? changes : null };
  } catch (error) {
    return { ok: false, error: message(error) };
  }
}

// Read-after-write. A resolved run() only says D1 accepted the statement; the
// row is what the next cold isolate depends on, so the mirror reads it back and
// compares the timestamp. A row at least as new as this write counts: another
// isolate may have replaced it with a fresher price, which is just as good.
async function confirmSnapshot(db, fetchedAt) {
  try {
    const row = await db.prepare(SNAPSHOT_READ).first();
    if (!row) return { ok: false, error: "no row after write" };
    const stored = Number(row.fetched_at);
    if (!Number.isFinite(stored)) return { ok: false, error: "row has no timestamp" };
    if (stored < fetchedAt) return { ok: false, error: "row is older than the write" };
    return { ok: true };
  } catch (error) {
    return { ok: false, error: message(error) };
  }
}

// The last mirror attempt made by this isolate, reported in every prices answer.
// The write itself runs after the response, so an answer describes the attempt
// that finished before it: "pending" means one is in flight, "written" means the
// row was read back, "fresh" means the row was recent enough to leave alone,
// "failed" carries the reason, and "unbound" means this host was given no
// database at all.
let mirrorState = { state: "idle" };

// The write and its table creation are background work, not part of the answer.
// Awaited, they put D1 -- a round trip, plus a schema creation on the first
// refresh of every isolate -- between the upstream ticker and the page's quotes,
// so a slow or failing database would be felt as a slow price. Scheduled, the
// quote is answered from the values already fetched and the mirror catches up on
// its own. waitUntil is what keeps the isolate alive for it after the response
// has gone out; without an execution context (a plain fetch in a test) the
// promise is simply left to run. Neither function rejects, so neither form can
// raise an unhandled rejection.
function mirror(env, ctx, snapshot) {
  const db = env?.DB;
  if (!db) {
    mirrorState = { state: "unbound", fetchedAt: snapshot.fetchedAt };
    return;
  }
  mirrorState = { state: "pending", fetchedAt: snapshot.fetchedAt };
  const work = (async () => {
    // Skipped writes are reported rather than hidden: "fresh" says the row was
    // already recent enough, which is a different outcome from "written" and
    // from a failure, and it is what keeps a polling page off the write quota.
    const row = await storedRow(db);
    if (row.state === "present" && row.ageMs >= 0 && row.ageMs < MIRROR_MIN_INTERVAL_MS) {
      mirrorState = {
        state: "fresh",
        fetchedAt: snapshot.fetchedAt,
        storedAt: row.snapshot.fetchedAt,
        ageMs: row.ageMs,
      };
      return;
    }
    const written = await writeSnapshot(db, snapshot);
    if (!written.ok) {
      mirrorState = { state: "failed", fetchedAt: snapshot.fetchedAt, error: written.error };
      return;
    }
    const confirmed = await confirmSnapshot(db, snapshot.fetchedAt);
    mirrorState = confirmed.ok
      ? {
          state: "written",
          fetchedAt: snapshot.fetchedAt,
          changes: written.changes,
          at: Date.now(),
        }
      : {
          state: "failed",
          fetchedAt: snapshot.fetchedAt,
          changes: written.changes,
          error: confirmed.error,
        };
  })();
  if (typeof ctx?.waitUntil === "function") ctx.waitUntil(work);
}

const UPSTREAMS = [
  "https://www.coinspot.com.au/pubapi/v2/latest",
  "https://www.coinspot.com.au/pubapi/latest",
];
const FRESH_MS = 10_000;
const UPSTREAM_TIMEOUT_MS = 6_000;

const PRICES_PATH = "/api/coinspot/prices";
const API_PREFIX = "/api/";
// The dashboard puts `error` straight in front of the user, so it has to read as
// a sentence: "not implemented" looked like a bug report rather than an answer.
const UNIMPLEMENTED_ERROR = "CoinSpot signing is not available on this host";
const UNIMPLEMENTED_REASON =
  "CoinSpot signing needs a server; this is a static host and can only read public prices.";

// The bundles carry their content hash in the filename, so a given URL never
// changes and the browser may keep it for a year. The shell must be revalidated
// instead: it is the only file that names the current bundle, so a cached copy
// would keep serving the previous build to anyone who has visited before.
// HTML is checked before the path: an unknown /assets/ URL answers with the SPA
// shell, and marking that immutable would pin a stale shell under an asset URL.
const ASSET_PREFIX = "/assets/";
const IMMUTABLE_CACHE = "public, max-age=31536000, immutable";
const SHELL_CACHE = "no-cache";

// Which build this is. Nothing else in the worker can say: a deployment uploads
// this file verbatim, so there is no build step to inject a commit, and a host
// that cannot name the code it runs cannot be compared with a clone. The value
// is sha256 of this source with the value zeroed out, restamped by
// build/worker-id.mjs and asserted by the harness -- a stale stamp fails the
// staging check rather than shipping.
const WORKER_ID = "9df6996541fe";
const VERSION_PATH = "/api/version";
const HEALTH_PATH = "/api/health";

const NETWORKS_PATH = "/api/networks";
const NETWORKS_HOST = "fiatgod.x10.mx";
const NETWORKS_TIMEOUT_MS = 8_000;
const NETWORKS_ERRORS = {
  endpoint: "Add the fiatgod.x10.mx API endpoint first.",
  allowlist: "Only https://fiatgod.x10.mx endpoints can be loaded.",
  port: "Only the default https port on fiatgod.x10.mx can be loaded.",
  path: "The endpoint must be an /api/ path on fiatgod.x10.mx.",
  traversal: "The endpoint path must not contain encoded traversal.",
};

const HUB_PATH = "/api/hub";
const HUB_CAPTURE_PATH = "/api/hub/capture";
const HUB_MIGRATE_PATH = "/api/hub/migrate";
const HUB_MIGRATE_MAX_BYTES = 1024 * 1024;
const HUB_CAPTURE_MIN_TOKEN_CHARS = 32;
const HUB_AS_OF_MAX_FUTURE_MS = 5 * 60_000;
// The hub capture runs every 15 minutes. Two missed runs puts the stored
// snapshot at more than 30 minutes old, so it is marked stale from then on.
const HUB_STALE_AFTER_MS = 30 * 60_000;
const HUB_SOURCES = ["bitcoin", "bisq", "p2pool", "ord", "monero", "blink"];
const HUB_LATEST_SQL =
  "SELECT id, as_of, payload_json, created_at FROM hub_snapshots ORDER BY as_of DESC, created_at DESC LIMIT 1";
const HUB_UTF8 = new TextEncoder();

// Constant-time compare: a wrong token must not be narrowed by timing.
function sameSecret(left, right) {
  const a = HUB_UTF8.encode(left);
  const b = HUB_UTF8.encode(right);
  if (a.length !== b.length) return false;
  let difference = 0;
  for (let index = 0; index < a.length; index += 1) {
    difference |= a[index] ^ b[index];
  }
  return difference === 0;
}


// build/site-fiatlord.schema.sql, statement for statement. The worker has no
// filesystem and the Sites deploy has no migration step, so the DDL the migrate
// route applies has to travel in the bundle; build/check_site_worker.mjs compares
// this list with that file after normalising whitespace, so editing one without
// the other fails the staging check instead of leaving the database stale. Every
// statement is IF NOT EXISTS, which is what makes a second run a no-op.
export const HUB_SCHEMA = [
  SNAPSHOT_CREATE,
  AI_RATE_CREATE,
  AI_BUDGET_CREATE,
  "CREATE TABLE IF NOT EXISTS hub_snapshots " +
    "(id TEXT PRIMARY KEY, as_of TEXT NOT NULL, payload_json TEXT NOT NULL, created_at TEXT NOT NULL)",
  "CREATE INDEX IF NOT EXISTS idx_hub_snapshots_as_of ON hub_snapshots (as_of DESC)",
  "CREATE TABLE IF NOT EXISTS hub_source_status " +
    "(snapshot_id TEXT NOT NULL, source TEXT NOT NULL, ok INTEGER NOT NULL, latency_ms INTEGER NOT NULL, " +
    "error_code TEXT, error_message TEXT, PRIMARY KEY (snapshot_id, source))",
  "CREATE INDEX IF NOT EXISTS idx_hub_source_status_source ON hub_source_status (source, snapshot_id)",
  "CREATE TABLE IF NOT EXISTS bisq_markets " +
    "(snapshot_id TEXT NOT NULL, market TEXT NOT NULL, quote TEXT NOT NULL, bid REAL, ask REAL, " +
    "spread_bps INTEGER, quote_volume REAL, two_sided INTEGER NOT NULL, PRIMARY KEY (snapshot_id, market))",
  "CREATE INDEX IF NOT EXISTS idx_bisq_markets_quote ON bisq_markets (snapshot_id, quote)",
  "CREATE TABLE IF NOT EXISTS hub_events " +
    "(id TEXT PRIMARY KEY, source TEXT NOT NULL, kind TEXT NOT NULL, observed_at TEXT NOT NULL, " +
    "payload_json TEXT NOT NULL)",
  "CREATE INDEX IF NOT EXISTS idx_hub_events_observed_at ON hub_events (observed_at DESC)",
];

function toNumber(value) {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

// CoinSpot returns {status:"ok", prices:{btc:{bid,ask,last},...}} with string
// numbers; both the v1 and v2 tickers use that shape.
function normalise(upstream) {
  if (!upstream || upstream.status !== "ok" || !upstream.prices) return null;
  const prices = {};
  for (const [code, quote] of Object.entries(upstream.prices)) {
    const last = toNumber(quote?.last);
    const bid = toNumber(quote?.bid);
    const ask = toNumber(quote?.ask);
    if (last === null && (bid === null || ask === null)) continue;
    prices[code.toLowerCase()] = {
      last: last ?? (bid + ask) / 2,
      bid: bid ?? last,
      ask: ask ?? last,
    };
  }
  return Object.keys(prices).length > 0 ? prices : null;
}

function json(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      ...headers,
    },
  });
}

// Reject an oversized request before reading it when the client declares its
// size. The later byte check covers chunked bodies that carry no length.
function declaredTooLarge(request, maxBytes) {
  const raw = request.headers.get("content-length");
  if (raw === null) return false;
  const size = Number(raw);
  return Number.isFinite(size) && size > maxBytes;
}

// `new URL()` collapses dot segments, including percent-encoded ones, before
// this route can inspect them. Keep the raw path so `/api/foo/%2e%2e/admin`
// cannot be normalized into an allowed `/api/admin` endpoint. Query strings are
// deliberately excluded: encoded data there is not a path traversal.
function rawNetworkPath(endpoint) {
  const scheme = endpoint.indexOf("://");
  const rest = scheme < 0 ? endpoint : endpoint.slice(scheme + 3);
  const start = rest.search(/[/?#\\]/);
  if (start < 0) return "/";
  const tail = rest.slice(start).replace(/\\/g, "/");
  if (tail.startsWith("?") || tail.startsWith("#")) return "/";
  return tail.split(/[?#]/, 1)[0] || "/";
}

function hasEncodedPathTraversal(pathname) {
  let value = pathname.replace(/\\/g, "/");
  for (let depth = 0; depth < 4; depth += 1) {
    if (value.split("/").some((part) => part === "." || part === "..")) return true;
    let decoded;
    try {
      decoded = decodeURIComponent(value);
    } catch {
      return true;
    }
    if (decoded === value) return false;
    value = decoded.replace(/\\/g, "/");
  }
  return true;
}

async function networksRoute(request) {
  const method = request.method.toUpperCase();
  if (method !== "GET" && method !== "HEAD" && method !== "OPTIONS") {
    return json({ ok: false, error: "method not allowed" }, 405, {
      allow: "GET, HEAD, OPTIONS",
    });
  }

  const endpoint = new URL(request.url).searchParams.get("endpoint");
  if (!endpoint) {
    return json({ ok: false, error: NETWORKS_ERRORS.endpoint }, 400);
  }

  let target;
  try {
    target = new URL(endpoint);
  } catch {
    return json({ ok: false, error: NETWORKS_ERRORS.allowlist }, 400);
  }
  if (
    target.protocol !== "https:" ||
    target.hostname !== NETWORKS_HOST ||
    target.username !== "" ||
    target.password !== ""
  ) {
    return json({ ok: false, error: NETWORKS_ERRORS.allowlist }, 400);
  }
  if (target.port !== "") {
    return json({ ok: false, error: NETWORKS_ERRORS.port }, 400);
  }
  const rawPath = rawNetworkPath(endpoint);
  if (!target.pathname.startsWith("/api/") || !rawPath.startsWith("/api/")) {
    return json({ ok: false, error: NETWORKS_ERRORS.path }, 400);
  }
  if (hasEncodedPathTraversal(rawPath) || hasEncodedPathTraversal(target.pathname)) {
    return json({ ok: false, error: NETWORKS_ERRORS.traversal }, 400);
  }

  const headers = { accept: "application/json" };
  // The page may hold an optional API key; forward it and nothing else. Cookies
  // and arbitrary caller headers must not cross this origin boundary.
  const authorization = request.headers.get("authorization");
  if (authorization) headers.authorization = authorization;

  let upstream;
  try {
    upstream = await fetch(target, {
      method: "GET",
      headers,
      redirect: "manual",
      signal: AbortSignal.timeout(NETWORKS_TIMEOUT_MS),
    });
  } catch {
    return json(
      { ok: false, error: "The fiatgod.x10.mx API endpoint did not answer." },
      502,
    );
  }

  // A redirect could leave the allowlisted host (or change scheme). Refusing it
  // is safer than resolving one hop and having to re-check every later hop.
  if (upstream.status >= 300 && upstream.status < 400) {
    return json(
      { ok: false, error: "The fiatgod.x10.mx API endpoint redirected; refusing to follow." },
      502,
    );
  }

  const responseHeaders = new Headers();
  const contentType = upstream.headers.get("content-type");
  if (contentType) responseHeaders.set("content-type", contentType);
  responseHeaders.set("cache-control", "no-store");
  responseHeaders.set("x-content-type-options", "nosniff");
  return new Response(method === "HEAD" ? null : upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: responseHeaders,
  });
}


async function fetchUpstream() {
  for (const url of UPSTREAMS) {
    try {
      const res = await fetch(url, {
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      });
      if (!res.ok) continue;
      const prices = normalise(await res.json());
      if (prices) return prices;
    } catch {
      // try the next ticker; a dead upstream must not throw past this point
    }
  }
  return null;
}

// One shape for both sources of a carried answer: the isolate's own snapshot and
// the one it read back from storage are the same thing to the page.
function carriedBody(snapshot) {
  const prices = {};
  for (const [code, quote] of Object.entries(snapshot.prices)) {
    prices[code] = { ...quote, source: "carried", carriedAt: snapshot.fetchedAt };
  }
  return {
    ok: true,
    prices,
    missing: [],
    carriedAt: snapshot.fetchedAt,
    snapshot: mirrorState,
  };
}

function carried(snapshot) {
  return json(carriedBody(snapshot));
}

// The cold-start read is the one path that cannot be observed from outside by
// asking normally: a host that already holds a price never reads the row, so a
// 200 says nothing about storage. `?diag=stored` forces exactly the steps a
// freshly booted isolate takes -- read the row, carry it -- and nothing else:
// no upstream fetch, no module snapshot, no write. `isolate` reports whether
// this host already held a price, so a reader can tell a forced read on a warm
// host from the same read on a cold one. `stored` reports the row itself even
// when it is too old to carry, so an expired row is visibly ignored rather than
// indistinguishable from an empty table.
const DIAG_STORED = "stored";
// The same read, made reproducible. The probe cannot otherwise say what a fresh
// isolate would answer: a host reports `warm` whenever a live fetch has run in
// it, and whether the next request lands on such a host is routing luck, not
// something a caller can ask for. `?diag=cold` lets go of this isolate's module
// snapshot and then runs exactly the cold-start branch -- read the row, carry
// it -- so one request always takes the path a newly booted isolate takes.
// Nothing is deleted from storage and no write happens: only memory is dropped,
// and the next ordinary request refetches as it would on a host that had never
// answered, so the prices path is unchanged.
const DIAG_COLD = "cold";
const DIAG_VALUES = [DIAG_STORED, DIAG_COLD];

async function storedProbe(env, diag = DIAG_STORED) {
  const cleared = diag === DIAG_COLD;
  if (cleared) lastSnapshot = null;
  const isolate = lastSnapshot ? "warm" : "cold";
  const row = await storedRow(env?.DB);
  // Always reported, used or not: `present` with an age past the window is the
  // expired-and-ignored case, which a bare 502 could not tell from an empty table.
  const stored = {
    present: row.state === "present",
    ageMs: row.state === "present" ? row.ageMs : null,
  };
  if (row.state !== "present" || row.ageMs > STORED_MAX_AGE_MS) {
    const error =
      row.state === "unbound" ? "no DB binding"
        : row.state === "failed" ? `stored row read failed: ${row.error}`
        : row.state === "unreadable" ? "stored row is unreadable"
        : row.state === "empty" ? "no stored row"
        : "stored row is older than 5 minutes";
    return json(
      {
        ok: false,
        diag,
        source: "none",
        isolate,
        cleared,
        error,
        stored,
        snapshot: mirrorState,
      },
      502,
    );
  }
  return json({
    diag,
    source: "stored",
    isolate,
    cleared,
    ageMs: row.ageMs,
    stored,
    ...carriedBody(row.snapshot),
  });
}

// The page's identity, for the other half of the same question: this isolates
// whether the code is current, not whether the assets are. The shell names the
// bundles by content hash, so a rebuilt staged tree changes these bytes even
// when nothing here does. Read once per isolate: the route is a diagnostic, and
// the prices path must never wait on it.
let pageIdentity;
async function pageId(env) {
  if (pageIdentity !== undefined) return pageIdentity;
  pageIdentity = null;
  try {
    const res = await env.ASSETS.fetch(new Request("https://assets.invalid/index.html"));
    if (!res.ok) return pageIdentity;
    const digest = await crypto.subtle.digest("SHA-256", await res.arrayBuffer());
    const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
    pageIdentity = hex.slice(0, 12);
  } catch {
    pageIdentity = null;
  }
  return pageIdentity;
}

// `?diag=stored` answers what the prices came from; this answers what is
// serving them. They are separate failures: a host can run current code over an
// old page, and the one curl that compares a deployment with a clone needs both.
async function versionRoute(request, env) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return json({ ok: false, error: "method not allowed" }, 405);
  }
  return json({
    ok: true,
    worker: WORKER_ID,
    assets: await pageId(env),
    // Whether the prices database is bound at all. "unbound" is the difference
    // between a deployment that forgot the binding and one that merely runs an
    // old build, and from the prices route the two look the same until the
    // upstream dies and there is nothing to carry.
    db: env?.DB ? "bound" : "unbound",
  });
}

function hubError(value) {
  const code = typeof value?.code === "string" ? value.code.slice(0, 80) : "hub_source_error";
  const raw = typeof value?.message === "string" ? value.message : message(value);
  const text = raw.replace(
    /([?&](?:api[_-]?key|token|key)=)[^&\s]+/gi,
    "$1[redacted]",
  );
  return { code, message: text.slice(0, 240) };
}

function hubHealth(snapshot) {
  const sources = {};
  for (const name of HUB_SOURCES) {
    const result = snapshot.sources?.[name];
    if (!result || typeof result !== "object") {
      sources[name] = {
        ok: false,
        latencyMs: 0,
        error: { code: "missing_source", message: "source was not present in the snapshot" },
      };
    } else if (result.ok === true) {
      sources[name] = { ok: true, latencyMs: Number(result.latencyMs) || 0 };
    } else {
      sources[name] = {
        ok: false,
        latencyMs: Number(result.latencyMs) || 0,
        error: hubError(result.error),
      };
    }
  }
  return { asOf: String(snapshot.asOf), sources };
}

function isHubSource(value) {
  return HUB_SOURCES.includes(value);
}

function quoteCode(market) {
  const quote = market?.quote;
  if (typeof quote === "string") return quote.toLowerCase();
  if (quote && typeof quote === "object" && typeof quote.code === "string") {
    return quote.code.toLowerCase();
  }
  return "";
}

/** Normalise a hub timestamp, rejecting malformed and far-future values. */
function hubSnapshotAsOf(value) {
  if (typeof value !== "string" || value.length === 0 || value.length > 64) return null;
  const time = Date.parse(value);
  if (!Number.isFinite(time)) return null;
  if (time > Date.now() + HUB_AS_OF_MAX_FUTURE_MS) return null;
  return new Date(time).toISOString();
}

async function latestHub(db) {
  if (!db) return { state: "unbound" };
  try {
    const row = await db.prepare(HUB_LATEST_SQL).first();
    if (!row) return { state: "empty" };
    const snapshot = JSON.parse(row.payload_json);
    if (!snapshot || typeof snapshot !== "object" || !snapshot.sources
        || typeof snapshot.sources !== "object") {
      return { state: "unreadable" };
    }
    const asOf = typeof row.as_of === "string" && row.as_of
      ? row.as_of
      : (typeof snapshot.asOf === "string" ? snapshot.asOf : "");
    const storedAt = typeof row.created_at === "string" ? row.created_at : "";
    return { state: "present", snapshot, asOf, storedAt };
  } catch (error) {
    return { state: "failed", error: message(error) };
  }
}

// The stored snapshot time is the row's as_of. If that is missing or unreadable,
// fall back to the row's created_at, then the payload's asOf.
function hubSnapshotTime(read) {
  for (const value of [read?.asOf, read?.storedAt, read?.snapshot?.asOf]) {
    if (typeof value !== "string" || value.length === 0 || value.length > 64) continue;
    if (Number.isFinite(Date.parse(value))) return value;
  }
  return null;
}

// Age is whole seconds since the stored snapshot time, never below zero.
// A snapshot is stale when it is more than 30 minutes old or has no valid time.
function hubFreshness(read, now = Date.now()) {
  const time = hubSnapshotTime(read);
  if (time === null) return { age: null, stale: true };
  const ageMs = Math.max(0, now - Date.parse(time));
  return { age: Math.floor(ageMs / 1000), stale: ageMs > HUB_STALE_AFTER_MS };
}

// One JSON summary of the public data sources and bindings for monitoring.
// It makes no upstream or AI call and never returns a secret: age is whole
// seconds, stale is true when the snapshot is missing or too old.
async function healthRoute(request, env) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return json({ ok: false, error: "method not allowed" }, 405, { allow: "GET, HEAD" });
  }
  const now = Date.now();
  let priceSnapshot = {
    available: false,
    age: null,
    stale: true,
    source: null,
    fetchedAt: null,
  };
  let d1ReadError = null;

  if (lastSnapshot) {
    const fetchedAt = Number(lastSnapshot.fetchedAt);
    if (Number.isFinite(fetchedAt)) {
      const ageMs = Math.max(0, now - fetchedAt);
      priceSnapshot = {
        available: true,
        age: Math.floor(ageMs / 1000),
        stale: ageMs > STORED_MAX_AGE_MS,
        source: "memory",
        fetchedAt: new Date(fetchedAt).toISOString(),
      };
    }
  } else {
    const row = await storedRow(env?.DB);
    if (row.state === "present") {
      const ageMs = Math.max(0, row.ageMs);
      priceSnapshot = {
        available: true,
        age: Math.floor(ageMs / 1000),
        stale: ageMs > STORED_MAX_AGE_MS,
        source: "stored",
        fetchedAt: new Date(row.snapshot.fetchedAt).toISOString(),
      };
    } else if (row.state === "failed") {
      d1ReadError = `price snapshot read failed: ${row.error}`;
    }
  }

  const hubRead = await latestHub(env?.DB);
  let hubSnapshot;
  if (hubRead.state === "present") {
    const freshness = hubFreshness(hubRead, now);
    hubSnapshot = {
      available: true,
      age: freshness.age,
      stale: freshness.stale,
      asOf: hubSnapshotTime(hubRead),
    };
  } else {
    if (hubRead.state === "failed") {
      d1ReadError = d1ReadError || `hub snapshot read failed: ${hubRead.error}`;
    }
    hubSnapshot = { available: false, age: null, stale: true, asOf: null };
  }

  const bound = Boolean(env?.DB);
  const d1 = bound
    ? { bound: true, ok: d1ReadError === null, ...(d1ReadError ? { error: d1ReadError } : {}) }
    : { bound: false, ok: false, error: "no database binding" };
  const cfg = aiSettings(env);

  return json({
    ok: true,
    checkedAt: new Date(now).toISOString(),
    priceSnapshot,
    hubSnapshot,
    d1,
    aiAdvisor: {
      configured: cfg.key.length > 0,
      model: cfg.model,
      dailyBudget: aiDailyBudget(env),
    },
  });
}

function hubUnavailable(read) {
  const error =
    read.state === "unbound" ? "no database binding"
      : read.state === "failed" ? `hub snapshot read failed: ${read.error}`
      : read.state === "unreadable" ? "hub snapshot is unreadable"
      : "no hub snapshot";
  return json({ ok: false, error }, 502);
}

async function hubRoute(request, env, path) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return json({ ok: false, error: "method not allowed" }, 405, { allow: "GET, HEAD" });
  }

  const url = new URL(request.url);
  const read = await latestHub(env?.DB);
  if (read.state !== "present") return hubUnavailable(read);
  const snapshot = read.snapshot;
  const freshness = hubFreshness(read);

  // /api/hub/snapshot is the same answer under the name the runbook and the
  // 502 that an empty database produces both use; /api/hub stays the documented
  // path the page reads.
  if (path === HUB_PATH || path === `${HUB_PATH}/snapshot`) {
    return json({ ...snapshot, ...freshness });
  }

  if (path === `${HUB_PATH}/health`) {
    return json({ ...hubHealth(snapshot), ...freshness });
  }

  const sourceMatch = /^\/api\/hub\/sources\/([^/]+)$/.exec(path);
  if (sourceMatch) {
    let source;
    try {
      source = decodeURIComponent(sourceMatch[1]);
    } catch {
      return json({ ok: false, error: "malformed source name" }, 400);
    }
    if (!isHubSource(source)) {
      return json({ ok: false, error: "unknown hub source" }, 404);
    }
    const result = snapshot.sources[source];
    if (!result) {
      return json({ ok: false, error: "source was not present", ...freshness }, 502);
    }
    return json({ ...result, ...freshness });
  }

  if (path === `${HUB_PATH}/markets`) {
    const currency = (url.searchParams.get("currency") || "usd").trim().toLowerCase();
    const rawLimit = Number(url.searchParams.get("limit") || 25);
    const limit = Number.isInteger(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 500) : 25;
    const bisq = snapshot.sources.bisq;
    if (!bisq) {
      return json({ ok: false, error: "Bisq source was not present", ...freshness }, 502);
    }
    if (bisq.ok !== true) {
      return json({
        ok: false,
        asOf: String(snapshot.asOf),
        ...freshness,
        error: hubError(bisq.error),
        latencyMs: Number(bisq.latencyMs) || 0,
      });
    }
    const markets = Array.isArray(bisq.data)
      ? bisq.data
          .filter((market) => currency === "all" || quoteCode(market) === currency)
          .slice(0, limit)
      : [];
    return json({
      ok: true,
      asOf: String(snapshot.asOf),
      ...freshness,
      currency,
      limit,
      markets,
    });
  }

  if (path === HUB_PATH || path.startsWith(`${HUB_PATH}/`)) {
    return json({ ok: false, error: "not found" }, 404);
  }
  return null;
}

async function saveHubSnapshot(db, snapshot) {
  if (!db) return;
  const id = crypto.randomUUID();
  const asOf = String(snapshot.asOf || new Date().toISOString());
  const createdAt = new Date().toISOString();
  const statements = [
    db.prepare(
      "INSERT OR REPLACE INTO hub_snapshots (id, as_of, payload_json, created_at) VALUES (?, ?, ?, ?)",
    ).bind(id, asOf, JSON.stringify(snapshot), createdAt),
  ];

  for (const source of HUB_SOURCES) {
    const result = snapshot.sources?.[source];
    if (!result || typeof result !== "object") continue;
    const error = result.ok === true ? null : hubError(result.error);
    statements.push(
      db.prepare(
        "INSERT OR REPLACE INTO hub_source_status " +
          "(snapshot_id, source, ok, latency_ms, error_code, error_message) VALUES (?, ?, ?, ?, ?, ?)",
      ).bind(
        id,
        source,
        result.ok === true ? 1 : 0,
        Math.round(Number(result.latencyMs) || 0),
        error?.code ?? null,
        error?.message ?? null,
      ),
    );
  }

  const bisq = snapshot.sources?.bisq;
  if (bisq?.ok === true && Array.isArray(bisq.data)) {
    for (const market of bisq.data) {
      const quote = quoteCode(market);
      if (!quote || typeof market?.market !== "string") continue;
      statements.push(
        db.prepare(
          "INSERT OR REPLACE INTO bisq_markets " +
            "(snapshot_id, market, quote, bid, ask, spread_bps, quote_volume, two_sided) " +
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        ).bind(
          id,
          market.market,
          quote,
          market.bid ?? null,
          market.ask ?? null,
          market.spreadBps ?? null,
          market.quoteVolume ?? null,
          market.twoSided === true ? 1 : 0,
        ),
      );
    }
  }

  if (typeof db.batch === "function") {
    await db.batch(statements);
  } else {
    for (const statement of statements) await statement.run();
  }
}

// Runs from the cron trigger in wrangler.jsonc on a Wrangler clone. The Sites
// deploy manifest has no trigger field, so the same path is exposed as an
// authenticated POST for an external scheduler; the manifest stays unchanged.
// Without a URL or a DB binding there is nothing to capture, and the cron path
// stays a no-op instead of failing a scheduled run; the last good snapshot
// remains readable either way.
async function captureHub(env) {
  const base = typeof env?.HUB_API_URL === "string" ? env.HUB_API_URL.trim() : "";
  if (!base) return { ok: false, status: 503, error: "HUB_API_URL is not configured" };
  if (!env?.DB) return { ok: false, status: 503, error: "DB is not bound" };
  try {
    const response = await fetch(`${base.replace(/\/+$/, "")}${HUB_PATH}`, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok) {
      return { ok: false, status: 502, error: `upstream returned HTTP ${response.status}` };
    }
    const snapshot = await response.json();
    if (!snapshot || typeof snapshot !== "object" || !snapshot.sources
        || typeof snapshot.sources !== "object") {
      return { ok: false, status: 502, error: "upstream returned an invalid snapshot" };
    }
    await saveHubSnapshot(env.DB, snapshot);
    return { ok: true, status: 200, asOf: String(snapshot.asOf ?? "") };
  } catch {
    return { ok: false, status: 502, error: "hub capture failed" };
  }
}

async function scheduledHubCapture(event, env) {
  await captureHub(env);
  await cleanupAdvisorRows(env);
}

function hubCaptureAuthorized(request, env) {
  const expected = typeof env?.HUB_CAPTURE_TOKEN === "string"
    ? env.HUB_CAPTURE_TOKEN.trim()
    : "";
  if (expected.length < HUB_CAPTURE_MIN_TOKEN_CHARS) {
    return { ok: false, status: 503, error: "hub capture is not configured" };
  }
  const match = /^Bearer\s+(.+)$/i.exec(request.headers.get("authorization") || "");
  const provided = match ? match[1].trim() : "";
  if (!provided || !sameSecret(provided, expected)) {
    return { ok: false, status: 401, error: "unauthorized" };
  }
  return { ok: true };
}

async function hubCaptureRoute(request, env) {
  if (request.method !== "POST") {
    return json({ ok: false, error: "method not allowed" }, 405, { allow: "POST" });
  }
  const auth = hubCaptureAuthorized(request, env);
  if (!auth.ok) return json({ ok: false, error: auth.error }, auth.status);
  const result = await captureHub(env);
  // Sites has no cron field, so the capture workflow is the scheduled path that
  // also keeps the advisor tables from growing forever.
  await cleanupAdvisorRows(env);
  return json(
    result.ok ? { ok: true, asOf: result.asOf } : { ok: false, error: result.error },
    result.status,
  );
}

// One-shot schema bootstrap. Sites owns the D1 database and the deploy has no
// migration step, so this is how build/site-fiatlord.schema.sql reaches
// production. It takes the capture route's bearer, applies HUB_SCHEMA, reports
// the tables it can see, and -- when the body carries a "snapshot" -- writes
// that row through the same path a capture uses, so the read routes can be
// proven before a public hub exists.
async function hubMigrateRoute(request, env) {
  if (request.method !== "POST") {
    return json({ ok: false, error: "method not allowed" }, 405, { allow: "POST" });
  }
  const auth = hubCaptureAuthorized(request, env);
  if (!auth.ok) return json({ ok: false, error: auth.error }, auth.status);
  if (!env?.DB) return json({ ok: false, error: "DB is not bound" }, 503);

  if (declaredTooLarge(request, HUB_MIGRATE_MAX_BYTES)) {
    return json({ ok: false, error: "body is too large" }, 413);
  }
  const text = await request.text().catch(() => "");
  if (HUB_UTF8.encode(text).length > HUB_MIGRATE_MAX_BYTES) {
    return json({ ok: false, error: "body is too large" }, 413);
  }
  let payload = null;
  if (text.trim()) {
    try {
      payload = JSON.parse(text);
    } catch {
      return json({ ok: false, error: "body must be JSON" }, 400);
    }
  }
  const snapshot = payload?.snapshot;
  if (snapshot !== undefined
      && (!snapshot || typeof snapshot !== "object"
          || !snapshot.sources || typeof snapshot.sources !== "object")) {
    return json({ ok: false, error: "snapshot must carry a sources object" }, 400);
  }
  const asOf = snapshot ? hubSnapshotAsOf(snapshot.asOf) : null;
  if (snapshot && !asOf) {
    return json(
      { ok: false, error: "snapshot asOf is invalid or too far in the future" },
      400,
    );
  }

  try {
    const statements = HUB_SCHEMA.map((sql) => env.DB.prepare(sql));
    if (typeof env.DB.batch === "function") await env.DB.batch(statements);
    else for (const statement of statements) await statement.run();
  } catch {
    return json({ ok: false, error: "migration failed" }, 500);
  }

  const answer = { ok: true, statements: HUB_SCHEMA.length, tables: [] };
  try {
    const rows = await env.DB.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN " +
        "('price_snapshot','ai_advisor_rate','ai_advisor_budget','hub_snapshots','hub_source_status','bisq_markets','hub_events') ORDER BY name",
    ).all();
    answer.tables = (rows?.results || []).map((row) => String(row.name));
  } catch {
    // The table list is a report; the DDL above is the work.
  }

  if (snapshot) {
    try {
      await saveHubSnapshot(env.DB, { ...snapshot, asOf });
    } catch {
      return json({ ok: false, error: "snapshot write failed" }, 500);
    }
    answer.seededAsOf = asOf;
  }
  return json(answer);
}

async function pricesRoute(request, env, ctx) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return json({ ok: false, error: "method not allowed" }, 405);
  }

  // Only the documented values are accepted: a mistyped flag must not quietly
  // turn into an ordinary live answer that looks like the probe succeeded.
  const diag = new URL(request.url).searchParams.get("diag");
  if (diag !== null) {
    if (!DIAG_VALUES.includes(diag)) {
      return json(
        { ok: false, error: "unknown diag", accepted: DIAG_VALUES },
        400,
      );
    }
    return storedProbe(env, diag);
  }

  const age = lastSnapshot ? Date.now() - lastSnapshot.fetchedAt : Infinity;
  if (lastSnapshot && age >= 0 && age <= FRESH_MS) {
    return json({
      ok: true,
      prices: lastSnapshot.prices,
      missing: [],
      fetchedAt: lastSnapshot.fetchedAt,
      snapshot: mirrorState,
    });
  }

  const prices = await fetchUpstream();
  if (prices) {
    lastSnapshot = { prices, fetchedAt: Date.now() };
    mirror(env, ctx, lastSnapshot);
    return json({
      ok: true,
      prices,
      missing: [],
      fetchedAt: lastSnapshot.fetchedAt,
      snapshot: mirrorState,
    });
  }

  if (lastSnapshot) return carried(lastSnapshot);

  // No snapshot in this isolate: a cold start. The last good answer may still be
  // in storage, and a carried price from a few minutes ago is worth more to the
  // page than the simulated feed.
  const stored = await readSnapshot(env?.DB);
  if (stored) {
    lastSnapshot = stored;
    return carried(stored);
  }

  return json({ ok: false, error: "price feed unavailable", snapshot: mirrorState }, 502);
}

// A 200 and a 304 are both rewritten; redirects and error pages are not, since
// they must keep whatever caching the asset server already gave them.
//
// The 304 matters as much as the 200: a not-modified answer replaces the headers
// the browser has stored for that URL, and the host answers a conditional
// request for an asset with `public, max-age=0, must-revalidate`. Left alone,
// that downgrade erases the year that the first 200 granted, and every later
// visit -- and every reload of the dashboard -- goes back to revalidating a
// 974 kB bundle instead of using the copy already on disk.
function withCacheHeaders(response, path) {
  if (response.status !== 200 && response.status !== 304) return response;
  const headers = new Headers(response.headers);
  const type = (headers.get("content-type") || "").toLowerCase();
  const asset = path.startsWith(ASSET_PREFIX);
  if (response.status === 304) {
    // Only the asset lifetime is restated here; anything else keeps the host's
    // own revalidation answer rather than being relabelled.
    if (!asset) return response;
    headers.set("cache-control", IMMUTABLE_CACHE);
  } else if (type.includes("text/html")) {
    headers.set("cache-control", SHELL_CACHE);
  } else if (asset) {
    headers.set("cache-control", IMMUTABLE_CACHE);
  } else {
    return response;
  }
  // The shell and its assets are same-origin scripts; never let a browser guess
  // a type or leak the full URL as a referrer.
  headers.set("x-content-type-options", "nosniff");
  headers.set("referrer-policy", "strict-origin-when-cross-origin");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

// Verify each access token with Supabase Auth; never trust decoded JWT claims.
// A new client per request prevents sessions leaking between Worker requests.
export async function supabaseSessionRoute(request, env) {
  const reply = (body, status) => new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "private, no-store" },
  });
  if (request.method !== "GET") return reply({ ok: false, error: "method not allowed" }, 405);
  const match = /^Bearer ([^\s]+)$/i.exec(request.headers.get("authorization") || "");
  if (!match) return reply({ ok: false, error: "Supabase access token required" }, 401);
  if (!env?.SUPABASE_URL || !env?.SUPABASE_PUBLISHABLE_KEY) {
    return reply({ ok: false, error: "Supabase is not configured" }, 503);
  }
  try {
    const client = createClient(env.SUPABASE_URL, env.SUPABASE_PUBLISHABLE_KEY, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    });
    const { data, error } = await client.auth.getUser(match[1]);
    if (error) {
      const unavailable = !error.status || error.status >= 500;
      return reply({ ok: false, error: unavailable ? "Supabase Auth unavailable" : "Invalid Supabase access token" }, unavailable ? 502 : 401);
    }
    if (!data.user) return reply({ ok: false, error: "Invalid Supabase access token" }, 401);
    return reply({ ok: true, user: { id: data.user.id } }, 200);
  } catch {
    return reply({ ok: false, error: "Supabase Auth unavailable or misconfigured" }, 502);
  }
}

const SUPABASE_DATABASE_CACHE_MS = 15_000;
// One upstream check per configuration, reused briefly so public calls cannot
// spend the project's Data API quota. A changed URL or key is checked at once.
let supabaseDatabaseCache = null;

function supabaseDatabaseSettings(env) {
  const url = typeof env?.SUPABASE_URL === "string" ? env.SUPABASE_URL.trim() : "";
  const key = typeof env?.SUPABASE_SECRET_KEY === "string" ? env.SUPABASE_SECRET_KEY.trim() : "";
  if (!url || !key || !/^https?:\/\//i.test(url)) return null;
  return { url, key };
}

// Server-side Supabase client for Postgres through the Data API. The secret
// key bypasses Row Level Security, so it must stay in Worker secrets and must
// never be sent to a page. Returns null when the URL or key is missing.
export function supabaseDatabaseClient(env) {
  const settings = supabaseDatabaseSettings(env);
  if (!settings) return null;
  try {
    return createClient(settings.url, settings.key, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
      db: { retry: false, timeout: 8000 },
    });
  } catch {
    return null;
  }
}

// Check the Supabase database connection without returning data. PostgREST's
// OpenAPI description needs a secret key and a reachable Postgres database;
// the description is discarded so no table names or rows leave the Worker.
// `now` lets the checks cover the short cache without waiting.
export async function supabaseDatabaseRoute(request, env, now = Date.now()) {
  const privateHeaders = { "cache-control": "private, no-store" };
  if (request.method !== "GET") {
    return json({ ok: false, error: "method not allowed" }, 405, privateHeaders);
  }
  const settings = supabaseDatabaseSettings(env);
  const client = supabaseDatabaseClient(env);
  if (!settings || !client) {
    return json({ ok: false, error: "Supabase database is not configured" }, 503, privateHeaders);
  }
  const configId = `${settings.url}\u0000${settings.key}`;
  if (supabaseDatabaseCache && supabaseDatabaseCache.configId === configId) {
    const age = now - supabaseDatabaseCache.at;
    if (age >= 0 && age < SUPABASE_DATABASE_CACHE_MS) {
      return json(supabaseDatabaseCache.body, supabaseDatabaseCache.status, privateHeaders);
    }
  }
  const checkedAt = new Date(now).toISOString();
  let status;
  let body;
  try {
    const { error, status: upstreamStatus } = await client.getOpenApiSpec();
    if (error) {
      const rejected = upstreamStatus === 401 || upstreamStatus === 403;
      status = 502;
      body = {
        ok: false,
        error: rejected ? "Supabase database rejected the configured key" : "Supabase database unavailable",
        checkedAt,
      };
    } else {
      status = 200;
      body = { ok: true, database: { connected: true }, checkedAt };
    }
  } catch {
    status = 502;
    body = { ok: false, error: "Supabase database unavailable or misconfigured", checkedAt };
  }
  supabaseDatabaseCache = { configId, at: now, status, body };
  return json(body, status, privateHeaders);
}

// --- AI advisor --------------------------------------------------------------
//
// Read-only helper for the dashboard. It sends a short question plus the latest
// public prices and hub health to any OpenAI-compatible chat-completions API.
// The key stays in the Worker's environment and is never returned or logged;
// without AI_API_KEY the route answers 503 and the page says so.

const AI_ADVISOR_PATH = "/api/ai/advisor";
const AI_BODY_MAX_BYTES = 8 * 1024;
// One visitor can spend at most this many questions per minute. The window is
// kept in module scope, so it resets when an isolate is replaced; that is a
// simple abuse guard, not a durable billing control.
const AI_RATE_LIMIT_MAX = 10;
const AI_RATE_LIMIT_WINDOW_MS = 60_000;
const AI_RATE_SALT_DEFAULT = "fiatlord-ai-rate-v1";
const AI_DAILY_BUDGET_DEFAULT = 200;
const advisorHits = new Map();
let advisorBudgetMemory = { day: null, count: 0 };

function advisorClient(request) {
  const direct = request.headers.get("cf-connecting-ip");
  if (typeof direct === "string" && direct.trim()) return direct.trim();
  const forwarded = request.headers.get("x-forwarded-for");
  if (typeof forwarded === "string" && forwarded.trim()) {
    return forwarded.split(",")[0].trim() || "unknown";
  }
  return "unknown";
}

// The database never needs the visitor's IP address, only a stable key for the
// same person across isolates. HMAC with the deployment salt keeps the raw IP
// out of D1 while still giving every isolate the same key.
async function advisorClientKey(request, env) {
  const ip = advisorClient(request);
  const configured = typeof env?.AI_RATE_SALT === "string" ? env.AI_RATE_SALT.trim() : "";
  const salt = configured || AI_RATE_SALT_DEFAULT;
  const key = await crypto.subtle.importKey(
    "raw",
    HUB_UTF8.encode(salt),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign("HMAC", key, HUB_UTF8.encode(ip));
  return [...new Uint8Array(signature)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

// D1 copy of the same limit. The upsert increments the row and returns the new
// count in one statement, so two isolates answering the same visitor cannot
// both read the old count and let the 10th and 11th requests through.
const AI_RATE_UPSERT =
  "INSERT INTO ai_advisor_rate (client, window_start, count) VALUES (?, ?, 1) " +
  "ON CONFLICT(client) DO UPDATE SET " +
  "count = CASE WHEN excluded.window_start - ai_advisor_rate.window_start >= ? " +
  "THEN 1 ELSE ai_advisor_rate.count + 1 END, " +
  "window_start = CASE WHEN excluded.window_start - ai_advisor_rate.window_start >= ? " +
  "THEN excluded.window_start ELSE ai_advisor_rate.window_start END " +
  "RETURNING count, window_start";
let aiRateSchemaReady = null;
function aiRateSchema(db) {
  if (!aiRateSchemaReady) {
    aiRateSchemaReady = db.prepare(AI_RATE_CREATE).run().catch((error) => {
      aiRateSchemaReady = null;
      throw error;
    });
  }
  return aiRateSchemaReady;
}

async function advisorSharedLimited(db, client, now) {
  await aiRateSchema(db);
  const row = await db.prepare(AI_RATE_UPSERT)
    .bind(client, now, AI_RATE_LIMIT_WINDOW_MS, AI_RATE_LIMIT_WINDOW_MS)
    .first();
  const count = Number(row?.count);
  const windowStart = Number(row?.window_start);
  if (!Number.isFinite(count) || !Number.isFinite(windowStart)) {
    throw new Error("rate row unreadable");
  }
  if (count > AI_RATE_LIMIT_MAX) {
    const waitMs = Math.max(1_000, windowStart + AI_RATE_LIMIT_WINDOW_MS - now);
    return Math.ceil(waitMs / 1000);
  }
  return 0;
}

// Returns 0 when the request is allowed, or the seconds to wait when it is not.
function advisorLimited(client, now) {
  const cutoff = now - AI_RATE_LIMIT_WINDOW_MS;
  const recent = (advisorHits.get(client) || []).filter((time) => time > cutoff);
  if (recent.length >= AI_RATE_LIMIT_MAX) {
    advisorHits.set(client, recent);
    const waitMs = Math.max(1_000, recent[0] + AI_RATE_LIMIT_WINDOW_MS - now);
    return Math.ceil(waitMs / 1000);
  }
  recent.push(now);
  advisorHits.set(client, recent);
  if (advisorHits.size > 10_000) {
    for (const [key, times] of advisorHits) {
      if (!times.length || times[times.length - 1] <= cutoff) advisorHits.delete(key);
      if (advisorHits.size <= 10_000) break;
    }
  }
  return 0;
}

// One statement increments the UTC day's shared counter and returns the new
// count, so concurrent requests from different IPs cannot all pass on the same
// remaining budget.
const AI_BUDGET_UPSERT =
  "INSERT INTO ai_advisor_budget (day, count) VALUES (?, 1) " +
  "ON CONFLICT(day) DO UPDATE SET count = ai_advisor_budget.count + 1 " +
  "RETURNING count";
const AI_RATE_CLEANUP = "DELETE FROM ai_advisor_rate WHERE window_start <= ?";
const AI_BUDGET_CLEANUP = "DELETE FROM ai_advisor_budget WHERE day < ?";
let aiBudgetSchemaReady = null;
function aiBudgetSchema(db) {
  if (!aiBudgetSchemaReady) {
    aiBudgetSchemaReady = db.prepare(AI_BUDGET_CREATE).run().catch((error) => {
      aiBudgetSchemaReady = null;
      throw error;
    });
  }
  return aiBudgetSchemaReady;
}

async function advisorSharedBudget(db, day) {
  await aiBudgetSchema(db);
  const row = await db.prepare(AI_BUDGET_UPSERT).bind(day).first();
  const count = Number(row?.count);
  if (!Number.isFinite(count)) throw new Error("budget row unreadable");
  return count;
}

function advisorMemoryBudget(day) {
  if (advisorBudgetMemory.day !== day) advisorBudgetMemory = { day, count: 0 };
  advisorBudgetMemory.count += 1;
  return advisorBudgetMemory.count;
}

// Runs from the cron trigger and the authenticated capture route (the Sites
// schedule). It removes rate rows whose window has ended and budget rows from
// earlier UTC days, so neither table grows without limit.
async function cleanupAdvisorRows(env, now = Date.now()) {
  const db = env?.DB;
  if (!db) return { ok: false, skipped: "no DB binding" };
  const cutoff = now - AI_RATE_LIMIT_WINDOW_MS;
  const today = new Date(now).toISOString().slice(0, 10);
  try {
    await aiRateSchema(db);
    await aiBudgetSchema(db);
    const rate = await db.prepare(AI_RATE_CLEANUP).bind(cutoff).run();
    const budget = await db.prepare(AI_BUDGET_CLEANUP).bind(today).run();
    return {
      ok: true,
      rate: Number(rate?.meta?.changes ?? rate?.changes ?? 0),
      budget: Number(budget?.meta?.changes ?? budget?.changes ?? 0),
    };
  } catch (error) {
    return { ok: false, error: message(error) };
  }
}

function aiDailyBudget(env) {
  const raw = env?.AI_DAILY_BUDGET;
  const parsed = typeof raw === "number" ? raw : Number(String(raw ?? "").trim());
  return Number.isInteger(parsed) && parsed > 0 ? parsed : AI_DAILY_BUDGET_DEFAULT;
}

function aiSettings(env) {
  return advisorSettings(env ?? {});
}

async function advisorContext(env) {
  const context = { site: "FiatLord dashboard" };
  // A fresh isolate starts with no prices in memory. Read the recent snapshot
  // from D1 so the advisor can still answer price questions after a restart.
  const snapshot = lastSnapshot || (env?.DB ? await readSnapshot(env.DB) : null);
  if (snapshot) {
    context.prices = snapshot.prices;
    context.pricesFetchedAt = new Date(snapshot.fetchedAt).toISOString();
  } else {
    context.prices = "unavailable";
  }
  const hub = await latestHub(env?.DB);
  if (hub.state === "present") {
    context.hubAsOf = hub.asOf;
    context.hub = hubHealth(hub.snapshot);
  } else {
    context.hub = "unavailable";
  }
  return context;
}

async function aiAdvisorRoute(request, env) {
  if (request.method !== "POST") {
    return json({ ok: false, error: "method not allowed" }, 405, { allow: "POST" });
  }
  const cfg = aiSettings(env);
  if (!cfg.key) {
    return json({ ok: false, error: "AI advisor is not configured" }, 503);
  }
  if (declaredTooLarge(request, AI_BODY_MAX_BYTES)) {
    return json({ ok: false, error: "request body is too large" }, 413);
  }
  const text = await request.text().catch(() => "");
  if (HUB_UTF8.encode(text).length > AI_BODY_MAX_BYTES) {
    return json({ ok: false, error: "request body is too large" }, 413);
  }
  let payload;
  try {
    payload = text.trim() ? JSON.parse(text) : null;
  } catch {
    return json({ ok: false, error: "body must be JSON" }, 400);
  }
  const question = typeof payload?.question === "string" ? payload.question.trim() : "";
  if (!question) return json({ ok: false, error: "question is required" }, 400);
  if (question.length > AI_QUESTION_MAX_CHARS) {
    return json(
      { ok: false, error: `question must be ${AI_QUESTION_MAX_CHARS} characters or fewer` },
      400,
    );
  }

  const now = Date.now();
  const client = await advisorClientKey(request, env);
  let waitSeconds = 0;
  if (env?.DB) {
    try {
      waitSeconds = await advisorSharedLimited(env.DB, client, now);
    } catch {
      // A missing or broken database must not disable the limit entirely.
      waitSeconds = advisorLimited(client, now);
    }
  } else {
    waitSeconds = advisorLimited(client, now);
  }
  if (waitSeconds > 0) {
    const error = `Too many AI advisor requests. Try again in ${waitSeconds} seconds.`;
    return json({ ok: false, error, retryAfter: waitSeconds }, 429, {
      "retry-after": String(waitSeconds),
    });
  }

  const day = new Date(now).toISOString().slice(0, 10);
  const budgetLimit = aiDailyBudget(env);
  let usedToday = 0;
  if (env?.DB) {
    try {
      usedToday = await advisorSharedBudget(env.DB, day);
    } catch {
      usedToday = advisorMemoryBudget(day);
    }
  } else {
    usedToday = advisorMemoryBudget(day);
  }
  if (usedToday > budgetLimit) {
    const resetMs = Date.parse(`${day}T00:00:00.000Z`) + 86_400_000;
    const retryAfter = Math.max(1, Math.ceil((resetMs - now) / 1000));
    return json(
      {
        ok: false,
        error: "The AI advisor has reached its daily budget. Try again tomorrow (UTC).",
        retryAfter,
        resetsAt: new Date(resetMs).toISOString(),
      },
      429,
      { "retry-after": String(retryAfter) },
    );
  }

  const context = await advisorContext(env);
  const advisor = new AiAdvisor(cfg, { userAgent: "fiatlord-dashboard/1.0" });
  let reply;
  try {
    reply = await advisor.ask(question, context);
  } catch (error) {
    if (error?.code === "advisor_empty") {
      return json({ ok: false, error: "AI advisor returned an empty answer" }, 502);
    }
    return json({ ok: false, error: "AI advisor could not answer" }, 502);
  }
  const snapshotTimes = {
    pricesAt: context.pricesFetchedAt || null,
    hubAt: context.hubAsOf || null,
  };
  return json({
    ok: true,
    answer: reply.answer,
    model: reply.model,
    snapshotTimes,
  });
}

export default {
  async fetch(request, env, ctx) {
    const { pathname } = new URL(request.url);
    // Matched case-insensitively: the dashboard's own calls are lower case, but
    // /API/coinspot/sell would otherwise fall past both branches and be answered
    // with the shell and a 200, which is the exact failure the branches exist to
    // prevent. Anything spelled as an /api path gets an /api answer.
    const path = pathname.toLowerCase();
    if (path === "/api/supabase/session" || path === "/api/supabase/session/") {
      return supabaseSessionRoute(request, env);
    }
    if (path === "/api/supabase/database" || path === "/api/supabase/database/") {
      return supabaseDatabaseRoute(request, env);
    }
    if (path === HEALTH_PATH || path === `${HEALTH_PATH}/`) {
      try {
        return await healthRoute(request, env);
      } catch {
        return json({ ok: false, error: "internal error" }, 500);
      }
    }
    if (path === VERSION_PATH || path === `${VERSION_PATH}/`) {
      try {
        return await versionRoute(request, env);
      } catch {
        return json({ ok: false, error: "internal error" }, 500);
      }
    }
    if (path === PRICES_PATH || path === `${PRICES_PATH}/`) {
      try {
        return await pricesRoute(request, env, ctx);
      } catch {
        return json({ ok: false, error: "internal error" }, 500);
      }
    }
    if (path === NETWORKS_PATH || path === `${NETWORKS_PATH}/`) {
      try {
        return await networksRoute(request);
      } catch {
        return json({ ok: false, error: "internal error" }, 500);
      }
    }
    if (path === HUB_CAPTURE_PATH || path === `${HUB_CAPTURE_PATH}/`) {
      try {
        return await hubCaptureRoute(request, env);
      } catch {
        return json({ ok: false, error: "internal error" }, 500);
      }
    }
    if (path === HUB_MIGRATE_PATH || path === `${HUB_MIGRATE_PATH}/`) {
      try {
        return await hubMigrateRoute(request, env);
      } catch {
        return json({ ok: false, error: "internal error" }, 500);
      }
    }
    if (path === HUB_PATH || path.startsWith(`${HUB_PATH}/`)) {
      try {
        const answer = await hubRoute(request, env, path.replace(/\/+$/, ""));
        if (answer) return answer;
      } catch {
        return json({ ok: false, error: "internal error" }, 500);
      }
    }
    if (path === AI_ADVISOR_PATH || path === `${AI_ADVISOR_PATH}/`) {
      try {
        return await aiAdvisorRoute(request, env);
      } catch {
        return json({ ok: false, error: "internal error" }, 500);
      }
    }
    if (path === "/api" || path.startsWith(API_PREFIX)) {
      return json(
        { ok: false, error: UNIMPLEMENTED_ERROR, reason: UNIMPLEMENTED_REASON },
        501,
      );
    }
    return withCacheHeaders(await env.ASSETS.fetch(request), path);
  },

  async scheduled(event, env) {
    return scheduledHubCapture(event, env);
  },
};
