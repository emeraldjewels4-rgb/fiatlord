import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

const REPO_ROOT = join(import.meta.dirname, "..", "..");

/**
 * Fee wording snapshot: the operator docs must describe the shipped fee rules
 * (fees on, 0.66 pre-fork surcharge, amount split at the fork, miner gets the
 * block reward only) and must not bring back the old 20/80 wording.
 */
const DOC_RULES: Array<{ path: string; required: RegExp[] }> = [
  {
    path: "chain/deploy/LAUNCH.md",
    required: [
      /Protocol fee: on/,
      /Before block 172,800/,
      /0\.66 NIGHTOWL surcharge/,
      /goes to the NIGHTOWL fee wallet/,
      /goes to the coin's own fee wallet/,
      /miner gets the block reward only/,
    ],
  },
  {
    path: "chain/deploy/windows/README.md",
    required: [
      /fees\.enabled: true/,
      /Before block 172,800/,
      /0\.66 NIGHTOWL surcharge/,
      /goes to the NIGHTOWL fee wallet/,
      /excess goes to that coin's own fee wallet/,
      /miner gets the block reward only/,
    ],
  },
  {
    path: "chain/README.md",
    required: [
      /fees\.enabled: true/,
      /0\.66/,
      /172[_,]?800/,
      /miner and 100% to the fee wallets/,
      /excess goes[\s\S]*coin's own fee wallet/,
      /block reward only/,
    ],
  },
  {
    path: "COINS.md",
    required: [
      /fees\.enabled/,
      /Before block 172,800/,
      /0\.66 NIGHTOWL/,
      /minimum goes to/,
      /excess goes to the coin's own fee wallet/,
      /miner\s+gets the block reward only/,
    ],
  },
  {
    path: "chain/deploy/loveriver-entangle.env.example",
    required: [
      /fees\.enabled: true/,
      /block 172,800/,
      /0\.66 NIGHTOWL surcharge/,
      /minimum to fees\.wallets\.nightowl/,
      /excess to the coin's own wallet/,
    ],
  },
  {
    path: "chain/docs/imported-zpc-transfer.md",
    required: [
      /fees\.enabled: true/,
      /Before block 172,800/,
      /0\.66 NIGHTOWL surcharge/,
      /minimum goes to the NIGHTOWL fee wallet/,
      /goes to the ZPC fee wallet/,
    ],
  },
];

const FORBIDDEN = [
  /off until/i,
  /none before/i,
  /splits?\s+(?:its\s+)?fee\s+20\s*\/\s*80/i,
  /20\s*\/\s*80/,
  /80\s*\/\s*20/,
  /2_000\s*\/\s*8_000/,
  /20\s*%\s*miner/i,
  /80\s*%\s*(?:fee|fee wallet|treasury)/i,
];

test("fee wording in operator docs matches the shipped fee rules", () => {
  for (const { path, required } of DOC_RULES) {
    const text = readFileSync(join(REPO_ROOT, path), "utf8");
    for (const pattern of required) {
      assert.match(text, pattern, `${path} is missing fee wording ${pattern}`);
    }
    for (const pattern of FORBIDDEN) {
      assert.doesNotMatch(text, pattern, `${path} has stale fee wording ${pattern}`);
    }
  }
});
