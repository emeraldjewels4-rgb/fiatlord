import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { generateKeyPair } from "../src/crypto.ts";
import type { QuoteSuccess } from "../src/quote-service.ts";

const execFileAsync = promisify(execFile);
const CHAIN_DIR = fileURLToPath(new URL("..", import.meta.url));
// A developer's ambient chain/fiat overrides must not change what these tests
// assert about the temporary config.
const CHILD_ENV: NodeJS.ProcessEnv = Object.fromEntries(
  Object.entries(process.env).filter(
    ([key]) => !key.startsWith("CHAIN_") && key !== "LIFI_API_KEY",
  ),
);

const FROM_TOKEN = "0x1111111111111111111111111111111111111111";
const TO_TOKEN = "0x2222222222222222222222222222222222222222";
const FROM_ADDRESS = "0x3333333333333333333333333333333333333333";
const TO_ADDRESS = "0x4444444444444444444444444444444444444444";
const FEE_WALLET = generateKeyPair().address;

/**
 * A local stand-in for every upstream the CLI can call: a generic AUD venue
 * whose BTC bid is 100,000 and a LI.FI route that echoes the request it was
 * given. Both are served from 127.0.0.1 so no test touches the live network.
 */
interface Upstream {
  url: string;
  requests: URL[];
  close(): Promise<void>;
}

function lifiQuoteFor(query: URLSearchParams): Record<string, unknown> {
  // LI.FI does not receive the decimal flags; it reports the route's token
  // metadata and the service refuses a request whose decimals disagree. The
  // two sides differ so a swapped mapping cannot pass.
  const token = (side: "from" | "to", symbol: string): Record<string, unknown> => ({
    address: query.get(`${side}Token`),
    chainId: Number(query.get(`${side}Chain`)),
    symbol,
    decimals: side === "from" ? 6 : 8,
  });

  return {
    type: "lifi",
    id: "cli-quote-1",
    tool: "uniswap",
    action: {
      fromToken: token("from", "USDC"),
      toToken: token("to", "WBTC"),
      toAddress: query.get("toAddress"),
    },
    estimate: {
      toAmount: "24875000",
      toAmountMin: "24750000",
      executionDuration: 30,
      approvalAddress: "0x00000000000000000000000000000000000000aa",
      feeCosts: [{ amountUSD: "0.5" }],
      gasCosts: [{ amountUSD: "0.25" }],
    },
    transactionRequest: {
      to: "0x00000000000000000000000000000000000000ff",
      data: "0xdeadbeef",
    },
  };
}

async function startUpstream(): Promise<Upstream> {
  const requests: URL[] = [];
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    requests.push(url);
    response.setHeader("content-type", "application/json");
    response.setHeader("connection", "close");

    if (url.pathname === "/ticker") {
      response.writeHead(200);
      response.end(
        JSON.stringify({
          btc: { bid: "100000.00", ask: "100100.00", last: "100050.00" },
          usdc: { bid: "1.00", ask: "1.005", last: "1.0005" },
        }),
      );
      return;
    }
    if (url.pathname === "/quote") {
      response.writeHead(200);
      response.end(JSON.stringify(lifiQuoteFor(url.searchParams)));
      return;
    }
    response.writeHead(404);
    response.end("{}");
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    async close(): Promise<void> {
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeAllConnections();
      await closed;
    },
  };
}

async function writeQuoteConfig(directory: string, upstream: string): Promise<string> {
  const path = join(directory, "chain.config.json");
  await writeFile(
    path,
    `${JSON.stringify(
      {
        fees: {
          enabled: false,
          wallets: { nightowl: FEE_WALLET },
        },
        fiat: {
          enabled: false,
          venues: [
            {
              name: "local",
              kind: "generic",
              url: `${upstream}/ticker`,
              mapping: { prices: "", bid: "bid", ask: "ask", last: "last" },
            },
          ],
          aggregatorUrl: upstream,
          veloraUrl: null,
        },
      },
      null,
      2,
    )}\n`,
  );
  return path;
}

function spawnedCli(args: string[]): {
  child: ChildProcess;
  output: () => { stdout: string; stderr: string };
} {
  const child = spawn(process.execPath, ["src/cli.ts", ...args], {
    cwd: CHAIN_DIR,
    env: CHILD_ENV,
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

async function waitForQuoteServerPort(
  child: ChildProcess,
  output: () => { stdout: string; stderr: string },
): Promise<number> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const match = /^quote server\s+http:\/\/127\.0\.0\.1:(\d+)$/m.exec(output().stdout);
    if (match) return Number(match[1]);
    if (child.exitCode !== null) {
      throw new Error(`quote-server exited with ${child.exitCode}\n${output().stderr}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(
    `quote-server did not print a URL\nstdout: ${output().stdout}\nstderr: ${output().stderr}`,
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

test("quote CLI lists the quote commands and rejects a decimal amount", async () => {
  const help = await execFileAsync(process.execPath, ["src/cli.ts", "--help"], {
    cwd: CHAIN_DIR,
  });
  assert.match(help.stdout, /^  quote\s/m);
  assert.match(help.stdout, /^  quote-server\s/m);

  await assert.rejects(
    execFileAsync(
      process.execPath,
      [
        "src/cli.ts",
        "quote",
        "--from",
        "BTC",
        "--to",
        "AUD",
        "--amount",
        "1.5",
        "--from-decimals",
        "8",
      ],
      { cwd: CHAIN_DIR },
    ),
    (error: unknown) => {
      const stderr = (error as { stderr?: string }).stderr ?? "";
      assert.match(stderr, /amount must be a positive integer/);
      return true;
    },
  );
});

test("quote CLI maps every flag onto a successful quote", async () => {
  const upstream = await startUpstream();
  const directory = await mkdtemp(join(tmpdir(), "loveriver-cli-quote-"));
  try {
    const configPath = await writeQuoteConfig(directory, upstream.url);
    const result = await execFileAsync(
      process.execPath,
      [
        "src/cli.ts",
        "quote",
        "--config",
        configPath,
        "--from",
        "USDC",
        "--to",
        "WBTC",
        "--amount",
        "25000000",
        "--from-chain",
        "8453",
        "--to-chain",
        "42161",
        "--from-token",
        FROM_TOKEN,
        "--to-token",
        TO_TOKEN,
        "--from-decimals",
        "6",
        "--to-decimals",
        "8",
        "--from-address",
        FROM_ADDRESS,
        "--to-address",
        TO_ADDRESS,
        "--slippage",
        "0.005",
      ],
      { cwd: CHAIN_DIR, env: CHILD_ENV, timeout: 30_000 },
    );

    // The flags reached the aggregator as its own parameter names, and the
    // configured venue (not a default or a live exchange) supplied the book.
    const quotes = upstream.requests.filter((url) => url.pathname === "/quote");
    assert.equal(quotes.length, 1, "the configured aggregator is called exactly once");
    assert.ok(
      upstream.requests.some((url) => url.pathname === "/ticker"),
      "the configured venue prices the book",
    );
    assert.deepEqual(Object.fromEntries(quotes[0]!.searchParams), {
      fromChain: "8453",
      toChain: "42161",
      fromToken: FROM_TOKEN,
      toToken: TO_TOKEN,
      fromAmount: "25000000",
      fromAddress: FROM_ADDRESS,
      toAddress: TO_ADDRESS,
      slippage: "0.005",
    });

    const body = JSON.parse(result.stdout) as QuoteSuccess;
    assert.equal(body.ok, true);
    assert.equal(body.best.source, "lifi");
    assert.equal(body.best.venue, "uniswap");
    assert.equal(body.best.executable, true);
    assert.equal(body.best.amountIn, "25000000");
    // 0.24875 WBTC less the 50 bps desk spread, floored in the token's units.
    assert.equal(body.best.amountOut, "24750625");
    assert.equal(body.best.amountOutMin, "24626250");
    assert.equal(body.best.amountInHuman, 25);
    assert.equal(body.best.amountOutHuman, 0.24750625);
    assert.ok(body.best.rate !== null && Math.abs(body.best.rate - 0.00990025) < 1e-12);
    assert.equal(body.best.feeUsd, 0.75);
    assert.equal(body.best.durationSec, 30);
    assert.equal(body.best.fromTokenAddress, FROM_TOKEN);
    assert.equal(body.best.fromTokenSymbol, "USDC");
    assert.equal(body.best.fromChainId, 8453);
    assert.equal(body.best.toTokenAddress, TO_TOKEN);
    assert.equal(body.best.toTokenSymbol, "WBTC");
    assert.equal(body.best.toChainId, 42161);
    assert.equal(body.best.toAddress, TO_ADDRESS);
    assert.equal(body.best.approvalAddress, "0x00000000000000000000000000000000000000aa");
    assert.deepEqual(body.best.transactionRequest, {
      to: "0x00000000000000000000000000000000000000ff",
      data: "0xdeadbeef",
    });
    assert.equal(body.bestExecutable?.source, "lifi");
    assert.equal(body.bestExecutable?.amountOut, body.best.amountOut);
    assert.equal(body.quotes.length, 1);
    // The book prices the source but not the destination: the AUD value comes
    // from the local USDC bid, which also proves --from and --to are not swapped.
    assert.equal(body.best.valueInAud, 25);
    assert.equal(body.best.valueInBasis, "local");
    assert.equal(body.best.valueOutAud, null);
    assert.equal(body.best.valueOutBasis, null);
    assert.deepEqual(body.priceSources, ["local"]);
    assert.deepEqual(body.warnings, []);
    assert.deepEqual(body.rules, { base: "AUD", spreadBps: 50, maxAgeMs: 120_000, maxSourceDeviationBps: 1_000 });
  } finally {
    await upstream.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("quote-server CLI dispatches /quote through the configured venues", async () => {
  const upstream = await startUpstream();
  let directory: string | null = null;
  let running: ReturnType<typeof spawnedCli> | null = null;
  let exitCode: number | null = null;
  let stopError: string | null = null;
  try {
    directory = await mkdtemp(join(tmpdir(), "loveriver-quote-server-"));
    const configPath = await writeQuoteConfig(directory, upstream.url);
    running = spawnedCli([
      "quote-server",
      "--config",
      configPath,
      "--host",
      "127.0.0.1",
      "--port",
      "0",
    ]);

    const port = await waitForQuoteServerPort(running.child, running.output);
    // Port 0 asks the OS for a free port; the CLI must use that flag rather
    // than its 8600 default.
    assert.notEqual(port, 8600, "the --port flag supplies the listening port");
    const base = `http://127.0.0.1:${port}`;
    const { stdout } = running.output();
    assert.match(stdout, /^base\s+AUD$/m);
    assert.match(stdout, /^spread\s+50 bps$/m);
    assert.match(stdout, /^max age\s+120000 ms$/m);

    const root = await fetch(`${base}/`);
    assert.equal(root.status, 200);
    const rootBody = (await root.json()) as {
      service?: string;
      base?: string;
      venues?: string[];
      spreadBps?: number;
    };
    assert.equal(rootBody.service, "fiat-quotes");
    assert.equal(rootBody.base, "AUD");
    assert.deepEqual(rootBody.venues, ["local"]);
    assert.equal(rootBody.spreadBps, 50);

    const health = await fetch(`${base}/health`);
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { status: "ok" });

    const response = await fetch(
      `${base}/quote?from=BTC&to=AUD&amount=150000000&fromDecimals=8`,
    );
    assert.equal(response.status, 200);
    const body = (await response.json()) as QuoteSuccess;
    assert.equal(body.ok, true);
    assert.equal(body.best.source, "fiat");
    assert.equal(body.best.venue, "local");
    assert.deepEqual(body.best.venues, ["local"]);
    assert.equal(body.best.executable, false);
    assert.equal(body.best.amountIn, "150000000");
    // 1.5 BTC at the venue's 100,000 bid, less the 50 bps desk spread.
    assert.equal(body.best.amountOut, "14925000");
    assert.equal(body.best.amountOutMin, "14925000");
    assert.equal(body.best.amountInHuman, 1.5);
    assert.equal(body.best.amountOutHuman, 149_250);
    assert.equal(body.best.valueInAud, 150_000);
    assert.equal(body.best.valueOutAud, 149_250);
    assert.equal(body.bestExecutable, null);
    assert.deepEqual(body.priceSources, ["local"]);
    assert.deepEqual(body.warnings, []);
    assert.deepEqual(body.rules, { base: "AUD", spreadBps: 50, maxAgeMs: 120_000, maxSourceDeviationBps: 1_000 });
    assert.ok(upstream.requests.some((url) => url.pathname === "/ticker"));
  } finally {
    if (running && running.child.exitCode === null) running.child.kill("SIGTERM");
    if (running) {
      exitCode = await waitForExit(running.child, 5_000).catch((error: unknown) => {
        stopError = error instanceof Error ? error.message : String(error);
        return null;
      });
    }
    await upstream.close();
    if (directory !== null) await rm(directory, { recursive: true, force: true });
  }

  assert.equal(
    exitCode,
    0,
    `quote-server exits cleanly on SIGTERM${stopError === null ? "" : ` (${stopError})`}`,
  );
});
