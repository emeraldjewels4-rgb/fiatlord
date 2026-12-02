import assert from "node:assert/strict";
import { test } from "node:test";
import { fetchJson } from "../src/fetch.ts";

test("fetchJson caps an oversized price-feed response", async () => {
  const fetchImpl = (async () =>
    new Response("x".repeat(17), { status: 200 })) as typeof fetch;

  await assert.rejects(
    () =>
      fetchJson(fetchImpl, "https://prices.test/latest", {
        what: "test",
        maxResponseBytes: 16,
      }),
    (error: unknown) => {
      assert.equal((error as { code?: string }).code, "prices_unavailable");
      assert.match((error as Error).message, /price feed test response exceeded 16 bytes/);
      return true;
    },
  );
});
