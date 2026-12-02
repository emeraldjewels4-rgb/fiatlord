import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
  assert.match(help.stdout, /^  rune plan\s/m);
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

test("rune plan signs a non-default sighash with a 65-byte witness", async () => {
  const directory = await mkdtemp(join(tmpdir(), "cli-rune-"));
  try {
    const internalKey = join(directory, "internal.key");
    const fundingKey = join(directory, "funding.key");
    await writeFile(internalKey, `${"11".repeat(32)}\n`);
    await writeFile(fundingKey, `${"33".repeat(32)}\n`);

    const { stdout } = await execFileAsync(
      process.execPath,
      [
        "src/cli.ts",
        "rune",
        "plan",
        "--rune",
        "BUFFRUNE",
        "--premine",
        "1000",
        "--internal-key",
        internalKey,
        "--funding-txid",
        "22".repeat(32),
        "--funding-vout",
        "0",
        "--funding-amount",
        "100000",
        "--funding-key",
        fundingKey,
        "--change-script",
        `0014${"01".repeat(20)}`,
        "--sighash",
        "single",
        "--fee-rate",
        "2",
      ],
      { cwd: CHAIN_DIR, env: CHILD_ENV },
    );

    const plan = JSON.parse(stdout) as {
      signatureValid: boolean;
      reveal: { fee: string; vsize: number; witness: string[] };
    };
    const signature = plan.reveal.witness[0]!;
    assert.equal(signature.length, 130);
    assert.equal(signature.slice(-2), "03");
    assert.equal(plan.signatureValid, true);
    assert.equal(plan.reveal.fee, String(Math.ceil(plan.reveal.vsize * 2)));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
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
