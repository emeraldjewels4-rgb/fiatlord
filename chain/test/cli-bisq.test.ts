import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const CHAIN_DIR = fileURLToPath(new URL("..", import.meta.url));
const MARKET = "btc_aud";

test("bisq CLI reads the public Bisq Markets API", async () => {
  const requests: string[] = [];
  const server = createServer((request, response) => {
    const url = request.url ?? "";
    requests.push(url);
    response.setHeader("content-type", "application/json");

    const body = new Map<string, unknown>([
      ["/api/markets", { [MARKET]: { pair: MARKET } }],
      ["/api/currencies", { BTC: { code: "BTC", precision: 8 } }],
      [`/api/ticker?market=${MARKET}`, { last: "90000.00", buy: null, sell: null }],
      [`/api/depth?market=${MARKET}`, { [MARKET]: { buys: [], sells: ["90000.00"] } }],
      [`/api/offers?market=${MARKET}`, { [MARKET]: { buys: [], sells: [] } }],
      [`/api/trades?market=${MARKET}&limit=3`, [{ price: "90000.00" }]],
      [`/api/hloc?market=${MARKET}`, [{ open: "80000.00", close: "90000.00" }]],
      ["/api/stats", { addresses: 1 }],
    ]);
    response.end(JSON.stringify(body.get(url) ?? { error: "unexpected path" }));
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${address.port}/api`;

  try {
    async function run(args: string[]): Promise<unknown> {
      const { stdout } = await execFileAsync(
        process.execPath,
        ["src/cli.ts", "bisq", ...args, "--bisq-url", baseUrl],
        { cwd: CHAIN_DIR },
      );
      return JSON.parse(stdout) as unknown;
    }

    assert.deepEqual(await run(["markets"]), { [MARKET]: { pair: MARKET } });
    assert.deepEqual(await run(["currencies"]), { BTC: { code: "BTC", precision: 8 } });
    assert.deepEqual(await run(["ticker", MARKET]), {
      last: "90000.00",
      buy: null,
      sell: null,
    });
    assert.deepEqual(await run(["depth", MARKET]), {
      [MARKET]: { buys: [], sells: ["90000.00"] },
    });
    assert.deepEqual(await run(["offers", MARKET]), { [MARKET]: { buys: [], sells: [] } });
    assert.deepEqual(await run(["trades", MARKET, "--limit", "3"]), [{ price: "90000.00" }]);
    assert.deepEqual(await run(["hloc", MARKET]), [
      { open: "80000.00", close: "90000.00" },
    ]);
    assert.deepEqual(await run(["stats"]), { addresses: 1 });

    assert.deepEqual(requests, [
      "/api/markets",
      "/api/currencies",
      `/api/ticker?market=${MARKET}`,
      `/api/depth?market=${MARKET}`,
      `/api/offers?market=${MARKET}`,
      `/api/trades?market=${MARKET}&limit=3`,
      `/api/hloc?market=${MARKET}`,
      "/api/stats",
    ]);
  } finally {
    server.close();
    await once(server, "close");
  }
});

test("bisq CLI validates the market and help", async () => {
  const help = await execFileAsync(process.execPath, ["src/cli.ts", "--help"], {
    cwd: CHAIN_DIR,
  });
  assert.match(help.stdout, /^  bisq ticker <market>/m);
  assert.match(help.stdout, /--bisq-url <url>/);

  await assert.rejects(
    () =>
      execFileAsync(
        process.execPath,
        ["src/cli.ts", "bisq", "ticker", "BTC-AUD"],
        { cwd: CHAIN_DIR },
      ),
    (error: unknown) => {
      const failure = error as { code?: number; stderr?: string };
      assert.equal(failure.code, 1);
      assert.match(failure.stderr ?? "", /must look like btc_aud/);
      return true;
    },
  );
});
