import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const CHAIN_DIR = fileURLToPath(new URL("..", import.meta.url));

function sqlEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.BITCOIN_DB_DATABASE;
  delete env.BITCOIN_DB_SERVER;
  delete env.BITCOIN_DB_USER;
  delete env.BITCOIN_DB_PASSWORD;
  return env;
}

test("db commands are documented", async () => {
  const { stdout } = await execFileAsync(process.execPath, ["src/cli.ts", "--help"], {
    cwd: CHAIN_DIR,
  });
  assert.match(stdout, /^  db blocks/m);
  assert.match(stdout, /^  db block/m);
  assert.match(stdout, /^  db transactions/m);
  assert.match(stdout, /^  db transaction/m);
  assert.match(stdout, /--db-server <name>/);
  assert.match(stdout, /--db-database <name>/);
});

test("db commands fail before connecting when configuration or input is invalid", async () => {
  await assert.rejects(
    () =>
      execFileAsync(process.execPath, ["src/cli.ts", "db", "blocks"], {
        cwd: CHAIN_DIR,
        env: sqlEnv(),
      }),
    (error: unknown) => {
      const failure = error as { code?: number; stderr?: string };
      assert.equal(failure.code, 1);
      assert.match(failure.stderr ?? "", /BITCOIN_DB_DATABASE is required/);
      return true;
    },
  );

  await assert.rejects(
    () =>
      execFileAsync(
        process.execPath,
        ["src/cli.ts", "db", "blocks", "--db-server", "localhost", "--db-database", "bitcoin", "--limit", "0"],
        { cwd: CHAIN_DIR, env: sqlEnv() },
      ),
    (error: unknown) => {
      const failure = error as { code?: number; stderr?: string };
      assert.equal(failure.code, 1);
      assert.match(failure.stderr ?? "", /SQL row limit must be an integer/);
      return true;
    },
  );

  await assert.rejects(
    () =>
      execFileAsync(
        process.execPath,
        ["src/cli.ts", "db", "transaction", "not-a-txid", "--db-server", "localhost", "--db-database", "bitcoin"],
        { cwd: CHAIN_DIR, env: sqlEnv() },
      ),
    (error: unknown) => {
      const failure = error as { code?: number; stderr?: string };
      assert.equal(failure.code, 1);
      assert.match(failure.stderr ?? "", /must be 64 hex characters/);
      return true;
    },
  );
});
