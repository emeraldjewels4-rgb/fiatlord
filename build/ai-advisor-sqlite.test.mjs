// Real SQLite checks for the AI advisor rate-limit and daily-budget SQL.
//
// build/check_site_worker.mjs stubs D1 with JavaScript approximations. A SQL
// change that only works in that stub would pass those checks and fail on D1.
// This file runs the Worker's actual statements through Node's built-in
// node:sqlite, including the RETURNING upserts and the concurrent 10th/11th
// requests.
//
//     npm run test:advisor:sqlite
//     node --test build/ai-advisor-sqlite.test.mjs

import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";

import { HUB_SCHEMA } from "./site-fiatlord.worker.js";

const realFetch = globalThis.fetch;
const realNow = Date.now;
let loads = 0;

async function freshWorker() {
  loads += 1;
  const mod = await import(`./site-fiatlord.worker.js?sqlite=${loads}`);
  return mod.default;
}

function freshDatabase() {
  const sqlite = new DatabaseSync(":memory:");
  // Apply the shipped schema too, so the D1 and schema files stay valid SQL.
  for (const sql of HUB_SCHEMA) sqlite.exec(sql);
  return sqlite;
}

function d1(sqlite) {
  const calls = [];
  const db = {
    prepare(sql) {
      const entry = { sql, args: [] };
      calls.push(entry);
      const statement = {
        bind(...args) {
          entry.args = args;
          return statement;
        },
        async run() {
          const result = sqlite.prepare(sql).run(...entry.args);
          return { success: true, meta: { changes: Number(result.changes) } };
        },
        async first() {
          return sqlite.prepare(sql).get(...entry.args) ?? null;
        },
      };
      return statement;
    },
  };
  return { db, calls };
}

function ask(worker, env, ip, question = "hello") {
  return worker.fetch(
    new Request("https://fiatlord.example/api/ai/advisor", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "cf-connecting-ip": ip,
      },
      body: JSON.stringify({ question }),
    }),
    env,
    {},
  );
}

function answerFetch(counter) {
  globalThis.fetch = async () => {
    counter.upstream += 1;
    return new Response(
      JSON.stringify({ choices: [{ message: { content: "SQLite answer." } }] }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };
}

test("rate-limit upsert works in real SQLite and blocks concurrent 10th/11th requests", async () => {
  const fixedNow = Date.UTC(2026, 11, 18, 12, 0, 0);
  Date.now = () => fixedNow;
  const sqlite = freshDatabase();
  const { db, calls } = d1(sqlite);
  const worker = await freshWorker();
  const counter = { upstream: 0 };
  answerFetch(counter);
  const env = { DB: db, AI_API_KEY: "test-key", AI_RATE_SALT: "test-salt" };
  try {
    const statuses = [];
    for (let index = 0; index < 9; index += 1) {
      const res = await ask(worker, env, "203.0.113.9");
      statuses.push(res.status);
    }
    const pair = await Promise.all([
      ask(worker, env, "203.0.113.9"),
      ask(worker, env, "203.0.113.9"),
    ]);
    statuses.push(...pair.map((res) => res.status));

    assert.equal(statuses.filter((status) => status === 200).length, 10);
    assert.equal(statuses.filter((status) => status === 429).length, 1);
    assert.equal(counter.upstream, 10);

    const limited = pair.find((res) => res.status === 429);
    assert.equal(limited.headers.get("retry-after"), "60");
    assert.deepEqual(await limited.json(), {
      ok: false,
      error: "Too many AI advisor requests. Try again in 60 seconds.",
      retryAfter: 60,
    });

    const rows = sqlite
      .prepare("SELECT client, window_start, count FROM ai_advisor_rate")
      .all();
    const expected = createHmac("sha256", "test-salt").update("203.0.113.9").digest("hex");
    assert.equal(rows.length, 1);
    assert.equal(rows[0].client, expected);
    assert.notEqual(rows[0].client, "203.0.113.9");
    assert.equal(rows[0].window_start, fixedNow);
    assert.equal(rows[0].count, 11);
    assert.equal(
      calls.some((call) => /INSERT INTO ai_advisor_rate/.test(call.sql) &&
        /RETURNING count, window_start/.test(call.sql)),
      true,
    );
  } finally {
    globalThis.fetch = realFetch;
    Date.now = realNow;
  }
});

test("daily-budget upsert works in real SQLite across different visitors and UTC days", async () => {
  let now = Date.UTC(2026, 11, 18, 12, 0, 0);
  Date.now = () => now;
  const sqlite = freshDatabase();
  const { db, calls } = d1(sqlite);
  const worker = await freshWorker();
  const counter = { upstream: 0 };
  answerFetch(counter);
  const env = {
    DB: db,
    AI_API_KEY: "test-key",
    AI_RATE_SALT: "test-salt",
    AI_DAILY_BUDGET: "2",
  };
  try {
    const invalid = await ask(worker, env, "203.0.113.1", "");
    assert.equal(invalid.status, 400);

    assert.equal((await ask(worker, env, "203.0.113.1")).status, 200);
    assert.equal((await ask(worker, env, "203.0.113.2")).status, 200);
    assert.equal(counter.upstream, 2);

    const limited = await ask(worker, env, "203.0.113.3");
    assert.equal(limited.status, 429);
    assert.equal(limited.headers.get("retry-after"), "43200");
    assert.deepEqual(await limited.json(), {
      ok: false,
      error: "The AI advisor has reached its daily budget. Try again tomorrow (UTC).",
      retryAfter: 43200,
      resetsAt: "2026-12-19T00:00:00.000Z",
    });
    assert.equal(counter.upstream, 2);

    let rows = sqlite
      .prepare("SELECT day, count FROM ai_advisor_budget ORDER BY day")
      .all()
      .map((row) => ({ ...row }));
    assert.deepEqual(rows, [{ day: "2026-12-18", count: 3 }]);
    assert.equal(
      calls.some((call) => /INSERT INTO ai_advisor_budget/.test(call.sql) &&
        /RETURNING count/.test(call.sql)),
      true,
    );

    now += 86_400_000;
    assert.equal((await ask(worker, env, "203.0.113.3")).status, 200);
    assert.equal(counter.upstream, 3);
    rows = sqlite
      .prepare("SELECT day, count FROM ai_advisor_budget ORDER BY day")
      .all()
      .map((row) => ({ ...row }));
    assert.deepEqual(rows, [
      { day: "2026-12-18", count: 3 },
      { day: "2026-12-19", count: 1 },
    ]);
  } finally {
    globalThis.fetch = realFetch;
    Date.now = realNow;
  }
});

test("scheduled cleanup removes old advisor rows and keeps current ones in real SQLite", async () => {
  const fixedNow = Date.UTC(2026, 11, 18, 12, 0, 0);
  Date.now = () => fixedNow;
  const sqlite = freshDatabase();
  const { db } = d1(sqlite);
  const worker = await freshWorker();
  sqlite.prepare("INSERT INTO ai_advisor_rate (client, window_start, count) VALUES (?, ?, ?)")
    .run("expired", fixedNow - 60_000, 4);
  sqlite.prepare("INSERT INTO ai_advisor_rate (client, window_start, count) VALUES (?, ?, ?)")
    .run("current", fixedNow - 30_000, 2);
  sqlite.prepare("INSERT INTO ai_advisor_budget (day, count) VALUES (?, ?)")
    .run("2026-12-17", 7);
  sqlite.prepare("INSERT INTO ai_advisor_budget (day, count) VALUES (?, ?)")
    .run("2026-12-18", 4);
  const realFetch = globalThis.fetch;
  let fetched = 0;
  globalThis.fetch = async () => {
    fetched += 1;
    throw new Error("scheduled cleanup without a hub URL must not fetch");
  };
  try {
    await worker.scheduled({}, { DB: db });
    assert.equal(fetched, 0);
    const rates = sqlite
      .prepare("SELECT client, window_start, count FROM ai_advisor_rate ORDER BY client")
      .all()
      .map((row) => ({ ...row }));
    assert.deepEqual(rates, [{ client: "current", window_start: fixedNow - 30_000, count: 2 }]);
    const budgets = sqlite
      .prepare("SELECT day, count FROM ai_advisor_budget ORDER BY day")
      .all()
      .map((row) => ({ ...row }));
    assert.deepEqual(budgets, [{ day: "2026-12-18", count: 4 }]);
  } finally {
    globalThis.fetch = realFetch;
    Date.now = realNow;
  }
});

