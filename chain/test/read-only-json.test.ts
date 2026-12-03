import assert from "node:assert/strict";
import { test } from "node:test";
import { ChainError } from "../src/errors.ts";
import { ReadOnlyJsonClient } from "../src/read-only-json.ts";
import type { ReadOnlyJsonProfile } from "../src/read-only-json.ts";

const PROFILE = {
  service: "test-reader",
  codes: {
    timeout: "test_timeout",
    unreachable: "test_unreachable",
    badResponse: "test_bad_response",
    unauthorized: "test_unauthorized",
    rateLimited: "test_rate_limited",
    notFound: "test_not_found",
    error: "test_error",
  },
  notFoundMessage: "test-reader has no record of that (HTTP 404)",
} satisfies ReadOnlyJsonProfile;

function makeClient(
  fetchImpl: typeof fetch,
  timeoutMs = 250,
  maxResponseBytes?: number,
): ReadOnlyJsonClient {
  return new ReadOnlyJsonClient({
    ...PROFILE,
    baseUrl: "https://reader.example",
    fetchImpl,
    timeoutMs,
    maxResponseBytes,
  });
}

async function expectChainError(
  request: Promise<unknown>,
  code: string,
  message: RegExp,
): Promise<void> {
  await assert.rejects(request, (error: unknown) => {
    assert.ok(error instanceof ChainError);
    assert.equal(error.code, code);
    assert.match(error.message, message);
    return true;
  });
}

test("ReadOnlyJsonClient returns JSON from a GET with the shared headers", async () => {
  let seenUrl = "";
  let seenMethod = "";
  let seenAccept = "";

  const client = makeClient(async (url, init) => {
    seenUrl = String(url);
    seenMethod = init?.method ?? "";
    seenAccept = String((init?.headers as Record<string, string> | undefined)?.accept);
    return new Response(JSON.stringify({ height: 840_000 }), { status: 200 });
  });

  assert.deepEqual(await client.get("/api/blocks/tip"), { height: 840_000 });
  assert.equal(seenUrl, "https://reader.example/api/blocks/tip");
  assert.equal(seenMethod, "GET");
  assert.equal(seenAccept, "application/json");
});

test("ReadOnlyJsonClient sends a POST body with merged headers", async () => {
  let method = "";
  let body = "";
  let headers = new Headers();

  const client = makeClient(async (_url, init) => {
    method = init?.method ?? "";
    body = String(init?.body);
    headers = new Headers(init?.headers);
    return new Response(JSON.stringify({ data: { ok: true } }), { status: 200 });
  });

  assert.deepEqual(
    await client.request("/graphql", {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": "secret" },
      body: JSON.stringify({ query: "query Test { ok }" }),
    }),
    { data: { ok: true } },
  );
  assert.equal(method, "POST");
  assert.equal(body, JSON.stringify({ query: "query Test { ok }" }));
  assert.equal(headers.get("accept"), "application/json");
  assert.equal(headers.get("content-type"), "application/json");
  assert.equal(headers.get("x-api-key"), "secret");
});

test("ReadOnlyJsonClient suppresses error bodies when a credential header is present", async () => {
  const secret = "test-secret-key";
  const client = makeClient(async () =>
    new Response(`upstream echoed ${secret}`, { status: 500 }),
  );

  await assert.rejects(
    () => client.request("/private", { headers: { "x-api-key": secret } }),
    (error: unknown) => {
      assert.equal((error as { code?: string }).code, "test_error");
      assert.match((error as Error).message, /test-reader request failed with HTTP 500/);
      assert.doesNotMatch((error as Error).message, /test-secret-key|upstream echoed/);
      return true;
    },
  );
});

test("ReadOnlyJsonClient uses a service-specific failure message", async () => {
  const client = new ReadOnlyJsonClient({
    ...PROFILE,
    baseUrl: "https://reader.example",
    failureMessage: (status, body) =>
      status === 503 ? `test-reader is not ready: ${body}` : undefined,
    fetchImpl: async () => new Response("warming", { status: 503 }),
  });

  await expectChainError(
    client.get("/status"),
    "test_error",
    /test-reader is not ready: warming/,
  );
});

test("ReadOnlyJsonClient aborts a fetch that outlives the timeout", async () => {
  const client = makeClient((_url, init) => {
    const signal = init?.signal;
    assert.ok(signal);
    return new Promise<Response>((_resolve, reject) => {
      if (signal.aborted) {
        reject(signal.reason);
        return;
      }
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  }, 20);

  await expectChainError(
    client.get("/slow"),
    "test_timeout",
    /test-reader did not answer within 20 ms/,
  );
});

test("ReadOnlyJsonClient aborts a request when its caller cancels", async () => {
  let seen: AbortSignal | undefined;
  const client = makeClient((_url, init) => {
    const signal = init?.signal;
    assert.ok(signal);
    seen = signal;
    return new Promise<Response>((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  }, 1_000);
  const controller = new AbortController();

  const request = client.get("/slow", controller.signal);
  await new Promise((resolve) => setImmediate(resolve));
  controller.abort(new Error("caller cancelled"));

  await assert.rejects(request, /caller cancelled/);
  assert.equal(seen?.aborted, true);
});

test("ReadOnlyJsonClient maps an aborted fetch as a timeout", async () => {
  const client = makeClient(async () => {
    const error = new Error("aborted");
    error.name = "AbortError";
    throw error;
  });

  await expectChainError(
    client.get("/slow"),
    "test_timeout",
    /test-reader did not answer within 250 ms/,
  );
});

test("ReadOnlyJsonClient maps an unreachable service", async () => {
  const client = makeClient(async () => {
    throw new Error("connect ECONNREFUSED 127.0.0.1:3002");
  });

  await expectChainError(
    client.get("/api/blocks/tip"),
    "test_unreachable",
    /cannot reach test-reader at https:\/\/reader\.example: connect ECONNREFUSED/,
  );
});

test("ReadOnlyJsonClient rejects a response over the byte limit", async () => {
  const client = makeClient(
    async () => new Response("x".repeat(17), { status: 200 }),
    250,
    16,
  );

  await expectChainError(
    client.get("/large"),
    "test_bad_response",
    /test-reader response exceeded 16 bytes/,
  );
});

test("ReadOnlyJsonClient accepts a response exactly at the byte limit", async () => {
  const body = JSON.stringify({ ok: true });
  const client = makeClient(
    async () => new Response(body, { status: 200 }),
    250,
    Buffer.byteLength(body),
  );

  assert.deepEqual(await client.get("/exact"), { ok: true });
});

test("ReadOnlyJsonClient rejects a non-JSON success response", async () => {
  const client = makeClient(
    async () => new Response("<html>not json</html>", { status: 200 }),
  );

  await expectChainError(
    client.get("/api/blocks/tip"),
    "test_bad_response",
    /test-reader returned a non-JSON response/,
  );
});

test("ReadOnlyJsonClient maps 404 to the service's not-found code", async () => {
  const client = makeClient(async () => new Response("missing", { status: 404 }));

  await expectChainError(
    client.get("/api/tx/missing"),
    "test_not_found",
    /test-reader has no record of that \(HTTP 404\)/,
  );
});

test("ReadOnlyJsonClient maps 429 to the rate-limit code", async () => {
  const client = makeClient(async () => new Response("slow down", { status: 429 }));

  await expectChainError(
    client.get("/api/ticker"),
    "test_rate_limited",
    /test-reader rate limit reached \(HTTP 429\)/,
  );
});
