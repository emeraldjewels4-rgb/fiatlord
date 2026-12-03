import assert from "node:assert/strict";
import { test } from "node:test";
import { createOrdiscanClient, OrdiscanClient } from "../src/ordiscan.ts";

interface Call {
  url: string;
  headers: Record<string, string>;
}

function fakeFetch(body: unknown, status = 200): { calls: Call[]; fetchImpl: typeof fetch } {
  const calls: Call[] = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({
      url: String(url),
      headers: { ...((init?.headers ?? {}) as Record<string, string>) },
    });
    return new Response(typeof body === "string" ? body : JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  return { calls, fetchImpl };
}

test("asks the documented endpoint with a bearer token and unwraps data", async () => {
  const { calls, fetchImpl } = fakeFetch({ data: { id: "abc", number: 1 } });
  const client = new OrdiscanClient({ apiKey: "test-key", fetchImpl });

  const result = await client.inscription("abc");

  assert.deepEqual(result, { id: "abc", number: 1 });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.url, "https://api.ordiscan.com/v1/inscription/abc");
  assert.equal(calls[0]!.headers.authorization, "Bearer test-key");
});

test("builds address, rune and transaction paths", async () => {
  const { calls, fetchImpl } = fakeFetch({ data: [] });
  const client = new OrdiscanClient({ apiKey: "k", fetchImpl, baseUrl: "https://example.test/" });

  await client.addressInscriptions("bc1qexample", 2);
  await client.addressRunes("bc1qexample");
  await client.rune("UNCOMMON•GOODS");
  await client.transaction("deadbeef");

  assert.deepEqual(
    calls.map((call) => call.url),
    [
      "https://example.test/v1/address/bc1qexample/inscriptions?page=2",
      "https://example.test/v1/address/bc1qexample/runes",
      "https://example.test/v1/rune/UNCOMMON%E2%80%A2GOODS",
      "https://example.test/v1/tx/deadbeef",
    ],
  );
});

test("maps HTTP failures to readable errors", async () => {
  const unauthorized = new OrdiscanClient({
    apiKey: "bad",
    fetchImpl: fakeFetch({ error: { message: "invalid key" } }, 401).fetchImpl,
  });
  await assert.rejects(() => unauthorized.rune("UNCOMMON•GOODS"), /rejected the API key/);

  const limited = new OrdiscanClient({
    apiKey: "k",
    fetchImpl: fakeFetch({ error: "slow down" }, 429).fetchImpl,
  });
  await assert.rejects(() => limited.inscription("abc"), /rate limit/);

  const missing = new OrdiscanClient({
    apiKey: "k",
    fetchImpl: fakeFetch({}, 404).fetchImpl,
  });
  await assert.rejects(() => missing.inscription("abc"), /no record/);
});

test("caps an oversized Ordiscan response", async () => {
  const client = new OrdiscanClient({
    apiKey: "k",
    maxResponseBytes: 16,
    fetchImpl: fakeFetch({ data: "x".repeat(100) }).fetchImpl,
  });

  await assert.rejects(() => client.rune("UNCOMMON•GOODS"), (error: unknown) => {
    assert.equal((error as { code?: string }).code, "ordiscan_bad_response");
    assert.match((error as Error).message, /response exceeded 16 bytes/);
    return true;
  });
});

test("needs a key before it sends anything", async () => {
  assert.throws(() => new OrdiscanClient({ apiKey: "" }), /API key/);
  assert.throws(() => createOrdiscanClient({} as NodeJS.ProcessEnv), /ORDISCAN_API_KEY/);

  const client = createOrdiscanClient({ ORDISCAN_API_KEY: "k" } as NodeJS.ProcessEnv);
  assert.ok(client instanceof OrdiscanClient);
});
