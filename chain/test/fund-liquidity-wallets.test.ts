/**
 * Guarded native liquidity funding script.
 *
 * The dry-run path must never contact a node. The broadcast path must refuse
 * without CONFIRM_FUNDING, refuse a read-only POST API, send exactly one
 * transfer from each of five genesis wallets, verify the final balances and
 * write a record without private keys. The real local node test also checks
 * the read-only --verify path.
 */

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { startNode } from "../src/node.ts";
import { parseAmount } from "../src/units.ts";
import { createWallet } from "../src/wallet.ts";
import { silentLogger, testConfig } from "./helpers.ts";

const execFileAsync = promisify(execFile);
const CHAIN_DIR = fileURLToPath(new URL("..", import.meta.url));
const SCRIPT = join(CHAIN_DIR, "scripts", "fund-liquidity-wallets.mjs");
const AMOUNT_TEXT = "10";
const AMOUNT = parseAmount(AMOUNT_TEXT);
const UNIT = 100_000_000n;

interface Fixture {
  directory: string;
  configPath: string;
  sourceWalletDir: string;
  liquidityWalletsPath: string;
  config: Awaited<ReturnType<typeof testConfig>>;
  sources: ReturnType<typeof createWallet>[];
  targets: ReturnType<typeof createWallet>[];
}

async function makeFixture(): Promise<Fixture> {
  const directory = await mkdtemp(join(tmpdir(), "loveriver-fund-liquidity-"));
  const sourceWalletDir = join(directory, "wallets");
  await mkdir(sourceWalletDir, { recursive: true });

  const sources = Array.from({ length: 5 }, (_, index) =>
    createWallet(`wallet-${String(index + 1).padStart(5, "0")}`),
  );
  for (const source of sources) {
    const filePath = join(sourceWalletDir, `${source.label}.json`);
    await writeFile(filePath, JSON.stringify(source), { mode: 0o600 });
  }

  const targets = Array.from({ length: 5 }, (_, index) =>
    createWallet(`liquidity-0${index + 1}`),
  );
  const liquidityWalletsPath = join(directory, "liquidity-wallets.json");
  await writeFile(
    liquidityWalletsPath,
    JSON.stringify({
      publicAddressesOnly: true,
      wallets: targets.map((target) => ({
        label: target.label,
        nightowlAddress: target.address,
      })),
    }),
  );

  const config = await testConfig({
    mining: { enabled: true, minerKey: createWallet("miner").privateKey },
    genesis: {
      allocations: sources.map((source) => ({
        address: source.address,
        amount: (100n * UNIT).toString(),
      })),
    },
  });
  config.fees.enabled = true;
  config.fees.burnAddresses = {};
  const configPath = join(directory, "chain.config.json");
  // fees.activationHeight is compiled into the loader and rejected in a file.
  const fileConfig = {
    ...config,
    fees: {
      enabled: config.fees.enabled,
      wallets: config.fees.wallets,
      burnAddresses: config.fees.burnAddresses,
      dir: config.fees.dir,
    },
  };
  await writeFile(configPath, JSON.stringify(fileConfig));
  return {
    directory,
    configPath,
    sourceWalletDir,
    liquidityWalletsPath,
    config,
    sources,
    targets,
  };
}

function scriptArgs(fixture: Fixture, nodeUrl: string, extra: string[] = []): string[] {
  return [
    SCRIPT,
    "--config",
    fixture.configPath,
    "--source-wallet-dir",
    fixture.sourceWalletDir,
    "--liquidity-wallets",
    fixture.liquidityWalletsPath,
    "--amount",
    AMOUNT_TEXT,
    "--node",
    nodeUrl,
    ...extra,
  ];
}

async function account(nodeUrl: string, address: string): Promise<{ balance: string; nonce: number }> {
  const response = await fetch(`${nodeUrl}/api/account/${encodeURIComponent(address)}`);
  assert.equal(response.status, 200);
  return (await response.json()) as { balance: string; nonce: number };
}

test("dry run checks files and never contacts a node or writes a record", async () => {
  const fixture = await makeFixture();
  try {
    const { stdout } = await execFileAsync(
      process.execPath,
      scriptArgs(fixture, "http://127.0.0.1:1"),
      { cwd: CHAIN_DIR },
    );
    assert.match(stdout, /dry run; no transaction sent/);
    assert.match(stdout, /node\s+not contacted/);
    assert.match(stdout, /targets {6}5/);
    assert.match(stdout, /sources {6}5 genesis wallets/);
    assert.doesNotMatch(stdout, /privateKey/i);
  } finally {
    await rm(fixture.directory, { recursive: true, force: true });
  }
});

test("broadcast refuses a read-only POST API and leaves no record", async () => {
  const fixture = await makeFixture();
  const server = createServer((request, response) => {
    if (request.method === "GET" && request.url === "/api/status") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ chainId: fixture.config.chainId, height: 1 }));
      return;
    }
    if (request.method === "GET" && request.url?.startsWith("/api/account/")) {
      const address = decodeURIComponent(request.url.slice("/api/account/".length));
      const isSource = fixture.sources.some((source) => source.address === address);
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({ balance: isSource ? (100n * UNIT).toString() : "0", nonce: 0 }),
      );
      return;
    }
    response.writeHead(404, { "content-type": "text/html" });
    response.end("<html>not found</html>");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const nodeUrl = `http://127.0.0.1:${address.port}`;
  const recordPath = join(fixture.directory, "read-only-record.json");
  try {
    await assert.rejects(
      execFileAsync(
        process.execPath,
        scriptArgs(fixture, nodeUrl, ["--broadcast", "--record", recordPath, "--wait", "2", "--poll", "50"]),
        { cwd: CHAIN_DIR, env: { ...process.env, CONFIRM_FUNDING: "1" } },
      ),
      (error: Error & { stderr?: string }) => {
        assert.match(error.stderr ?? "", /public explorer API is read-only/);
        return true;
      },
    );
    assert.equal(existsSync(recordPath), false, "a refused read-only broadcast writes no record");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(fixture.directory, { recursive: true, force: true });
  }
});

test("broadcast funds five liquidity addresses from five genesis wallets and verifies balances", async () => {
  const fixture = await makeFixture();
  const node = await startNode({ config: fixture.config, log: silentLogger });
  const nodeUrl = `http://127.0.0.1:${node.ports.rpc}`;
  const recordPath = join(fixture.directory, "funding-record.json");
  try {
    for (const target of fixture.targets) {
      assert.equal((await account(nodeUrl, target.address)).balance, "0");
    }

    const firstRecord = join(fixture.directory, "refused-record.json");
    await assert.rejects(
      execFileAsync(
        process.execPath,
        scriptArgs(fixture, nodeUrl, ["--broadcast", "--record", firstRecord, "--wait", "10", "--poll", "100"]),
        { cwd: CHAIN_DIR, env: { ...process.env, CONFIRM_FUNDING: "0" } },
      ),
      (error: Error & { stderr?: string }) => {
        assert.match(error.stderr ?? "", /CONFIRM_FUNDING must be set to 1/);
        return true;
      },
    );
    assert.equal(existsSync(firstRecord), false);

    const { stdout } = await execFileAsync(
      process.execPath,
      scriptArgs(fixture, nodeUrl, ["--broadcast", "--record", recordPath, "--wait", "15", "--poll", "100"]),
      { cwd: CHAIN_DIR, env: { ...process.env, CONFIRM_FUNDING: "1" } },
    );
    assert.match(stdout, /Liquidity funding confirmed/);
    for (const source of fixture.sources) {
      assert.equal(stdout.includes(source.privateKey), false, "output must not contain private keys");
    }

    for (const target of fixture.targets) {
      const targetAccount = await account(nodeUrl, target.address);
      assert.equal(targetAccount.balance, AMOUNT.toString());
    }
    for (const [index, source] of fixture.sources.entries()) {
      const sourceAccount = await account(nodeUrl, source.address);
      // 10 NIGHTOWL + 0.661 NIGHTOWL network fee and pre-fork surcharge.
      assert.equal(sourceAccount.balance, ((100n - 10n) * UNIT - 66_100_000n).toString());
      assert.equal(sourceAccount.nonce, 1, `source ${index + 1} nonce`);
    }

    const recordText = await readFile(recordPath, "utf8");
    for (const source of fixture.sources) {
      assert.equal(recordText.includes(source.privateKey), false, "record must not contain private keys");
    }
    assert.doesNotMatch(recordText, /privateKey/);
    assert.doesNotMatch(recordText, /127\.0\.0\.1|localhost/, "record must not contain the node URL");
    const record = JSON.parse(recordText);
    assert.equal(record.status, "confirmed");
    assert.equal(record.broadcasted, true);
    assert.equal(record.transfers.length, 5);
    for (const transfer of record.transfers) {
      assert.equal(typeof transfer.txHash, "string");
      assert.equal(transfer.status, "confirmed");
      assert.equal(transfer.amountUnits, AMOUNT.toString());
    }
    assert.equal(record.balances.length, 5);
    assert.ok(record.balances.every((balance: { balanceUnits: string }) => balance.balanceUnits === AMOUNT.toString()));

    const verify = await execFileAsync(
      process.execPath,
      scriptArgs(fixture, nodeUrl, ["--verify"]),
      { cwd: CHAIN_DIR },
    );
    assert.match(verify.stdout, /PASS {2}all 5 liquidity addresses hold 10 NIGHTOWL/);

    const secondRecord = join(fixture.directory, "second-record.json");
    await assert.rejects(
      execFileAsync(
        process.execPath,
        scriptArgs(fixture, nodeUrl, ["--broadcast", "--record", secondRecord, "--wait", "2", "--poll", "50"]),
        { cwd: CHAIN_DIR, env: { ...process.env, CONFIRM_FUNDING: "1" } },
      ),
      (error: Error & { stderr?: string }) => {
        assert.match(error.stderr ?? "", /already has 10 NIGHTOWL/);
        return true;
      },
    );
    assert.equal(existsSync(secondRecord), false);

    await assert.rejects(
      execFileAsync(
        process.execPath,
        scriptArgs(fixture, nodeUrl, ["--broadcast", "--record", recordPath]),
        { cwd: CHAIN_DIR, env: { ...process.env, CONFIRM_FUNDING: "1" } },
      ),
      (error: Error & { stderr?: string }) => {
        assert.match(error.stderr ?? "", /record path already exists/);
        return true;
      },
    );
  } finally {
    await node.stop();
    await rm(fixture.directory, { recursive: true, force: true });
  }
});
