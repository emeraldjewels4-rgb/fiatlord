import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import { test } from "node:test";
import {
  OperatorAuth,
  RateLimiter,
  operatorRequestLine,
  payoutAuthorizationLine,
  signOperatorRequest,
  signPayoutAuthorization,
} from "../src/btc-desk-auth.ts";
import { ChainError } from "../src/errors.ts";

const NOW = 1_700_000_000_000;
const secretA = randomBytes(32).toString("hex");
const secretB = randomBytes(32).toString("hex");

function expectChainError(check: () => unknown, code: string, message: RegExp): void {
  assert.throws(check, (error: unknown) => {
    assert.ok(error instanceof ChainError);
    assert.equal(error.code, code);
    assert.match(error.message, message);
    return true;
  });
}

test("signs fresh operator requests with the documented lines", () => {
  assert.equal(
    operatorRequestLine("payout", "order-1", NOW, "nonce-12345678"),
    `nightowl-btc-desk/operator:payout:order-1:${NOW}:nonce-12345678`,
  );
  assert.equal(payoutAuthorizationLine("order-1"), "nightowl-btc-desk/payout:order-1");
  assert.equal(
    signPayoutAuthorization(secretA, "order-1"),
    createHmac("sha256", secretA).update("nightowl-btc-desk/payout:order-1").digest("hex"),
  );
  const signature = signOperatorRequest(secretA, "review", "order-1", NOW, "nonce-12345678");
  assert.match(signature, /^[0-9a-f]{64}$/);
  assert.equal(
    signature,
    createHmac("sha256", secretA)
      .update(`nightowl-btc-desk/operator:review:order-1:${NOW}:nonce-12345678`)
      .digest("hex"),
  );
});

test("verifies fresh requests, rejects replays and prunes nonces after the replay window", () => {
  let now = NOW;
  const auth = new OperatorAuth({ secret: secretA, now: () => now });
  const timestamp = NOW;
  const nonce = "nonce-12345678";
  const signature = signOperatorRequest(secretA, "payout", "order-1", timestamp, nonce);

  assert.equal(auth.verify("payout", "order-1", { signature, timestamp: String(timestamp), nonce }), true);
  assert.equal(auth.verify("payout", "order-1", { signature, timestamp: String(timestamp), nonce }), false);

  now += 10 * 60 * 1000;
  const newTimestamp = now;
  const newSignature = signOperatorRequest(secretA, "payout", "order-1", newTimestamp, nonce);
  assert.equal(
    auth.verify("payout", "order-1", {
      signature: newSignature,
      timestamp: String(newTimestamp),
      nonce,
    }),
    true,
  );
});

test("rejects stale, future, mismatched and malformed fresh requests", () => {
  let now = NOW;
  const auth = new OperatorAuth({ secret: secretA, now: () => now, maxSkewMs: 1_000 });
  const nonce = "nonce-12345678";

  const stale = signOperatorRequest(secretA, "payout", "order-1", NOW - 1_001, nonce);
  assert.equal(
    auth.verify("payout", "order-1", {
      signature: stale,
      timestamp: String(NOW - 1_001),
      nonce,
    }),
    false,
  );
  const future = signOperatorRequest(secretA, "payout", "order-1", NOW + 1_001, nonce);
  assert.equal(
    auth.verify("payout", "order-1", {
      signature: future,
      timestamp: String(NOW + 1_001),
      nonce,
    }),
    false,
  );

  const valid = signOperatorRequest(secretA, "payout", "order-1", NOW, nonce);
  assert.equal(auth.verify("review", "order-1", { signature: valid, timestamp: String(NOW), nonce }), false);
  assert.equal(auth.verify("payout", "order-2", { signature: valid, timestamp: String(NOW), nonce }), false);
  assert.equal(auth.verify("payout", "order-1", { signature: valid, timestamp: String(NOW) }), false);
  assert.equal(auth.verify("payout", "order-1", { signature: valid, nonce }), false);
  assert.equal(
    auth.verify("payout", "order-1", { signature: valid, timestamp: "not-a-number", nonce }),
    false,
  );
  assert.equal(
    auth.verify("payout", "order-1", { signature: valid, timestamp: String(NOW), nonce: "short" }),
    false,
  );
  assert.equal(
    auth.verify("payout", "order-1", { signature: valid, timestamp: String(NOW), nonce: "has space 123" }),
    false,
  );
  assert.equal(auth.verify("payout", "", { signature: valid, timestamp: String(NOW), nonce }), false);
  assert.equal(auth.verify("payout", "order-1", { signature: "xyz", timestamp: String(NOW), nonce }), false);
  assert.equal(auth.verify("payout", "order-1", {}), false);
});

test("accepts previous secrets for rotation", () => {
  const now = NOW;
  const auth = new OperatorAuth({
    secret: secretB,
    previousSecrets: [secretA],
    now: () => now,
  });
  const nonce = "rotation-nonce-1";
  const oldFresh = signOperatorRequest(secretA, "review", "order-1", now, nonce);
  assert.equal(
    auth.verify("review", "order-1", { signature: oldFresh, timestamp: String(now), nonce }),
    true,
  );
  const currentFresh = signOperatorRequest(secretB, "payout", "order-1", now, "rotation-nonce-2");
  assert.equal(
    auth.verify("payout", "order-1", {
      signature: currentFresh,
      timestamp: String(now),
      nonce: "rotation-nonce-2",
    }),
    true,
  );
  const unknownFresh = signOperatorRequest(
    randomBytes(32).toString("hex"),
    "payout",
    "order-1",
    now,
    "rotation-nonce-3",
  );
  assert.equal(
    auth.verify("payout", "order-1", {
      signature: unknownFresh,
      timestamp: String(now),
      nonce: "rotation-nonce-3",
    }),
    false,
  );
});

test("requires fresh signatures by default and allows a test-only legacy opt-out", () => {
  const legacy = signPayoutAuthorization(secretA, "order-1");
  const strict = new OperatorAuth({ secret: secretA, now: () => NOW });
  assert.equal(strict.verify("payout", "order-1", { signature: legacy }), false);
  assert.equal(strict.verify("review", "order-1", { signature: legacy }), false);
  assert.equal(strict.verify("pause", "payout-control", { signature: legacy }), false);
  assert.equal(strict.verify("resume", "payout-control", { signature: legacy }), false);
  assert.equal(strict.verify("report", "reconciliation", { signature: legacy }), false);

  const routes: Array<{ action: "payout" | "review" | "pause" | "resume" | "report"; target: string }> = [
    { action: "payout", target: "order-1" },
    { action: "review", target: "order-1" },
    { action: "pause", target: "payout-control" },
    { action: "resume", target: "payout-control" },
    { action: "report", target: "reconciliation" },
  ];
  for (const route of routes) {
    const nonce = `strict-${route.action}-nonce`;
    const signature = signOperatorRequest(secretA, route.action, route.target, NOW, nonce);
    assert.equal(strict.verify(route.action, route.target, { signature }), false);
    assert.equal(strict.verify(route.action, route.target, { signature, timestamp: String(NOW) }), false);
    assert.equal(strict.verify(route.action, route.target, { signature, nonce }), false);
    assert.equal(
      strict.verify(route.action, route.target, { signature, timestamp: String(NOW), nonce }),
      true,
    );
  }

  const permissive = new OperatorAuth({ secret: secretA, allowLegacyAuthForTests: true });
  assert.equal(permissive.verify("payout", "order-1", { signature: legacy }), true);
  assert.equal(permissive.verify("review", "order-1", { signature: legacy }), false);
  assert.equal(permissive.verify("pause", "payout-control", { signature: legacy }), false);
});

test("validates operator secrets and auth options", () => {
  expectChainError(() => new OperatorAuth({ secret: "" }), "missing_operator_secret", /required/);
  expectChainError(() => new OperatorAuth({ secret: "short" }), "weak_operator_secret", /at least 32/);
  expectChainError(
    () => new OperatorAuth({ secret: secretA, previousSecrets: ["short"] }),
    "weak_operator_secret",
    /previous operator secret/,
  );
  expectChainError(
    () => new OperatorAuth({ secret: secretA, maxSkewMs: -1 }),
    "bad_config",
    /maxSkewMs/,
  );
  expectChainError(
    () => new OperatorAuth({ secret: secretA, replayWindowMs: 0 }),
    "bad_config",
    /replayWindowMs/,
  );
});

test("rate limiter allows the limit, reports retry time and resets each window", () => {
  let now = NOW;
  const limiter = new RateLimiter({ limit: 2, windowMs: 1_000, now: () => now });

  assert.deepEqual(limiter.check("ip-1"), { allowed: true, retryAfterMs: 0, remaining: 1 });
  now += 100;
  assert.deepEqual(limiter.check("ip-1"), { allowed: true, retryAfterMs: 0, remaining: 0 });
  now += 100;
  assert.deepEqual(limiter.check("ip-1"), { allowed: false, retryAfterMs: 800, remaining: 0 });
  assert.deepEqual(limiter.check("ip-2"), { allowed: true, retryAfterMs: 0, remaining: 1 });

  now += 800;
  assert.deepEqual(limiter.check("ip-1"), { allowed: true, retryAfterMs: 0, remaining: 1 });
});

test("rate limiter rejects bad configuration", () => {
  expectChainError(() => new RateLimiter({ limit: 0, windowMs: 1_000 }), "bad_config", /rate limit/);
  expectChainError(() => new RateLimiter({ limit: 1, windowMs: 0 }), "bad_config", /window/);
  expectChainError(
    () => new RateLimiter({ limit: 1.5, windowMs: 1_000 }),
    "bad_config",
    /rate limit/,
  );
});
