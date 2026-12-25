import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { QuoteGuard } from "../src/quote-guard.ts";
import { removeDir, tempDir } from "./helpers.ts";

test("the request rate is counted per client in a fixed window", async () => {
  let clock = 1_000;
  const guard = new QuoteGuard({
    maxRequestsPerWindow: 2,
    windowMs: 100,
    now: () => clock,
  });

  await guard.run("a", async () => 1);
  await guard.run("a", async () => 2);
  await assert.rejects(guard.run("a", async () => 3), /too many quote requests/);

  // Another client has its own bucket.
  await guard.run("b", async () => 4);

  clock += 101;
  await guard.run("a", async () => 5);
});

test("the concurrency cap refuses work instead of queueing it", async () => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const guard = new QuoteGuard({ maxConcurrent: 1, requestTimeoutMs: 1_000 });

  const first = guard.run("a", async () => {
    await held;
    return "first";
  });
  await assert.rejects(guard.run("b", async () => "second"), /quote service is busy/);
  release();
  assert.equal(await first, "first");
});

test("a quote deadline is a timeout error, not a silent success", async () => {
  const guard = new QuoteGuard({ requestTimeoutMs: 10 });
  await assert.rejects(
    guard.run("a", () => new Promise<string>(() => {})),
    (error: unknown) => {
      assert.equal((error as { code?: string }).code, "timeout");
      return true;
    },
  );
});

test("a timed-out task does not wedge the concurrency slot", async () => {
  let seen: AbortSignal | undefined;
  const guard = new QuoteGuard({ maxConcurrent: 1, requestTimeoutMs: 10 });
  await assert.rejects(
    guard.run("a", (signal) => {
      seen = signal;
      return new Promise<string>(() => {});
    }),
    /timed out/,
  );
  assert.equal(seen?.aborted, true);
  assert.equal(await guard.run("b", async () => "next"), "next");
});

test("the guard reports the remaining window and persists buckets across restarts", async () => {
  const dir = await tempDir();
  const statePath = join(dir, "quote-guard-state.json");
  try {
    let clock = 1_000;
    const guard = new QuoteGuard({
      maxRequestsPerWindow: 1,
      windowMs: 60_000,
      now: () => clock,
      statePath,
    });
    assert.deepEqual(await guard.rateLimitStatus("a"), { limit: 1, remaining: 1, reset: 61 });
    await guard.run("a", async () => 1);
    assert.deepEqual(await guard.rateLimitStatus("a"), { limit: 1, remaining: 0, reset: 61 });
    guard.flush();
    assert.equal(existsSync(statePath), true, "flush must write the state file");

    // A restart inside the same window keeps the spent bucket.
    const restarted = new QuoteGuard({
      maxRequestsPerWindow: 1,
      windowMs: 60_000,
      now: () => clock,
      statePath,
    });
    assert.equal((await restarted.rateLimitStatus("a")).remaining, 0);
    await assert.rejects(restarted.run("a", async () => 2), /too many quote requests/);
    assert.equal(await restarted.run("b", async () => 3), 3);

    // A restart after the window expires starts clean.
    clock += 60_000;
    const expired = new QuoteGuard({
      maxRequestsPerWindow: 1,
      windowMs: 60_000,
      now: () => clock,
      statePath,
    });
    assert.equal((await expired.rateLimitStatus("a")).remaining, 1);
  } finally {
    await removeDir(dir);
  }
});

test("an oversized request URL is rejected before parsing", () => {
  const guard = new QuoteGuard({ maxUrlLength: 10 });
  assert.throws(() => guard.checkUrlLength("/quote?from=BTC"), /too long/);
  assert.doesNotThrow(() => guard.checkUrlLength("/health"));
});
