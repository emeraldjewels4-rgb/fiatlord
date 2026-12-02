import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const CHAIN_DIR = fileURLToPath(new URL("..", import.meta.url));
const CHILD_ENV: NodeJS.ProcessEnv = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => !key.startsWith("CHAIN_")),
);

test("rune preflight is listed in the CLI help", async () => {
  const help = await execFileAsync(process.execPath, ["src/cli.ts", "--help"], {
    cwd: CHAIN_DIR,
    env: CHILD_ENV,
  });
  assert.match(help.stdout, /^  rune preflight\s/m);
});

test("rune preflight reports a valid offline etch", async () => {
  const { stdout } = await execFileAsync(
    process.execPath,
    [
      "src/cli.ts",
      "rune",
      "preflight",
      "--rune",
      "BUFFRUNE",
      "--network",
      "mainnet",
      "--height",
      "1050000",
      "--premine",
      "1000",
      "--cap",
      "100",
      "--amount",
      "1",
    ],
    { cwd: CHAIN_DIR, env: CHILD_ENV },
  );

  const result = JSON.parse(stdout) as {
    ok: boolean;
    network: string;
    height: number;
    rune: { name: string; display: string };
    minimum: { name: string };
    unlockHeight: number | null;
    supply: { total: string; overflow: boolean };
    checks: { minimum: boolean; unlocked: boolean; supply: boolean };
    errors: string[];
  };

  assert.equal(result.ok, true);
  assert.equal(result.network, "mainnet");
  assert.equal(result.height, 1_050_000);
  assert.equal(result.rune.name, "BUFFRUNE");
  assert.equal(result.rune.display, "BUFFRUNE");
  assert.equal(result.minimum.name, "A");
  assert.equal(result.unlockHeight, 926_303);
  assert.equal(result.supply.total, "1100");
  assert.equal(result.supply.overflow, false);
  assert.deepEqual(result.checks, { minimum: true, unlocked: true, supply: true });
  assert.deepEqual(result.errors, []);
});

test("rune preflight reports a locked name without signing anything", async () => {
  const { stdout } = await execFileAsync(
    process.execPath,
    [
      "src/cli.ts",
      "rune",
      "preflight",
      "--rune",
      "A",
      "--height",
      "840000",
      "--premine",
      "1",
    ],
    { cwd: CHAIN_DIR, env: CHILD_ENV },
  );

  const result = JSON.parse(stdout) as {
    ok: boolean;
    checks: { minimum: boolean; unlocked: boolean; supply: boolean };
    errors: string[];
  };

  assert.equal(result.ok, false);
  assert.deepEqual(result.checks, { minimum: false, unlocked: false, supply: true });
  assert.ok(result.errors.some((error) => error.includes("below the minimum")));
  assert.ok(result.errors.some((error) => error.includes("unlocks at block 1049999")));
});

test("rune preflight reports an empty supply", async () => {
  const { stdout } = await execFileAsync(
    process.execPath,
    ["src/cli.ts", "rune", "preflight", "--rune", "BUFFRUNE", "--height", "1050000"],
    { cwd: CHAIN_DIR, env: CHILD_ENV },
  );

  const result = JSON.parse(stdout) as {
    ok: boolean;
    checks: { supply: boolean };
    errors: string[];
  };

  assert.equal(result.ok, false);
  assert.equal(result.checks.supply, false);
  assert.ok(result.errors.some((error) => error.includes("greater than zero")));
});
