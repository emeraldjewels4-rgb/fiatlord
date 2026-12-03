import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { writeBlkDatadir } from "./blk-dat-fixture.ts";

const execFileAsync = promisify(execFile);
const CHAIN_DIR = fileURLToPath(new URL("..", import.meta.url));

test("bitcoin blocks and transactions read a local blk*.dat datadir", async () => {
  const datadir = await mkdtemp(join(tmpdir(), "blk-cli-"));
  try {
    const fixture = await writeBlkDatadir(datadir);
    const baseArgs = ["src/cli.ts", "bitcoin"];

    const { stdout: blocksOut } = await execFileAsync(
      process.execPath,
      [...baseArgs, "blocks", "--datadir", datadir, "--limit", "1"],
      { cwd: CHAIN_DIR },
    );
    assert.deepEqual(JSON.parse(blocksOut), [
      {
        file: "blk00000.dat",
        offset: fixture.blockOffset,
        size: fixture.blockSize,
        hash: fixture.blockHash,
        version: 1,
        previousHash: "0".repeat(64),
        merkleRoot: fixture.txid,
        time: 1_700_000_000,
        bits: "1d00ffff",
        nonce: 0,
        transactionIds: [fixture.txid],
      },
    ]);

    const { stdout: txsOut } = await execFileAsync(
      process.execPath,
      [...baseArgs, "transactions", "--datadir", datadir],
      { cwd: CHAIN_DIR },
    );
    assert.deepEqual(JSON.parse(txsOut), [
      {
        txid: fixture.txid,
        blockHash: fixture.blockHash,
        file: "blk00000.dat",
        blockOffset: fixture.blockOffset,
        offset: fixture.txOffset,
        size: fixture.txSize,
      },
    ]);

    await assert.rejects(
      () =>
        execFileAsync(
          process.execPath,
          [...baseArgs, "blocks", "--datadir", datadir, "--limit", "0"],
          { cwd: CHAIN_DIR },
        ),
      (error: unknown) => {
        const failure = error as { code?: number; stderr?: string };
        assert.equal(failure.code, 1);
        assert.match(failure.stderr ?? "", /integer from 1 to/);
        return true;
      },
    );
  } finally {
    await rm(datadir, { recursive: true, force: true });
  }
});

test("bitcoin blk commands are documented", async () => {
  const help = await execFileAsync(process.execPath, ["src/cli.ts", "--help"], {
    cwd: CHAIN_DIR,
  });
  assert.match(help.stdout, /^  bitcoin blocks/m);
  assert.match(help.stdout, /^  bitcoin transactions/m);
  assert.match(help.stdout, /--datadir <path>/);
});
