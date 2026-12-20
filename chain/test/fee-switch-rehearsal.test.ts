import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const CHAIN_DIR = fileURLToPath(new URL("..", import.meta.url));

test(
  "rehearses the fee split and monthly burn on a test chain",
  { timeout: 120_000 },
  async () => {
    // The script runs the real CLI and node on throwaway chains; isolating the
    // CHAIN_* environment keeps the rehearsal independent of deployment env.
    const env: NodeJS.ProcessEnv = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (!key.startsWith("CHAIN_") && value !== undefined) env[key] = value;
    }
    const { stdout } = await execFileAsync(
      process.execPath,
      ["scripts/rehearse-fee-switch.ts"],
      { cwd: CHAIN_DIR, env },
    );

    assert.match(stdout, /approved fork: height 172800, minimum fee 0\.66 NIGHTOWL, split 20\/80/);
    assert.match(stdout, /pre-fork burn: surcharge 0\.66 NIGHTOWL to the fee wallet/);
    assert.match(stdout, /pre-fork burn: 0\.659 NIGHTOWL sent to the burn address, uncredited; key deleted; total supply fell by 0\.659 NIGHTOWL/);
    assert.match(stdout, /fork block 2: version 2, policy hash [0-9a-f]{16}\.\.\./);
    assert.match(stdout, /fee split at fork: miner 0\.132 NIGHTOWL, treasury 0\.528 NIGHTOWL \(20\/80\); minimum 0\.66 NIGHTOWL enforced/);
    assert.match(stdout, /post-fork burn: fee 0\.66 NIGHTOWL, 0\.528 NIGHTOWL sent to the burn address, key deleted/);
    assert.match(stdout, /post-fork note: split blocks credit the burn address, so total supply changed only by the block reward/);
    assert.match(stdout, /missing treasury: fees\.wallets\.nightowl absent, so the fork policy is refused with missing_fee_treasury/);
    assert.match(stdout, /rehearsal passed; chain\/chain\.config\.json was not changed/);
  },
);
