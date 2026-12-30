import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Chain } from "../src/chain.ts";
import { loadConfig } from "../src/config.ts";
import { silentLogger } from "../src/log.ts";

const REPO_ROOT = join(import.meta.dirname, "..", "..");
const CONFIG_PATH = join(REPO_ROOT, "chain", "chain.config.json");
const ZERO_HASH = "0".repeat(64);
// seed-preflight.sh also pins the live Ember and Tide genesis hashes. These
// are not the shipped Entangle config's genesis hash. deploy-profiles.test.ts
// checks that both pins are enforced.
const LIVE_EMBER_GENESIS_HASH = "00363c77d5cc400d254fbc02f0efddda0c27aaf8b57b8332578f52400eec032c";
const LIVE_TIDE_GENESIS_HASH = "0028fa617ee3a06c2bcbbef43263a417a275b1f0637181ead02eeddb4a50b271";
// The fused stack bundle leaves out files such as .github/workflows. When the
// bundle check sets this root, pinned files missing from the bundle are read
// from that checkout instead.
const FALLBACK_ROOT = process.env.CONFIG_PINS_FALLBACK_ROOT ?? null;

/**
 * Files that pin the shipped chain config's SHA-256 and/or its genesis hash.
 * Windows scripts, the Windows install workflow and the deploy docs must all
 * agree with chain/chain.config.json; a stale pin fails this test in CI.
 */
const PINNED: Array<{
  path: string;
  needs: { configSha?: boolean; genesisHash?: boolean };
  extraGenesisHashes?: string[];
}> = [
  { path: ".github/workflows/windows-install.yml", needs: { configSha: true, genesisHash: true } },
  { path: "chain/deploy/windows/watchdog.ps1", needs: { configSha: true, genesisHash: true } },
  { path: "chain/deploy/windows/install-service.ps1", needs: { configSha: true, genesisHash: true } },
  { path: "chain/deploy/windows/watchdog.tests.ps1", needs: { configSha: true, genesisHash: true } },
  { path: "chain/deploy/windows/README.md", needs: { configSha: true, genesisHash: true } },
  { path: "chain/deploy/windows/build-installer.sh", needs: { configSha: true, genesisHash: true } },
  { path: "chain/deploy/LAUNCH.md", needs: { genesisHash: true } },
  {
    path: "chain/deploy/seed-preflight.sh",
    needs: { genesisHash: true },
    // The Ember and Tide profile preflight pins each live chain by default.
    extraGenesisHashes: [LIVE_EMBER_GENESIS_HASH, LIVE_TIDE_GENESIS_HASH],
  },
  { path: "chain/deploy/check-node-version.mjs", needs: { genesisHash: true } },
];

function readPinned(root: string, path: string): string | null {
  try {
    return readFileSync(join(root, path), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

async function shippedGenesisHash(): Promise<string> {
  const config = loadConfig(CONFIG_PATH, {});
  config.dataDir = mkdtempSync(join(tmpdir(), "config-pins-"));
  config.p2p.port = 0;
  config.rpc.port = 0;
  const chain = await Chain.open(config, { log: silentLogger });
  try {
    return chain.genesisHash;
  } finally {
    await chain.close();
    rmSync(config.dataDir, { recursive: true, force: true });
  }
}

test("seed-preflight pins both live Ember and Tide genesis hashes", () => {
  const text = readPinned(REPO_ROOT, "chain/deploy/seed-preflight.sh") ?? (FALLBACK_ROOT ? readPinned(FALLBACK_ROOT, "chain/deploy/seed-preflight.sh") : null);
  assert.ok(text, "seed-preflight.sh must be present");
  assert.ok(text.includes(LIVE_EMBER_GENESIS_HASH), "seed-preflight.sh must pin the live Ember genesis hash");
  assert.ok(text.includes(LIVE_TIDE_GENESIS_HASH), "seed-preflight.sh must pin the live Tide genesis hash");
});

function feeObjectBody(text: string, field: string): string {
  const match = new RegExp(`"${field}"\\s*:\\s*\\{`).exec(text);
  assert.ok(match, `chain.config.json is missing fees.${field}`);
  const open = text.indexOf("{", match.index);
  let depth = 0;
  for (let index = open; index < text.length; index += 1) {
    if (text[index] === "{") depth += 1;
    else if (text[index] === "}") {
      depth -= 1;
      if (depth === 0) return text.slice(open + 1, index);
    }
  }
  throw new Error(`fees.${field} is not closed`);
}

test("shipped chain config has no duplicate fee wallet or burn-address keys", () => {
  const text = readFileSync(CONFIG_PATH, "utf8");
  for (const field of ["wallets", "burnAddresses"]) {
    const body = feeObjectBody(text, field);
    const keys = [...body.matchAll(/"([^"]+)"\s*:/g)].map((match) => match[1]!.toLowerCase());
    const duplicates = keys.filter((key, index) => keys.indexOf(key) !== index);
    assert.deepEqual(duplicates, [], `chain.config.json has duplicate fees.${field} key(s): ${duplicates.join(", ")}`);
  }
});

test("deploy files pin the shipped config SHA-256 and genesis hash", async (t) => {
  const configSha = createHash("sha256").update(readFileSync(CONFIG_PATH)).digest("hex");
  const genesisHash = await shippedGenesisHash();
  const skipped: string[] = [];

  for (const { path, needs, extraGenesisHashes } of PINNED) {
    const allowed = new Set([configSha, genesisHash, ...(extraGenesisHashes ?? [])]);
    let text = readPinned(REPO_ROOT, path);
    if (text === null && FALLBACK_ROOT) text = readPinned(FALLBACK_ROOT, path);
    if (text === null) {
      if (FALLBACK_ROOT) {
        skipped.push(path);
        continue;
      }
      assert.fail(`${path} is missing`);
    }
    const hashes = [...new Set(text.match(/\b[0-9a-f]{64}\b/g) ?? [])].filter((hash) => hash !== ZERO_HASH);
    const stale = hashes.filter((hash) => !allowed.has(hash));
    assert.deepEqual(
      stale,
      [],
      `${path} pins stale hash(es); update them to config ${configSha} and genesis ${genesisHash}`,
    );
    if (needs.configSha) {
      assert.ok(hashes.includes(configSha), `${path} must pin the shipped config SHA-256 ${configSha}`);
    }
    if (needs.genesisHash) {
      assert.ok(hashes.includes(genesisHash), `${path} must pin the shipped genesis hash ${genesisHash}`);
    }
  }
  if (skipped.length > 0) t.diagnostic(`pinned files not found in bundle or checkout: ${skipped.join(", ")}`);
});
