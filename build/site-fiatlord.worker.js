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
//
// /api/admin/* is the only authenticated surface: POST /login, GET /session,
// POST /logout. It stays disabled (503) until the environment supplies a salted
// PBKDF2 password hash and a separate session-signing secret. There is no
// built-in identity, password, or fallback: an unconfigured host cannot be
// entered by guessing a hardcoded value.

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
const WORKER_ID = "a86f49e2be68";
const VERSION_PATH = "/api/version";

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
const HUB_CAPTURE_MIN_TOKEN_CHARS = 32;
const HUB_SOURCES = ["bitcoin", "bisq", "p2pool", "ord", "monero", "blink"];
const HUB_LATEST_SQL =
  "SELECT id, as_of, payload_json FROM hub_snapshots ORDER BY as_of DESC, created_at DESC LIMIT 1";

// build/site-fiatlord.schema.sql, statement for statement. The worker has no
// filesystem and the Sites deploy has no migration step, so the DDL the migrate
// route applies has to travel in the bundle; build/check_site_worker.mjs compares
// this list with that file after normalising whitespace, so editing one without
// the other fails the staging check instead of leaving the database stale. Every
// statement is IF NOT EXISTS, which is what makes a second run a no-op.
export const HUB_SCHEMA = [
  SNAPSHOT_CREATE,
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
      ...headers,
    },
  });
}

// --- admin authorization ----------------------------------------------------
//
// The admin surface is deliberately small and stateless on the server: a login
// proves knowledge of a password whose salted PBKDF2 hash is in the environment,
// and the resulting session is an HMAC-signed cookie. Nothing here trusts a
// caller-supplied identity, a page flag, or a claim about who someone is.
//
// Required environment variables:
//   ADMIN_PASSWORD_HASH       base64url PBKDF2-SHA256(password, salt, 100000)
//   ADMIN_PASSWORD_SALT       base64url random salt, at least 16 bytes
//   ADMIN_SESSION_SECRET      base64url random HMAC key, at least 32 bytes
// Optional: ADMIN_SESSION_TTL_SECONDS (60..86400, default 28800).
//
// An unset or malformed value disables the surface with a 503; there is no
// built-in credential to fall back to.
const ADMIN_LOGIN_PATH = "/api/admin/login";
const ADMIN_SESSION_PATH = "/api/admin/session";
const ADMIN_LOGOUT_PATH = "/api/admin/logout";
const ADMIN_COOKIE = "__Host-fiatlord_admin";
const ADMIN_SESSION_PREFIX = "v1";
const ADMIN_PBKDF2_ITERATIONS = 100_000;
const ADMIN_HASH_BYTES = 32;
const ADMIN_SALT_BYTES = 16;
const ADMIN_SECRET_BYTES = 32;
const ADMIN_DEFAULT_TTL_SECONDS = 8 * 60 * 60;
const ADMIN_MAX_BODY_BYTES = 4_096;
const ADMIN_MAX_PASSWORD_CHARS = 256;
const ADMIN_UTF8 = new TextEncoder();

function base64Url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(text) {
  if (typeof text !== "string" || !/^[A-Za-z0-9_-]*$/.test(text)) return null;
  try {
    const padded = text.replace(/-/g, "+").replace(/_/g, "/") +
      "=".repeat((4 - (text.length % 4)) % 4);
    const binary = atob(padded);
    return Uint8Array.from(binary, (character) => character.charCodeAt(0));
  } catch {
    return null;
  }
}

function equalBytes(left, right) {
  if (!left || !right || left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index += 1) {
    difference |= left[index] ^ right[index];
  }
  return difference === 0;
}

function adminConfig(env) {
  const hash = fromBase64Url(env?.ADMIN_PASSWORD_HASH);
  const salt = fromBase64Url(env?.ADMIN_PASSWORD_SALT);
  const secret = fromBase64Url(env?.ADMIN_SESSION_SECRET);
  if (!hash || hash.length !== ADMIN_HASH_BYTES) return null;
  if (!salt || salt.length < ADMIN_SALT_BYTES) return null;
  if (!secret || secret.length < ADMIN_SECRET_BYTES) return null;
  const requested = Number(env?.ADMIN_SESSION_TTL_SECONDS);
  const ttl = Number.isInteger(requested) && requested >= 60 && requested <= 86_400
    ? requested
    : ADMIN_DEFAULT_TTL_SECONDS;
  return { hash, salt, secret, ttl };
}

async function passwordHash(password, salt) {
  const key = await crypto.subtle.importKey(
    "raw",
    ADMIN_UTF8.encode(password),
    "PBKDF2",
    false,
    ["deriveBits"],
  );
  const bits = await crypto.subtle.deriveBits(
    {
      name: "PBKDF2",
      hash: "SHA-256",
      salt,
      iterations: ADMIN_PBKDF2_ITERATIONS,
    },
    key,
    ADMIN_HASH_BYTES * 8,
  );
  return new Uint8Array(bits);
}

async function verifyAdminPassword(password, config) {
  if (typeof password !== "string" || password.length === 0 ||
      password.length > ADMIN_MAX_PASSWORD_CHARS) return false;
  return equalBytes(await passwordHash(password, config.salt), config.hash);
}

async function signSession(secret, payload) {
  const key = await crypto.subtle.importKey(
    "raw",
    secret,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return new Uint8Array(
    await crypto.subtle.sign("HMAC", key, ADMIN_UTF8.encode(payload)),
  );
}

async function issueAdminSession(config, now = Date.now()) {
  const expiresAt = Math.floor(now / 1000) + config.ttl;
  const nonce = base64Url(crypto.getRandomValues(new Uint8Array(16)));
  const payload = `${ADMIN_SESSION_PREFIX}.${expiresAt}.${nonce}`;
  const signature = base64Url(await signSession(config.secret, payload));
  return { token: `${payload}.${signature}`, expiresAt: expiresAt * 1000 };
}

async function verifyAdminSession(token, config, now = Date.now()) {
  if (!config || typeof token !== "string") return null;
  const parts = token.split(".");
  if (parts.length !== 4 || parts[0] !== ADMIN_SESSION_PREFIX) return null;
  const expiresAt = Number(parts[1]);
  if (!Number.isInteger(expiresAt) || expiresAt <= Math.floor(now / 1000)) return null;
  const signature = fromBase64Url(parts[3]);
  if (!signature) return null;
  const expected = await signSession(config.secret, `${parts[0]}.${parts[1]}.${parts[2]}`);
  if (!equalBytes(signature, expected)) return null;
  return { admin: true, expiresAt: expiresAt * 1000 };
}

function cookieValue(request, name) {
  const header = request.headers.get("cookie") || "";
  for (const part of header.split(";")) {
    const separator = part.indexOf("=");
    if (separator < 0) continue;
    if (part.slice(0, separator).trim() === name) {
      return part.slice(separator + 1).trim();
    }
  }
  return null;
}

function sameOrigin(request) {
  const origin = request.headers.get("origin");
  if (origin === null) return true;
  try {
    return new URL(origin).origin === new URL(request.url).origin;
  } catch {
    return false;
  }
}

function adminCookie(token, maxAge) {
  return `${ADMIN_COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAge}`;
}

function clearAdminCookie() {
  return `${ADMIN_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`;
}

async function readAdminJson(request) {
  const type = (request.headers.get("content-type") || "").toLowerCase();
  if (!type.startsWith("application/json")) {
    return { response: json({ ok: false, error: "content-type must be application/json" }, 415) };
  }
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > ADMIN_MAX_BODY_BYTES) {
    return { response: json({ ok: false, error: "request body too large" }, 413) };
  }
  const text = await request.text();
  if (text.length > ADMIN_MAX_BODY_BYTES) {
    return { response: json({ ok: false, error: "request body too large" }, 413) };
  }
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    return { response: json({ ok: false, error: "request body must be JSON" }, 400) };
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { response: json({ ok: false, error: "request body must be a JSON object" }, 400) };
  }
  return { body };
}

async function adminRoute(request, env) {
  const path = new URL(request.url).pathname.toLowerCase().replace(/\/+$/, "");
  const config = adminConfig(env);
  if (!config) {
    return json({ ok: false, error: "admin authentication is not configured" }, 503);
  }

  if (path === ADMIN_LOGIN_PATH) {
    if (request.method !== "POST") {
      return json({ ok: false, error: "method not allowed" }, 405, { allow: "POST" });
    }
    if (!sameOrigin(request)) {
      return json({ ok: false, error: "cross-origin admin request" }, 403);
    }
    const parsed = await readAdminJson(request);
    if (parsed.response) return parsed.response;
    if (!(await verifyAdminPassword(parsed.body.password, config))) {
      return json({ ok: false, error: "invalid credentials" }, 401);
    }
    const session = await issueAdminSession(config);
    return json(
      { ok: true, admin: true, expiresAt: session.expiresAt },
      200,
      { "set-cookie": adminCookie(session.token, config.ttl) },
    );
  }

  if (path === ADMIN_SESSION_PATH) {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return json({ ok: false, error: "method not allowed" }, 405, { allow: "GET, HEAD" });
    }
    const session = await verifyAdminSession(
      cookieValue(request, ADMIN_COOKIE),
      config,
    );
    if (!session) {
      return json({ ok: false, error: "admin authentication required" }, 401);
    }
    return json({ ok: true, ...session });
  }

  if (path === ADMIN_LOGOUT_PATH) {
    if (request.method !== "POST") {
      return json({ ok: false, error: "method not allowed" }, 405, { allow: "POST" });
    }
    if (!sameOrigin(request)) {
      return json({ ok: false, error: "cross-origin admin request" }, 403);
    }
    return json({ ok: true }, 200, { "set-cookie": clearAdminCookie() });
  }

  return json({ ok: false, error: "not found" }, 404);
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
    return { state: "present", snapshot, asOf: String(row.as_of || snapshot.asOf) };
  } catch (error) {
    return { state: "failed", error: message(error) };
  }
}

function hubUnavailable(read) {
  const error =
    read.state === "unbound" ? "no database binding"
      : read.state === "failed" ? `hub snapshot read failed: ${read.error}`
      : read.state === "unreadable" ? "hub snapshot is unreadable"
      : "no hub snapshot";
  return json({ ok: false, error }, 502);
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
  return new Response(method === "HEAD" ? null : upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: responseHeaders,
  });
}

async function hubRoute(request, env, path) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return json({ ok: false, error: "method not allowed" }, 405, { allow: "GET, HEAD" });
  }

  const url = new URL(request.url);
  const read = await latestHub(env?.DB);
  if (read.state !== "present") return hubUnavailable(read);
  const snapshot = read.snapshot;

  // /api/hub/snapshot is the same answer under the name the runbook and the
  // 502 that an empty database produces both use; /api/hub stays the documented
  // path the page reads.
  if (path === HUB_PATH || path === `${HUB_PATH}/snapshot`) {
    return json(snapshot);
  }

  if (path === `${HUB_PATH}/health`) {
    return json(hubHealth(snapshot));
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
    if (!result) return json({ ok: false, error: "source was not present" }, 502);
    return json(result);
  }

  if (path === `${HUB_PATH}/markets`) {
    const currency = (url.searchParams.get("currency") || "usd").trim().toLowerCase();
    const rawLimit = Number(url.searchParams.get("limit") || 25);
    const limit = Number.isInteger(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 500) : 25;
    const bisq = snapshot.sources.bisq;
    if (!bisq) return json({ ok: false, error: "Bisq source was not present" }, 502);
    if (bisq.ok !== true) {
      return json({
        ok: false,
        asOf: String(snapshot.asOf),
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
  if (!provided || !equalBytes(ADMIN_UTF8.encode(provided), ADMIN_UTF8.encode(expected))) {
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

  const text = await request.text().catch(() => "");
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
        "('price_snapshot','hub_snapshots','hub_source_status','bisq_markets','hub_events') ORDER BY name",
    ).all();
    answer.tables = (rows?.results || []).map((row) => String(row.name));
  } catch {
    // The table list is a report; the DDL above is the work.
  }

  if (snapshot) {
    try {
      await saveHubSnapshot(env.DB, snapshot);
    } catch {
      return json({ ok: false, error: "snapshot write failed" }, 500);
    }
    answer.seededAsOf = String(snapshot.asOf ?? "");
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
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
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
    if (path === "/api/admin" || path.startsWith("/api/admin/")) {
      try {
        return await adminRoute(request, env);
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
