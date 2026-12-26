import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

const REPO_ROOT = join(import.meta.dirname, "..", "..");

/**
 * Deploy and operator docs must not point at files that do not exist. The
 * Windows docs use backslashes; normalize them before checking the path.
 */
const DOCS = [
  "chain/deploy/LAUNCH.md",
  "chain/deploy/windows/README.md",
  "chain/README.md",
  "chain/docs/imported-zpc-transfer.md",
  "chain/docs/zpc-fee-fork-upgrade.md",
  "COINS.md",
  "fusion/FUSED_STACK.md",
];

const LOCAL_CHAIN_PATH = /chain[/\\](?:deploy|scripts|docs|test|src)[/\\][A-Za-z0-9._/-]+/g;

test("deploy docs point only at local chain files that exist", () => {
  const missing: string[] = [];
  let checked = 0;

  for (const doc of DOCS) {
    const text = readFileSync(join(REPO_ROOT, doc), "utf8");
    const paths = text.match(LOCAL_CHAIN_PATH) ?? [];
    for (const raw of paths) {
      const path = raw.replaceAll("\\", "/").replace(/[.,;:)]+$/, "");
      checked += 1;
      if (!existsSync(join(REPO_ROOT, path))) {
        missing.push(`${doc}: ${path}`);
      }
    }
  }

  assert.ok(checked > 0, "expected to find local chain paths in the docs");
  assert.deepEqual(missing, [], `deploy docs reference missing files: ${missing.join(", ")}`);
});

test("the Windows README names the fee rehearsal script and it exists", () => {
  const readme = readFileSync(join(REPO_ROOT, "chain/deploy/windows/README.md"), "utf8");
  assert.match(readme, /node scripts\/rehearse-fee-switch\.ts/);
  assert.equal(existsSync(join(REPO_ROOT, "chain/scripts/rehearse-fee-switch.ts")), true);
});
