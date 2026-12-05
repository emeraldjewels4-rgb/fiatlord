import assert from "node:assert/strict";
import { test } from "node:test";
import { ChainAiAdvisor, parseAdvice, publicStatus } from "../src/ai-advisor.ts";

interface Call {
  url: string;
  init: RequestInit;
}

function fakeFetch(body: unknown, status = 200): { calls: Call[]; fetchImpl: typeof fetch } {
  const calls: Call[] = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return new Response(typeof body === "string" ? body : JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  return { calls, fetchImpl };
}

const STATUS = {
  chainId: "loveriver-test",
  height: 120,
  difficulty: 500000,
  supply: "1000",
  accounts: 3,
  mempool: 1,
  peers: 2,
  version: "0.1.0",
  nodeId: "must-not-leave-the-node",
  rpcPort: 8545,
};

const ADVICE = {
  health: "watch",
  summary: "Mining is healthy; review the next fee activation.",
  findings: [{ severity: "watch", code: "fees_soon", message: "Fee activation is approaching." }],
  upgrades: [
    {
      id: "fees-v2",
      title: "Height-gated fee update",
      activationHeight: 150,
      risk: "low",
      additive: true,
      steps: ["Review the config diff", "Restart one node", "Verify the fee policy"],
    },
  ],
  autoApply: true,
};

test("sends an allowlisted snapshot and forces advisory-only output", async () => {
  const { calls, fetchImpl } = fakeFetch({
    choices: [{ message: { content: JSON.stringify(ADVICE) } }],
  });
  const advisor = new ChainAiAdvisor({
    apiKey: "test-key",
    baseUrl: "https://example.test/v1/",
    model: "test-model",
    fetchImpl,
    now: () => new Date("2026-12-03T00:00:00.000Z"),
  });

  const result = await advisor.advise(STATUS);

  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.url, "https://example.test/v1/chat/completions");
  const init = calls[0]!.init;
  assert.equal((init.headers as Record<string, string>).authorization, "Bearer test-key");
  const body = JSON.parse(String(init.body)) as {
    model: string;
    messages: { content: string }[];
  };
  assert.equal(body.model, "test-model");
  assert.equal(body.messages[1]!.content.includes("nodeId"), false);
  assert.equal(body.messages[1]!.content.includes("must-not-leave-the-node"), false);
  assert.equal(body.messages[1]!.content.includes("rpcPort"), false);
  assert.equal(result.advisor, "loveriver-entangle-ai");
  assert.equal(result.model, "test-model");
  assert.equal(result.health, "watch");
  assert.equal(result.findings[0]!.code, "fees_soon");
  assert.equal(result.upgrades[0]!.activationHeight, 150);
  assert.equal(result.autoApply, false);
  assert.match(result.note, /No transaction/);
});

test("rejects a provider without choices or content", async () => {
  const advisor = new ChainAiAdvisor({
    apiKey: "k",
    fetchImpl: fakeFetch({ choices: [] }).fetchImpl,
  });
  await assert.rejects(() => advisor.advise(STATUS), /no choices/);

  const blank = new ChainAiAdvisor({
    apiKey: "k",
    fetchImpl: fakeFetch({ choices: [{ message: { content: "" } }] }).fetchImpl,
  });
  await assert.rejects(() => blank.advise(STATUS), /empty content/);
});

test("maps HTTP failures and requires a key", async () => {
  const denied = new ChainAiAdvisor({
    apiKey: "bad",
    fetchImpl: fakeFetch({ error: "no" }, 401).fetchImpl,
  });
  await assert.rejects(() => denied.advise(STATUS), (error: unknown) => {
    assert.equal((error as { code?: string }).code, "ai_unauthorized");
    return true;
  });

  assert.throws(() => new ChainAiAdvisor({}), /CHAIN_AI_API_KEY/);
});

test("clamps malformed fields instead of trusting the model", () => {
  const advice = parseAdvice(
    JSON.stringify({
      health: "catastrophic",
      summary: "x".repeat(5_000),
      findings: [{ severity: "urgent", code: "", message: "ignored" }],
      upgrades: [{ id: "u", title: "Unsigned", activationHeight: -1, risk: "certain", steps: [1, "ok"] }],
      autoApply: true,
    }),
    "m",
    new Date("2026-12-03T00:00:00.000Z"),
  );

  assert.equal(advice.health, "watch");
  assert.equal(advice.summary.length, 1_200);
  assert.deepEqual(advice.findings, []);
  assert.deepEqual(advice.upgrades[0], {
    id: "u",
    title: "Unsigned",
    activationHeight: null,
    risk: "high",
    additive: false,
    steps: ["ok"],
  });
  assert.equal(advice.autoApply, false);
});

test("publicStatus keeps only allowlisted scalar fields", () => {
  assert.deepEqual(publicStatus(STATUS), {
    chainId: "loveriver-test",
    height: 120,
    difficulty: 500000,
    supply: "1000",
    accounts: 3,
    mempool: 1,
    peers: 2,
    version: "0.1.0",
  });
});
