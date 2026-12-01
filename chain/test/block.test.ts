import assert from "node:assert/strict";
import { test } from "node:test";
import {
  blockHash,
  difficultyTargetHex,
  hashMeetsTarget,
  headerHasher,
} from "../src/block.ts";
import { generateKeyPair, sha256Hex } from "../src/crypto.ts";
import type { BlockHeader } from "../src/types.ts";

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

test("comparing hex targets matches comparing big integers", () => {
  for (const difficulty of [1, 2, 3, 7, 1000, 500_000]) {
    const target = difficultyTargetHex(difficulty);
    assert.equal(target.length, 64);
    for (const probe of ["0".repeat(64), "f".repeat(64), sha256Hex(`probe-${difficulty}`)]) {
      assert.equal(probe < target, hashMeetsTarget(probe, difficulty), `difficulty ${difficulty}`);
    }
  }
});
