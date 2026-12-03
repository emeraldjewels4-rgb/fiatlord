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

test("p2pool CLI reads local node monitoring endpoints", async () => {
  const requests: string[] = [];
  const server = createServer((request, response) => {
    const url = request.url ?? "";
    requests.push(url);
    response.setHeader("content-type", "application/json");

    const body = new Map<string, unknown>([
      ["/global_stats", { pool_hash_rate: 1 }],
      ["/local_stats", { miner_hash_rates: {} }],
      ["/rate", 4.5],
      ["/users", { miner: 5 }],
      ["/peer_addresses", ["127.0.0.1:9333"]],
      ["/recent_blocks", [{ height: 1 }]],
      ["/fee", 1.5],
      ["/current_payouts", { miner: 0.01 }],
      ["/uptime", "1 day"],
    ]);
    response.end(JSON.stringify(body.get(url) ?? { error: "unexpected path" }));
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${address.port}`;

  try {
    async function run(args: string[]): Promise<unknown> {
      const { stdout } = await execFileAsync(
        process.execPath,
        ["src/cli.ts", "p2pool", ...args, "--p2pool-url", baseUrl],
        { cwd: CHAIN_DIR },
      );
      return JSON.parse(stdout) as unknown;
    }

    assert.deepEqual(await run(["global-stats"]), { pool_hash_rate: 1 });
    assert.deepEqual(await run(["local-stats"]), { miner_hash_rates: {} });
    assert.equal(await run(["rate"]), 4.5);
    assert.deepEqual(await run(["users"]), { miner: 5 });
    assert.deepEqual(await run(["peer-addresses"]), ["127.0.0.1:9333"]);
    assert.deepEqual(await run(["recent-blocks"]), [{ height: 1 }]);
    assert.equal(await run(["fee"]), 1.5);
    assert.deepEqual(await run(["current-payouts"]), { miner: 0.01 });
    assert.equal(await run(["uptime"]), "1 day");

    assert.deepEqual(requests, [
      "/global_stats",
      "/local_stats",
      "/rate",
      "/users",
      "/peer_addresses",
      "/recent_blocks",
      "/fee",
      "/current_payouts",
      "/uptime",
    ]);
  } finally {
    server.close();
    await once(server, "close");
  }
});

test("p2pool CLI documents its read-only commands", async () => {
  const help = await execFileAsync(process.execPath, ["src/cli.ts", "--help"], {
    cwd: CHAIN_DIR,
  });
  assert.match(help.stdout, /^  p2pool global-stats/m);
  assert.match(help.stdout, /--p2pool-url <url>/);
});
