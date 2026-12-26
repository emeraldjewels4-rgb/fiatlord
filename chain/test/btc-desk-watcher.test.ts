import assert from "node:assert/strict";
import { test } from "node:test";
import type { BtcPaymentObservation, BtcWatcher } from "../src/btc-desk.ts";
import {
  createResilientBitcoinWatcher,
  createResilientBtcWatcher,
  ResilientBtcWatcher,
} from "../src/btc-desk-watcher.ts";
import { ChainError } from "../src/errors.ts";

const ADDRESS = "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4";

function observation(confirmations = 3): BtcPaymentObservation {
  return {
    txid: "a".repeat(64),
    address: ADDRESS,
    sats: 100_000,
    confirmations,
  };
}

function watcher(observe: BtcWatcher["observe"]): BtcWatcher {
  return { observe };
}

test("watcher failover uses the next watcher when the first fails", async () => {
  const failures: unknown[] = [];
  const resilient = createResilientBtcWatcher({
    watchers: [
      watcher(async () => {
        throw new ChainError("primary down", "bitcoin_unreachable");
      }),
      watcher(async () => observation(4)),
    ],
    timeoutMs: 100,
    retries: 0,
    sleep: async () => {},
    onFailure: (error) => failures.push(error),
  });

  const seen = await resilient.observe(ADDRESS, 100_000);

  assert.deepEqual(seen, observation(4));
  assert.equal(failures.length, 1);
  assert.ok(failures[0] instanceof ChainError);
  assert.equal(failures[0].code, "bitcoin_unreachable");
});

test("watcher timeout moves to the next watcher and never hangs", async () => {
  const failures: unknown[] = [];
  const resilient = createResilientBtcWatcher({
    watchers: [
      watcher(() => new Promise<BtcPaymentObservation | null>(() => {})),
      watcher(async () => observation(3)),
    ],
    timeoutMs: 20,
    retries: 0,
    sleep: async () => {},
    onFailure: (error) => failures.push(error),
  });

  const started = Date.now();
  const seen = await resilient.observe(ADDRESS, 100_000);
  const elapsed = Date.now() - started;

  assert.deepEqual(seen, observation(3));
  assert.ok(elapsed < 1000, `failover took ${elapsed} ms`);
  assert.equal(failures.length, 1);
  assert.ok(failures[0] instanceof ChainError);
  assert.equal(failures[0].code, "watcher_timeout");
});

test("all watchers failing throws watcher_unavailable after every attempt", async () => {
  let primaryCalls = 0;
  let backupCalls = 0;
  const sleeps: number[] = [];
  const failures: unknown[] = [];
  const resilient = createResilientBtcWatcher({
    watchers: [
      watcher(async () => {
        primaryCalls += 1;
        throw new Error("primary failed");
      }),
      watcher(async () => {
        backupCalls += 1;
        throw new Error("backup failed");
      }),
    ],
    timeoutMs: 100,
    retries: 1,
    sleep: async (ms) => {
      sleeps.push(ms);
      failures.push("sleep");
    },
    onFailure: (error) => failures.push(error),
  });

  await assert.rejects(
    () => resilient.observe(ADDRESS, 100_000),
    (error: unknown) => {
      assert.ok(error instanceof ChainError);
      assert.equal(error.code, "watcher_unavailable");
      assert.equal(error.message, "BTC payment watcher unavailable");
      return true;
    },
  );

  assert.equal(primaryCalls, 2);
  assert.equal(backupCalls, 2);
  assert.deepEqual(sleeps, [100]);
  assert.equal(failures.filter((entry) => entry instanceof Error).length, 4);
});

test("a retry succeeds after a transient watcher failure", async () => {
  let attempts = 0;
  const sleeps: number[] = [];
  const resilient = createResilientBtcWatcher({
    watchers: [
      watcher(async () => {
        attempts += 1;
        if (attempts === 1) throw new Error("temporary outage");
        return observation(2);
      }),
    ],
    timeoutMs: 100,
    retries: 1,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });

  assert.deepEqual(await resilient.observe(ADDRESS, 100_000), observation(2));
  assert.equal(attempts, 2);
  assert.deepEqual(sleeps, [100]);
});

test("a failing failure callback does not stop failover", async () => {
  const resilient = createResilientBtcWatcher({
    watchers: [
      watcher(async () => {
        throw new Error("primary failed");
      }),
      watcher(async () => observation(5)),
    ],
    timeoutMs: 100,
    retries: 0,
    onFailure: () => {
      throw new Error("observer failed");
    },
  });

  assert.deepEqual(await resilient.observe(ADDRESS), observation(5));
});

test("resilient watcher validates its configuration", () => {
  assert.throws(
    () => createResilientBtcWatcher({ watchers: [] }),
    (error: unknown) => {
      assert.ok(error instanceof ChainError);
      assert.equal(error.code, "bad_config");
      return true;
    },
  );
  assert.throws(
    () => new ResilientBtcWatcher({ watchers: [{} as BtcWatcher] }),
    /observe method/,
  );
  assert.throws(
    () => createResilientBtcWatcher({ watchers: [watcher(async () => null)], timeoutMs: 0 }),
    /timeoutMs/,
  );
  assert.throws(
    () => createResilientBtcWatcher({ watchers: [watcher(async () => null)], retries: -1 }),
    /retries/,
  );
  assert.throws(
    () => createResilientBtcWatcher({ watchers: [watcher(async () => null)], retries: 1.5 }),
    /retries/,
  );
});

test("createResilientBitcoinWatcher reads failover URLs in order and dedupes them", async () => {
  const urls: string[] = [];
  const resilient = createResilientBitcoinWatcher(
    { BITCOIN_RPC_URLS: "https://one.test, https://two.test, https://one.test, " },
    {
      timeoutMs: 100,
      retries: 0,
      sleep: async () => {},
      createWatcher: (url) => {
        urls.push(url);
        return watcher(async () => {
          if (url === "https://one.test") throw new Error("down");
          return observation(7);
        });
      },
    },
  );

  assert.deepEqual(await resilient.observe(ADDRESS, 100_000), observation(7));
  assert.deepEqual(urls, ["https://one.test", "https://two.test"]);
});

test("createResilientBitcoinWatcher falls back to one URL and rejects empty overrides", async () => {
  const urls: string[] = [];
  const resilient = createResilientBitcoinWatcher(
    { BITCOIN_RPC_URLS: "  , ", BITCOIN_RPC_URL: "https://single.test" },
    {
      timeoutMs: 100,
      retries: 0,
      createWatcher: (url) => {
        urls.push(url);
        return watcher(async () => observation(1));
      },
    },
  );
  await resilient.observe(ADDRESS);
  assert.deepEqual(urls, ["https://single.test"]);

  assert.throws(
    () => createResilientBitcoinWatcher({}, { rpcUrls: [] }),
    (error: unknown) => {
      assert.ok(error instanceof ChainError);
      assert.equal(error.code, "bad_config");
      return true;
    },
  );
});
