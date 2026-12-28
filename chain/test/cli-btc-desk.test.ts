import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { OPERATOR_SECRET_ENV, signPayoutAuthorization } from "../src/btc-desk.ts";
import { electrumScripthash } from "../src/bitcoin-address.ts";
import { generateKeyPair } from "../src/crypto.ts";
import { UNIT } from "../src/units.ts";

const execFileAsync = promisify(execFile);
const CHAIN_DIR = fileURLToPath(new URL("..", import.meta.url));
const CHILD_ENV: NodeJS.ProcessEnv = Object.fromEntries(
  Object.entries(process.env).filter(
    ([key]) =>
      !key.startsWith("CHAIN_") &&
      !key.startsWith("BITCOIN_") &&
      key !== "TATUM_API_KEY" &&
      key !== "NIGHTOWL_BTC_DESK_BTC_ADDRESS" &&
      key !== "NIGHTOWL_BTC_DESK_BTC_XPUB" &&
      key !== OPERATOR_SECRET_ENV,
  ),
);
const BTC_ADDRESS = "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4";
const BTC_SCRIPTHASH = "9623df75239b5daa7f5f03042d325b51498c4bb7059c7748b17049bf96f73888";
const BTC_ZPUB =
  "zpub6rFR7y4Q2AijBEqTUquhVz398htDFrtymD9xYYfG1m4wAcvPhXNfE3EfH1r1ADqtfSdVCToUG868RvUUkgDKf31mGDtKsAYz2oz2AGutZYs";
const XPUB_ADDRESS_0 = "bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu";
const XPUB_ADDRESS_1 = "bc1qnjg0jd8228aq7egyzacy8cys3knf9xvrerkf9g";
const BTC_TXID = "a".repeat(64);
const TIP_HEADER = "00".repeat(80);

async function startFakeElectrum(options: { fail?: boolean } = {}) {
  const calls: Array<{ method: string; params: unknown[] }> = [];
  const server = createServer((request, response) => {
    let raw = "";
    request.setEncoding("utf8");
    request.on("data", (chunk: string) => {
      raw += chunk;
    });
    request.on("end", () => {
      const body = JSON.parse(raw) as { id?: number; method?: string; params?: unknown[] };
      const method = body.method ?? "";
      calls.push({ method, params: body.params ?? [] });
      response.setHeader("content-type", "application/json");
      if (options.fail) {
        response.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id ?? 1,
            error: { code: -32000, message: "endpoint unavailable" },
          }),
        );
        return;
      }
      if (method === "blockchain.headers.subscribe") {
        response.end(JSON.stringify({ jsonrpc: "2.0", id: body.id ?? 1, result: { height: 100, hex: TIP_HEADER } }));
        return;
      }
      if (method === "blockchain.scripthash.listunspent") {
        response.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id ?? 1,
            result: [{ tx_hash: BTC_TXID, tx_pos: 0, height: 98, value: 100_000 }],
          }),
        );
        return;
      }
      response.end(
        JSON.stringify({ jsonrpc: "2.0", id: body.id ?? 1, error: { code: -32601, message: "Method not found" } }),
      );
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${address.port}`,
    calls,
    async close(): Promise<void> {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function spawnedCli(env: NodeJS.ProcessEnv, extraArgs: string[] = []): {
  child: ChildProcess;
  output: () => { stdout: string; stderr: string };
} {
  const child = spawn(process.execPath, ["src/cli.ts", "btc-desk-server", "--port", "0", ...extraArgs], {
    cwd: CHAIN_DIR,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    stdout += chunk;
  });
  child.stderr?.on("data", (chunk: string) => {
    stderr += chunk;
  });
  return { child, output: () => ({ stdout, stderr }) };
}

async function waitForDeskServerPort(
  child: ChildProcess,
  output: () => { stdout: string; stderr: string },
): Promise<number> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const match = /^btc desk server\s+http:\/\/127\.0\.0\.1:(\d+)$/m.exec(output().stdout);
    if (match) return Number(match[1]);
    if (child.exitCode !== null) {
      throw new Error(`btc-desk-server exited with ${child.exitCode}\n${output().stderr}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(
    `btc-desk-server did not print a URL\nstdout: ${output().stdout}\nstderr: ${output().stderr}`,
  );
}

async function waitForExit(child: ChildProcess, timeoutMs: number): Promise<number | null> {
  if (child.exitCode !== null) return child.exitCode;
  return await new Promise<number | null>((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`child did not exit within ${timeoutMs} ms`));
    }, timeoutMs);
    child.once("exit", (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
}

test("btc-desk-server appears in help with the required environment variable", async () => {
  const help = await execFileAsync(process.execPath, ["src/cli.ts", "--help"], {
    cwd: CHAIN_DIR,
    env: CHILD_ENV,
  });
  assert.match(help.stdout, /^  btc-desk-server\s/m);
  assert.match(help.stdout, /^  btc-desk-smoke\s/m);
  assert.match(help.stdout, /--state <path>/);
  assert.match(help.stdout, /--index <n>/);
  assert.match(help.stdout, /data\/btc-desk-orders\.json/);
  assert.match(help.stdout, /--btc-address <addr>/);
  assert.match(help.stdout, /--btc-xpub <xpub>/);
  assert.match(help.stdout, /--smoke-check/);
  assert.match(help.stdout, /NIGHTOWL_BTC_DESK_OPERATOR_SECRET/);
  assert.match(help.stdout, /NIGHTOWL_BTC_DESK_BTC_ADDRESS/);
  assert.match(help.stdout, /NIGHTOWL_BTC_DESK_BTC_XPUB/);
});

test("btc-desk-server refuses to start without the operator secret", async () => {
  await assert.rejects(
    execFileAsync(process.execPath, ["src/cli.ts", "btc-desk-server", "--port", "0"], {
      cwd: CHAIN_DIR,
      env: CHILD_ENV,
    }),
    (error: unknown) => {
      const rejected = error as { stderr?: string };
      assert.match(rejected.stderr ?? "", /NIGHTOWL_BTC_DESK_OPERATOR_SECRET/);
      return true;
    },
  );
});

test("btc-desk-server creates a fresh watch-only address per order from an xpub", async () => {
  const secret = randomBytes(32).toString("hex");
  const directory = await mkdtemp(join(tmpdir(), "btc-desk-cli-xpub-"));
  const statePath = join(directory, "orders.json");
  const electrum = await startFakeElectrum();
  const running = spawnedCli(
    { ...CHILD_ENV, [OPERATOR_SECRET_ENV]: secret, BITCOIN_RPC_URL: electrum.url },
    ["--state", statePath, "--btc-xpub", BTC_ZPUB],
  );
  let exitCode: number | null = null;
  let stopError: string | null = null;

  try {
    const port = await waitForDeskServerPort(running.child, running.output);
    const base = `http://127.0.0.1:${port}`;
    const { stdout } = running.output();
    assert.match(stdout, /^btc xpub\s+zpub/m);
    assert.match(stdout, /^btc address\s+fresh native SegWit address per order/m);
    assert.equal(stdout.includes(secret), false, "the operator secret must not be printed");

    const addresses: string[] = [];
    for (let index = 0; index < 2; index += 1) {
      const quoteResponse = await fetch(`${base}/quote`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          nightowlAddress: generateKeyPair().address,
          nightowlUnits: UNIT.toString(),
        }),
      });
      assert.equal(quoteResponse.status, 200);
      const quote = (await quoteResponse.json()) as { btcAddress: string };
      addresses.push(quote.btcAddress);
    }
    assert.deepEqual(addresses, [XPUB_ADDRESS_0, XPUB_ADDRESS_1]);

    const stored = await readFile(statePath, "utf8");
    assert.equal(stored.includes(XPUB_ADDRESS_0), true);
    assert.equal(stored.includes(XPUB_ADDRESS_1), true);
    assert.equal(stored.includes(secret), false);
  } finally {
    if (running.child.exitCode === null) running.child.kill("SIGTERM");
    exitCode = await waitForExit(running.child, 5_000).catch((error: unknown) => {
      stopError = error instanceof Error ? error.message : String(error);
      return null;
    });
    await electrum.close();
    await rm(directory, { recursive: true, force: true });
  }

  assert.equal(
    exitCode,
    0,
    `btc-desk-server exits cleanly on SIGTERM${stopError === null ? "" : ` (${stopError})`}`,
  );
});

test("btc-desk-server refuses to mix xpub and fixed address modes", async () => {
  const secret = randomBytes(32).toString("hex");
  await assert.rejects(
    execFileAsync(
      process.execPath,
      [
        "src/cli.ts",
        "btc-desk-server",
        "--port",
        "0",
        "--btc-xpub",
        BTC_ZPUB,
        "--btc-address",
        BTC_ADDRESS,
      ],
      { cwd: CHAIN_DIR, env: { ...CHILD_ENV, [OPERATOR_SECRET_ENV]: secret } },
    ),
    (error: unknown) => {
      const rejected = error as { stderr?: string };
      assert.match(rejected.stderr ?? "", /either --btc-xpub or --btc-address/);
      return true;
    },
  );
});

test("btc-desk-server runs the smoke preflight before listening when requested", async () => {
  const secret = randomBytes(32).toString("hex");
  const directory = await mkdtemp(join(tmpdir(), "btc-desk-cli-preflight-"));
  const statePath = join(directory, "orders.json");
  const electrum = await startFakeElectrum();
  const running = spawnedCli(
    { ...CHILD_ENV, [OPERATOR_SECRET_ENV]: secret, BITCOIN_RPC_URL: electrum.url },
    ["--state", statePath, "--btc-xpub", BTC_ZPUB, "--smoke-check"],
  );
  let exitCode: number | null = null;
  let stopError: string | null = null;

  try {
    const port = await waitForDeskServerPort(running.child, running.output);
    const base = `http://127.0.0.1:${port}`;
    const { stdout } = running.output();
    assert.match(stdout, /^preflight\s+ok \(read-only xpub smoke check, index 0\)$/m);
    assert.equal(
      electrum.calls.some(
        (call) =>
          call.method === "blockchain.scripthash.listunspent" &&
          call.params[0] === electrumScripthash(XPUB_ADDRESS_0),
      ),
      true,
      "the preflight must query the derived address scripthash before listening",
    );
    assert.equal(
      electrum.calls.every((call) =>
        ["blockchain.headers.subscribe", "blockchain.scripthash.listunspent"].includes(call.method),
      ),
      true,
      "the preflight must not call write methods",
    );
    const health = await fetch(`${base}/health`);
    assert.equal(health.status, 200);
  } finally {
    if (running.child.exitCode === null) running.child.kill("SIGTERM");
    exitCode = await waitForExit(running.child, 5_000).catch((error: unknown) => {
      stopError = error instanceof Error ? error.message : String(error);
      return null;
    });
    await electrum.close();
    await rm(directory, { recursive: true, force: true });
  }

  assert.equal(
    exitCode,
    0,
    `btc-desk-server exits cleanly on SIGTERM${stopError === null ? "" : ` (${stopError})`}`,
  );
});

test("btc-desk-server refuses to start when the smoke preflight fails", async () => {
  const secret = randomBytes(32).toString("hex");
  const directory = await mkdtemp(join(tmpdir(), "btc-desk-cli-preflight-fail-"));
  const statePath = join(directory, "orders.json");
  const electrum = await startFakeElectrum({ fail: true });
  const running = spawnedCli(
    { ...CHILD_ENV, [OPERATOR_SECRET_ENV]: secret, BITCOIN_RPC_URL: electrum.url },
    ["--state", statePath, "--btc-xpub", BTC_ZPUB, "--smoke-check"],
  );
  let exitCode: number | null = null;

  try {
    exitCode = await waitForExit(running.child, 10_000);
    const { stdout, stderr } = running.output();
    assert.notEqual(exitCode, 0);
    assert.match(stderr, /error:/);
    assert.equal(stdout.includes("btc desk server"), false, "it must not listen after a failed preflight");
    assert.ok(electrum.calls.length >= 1, "it must call the Electrum endpoint");
  } finally {
    if (running.child.exitCode === null) running.child.kill("SIGTERM");
    await electrum.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("btc-desk-server refuses --smoke-check without an xpub", async () => {
  const secret = randomBytes(32).toString("hex");
  await assert.rejects(
    execFileAsync(
      process.execPath,
      [
        "src/cli.ts",
        "btc-desk-server",
        "--port",
        "0",
        "--btc-address",
        BTC_ADDRESS,
        "--smoke-check",
      ],
      { cwd: CHAIN_DIR, env: { ...CHILD_ENV, [OPERATOR_SECRET_ENV]: secret } },
    ),
    (error: unknown) => {
      const rejected = error as { stderr?: string };
      assert.match(rejected.stderr ?? "", /--smoke-check requires --btc-xpub/);
      return true;
    },
  );
});

test("btc-desk-smoke checks a derived address and scripthash with a read-only lookup", async () => {
  const electrum = await startFakeElectrum();
  try {
    const result = await execFileAsync(
      process.execPath,
      ["src/cli.ts", "btc-desk-smoke", "--btc-xpub", BTC_ZPUB, "--index", "1"],
      { cwd: CHAIN_DIR, env: { ...CHILD_ENV, BITCOIN_RPC_URL: electrum.url } },
    );
    const expectedScripthash = electrumScripthash(XPUB_ADDRESS_1);
    assert.match(result.stdout, /^btc desk smoke\s+ok \(read-only/m);
    assert.equal(result.stdout.includes(`endpoint         ${electrum.url}`), true);
    assert.match(result.stdout, /^xpub index\s+1$/m);
    assert.match(result.stdout, new RegExp(`^address\\s+${XPUB_ADDRESS_1}$`, "m"));
    assert.match(result.stdout, new RegExp(`^scripthash\\s+${expectedScripthash}$`, "m"));
    assert.match(result.stdout, /^tip height\s+100$/m);
    assert.match(result.stdout, /^utxos\s+1$/m);
    assert.match(result.stdout, /^confirmed sats\s+100000$/m);
    assert.match(result.stdout, /^unconfirmed sats\s+0$/m);
    assert.ok(
      electrum.calls.some(
        (call) =>
          call.method === "blockchain.scripthash.listunspent" &&
          call.params[0] === expectedScripthash,
      ),
      "the smoke check must query the derived address scripthash",
    );
    assert.equal(
      electrum.calls.every((call) =>
        ["blockchain.headers.subscribe", "blockchain.scripthash.listunspent"].includes(call.method),
      ),
      true,
      "the smoke check must not call write methods",
    );
  } finally {
    await electrum.close();
  }
});

test("btc-desk-smoke requires an xpub", async () => {
  await assert.rejects(
    execFileAsync(process.execPath, ["src/cli.ts", "btc-desk-smoke"], {
      cwd: CHAIN_DIR,
      env: CHILD_ENV,
    }),
    (error: unknown) => {
      const rejected = error as { stderr?: string };
      assert.match(rejected.stderr ?? "", /--btc-xpub or NIGHTOWL_BTC_DESK_BTC_XPUB/);
      return true;
    },
  );
});

test("btc-desk-server refuses real payout without a treasury address or fresh auth", async () => {
  const secret = randomBytes(32).toString("hex");
  const baseEnv = {
    ...CHILD_ENV,
    [OPERATOR_SECRET_ENV]: secret,
    NIGHTOWL_TREASURY_ADDRESS: "",
  };
  await assert.rejects(
    execFileAsync(
      process.execPath,
      [
        "src/cli.ts",
        "btc-desk-server",
        "--port",
        "0",
        "--btc-address",
        BTC_ADDRESS,
        "--payout-key",
        "treasury.json",
      ],
      { cwd: CHAIN_DIR, env: baseEnv },
    ),
    (error: unknown) => {
      const rejected = error as { stderr?: string };
      assert.match(
        rejected.stderr ?? "",
        /--treasury-address or NIGHTOWL_TREASURY_ADDRESS is required/,
      );
      return true;
    },
  );
  await assert.rejects(
    execFileAsync(
      process.execPath,
      [
        "src/cli.ts",
        "btc-desk-server",
        "--port",
        "0",
        "--btc-address",
        BTC_ADDRESS,
        "--payout-key",
        "treasury.json",
        "--treasury-address",
        "fltreasury",
      ],
      { cwd: CHAIN_DIR, env: { ...baseEnv, NIGHTOWL_BTC_DESK_REQUIRE_FRESH_AUTH: "0" } },
    ),
    (error: unknown) => {
      const rejected = error as { stderr?: string };
      assert.match(rejected.stderr ?? "", /real NIGHTOWL payouts require fresh operator auth/);
      return true;
    },
  );
});

test("btc-desk-server starts with the env secret, read-only watcher and mock payout", async () => {
  const secret = randomBytes(32).toString("hex");
  const directory = await mkdtemp(join(tmpdir(), "btc-desk-cli-"));
  const statePath = join(directory, "orders.json");
  const electrum = await startFakeElectrum();
  const running = spawnedCli(
    { ...CHILD_ENV, [OPERATOR_SECRET_ENV]: secret, BITCOIN_RPC_URL: electrum.url },
    ["--state", statePath, "--btc-address", BTC_ADDRESS],
  );
  let exitCode: number | null = null;
  let stopError: string | null = null;

  try {
    const port = await waitForDeskServerPort(running.child, running.output);
    assert.notEqual(port, 8610, "a port of 0 must let the OS choose a free port");
    const base = `http://127.0.0.1:${port}`;
    const { stdout } = running.output();
    assert.match(stdout, /^watcher\s+read-only Electrum/m);
    assert.match(stdout, /^payout\s+mock/m);
    assert.match(stdout, new RegExp(`^btc address\\s+${BTC_ADDRESS}$`, "m"));
    assert.match(stdout, /^price\s+100000 sats per NIGHTOWL \(mock\)$/m);
    assert.match(stdout, new RegExp(`^state\\s+${statePath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "m"));
    assert.equal(stdout.includes(secret), false, "the operator secret must not be printed");
    assert.equal(stdout.includes("mock watcher"), false, "the mock watcher must not be used");

    const health = await fetch(`${base}/health`);
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { status: "ok" });

    const root = await fetch(`${base}/`);
    assert.equal(root.status, 200);
    const rootBody = (await root.json()) as { service: string };
    assert.equal(rootBody.service, "nightowl-btc-desk");

    const quoteResponse = await fetch(`${base}/quote`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        nightowlAddress: generateKeyPair().address,
        nightowlUnits: UNIT.toString(),
      }),
    });
    assert.equal(quoteResponse.status, 200);
    const quote = (await quoteResponse.json()) as {
      orderId: string;
      status: string;
      sats: number;
      amountBtc: string;
      btcAddress: string;
    };
    assert.equal(quote.status, "awaiting_payment");
    assert.equal(quote.sats, 100_000);
    assert.equal(quote.amountBtc, "0.00100000");
    assert.equal(quote.btcAddress, BTC_ADDRESS);
    assert.equal(JSON.stringify(quote).includes(secret), false);

    const paidResponse = await fetch(`${base}/orders/${quote.orderId}`);
    assert.equal(paidResponse.status, 200);
    const paid = (await paidResponse.json()) as {
      status: string;
      confirmations: number;
      btcTxid: string;
    };
    assert.equal(paid.status, "paid");
    assert.equal(paid.confirmations, 3);
    assert.equal(paid.btcTxid, BTC_TXID);
    assert.ok(
      electrum.calls.some(
        (call) =>
          call.method === "blockchain.scripthash.listunspent" &&
          call.params[0] === BTC_SCRIPTHASH,
      ),
      "the CLI must query the configured address scripthash",
    );
    assert.equal(
      electrum.calls.some((call) => call.method === "blockchain.transaction.broadcast"),
      false,
      "the watcher must not broadcast",
    );

    const auth = signPayoutAuthorization(secret, quote.orderId);
    const payoutResponse = await fetch(`${base}/orders/${quote.orderId}/payout`, {
      method: "POST",
      headers: { "x-operator-signature": auth },
    });
    assert.equal(payoutResponse.status, 200);
    assert.deepEqual(await payoutResponse.json(), {
      orderId: quote.orderId,
      status: "paid_out",
      txid: `mock-payout-${quote.orderId}`,
      alreadyPaid: false,
    });

    const stored = await readFile(statePath, "utf8");
    assert.equal(stored.includes(quote.orderId), true, "the CLI must persist the order");
    assert.equal(stored.includes(secret), false, "the state file must not contain the secret");
    assert.equal(stored.includes(auth), false, "the state file must not contain the payout signature");
  } finally {
    if (running.child.exitCode === null) running.child.kill("SIGTERM");
    exitCode = await waitForExit(running.child, 5_000).catch((error: unknown) => {
      stopError = error instanceof Error ? error.message : String(error);
      return null;
    });
    await electrum.close();
    await rm(directory, { recursive: true, force: true });
  }

  assert.equal(
    exitCode,
    0,
    `btc-desk-server exits cleanly on SIGTERM${stopError === null ? "" : ` (${stopError})`}`,
  );
});
