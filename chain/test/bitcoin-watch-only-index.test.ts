import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  createWatchOnlyAddressProvider,
  scanWatchOnlyGap,
  WatchOnlyAddressGenerator,
} from "../src/bitcoin-watch-only.ts";
import { ChainError } from "../src/errors.ts";

const ZPUB =
  "zpub6rFR7y4Q2AijBEqTUquhVz398htDFrtymD9xYYfG1m4wAcvPhXNfE3EfH1r1ADqtfSdVCToUG868RvUUkgDKf31mGDtKsAYz2oz2AGutZYs";
const ADDRESS_0 = "bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu";
const ADDRESS_1 = "bc1qnjg0jd8228aq7egyzacy8cys3knf9xvrerkf9g";

async function tempDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), "btc-watch-index-"));
}

test("persisted address index avoids reuse after a fresh provider and skips used addresses", async () => {
  const dir = await tempDir();
  try {
    const indexPath = join(dir, "address-index.json");
    const first = createWatchOnlyAddressProvider(ZPUB, { indexStatePath: indexPath });
    assert.equal(first(new Set()), ADDRESS_0);
    assert.deepEqual(JSON.parse(readFileSync(indexPath, "utf8")), {
      version: 1,
      nextIndex: 1,
    });

    const second = createWatchOnlyAddressProvider(ZPUB, { indexStatePath: indexPath });
    assert.equal(second(new Set()), ADDRESS_1);
    assert.deepEqual(JSON.parse(readFileSync(indexPath, "utf8")), {
      version: 1,
      nextIndex: 2,
    });

    const generator = new WatchOnlyAddressGenerator(ZPUB);
    const thirdUsed = generator.addressAt(2);
    const third = createWatchOnlyAddressProvider(ZPUB, { indexStatePath: indexPath });
    const chosen = third(new Set([thirdUsed]));
    assert.equal(chosen, generator.addressAt(3));
    assert.deepEqual(JSON.parse(readFileSync(indexPath, "utf8")), {
      version: 1,
      nextIndex: 4,
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("corrupt or invalid persisted address index fails closed", async () => {
  const dir = await tempDir();
  try {
    const indexPath = join(dir, "address-index.json");
    writeFileSync(indexPath, "{not-json", "utf8");
    assert.throws(
      () => createWatchOnlyAddressProvider(ZPUB, { indexStatePath: indexPath }),
      (error: unknown) => {
        assert.ok(error instanceof ChainError);
        assert.equal(error.code, "state_corrupt");
        return true;
      },
    );

    writeFileSync(indexPath, JSON.stringify({ version: 1, nextIndex: -1 }), "utf8");
    assert.throws(
      () => createWatchOnlyAddressProvider(ZPUB, { indexStatePath: indexPath }),
      (error: unknown) => {
        assert.ok(error instanceof ChainError);
        assert.equal(error.code, "state_corrupt");
        return true;
      },
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("gap scan stops after the gap limit for an unused xpub", async () => {
  const result = await scanWatchOnlyGap(ZPUB, {
    isUsed: () => false,
    gapLimit: 5,
  });
  assert.deepEqual(result, { highestUsedIndex: null, scanned: 5, used: [] });
});

test("gap scan finds used addresses and stops after consecutive unused ones", async () => {
  const generator = new WatchOnlyAddressGenerator(ZPUB);
  const used = new Set([generator.addressAt(0), generator.addressAt(25)]);
  const broad = await scanWatchOnlyGap(ZPUB, {
    isUsed: (address) => used.has(address),
    gapLimit: 30,
  });
  assert.equal(broad.highestUsedIndex, 25);
  assert.deepEqual(broad.used, [0, 25]);
  // It scans 30 unused addresses after the highest used index, up to 55.
  assert.equal(broad.scanned, 56);

  const oneUsed = new Set([generator.addressAt(0)]);
  const stopped = await scanWatchOnlyGap(ZPUB, {
    isUsed: (address) => oneUsed.has(address),
    gapLimit: 4,
  });
  assert.deepEqual(stopped, { highestUsedIndex: 0, scanned: 5, used: [0] });

  const fromTen = new Set([generator.addressAt(12)]);
  const ranged = await scanWatchOnlyGap(ZPUB, {
    isUsed: (address) => fromTen.has(address),
    gapLimit: 5,
    fromIndex: 10,
    maxIndex: 50,
  });
  assert.deepEqual(ranged, {
    highestUsedIndex: 12,
    scanned: 8,
    used: [12],
  });
});

test("gap scan validates options and supports maxIndex", async () => {
  const result = await scanWatchOnlyGap(ZPUB, {
    isUsed: () => false,
    gapLimit: 10,
    maxIndex: 3,
  });
  assert.deepEqual(result, { highestUsedIndex: null, scanned: 4, used: [] });

  await assert.rejects(
    scanWatchOnlyGap(ZPUB, {
      isUsed: () => false,
      gapLimit: 0,
    }),
    (error: unknown) => {
      assert.ok(error instanceof ChainError);
      assert.equal(error.code, "bad_config");
      return true;
    },
  );
});
