/**
 * The fork boundary.
 *
 * A live chain cannot reach `LVR_FORK_HEIGHT` in a test -- at the configured
 * 15 s target it is months away -- so the boundary is built by hand: a run of
 * version-1 blocks that ends one block before the fork, then the block at the
 * fork height itself. That is the only height where the two versions meet, and
 * `validateBlock()` is what decides which one is legal there.
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { blockHash, mineHeaderSync, nextDifficulty, validateBlock } from "../src/block.ts";
import type { ChainConfig } from "../src/config.ts";
import { EMPTY_MERKLE_ROOT, generateKeyPair, sha256Hex, ZERO_HASH } from "../src/crypto.ts";
import { parseAssetAmount } from "../src/fees.ts";
import {
  blockVersionAt,
  LVR_BLOCK_VERSION,
  LVR_FORK_HEIGHT,
  LVR_LEGACY_BLOCK_VERSION,
  LVR_MINIMUM_FEE,
  LVR_MINER_BPS,
  LVR_TREASURY_BPS,
  lvrFeePolicy,
  lvrFeePolicyHash,
  lvrFeeSplit,
} from "../src/lvr-fork.ts";
import type { Block, BlockHeader } from "../src/types.ts";
import { DECIMALS } from "../src/units.ts";
import { openChain, testConfig } from "./helpers.ts";

const treasury = generateKeyPair();
const miner = generateKeyPair();

const FIRST_TIMESTAMP = Date.now() - 120_000;
const BLOCK_MS = 1_000;
const DIFFICULTY = 2;

async function forkConfig(): Promise<ChainConfig> {
  return testConfig({
    fees: {
      enabled: true,
      activationHeight: 0,
      wallets: { lvr: treasury.address },
      burnAddresses: {},
      dir: "./fee-wallets",
    },
  });
}

/** A run of one-second-spaced blocks that ends at `lastHeight`. */
function historyEndingAt(lastHeight: number, config: ChainConfig, length = 12): Block[] {
  const blocks: Block[] = [];
  let prevHash = ZERO_HASH;
  for (let index = 0; index < length; index += 1) {
    const height = lastHeight - length + 1 + index;
    const header = mineHeaderSync(
      {
        version: blockVersionAt(height),
        chainId: config.chainId,
        height,
        prevHash,
        merkleRoot: EMPTY_MERKLE_ROOT,
        stateRoot: ZERO_HASH,
        timestamp: FIRST_TIMESTAMP + index * BLOCK_MS,
        difficulty: DIFFICULTY,
        nonce: 0,
        miner: miner.address,
      },
      DIFFICULTY,
    );
    blocks.push({ header, transactions: [] });
    prevHash = blockHash(header);
  }
  return blocks;
}

/** The block that follows `history`, with any header field overridden. */
function childOf(
  history: readonly Block[],
  config: ChainConfig,
  overrides: Partial<BlockHeader>,
): Block {
  const parent = history[history.length - 1]!;
  const height = parent.header.height + 1;
  const difficulty = nextDifficulty(history, config);
  const header = mineHeaderSync(
    {
      version: blockVersionAt(height),
      chainId: config.chainId,
      height,
      prevHash: blockHash(parent.header),
      merkleRoot: EMPTY_MERKLE_ROOT,
      stateRoot: ZERO_HASH,
      timestamp: parent.header.timestamp + BLOCK_MS,
      difficulty,
      nonce: 0,
      miner: miner.address,
      ...overrides,
    },
    difficulty,
  );
  return { header, transactions: [] };
}

test("the compiled policy is the 0.66 LVR protocol fee split 80/20", () => {
  assert.equal(LVR_MINIMUM_FEE, parseAssetAmount("0.66", DECIMALS));
  assert.equal(LVR_MINER_BPS, 8_000);
  assert.equal(LVR_TREASURY_BPS, 2_000);
  assert.equal(LVR_MINER_BPS + LVR_TREASURY_BPS, 10_000);

  const policy = lvrFeePolicy(treasury.address);
  assert.equal(policy.mode, "split");
  assert.equal(policy.minimumFee, LVR_MINIMUM_FEE);
  assert.equal(policy.treasury, treasury.address);
  assert.equal(policy.minerBps, LVR_MINER_BPS);
  assert.equal(policy.treasuryBps, LVR_TREASURY_BPS);
  assert.match(policy.policyHash, /^[0-9a-f]{64}$/);

  assert.notEqual(lvrFeePolicyHash(generateKeyPair().address), policy.policyHash);
  assert.throws(() => lvrFeePolicy("not-an-address"), /not a valid address/);
});

test("the fork is fixed at height 1,000,000 and the versions change there", () => {
  assert.equal(LVR_FORK_HEIGHT, 1_000_000);
  assert.equal(blockVersionAt(LVR_FORK_HEIGHT - 1), LVR_LEGACY_BLOCK_VERSION);
  assert.equal(blockVersionAt(LVR_FORK_HEIGHT), LVR_BLOCK_VERSION);
  assert.equal(blockVersionAt(LVR_FORK_HEIGHT + 1), LVR_BLOCK_VERSION);
});

test("a version-2 fee is split without losing a unit", () => {
  const fee = LVR_MINIMUM_FEE + 123n;
  const split = lvrFeeSplit(fee);
  assert.equal(split.miner + split.treasury, fee);
  assert.equal(split.treasury, (fee * BigInt(LVR_TREASURY_BPS)) / 10_000n);
  assert.throws(() => lvrFeeSplit(LVR_MINIMUM_FEE - 1n), /below the 0.66 LVR minimum/);
});

test("the block at the fork height must be version 2 and commit to the policy", async () => {
  const config = await forkConfig();
  const history = historyEndingAt(LVR_FORK_HEIGHT - 1, config);

  const good = childOf(history, config, {
    version: 2,
    feePolicyHash: lvrFeePolicyHash(treasury.address),
  });
  assert.equal(good.header.height, LVR_FORK_HEIGHT);
  assert.doesNotThrow(() => validateBlock(good, history, config));

  const legacy = childOf(history, config, { version: 1 });
  assert.throws(() => validateBlock(legacy, history, config), /must use version 2/);

  const noHash = childOf(history, config, { version: 2 });
  assert.throws(() => validateBlock(noHash, history, config), /does not match/);

  const wrongHash = childOf(history, config, {
    version: 2,
    feePolicyHash: sha256Hex("someone else's treasury"),
  });
  assert.throws(() => validateBlock(wrongHash, history, config), /does not match/);
});

test("the block before the fork must stay version 1", async () => {
  const config = await forkConfig();
  const history = historyEndingAt(LVR_FORK_HEIGHT - 2, config);

  const legacy = childOf(history, config, { version: 1 });
  assert.equal(legacy.header.height, LVR_FORK_HEIGHT - 1);
  assert.doesNotThrow(() => validateBlock(legacy, history, config));

  const early = childOf(history, config, {
    version: 2,
    feePolicyHash: lvrFeePolicyHash(treasury.address),
  });
  assert.throws(() => validateBlock(early, history, config), /must use version 1/);
});

test("the chain's fee policy is the surcharge before the fork and the split after", async () => {
  const config = await forkConfig();
  const chain = await openChain(config);
  try {
    const before = chain.feePolicyAt(LVR_FORK_HEIGHT - 1);
    assert.equal(before?.mode ?? "legacy", "legacy");

    const at = chain.feePolicyAt(LVR_FORK_HEIGHT);
    assert.equal(at?.mode, "split");
    assert.equal(at?.mode === "split" ? at.treasury : null, treasury.address);
    assert.equal(at?.mode === "split" ? at.minimumFee : null, LVR_MINIMUM_FEE);
  } finally {
    await chain.close();
  }
});
