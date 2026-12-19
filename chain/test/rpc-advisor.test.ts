import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import {
  ADVISOR_DAILY_BUDGET_FILE,
  AdvisorDailyBudgetStore,
} from "../src/advisor-budget.ts";
import { ChainError } from "../src/errors.ts";
import { AUD_STATE_FILE } from "../src/aud-liquidity.ts";
import {
  AI_SYSTEM_PROMPT,
  advisorSettings,
  createAiAdvisor,
} from "../src/advisor.mjs";
import { startNode } from "../src/node.ts";
import { newWallet, silentLogger, testConfig } from "./helpers.ts";

async function getJson<T>(url: string): Promise<T> {
  const response = await fetch(url);
  assert.equal(response.status, 200, `GET ${url} returned ${response.status}`);
  return (await response.json()) as T;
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

test("advisor settings share the dashboard names and the request keeps the key private", async () => {
  assert.equal(advisorSettings({ OPENAI_API_KEY: "fallback-key" }).key, "fallback-key");
  assert.equal(advisorSettings({}).base, "https://api.openai.com/v1");
  assert.equal(advisorSettings({}).model, "gpt-4o-mini");

  const calls: { url: string; init: RequestInit }[] = [];
  const advisor = createAiAdvisor(
    { AI_API_KEY: "secret-key", AI_API_BASE: "https://ai.example/v1/", AI_MODEL: "model-x" },
    {
      fetchImpl: async (input, init) => {
        calls.push({ url: String(input), init: init ?? {} });
        return new Response(
          JSON.stringify({ choices: [{ message: { content: "Height is 7." } }] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    },
  );
  assert.equal(advisor.status().configured, true);
  assert.equal(advisor.status().model, "model-x");
  const answer = await advisor.ask("What is the height?", { chain: { height: 7 } });
  assert.equal(answer.answer, "Height is 7.");
  assert.equal(answer.model, "model-x");
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.url, "https://ai.example/v1/chat/completions");
  assert.equal(calls[0]!.init.method, "POST");
  const headers = calls[0]!.init.headers as Record<string, string>;
  assert.equal(headers.authorization, "Bearer secret-key");
  assert.equal(headers["user-agent"], "fiatlord-ai-advisor/1.0");
  const sent = JSON.parse(String(calls[0]!.init.body));
  assert.equal(sent.model, "model-x");
  assert.equal(sent.messages[0].content, AI_SYSTEM_PROMPT);
  assert.match(String(sent.messages[1].content), /What is the height\?/);
  assert.match(String(sent.messages[1].content), /"height":7/);
  assert.equal(JSON.stringify(answer).includes("secret-key"), false);
});

test("advisor validation and upstream errors use stable codes", async () => {
  let fetched = 0;
  const disabled = createAiAdvisor(
    {},
    {
      fetchImpl: async () => {
        fetched += 1;
        throw new Error("must not fetch");
      },
    },
  );
  assert.equal(disabled.status().configured, false);
  await assert.rejects(disabled.ask("hello", {}), (error: any) => error.code === "advisor_not_configured");
  await assert.rejects(disabled.ask("   ", {}), (error: any) => error.code === "bad_request");
  await assert.rejects(disabled.ask("x".repeat(1001), {}), (error: any) => error.code === "bad_request");
  assert.equal(fetched, 0);

  const failing = createAiAdvisor(
    { AI_API_KEY: "key" },
    { fetchImpl: async () => new Response("nope", { status: 500 }) },
  );
  await assert.rejects(failing.ask("hello", {}), (error: any) => error.code === "advisor_upstream");

  const empty = createAiAdvisor(
    { AI_API_KEY: "key" },
    {
      fetchImpl: async () =>
        new Response(JSON.stringify({ choices: [{ message: { content: "  " } }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    },
  );
  await assert.rejects(empty.ask("hello", {}), (error: any) => error.code === "advisor_empty");
});

test("the RPC exposes AUD liquidity placement, assessment-only move quotes and the advisor", async () => {
  const wallet = newWallet();
  const config = await testConfig({ mining: { enabled: true, minerKey: wallet.privateKey } });
  const calls: { url: string; init: RequestInit }[] = [];
  const advisor = createAiAdvisor(
    { AI_API_KEY: "rpc-secret", AI_MODEL: "rpc-model" },
    {
      fetchImpl: async (input, init) => {
        calls.push({ url: String(input), init: init ?? {} });
        return new Response(
          JSON.stringify({ choices: [{ message: { content: "Chain height is zero." } }] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    },
  );
  const node = await startNode({
    config,
    nodeId: "aaaaaaaaaaaaaaaa",
    log: silentLogger,
    advisor,
    operatorToken: "rpc-operator-token",
  });
  const base = `http://127.0.0.1:${node.ports.rpc}`;
  try {
    const initial = await getJson<any>(`${base}/api/liquidity`);
    assert.equal(initial.asset, "AUD");
    assert.equal(initial.external, true);
    assert.equal(initial.issued, false);
    assert.equal(initial.backing, "1:1");
    assert.equal(initial.liquidityUnits, "0");
    assert.equal(initial.moveQuote.assessmentOnly, true);
    assert.equal(initial.moveQuote.settled, false);
    assert.equal(initial.moveQuote.requiresLiquidity, false);
    assert.equal(initial.moveQuote.feeOnlyWithoutLiquidity, true);
    assert.equal(initial.feesCollected.collectedCents, "0");
    assert.equal(initial.feesCollected.settlements, 0);

    const placed = await postJson(
      `${base}/api/liquidity/place`,
      { aud: "1.00" },
      { authorization: "Bearer rpc-operator-token" },
    );
    assert.equal(placed.status, 200);
    assert.equal(placed.body.ok, true);
    assert.equal(placed.body.placement.audCents, "100");
    assert.equal(placed.body.summary.liquidityUnits, "2000000000");
    assert.equal(placed.body.summary.reserveCents, "100");

    const added = await postJson(
      `${base}/api/liquidity/place`,
      { audCents: "50" },
      { "x-operator-token": "rpc-operator-token" },
    );
    assert.equal(added.status, 200);
    assert.equal(added.body.summary.audCents, "150");
    assert.equal(added.body.summary.liquidityUnits, "3000000000");

    const quoted = await postJson(`${base}/api/liquidity/move-quote`, {
      from: "AUD",
      to: "BTC",
      tradeCents: "100000000",
    });
    assert.equal(quoted.status, 200);
    assert.equal(quoted.body.quote, true);
    assert.equal(quoted.body.assessmentOnly, true);
    assert.equal(quoted.body.settled, false);
    assert.equal(quoted.body.basis, "liquidity-and-fee");
    assert.equal(quoted.body.requiresLiquidity, false);
    assert.equal(quoted.body.fee.totalCents, "3166600");
    const afterQuote = await getJson<any>(`${base}/api/liquidity`);
    assert.equal(afterQuote.feesCollected.collectedCents, "0");

    const anonymousSettle = await postJson(`${base}/api/liquidity/settle-fee`, {
      from: "AUD",
      to: "BTC",
      tradeCents: "100000000",
      reference: "anonymous-ref",
    });
    assert.equal(anonymousSettle.status, 401);
    assert.equal(anonymousSettle.body.code, "operator_auth_required");

    const settled = await postJson(
      `${base}/api/liquidity/settle-fee`,
      {
        from: "AUD",
        to: "BTC",
        tradeCents: "100000000",
        reference: "rpc-payment-1",
      },
      { authorization: "Bearer rpc-operator-token" },
    );
    assert.equal(settled.status, 200);
    assert.equal(settled.body.ok, true);
    assert.equal(settled.body.duplicate, false);
    assert.equal(settled.body.settlement.reference, "rpc-payment-1");
    assert.equal(settled.body.settlement.settled, true);
    assert.equal(settled.body.settlement.assessmentOnly, false);
    assert.equal(settled.body.settlement.fee.status, "collected");
    assert.equal(settled.body.settlement.fee.totalCents, "3166600");
    assert.equal(settled.body.feesCollected.collectedCents, "3166600");
    assert.equal(settled.body.feesCollected.settlements, 1);
    assert.equal(settled.body.summary.audCents, "150");
    assert.equal(settled.body.summary.liquidityUnits, "3000000000");
    assert.equal(settled.body.summary.feesCollected.collectedCents, "3166600");
    assert.equal(settled.body.summary.feeSettlementHistory.length, 1);
    assert.equal(settled.body.summary.feeSettlementHistory[0].reference, "rpc-payment-1");

    const retried = await postJson(
      `${base}/api/liquidity/settle-fee`,
      {
        from: "AUD",
        to: "BTC",
        tradeCents: "100000000",
        reference: "rpc-payment-1",
      },
      { authorization: "Bearer rpc-operator-token" },
    );
    assert.equal(retried.status, 200);
    assert.equal(retried.body.duplicate, true);
    assert.equal(retried.body.settlement.settlementId, settled.body.settlement.settlementId);
    assert.equal(retried.body.settlement.settledAt, settled.body.settlement.settledAt);
    assert.equal(retried.body.feesCollected.collectedCents, "3166600");
    assert.equal(retried.body.feesCollected.settlements, 1);
    assert.equal(retried.body.summary.feeSettlementHistory.length, 1);

    const conflict = await postJson(
      `${base}/api/liquidity/settle-fee`,
      {
        from: "AUD",
        to: "BTC",
        tradeCents: "200000000",
        reference: "rpc-payment-1",
      },
      { authorization: "Bearer rpc-operator-token" },
    );
    assert.equal(conflict.status, 409);
    assert.equal(conflict.body.code, "settlement_reference_conflict");
    const settledState = await getJson<any>(`${base}/api/liquidity`);
    assert.equal(settledState.feesCollected.collectedCents, "3166600");
    assert.equal(settledState.feesCollected.settlements, 1);
    assert.equal(settledState.feeSettlementHistory.length, 1);
    assert.equal(Object.hasOwn(settledState.feeSettlementHistory[0], "reference"), false);
    assert.equal(JSON.stringify(settledState).includes("rpc-payment-1"), false);
    assert.equal(settledState.moveQuote.assessmentOnly, true);
    assert.equal(settledState.moveQuote.settled, false);

    const badSettle = await postJson(
      `${base}/api/liquidity/settle-fee`,
      { from: "AUD", to: "BTC", tradeCents: "1", reference: "zero-fee-ref" },
      { authorization: "Bearer rpc-operator-token" },
    );
    assert.equal(badSettle.status, 400);

    const missingReference = await postJson(
      `${base}/api/liquidity/settle-fee`,
      { from: "AUD", to: "BTC", tradeCents: "100000000" },
      { authorization: "Bearer rpc-operator-token" },
    );
    assert.equal(missingReference.status, 400);
    assert.equal(missingReference.body.code, "bad_request");
    assert.match(missingReference.body.error, /reference is required/);
    const blankReference = await postJson(
      `${base}/api/liquidity/settle-fee`,
      { from: "AUD", to: "BTC", tradeCents: "100000000", reference: "   " },
      { authorization: "Bearer rpc-operator-token" },
    );
    assert.equal(blankReference.status, 400);
    assert.equal(blankReference.body.code, "bad_request");
    const unchangedAfterMissingReference = await getJson<any>(`${base}/api/liquidity`);
    assert.equal(unchangedAfterMissingReference.feesCollected.collectedCents, "3166600");
    assert.equal(unchangedAfterMissingReference.feesCollected.settlements, 1);

    const badPlace = await postJson(
      `${base}/api/liquidity/place`,
      { aud: "-1" },
      { authorization: "Bearer rpc-operator-token" },
    );
    assert.equal(badPlace.status, 400);
    const badQuote = await postJson(`${base}/api/liquidity/move-quote`, {
      from: "AUD",
      to: "BTC",
      tradeCents: -1,
    });
    assert.equal(badQuote.status, 400);

    const oldRoute = await postJson(`${base}/api/liquidity/move`, {
      from: "AUD",
      to: "BTC",
      tradeCents: "100000000",
    });
    assert.equal(oldRoute.status, 404);

    const status = await getJson<any>(`${base}/api/ai/advisor`);
    assert.equal(status.ok, true);
    assert.equal(status.configured, true);
    assert.equal(status.model, "rpc-model");
    assert.equal(JSON.stringify(status).includes("rpc-secret"), false);

    const anonymous = await postJson(`${base}/api/ai/advisor`, {
      question: "What is the chain height?",
    });
    assert.equal(anonymous.status, 401);
    assert.equal(anonymous.body.code, "operator_auth_required");
    const wrongToken = await postJson(
      `${base}/api/ai/advisor`,
      { question: "What is the chain height?" },
      { authorization: "Bearer wrong-token" },
    );
    assert.equal(wrongToken.status, 401);
    assert.equal(wrongToken.body.code, "operator_auth_required");
    assert.equal(calls.length, 0);

    const answer = await postJson(
      `${base}/api/ai/advisor`,
      { question: "What is the chain height?" },
      { authorization: "Bearer rpc-operator-token" },
    );
    assert.equal(answer.status, 200);
    assert.equal(answer.body.ok, true);
    assert.equal(answer.body.answer, "Chain height is zero.");
    assert.equal(answer.body.model, "rpc-model");
    assert.equal(typeof answer.body.snapshotTimes.chainAt, "string");
    assert.equal(typeof answer.body.snapshotTimes.liquidityAt, "string");
    assert.equal(JSON.stringify(answer.body).includes("rpc-secret"), false);
    assert.equal(calls.length, 1);
    const sent = JSON.parse(String(calls[0]!.init.body));
    assert.match(String(sent.messages[1].content), /"chainId":"loveriver-entangle-test-1"/);
    assert.match(String(sent.messages[1].content), /"liquidityUnits":"3000000000"/);
  } finally {
    await node.stop();
  }
});

test("public liquidity history hides payment references while operator responses and ledger keep them", async () => {
  const config = await testConfig();
  const operatorToken = "history-operator-token";
  const paymentReference = "private-bank-ref-9001";
  const node = await startNode({
    config,
    nodeId: "acacacacacacacac",
    log: silentLogger,
    operatorToken,
  });
  const base = `http://127.0.0.1:${node.ports.rpc}`;
  try {
    const settled = await postJson(
      `${base}/api/liquidity/settle-fee`,
      {
        from: "BTC",
        to: "AUD",
        tradeCents: "100000000",
        reference: paymentReference,
      },
      { authorization: `Bearer ${operatorToken}` },
    );
    assert.equal(settled.status, 200);
    assert.equal(settled.body.settlement.reference, paymentReference);
    assert.equal(settled.body.summary.feeSettlementHistory.length, 1);
    assert.equal(settled.body.summary.feeSettlementHistory[0].reference, paymentReference);
    assert.equal(
      settled.body.summary.feeSettlementHistory[0].settlementId,
      settled.body.settlement.settlementId,
    );

    const placed = await postJson(
      `${base}/api/liquidity/place`,
      { audCents: "1" },
      { authorization: `Bearer ${operatorToken}` },
    );
    assert.equal(placed.status, 200);
    assert.equal(placed.body.summary.feeSettlementHistory[0].reference, paymentReference);

    const publicState = await getJson<any>(`${base}/api/liquidity`);
    assert.equal(publicState.feeSettlementHistory.length, 1);
    const publicRecord = publicState.feeSettlementHistory[0];
    assert.equal(Object.hasOwn(publicRecord, "reference"), false);
    assert.equal(JSON.stringify(publicState).includes(paymentReference), false);
    assert.equal(publicRecord.settlementId, settled.body.settlement.settlementId);
    assert.equal(publicRecord.settledAt, settled.body.settlement.settledAt);
    assert.equal(publicRecord.fee.totalCents, settled.body.settlement.fee.totalCents);
    assert.equal(publicRecord.fee.nightowlCents, settled.body.settlement.fee.nightowlCents);
    assert.equal(publicRecord.fee.loveriverCents, settled.body.settlement.fee.loveriverCents);
    assert.equal(publicRecord.fee.status, "collected");

    assert.equal(node.liquidity.state.feeSettlementRecords[0]!.reference, paymentReference);
    const saved = JSON.parse(await readFile(join(config.dataDir, AUD_STATE_FILE), "utf8"));
    assert.equal(saved.feeSettlementRecords[0].reference, paymentReference);
  } finally {
    await node.stop();
  }
});

test("liquidity placement is locked by default while the summary stays public", async () => {
  const config = await testConfig();
  assert.equal(config.rpc.liquidityPlaceEnabled, false);
  const node = await startNode({
    config,
    nodeId: "cccccccccccccccc",
    log: silentLogger,
  });
  const base = `http://127.0.0.1:${node.ports.rpc}`;
  try {
    const before = await getJson<any>(`${base}/api/liquidity`);
    assert.equal(before.audCents, "0");
    assert.equal(before.liquidityUnits, "0");

    const denied = await postJson(`${base}/api/liquidity/place`, { aud: "1.00" });
    assert.equal(denied.status, 403);
    assert.equal(denied.body.code, "liquidity_place_disabled");

    const deniedSettle = await postJson(`${base}/api/liquidity/settle-fee`, {
      from: "AUD",
      to: "BTC",
      tradeCents: "100000000",
      reference: "locked-ref",
    });
    assert.equal(deniedSettle.status, 403);
    assert.equal(deniedSettle.body.code, "liquidity_settle_disabled");

    const deniedWithToken = await postJson(
      `${base}/api/liquidity/place`,
      { aud: "1.00" },
      { authorization: "Bearer not-configured" },
    );
    assert.equal(deniedWithToken.status, 403);

    const after = await getJson<any>(`${base}/api/liquidity`);
    assert.equal(after.audCents, "0");
    assert.equal(after.placements, 0);
  } finally {
    await node.stop();
  }
});

test("liquidity placement accepts an explicit operator flag without a token", async () => {
  const config = await testConfig({ rpc: { liquidityPlaceEnabled: true } });
  const node = await startNode({
    config,
    nodeId: "dddddddddddddddd",
    log: silentLogger,
  });
  const base = `http://127.0.0.1:${node.ports.rpc}`;
  try {
    const placed = await postJson(`${base}/api/liquidity/place`, { aud: "1.00" });
    assert.equal(placed.status, 200);
    assert.equal(placed.body.summary.audCents, "100");
    const summary = await getJson<any>(`${base}/api/liquidity`);
    assert.equal(summary.audCents, "100");
    assert.equal(summary.liquidityUnits, "2000000000");

    const settled = await postJson(`${base}/api/liquidity/settle-fee`, {
      from: "AUD",
      to: "BTC",
      tradeCents: "100000000",
      reference: "flag-payment-1",
    });
    assert.equal(settled.status, 200);
    assert.equal(settled.body.settlement.reference, "flag-payment-1");
    assert.equal(settled.body.settlement.fee.status, "collected");
    assert.equal(settled.body.summary.audCents, "100");
    assert.equal(settled.body.summary.feesCollected.collectedCents, "3166600");
  } finally {
    await node.stop();
  }
});

test("liquidity placement token auth rejects missing or wrong tokens and accepts both headers", async () => {
  const previousToken = process.env.CHAIN_OPERATOR_TOKEN;
  process.env.CHAIN_OPERATOR_TOKEN = "operator-secret";
  let node: Awaited<ReturnType<typeof startNode>> | null = null;
  try {
    const config = await testConfig({ rpc: { liquidityPlaceEnabled: false } });
    node = await startNode({
      config,
      nodeId: "eeeeeeeeeeeeeeee",
      log: silentLogger,
    });
    const base = `http://127.0.0.1:${node.ports.rpc}`;

    const before = await getJson<any>(`${base}/api/liquidity`);
    assert.equal(before.audCents, "0");

    const cases: [Record<string, string>, number, string][] = [
      [{}, 401, "operator_auth_required"],
      [{ authorization: "Bearer wrong-token" }, 401, "operator_auth_required"],
      [{ authorization: "Basic operator-secret" }, 401, "operator_auth_required"],
      [{ "x-operator-token": "wrong-token" }, 401, "operator_auth_required"],
    ];
    for (const [headers, status, code] of cases) {
      const denied = await postJson(`${base}/api/liquidity/place`, { aud: "1.00" }, headers);
      assert.equal(denied.status, status);
      assert.equal(denied.body.code, code);
    }
    const unchanged = await getJson<any>(`${base}/api/liquidity`);
    assert.equal(unchanged.audCents, "0");
    assert.equal(unchanged.placements, 0);

    const bearer = await postJson(
      `${base}/api/liquidity/place`,
      { aud: "1.00" },
      { authorization: "Bearer operator-secret" },
    );
    assert.equal(bearer.status, 200);
    assert.equal(bearer.body.summary.audCents, "100");

    const header = await postJson(
      `${base}/api/liquidity/place`,
      { audCents: "50" },
      { "x-operator-token": "operator-secret" },
    );
    assert.equal(header.status, 200);
    assert.equal(header.body.summary.audCents, "150");
    assert.equal(JSON.stringify(header.body).includes("operator-secret"), false);
  } finally {
    if (node) await node.stop();
    if (previousToken === undefined) delete process.env.CHAIN_OPERATOR_TOKEN;
    else process.env.CHAIN_OPERATOR_TOKEN = previousToken;
  }
});

test("advisor post is locked by default while GET status stays public", async () => {
  const calls: string[] = [];
  const advisor = createAiAdvisor(
    { AI_API_KEY: "paid-key" },
    {
      fetchImpl: async (input) => {
        calls.push(String(input));
        return new Response(
          JSON.stringify({ choices: [{ message: { content: "must not run" } }] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    },
  );
  const config = await testConfig();
  assert.equal(config.rpc.advisorEnabled, false);
  const node = await startNode({
    config,
    nodeId: "f0f0f0f0f0f0f0f0",
    log: silentLogger,
    advisor,
  });
  const base = `http://127.0.0.1:${node.ports.rpc}`;
  try {
    const status = await getJson<any>(`${base}/api/ai/advisor`);
    assert.equal(status.ok, true);
    assert.equal(status.configured, true);
    assert.equal(JSON.stringify(status).includes("paid-key"), false);

    const denied = await postJson(`${base}/api/ai/advisor`, { question: "hello" });
    assert.equal(denied.status, 403);
    assert.equal(denied.body.code, "advisor_disabled");
    assert.equal(calls.length, 0);
  } finally {
    await node.stop();
  }
});

test("advisor post accepts an explicit operator flag without a token", async () => {
  const calls: string[] = [];
  const advisor = createAiAdvisor(
    { AI_API_KEY: "paid-key" },
    {
      fetchImpl: async (input) => {
        calls.push(String(input));
        return new Response(
          JSON.stringify({ choices: [{ message: { content: "Flag answer." } }] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    },
  );
  const config = await testConfig({ rpc: { advisorEnabled: true } });
  const node = await startNode({
    config,
    nodeId: "f1f1f1f1f1f1f1f1",
    log: silentLogger,
    advisor,
  });
  const base = `http://127.0.0.1:${node.ports.rpc}`;
  try {
    const answer = await postJson(`${base}/api/ai/advisor`, { question: "hello" });
    assert.equal(answer.status, 200);
    assert.equal(answer.body.answer, "Flag answer.");
    assert.equal(calls.length, 1);
  } finally {
    await node.stop();
  }
});

test("advisor post without a token is rate limited per client while GET stays public", async () => {
  let upstreamCalls = 0;
  const advisor = createAiAdvisor(
    { AI_API_KEY: "paid-key" },
    {
      fetchImpl: async () => {
        upstreamCalls += 1;
        return new Response(
          JSON.stringify({ choices: [{ message: { content: "Rate-limited answer." } }] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    },
  );
  const config = await testConfig({ rpc: { advisorEnabled: true } });
  const node = await startNode({
    config,
    nodeId: "f2f2f2f2f2f2f2f2",
    log: silentLogger,
    advisor,
  });
  const base = `http://127.0.0.1:${node.ports.rpc}`;
  try {
    for (let index = 0; index < 10; index += 1) {
      const answer = await postJson(`${base}/api/ai/advisor`, { question: `q${index}` });
      assert.equal(answer.status, 200, `request ${index + 1} should be allowed`);
    }
    const limited = await postJson(`${base}/api/ai/advisor`, { question: "one more" });
    assert.equal(limited.status, 429);
    assert.equal(limited.body.code, "rate_limited");
    assert.equal(upstreamCalls, 10);

    const status = await getJson<any>(`${base}/api/ai/advisor`);
    assert.equal(status.ok, true);
  } finally {
    await node.stop();
  }
});

test("advisor post enforces a daily UTC budget before upstream calls", async () => {
  let upstreamCalls = 0;
  const advisor = createAiAdvisor(
    { AI_API_KEY: "paid-key" },
    {
      fetchImpl: async () => {
        upstreamCalls += 1;
        return new Response(
          JSON.stringify({ choices: [{ message: { content: "Budget answer." } }] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    },
  );
  const config = await testConfig({ rpc: { advisorEnabled: true } });
  const node = await startNode({
    config,
    nodeId: "f3f3f3f3f3f3f3f3",
    log: silentLogger,
    advisor,
    advisorDailyBudget: 2,
  });
  const base = `http://127.0.0.1:${node.ports.rpc}`;
  const realNow = Date.now;
  let now = Date.UTC(2026, 11, 19, 12, 0, 0);
  try {
    const status = await getJson<any>(`${base}/api/ai/advisor`);
    assert.equal(status.dailyBudget, 2);

    Date.now = () => now;
    for (let index = 0; index < 2; index += 1) {
      const answer = await postJson(`${base}/api/ai/advisor`, { question: `q${index}` });
      assert.equal(answer.status, 200, `request ${index + 1} should be allowed`);
    }
    const limitedResponse = await fetch(`${base}/api/ai/advisor`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ question: "over budget" }),
    });
    assert.equal(limitedResponse.status, 429);
    assert.equal(limitedResponse.headers.get("retry-after"), "43200");
    const limited = (await limitedResponse.json()) as any;
    assert.equal(limited.code, "advisor_daily_budget");
    assert.equal(
      limited.error,
      "The AI advisor has reached its daily budget. Try again tomorrow (UTC).",
    );
    assert.equal(limited.retryAfter, 43200);
    assert.equal(limited.resetsAt, "2026-12-20T00:00:00.000Z");
    assert.equal(upstreamCalls, 2);

    now = Date.UTC(2026, 11, 20, 0, 0, 1);
    const nextDay = await postJson(`${base}/api/ai/advisor`, { question: "next day" });
    assert.equal(nextDay.status, 200);
    assert.equal(upstreamCalls, 3);
  } finally {
    Date.now = realNow;
    await node.stop();
  }
});

test("advisor daily budget persists across a node restart on the same UTC day", async () => {
  let upstreamCalls = 0;
  const makeAdvisor = () =>
    createAiAdvisor(
      { AI_API_KEY: "paid-key" },
      {
        fetchImpl: async () => {
          upstreamCalls += 1;
          return new Response(
            JSON.stringify({ choices: [{ message: { content: "Restart answer." } }] }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        },
      },
    );
  const config = await testConfig({ rpc: { advisorEnabled: true } });
  const nodeId = "f6f6f6f6f6f6f6f6";
  const realNow = Date.now;
  const now = Date.UTC(2026, 11, 19, 12, 0, 0);
  let node: Awaited<ReturnType<typeof startNode>> | null = null;
  try {
    node = await startNode({
      config,
      nodeId,
      log: silentLogger,
      advisor: makeAdvisor(),
      advisorDailyBudget: 2,
    });
    let base = `http://127.0.0.1:${node.ports.rpc}`;
    Date.now = () => now;
    for (let index = 0; index < 2; index += 1) {
      const answer = await postJson(`${base}/api/ai/advisor`, { question: `before restart ${index}` });
      assert.equal(answer.status, 200);
    }
    await node.stop();
    node = null;

    Date.now = realNow;
    node = await startNode({
      config,
      nodeId,
      log: silentLogger,
      advisor: makeAdvisor(),
      advisorDailyBudget: 2,
    });
    base = `http://127.0.0.1:${node.ports.rpc}`;
    Date.now = () => now;
    const limitedResponse = await fetch(`${base}/api/ai/advisor`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ question: "after restart" }),
    });
    assert.equal(limitedResponse.status, 429);
    const limited = (await limitedResponse.json()) as any;
    assert.equal(limited.code, "advisor_daily_budget");
    assert.equal(limited.resetsAt, "2026-12-20T00:00:00.000Z");
    assert.equal(upstreamCalls, 2);

    const saved = JSON.parse(
      await readFile(join(config.dataDir, ADVISOR_DAILY_BUDGET_FILE), "utf8"),
    );
    assert.deepEqual(saved, { version: 1, day: "2026-12-19", count: 2 });
  } finally {
    Date.now = realNow;
    if (node) await node.stop();
  }
});

test("advisor daily budget UTC rollover resets the persisted count across a restart", async () => {
  let upstreamCalls = 0;
  const makeAdvisor = () =>
    createAiAdvisor(
      { AI_API_KEY: "paid-key" },
      {
        fetchImpl: async () => {
          upstreamCalls += 1;
          return new Response(
            JSON.stringify({ choices: [{ message: { content: "Rollover answer." } }] }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        },
      },
    );
  const config = await testConfig({ rpc: { advisorEnabled: true } });
  const nodeId = "f7f7f7f7f7f7f7f7";
  const realNow = Date.now;
  const dayOne = Date.UTC(2026, 11, 19, 23, 59, 0);
  const dayTwo = Date.UTC(2026, 11, 20, 0, 0, 1);
  let node: Awaited<ReturnType<typeof startNode>> | null = null;
  try {
    node = await startNode({
      config,
      nodeId,
      log: silentLogger,
      advisor: makeAdvisor(),
      advisorDailyBudget: 1,
    });
    let base = `http://127.0.0.1:${node.ports.rpc}`;
    Date.now = () => dayOne;
    const allowed = await postJson(`${base}/api/ai/advisor`, { question: "day one" });
    assert.equal(allowed.status, 200);
    const over = await postJson(`${base}/api/ai/advisor`, { question: "day one over budget" });
    assert.equal(over.status, 429);
    assert.equal(over.body.code, "advisor_daily_budget");
    assert.equal(over.body.resetsAt, "2026-12-20T00:00:00.000Z");
    await node.stop();
    node = null;

    Date.now = realNow;
    node = await startNode({
      config,
      nodeId,
      log: silentLogger,
      advisor: makeAdvisor(),
      advisorDailyBudget: 1,
    });
    base = `http://127.0.0.1:${node.ports.rpc}`;
    Date.now = () => dayTwo;
    const nextDay = await postJson(`${base}/api/ai/advisor`, { question: "day two" });
    assert.equal(nextDay.status, 200);
    const overAgain = await postJson(`${base}/api/ai/advisor`, { question: "day two over budget" });
    assert.equal(overAgain.status, 429);
    assert.equal(overAgain.body.code, "advisor_daily_budget");
    assert.equal(overAgain.body.resetsAt, "2026-12-21T00:00:00.000Z");
    assert.equal(upstreamCalls, 2);

    const saved = JSON.parse(
      await readFile(join(config.dataDir, ADVISOR_DAILY_BUDGET_FILE), "utf8"),
    );
    assert.deepEqual(saved, { version: 1, day: "2026-12-20", count: 1 });
  } finally {
    Date.now = realNow;
    if (node) await node.stop();
  }
});

test("advisor budget save failure returns 500 without an upstream call or count increase", async () => {
  let upstreamCalls = 0;
  const advisor = createAiAdvisor(
    { AI_API_KEY: "paid-key" },
    {
      fetchImpl: async () => {
        upstreamCalls += 1;
        return new Response(
          JSON.stringify({ choices: [{ message: { content: "Must not run." } }] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    },
  );
  const config = await testConfig({ rpc: { advisorEnabled: true } });
  const realNow = Date.now;
  const now = Date.UTC(2026, 11, 19, 12, 0, 0);
  let failSave = true;
  const saved: { version: 1; day: string; count: number }[] = [];
  const budgetStore = new AdvisorDailyBudgetStore(config.dataDir, async (state) => {
    if (failSave) {
      throw new ChainError("could not save AI advisor daily budget", "advisor_budget_store_failed");
    }
    saved.push(state);
  });
  const node = await startNode({
    config,
    nodeId: "f8f8f8f8f8f8f8f8",
    log: silentLogger,
    advisor,
    advisorDailyBudget: 2,
    advisorBudget: budgetStore,
  });
  const base = `http://127.0.0.1:${node.ports.rpc}`;
  try {
    Date.now = () => now;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const failed = await postJson(`${base}/api/ai/advisor`, {
        question: `save must fail ${attempt}`,
      });
      assert.equal(failed.status, 500);
      assert.equal(failed.body.code, "advisor_budget_store_failed");
    }
    assert.equal(upstreamCalls, 0);
    assert.equal(saved.length, 0);

    failSave = false;
    const allowed = await postJson(`${base}/api/ai/advisor`, { question: "after save recovers" });
    assert.equal(allowed.status, 200);
    assert.equal(upstreamCalls, 1);
    assert.deepEqual(saved, [{ version: 1, day: "2026-12-19", count: 1 }]);
  } finally {
    Date.now = realNow;
    await node.stop();
  }
});

test("advisor daily budget reads AI_DAILY_BUDGET and falls back to 200", async () => {
  const previous = process.env.AI_DAILY_BUDGET;
  let node: Awaited<ReturnType<typeof startNode>> | null = null;
  try {
    process.env.AI_DAILY_BUDGET = "3";
    node = await startNode({
      config: await testConfig({ rpc: { advisorEnabled: true } }),
      nodeId: "f4f4f4f4f4f4f4f4",
      log: silentLogger,
      advisor: createAiAdvisor({}),
    });
    let base = `http://127.0.0.1:${node.ports.rpc}`;
    let status = await getJson<any>(`${base}/api/ai/advisor`);
    assert.equal(status.dailyBudget, 3);
    await node.stop();
    node = null;

    process.env.AI_DAILY_BUDGET = "0";
    node = await startNode({
      config: await testConfig({ rpc: { advisorEnabled: true } }),
      nodeId: "f5f5f5f5f5f5f5f5",
      log: silentLogger,
      advisor: createAiAdvisor({}),
    });
    base = `http://127.0.0.1:${node.ports.rpc}`;
    status = await getJson<any>(`${base}/api/ai/advisor`);
    assert.equal(status.dailyBudget, 200);
  } finally {
    if (node) await node.stop();
    if (previous === undefined) delete process.env.AI_DAILY_BUDGET;
    else process.env.AI_DAILY_BUDGET = previous;
  }
});

test("the RPC advisor returns 503 when no key is configured", async () => {
  const config = await testConfig({ rpc: { advisorEnabled: true } });
  const node = await startNode({
    config,
    nodeId: "bbbbbbbbbbbbbbbb",
    log: silentLogger,
    advisor: createAiAdvisor({}),
  });
  const base = `http://127.0.0.1:${node.ports.rpc}`;
  try {
    const status = await getJson<any>(`${base}/api/ai/advisor`);
    assert.equal(status.ok, true);
    assert.equal(status.configured, false);
    const response = await postJson(`${base}/api/ai/advisor`, { question: "hello" });
    assert.equal(response.status, 503);
    assert.equal(response.body.code, "advisor_not_configured");
  } finally {
    await node.stop();
  }
});
