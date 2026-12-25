import assert from "node:assert/strict";
import { test } from "node:test";
import {
  blockHash,
  blockRewardAt,
  difficultyTargetHex,
  hashMeetsTarget,
  headerHasher,
  nextDifficulty,
} from "../src/block.ts";
import { defaultConfig, loadConfig } from "../src/config.ts";
import { generateKeyPair, sha256Hex } from "../src/crypto.ts";
import type { Block, BlockHeader } from "../src/types.ts";

const wallet = generateKeyPair();

const header: BlockHeader = {
  version: 1,
  chainId: "loveriver-entangle-test-1",
  height: 12,
  prevHash: sha256Hex("parent"),
  merkleRoot: sha256Hex("merkle"),
  stateRoot: sha256Hex("state"),
  timestamp: 1_764_547_200_000,
  difficulty: 7,
  nonce: 0,
  miner: wallet.address,
};

test("the miner's header hasher agrees with canonical block hashing", () => {
  const hash = headerHasher(header);
  for (const nonce of [0, 1, 42, 999_999, 0xffffffff]) {
    assert.equal(hash(nonce), blockHash({ ...header, nonce }), `nonce ${nonce}`);
  }
});

test("retargets difficulty without a proportional clamp", () => {
  const config = defaultConfig();
  config.genesis.retargetInterval = 4;
  config.genesis.blockTimeMs = 1_000;
  config.genesis.minDifficulty = 1;

  // The window from height 3 to 7 took 100ms where 4s was expected: difficulty
  // must rise by the full 40x, not stop at the old 4x clamp.
  const history: Block[] = [];
  const start = 1_764_547_200_000;
  for (let height = 0; height <= 7; height += 1) {
    history.push({
      header: { ...header, height, difficulty: 100, timestamp: start + height * 25 },
      transactions: [],
    });
  }

  assert.equal(nextDifficulty(history, config), 4_000);
});

test("pays 1 NIGHTOWL far above the old cap when maxSupply is null", () => {
  const config = loadConfig("chain.config.json", {});
  const oldCap = 998_999_999_999_001n * 100_000_000n;
  const supply = oldCap * 10n;

  assert.equal(config.genesis.maxSupply, undefined, "the launch config has no cap");
  assert.equal(blockRewardAt(config, 1_000_000, supply), 100_000_000n);
  const capped = defaultConfig();
  capped.genesis.maxSupply = oldCap.toString();
  assert.equal(
    blockRewardAt(capped, 1_000_000, supply),
    0n,
    "an explicit cap still stops rewards, so removing the cap is what changes this",
  );
});

test("comparing hex targets matches comparing big integers", () => {
  for (const difficulty of [1, 2, 3, 7, 1000, 500_000]) {
    const target = difficultyTargetHex(difficulty);
    assert.equal(target.length, 64);
    for (const probe of ["0".repeat(64), "f".repeat(64), sha256Hex(`probe-${difficulty}`)]) {
      assert.equal(probe < target, hashMeetsTarget(probe, difficulty), `difficulty ${difficulty}`);
    }
  }
});
