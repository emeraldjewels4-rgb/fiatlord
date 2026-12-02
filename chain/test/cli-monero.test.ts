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
const HASH = "a".repeat(64);

test("monero CLI reads daemon chain and peer data", async () => {
  const requests: string[] = [];
  const server = createServer((request, response) => {
    let raw = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => {
      raw += chunk;
    });
    request.on("end", () => {
      requests.push(request.url ?? "");
      response.setHeader("content-type", "application/json");

      if (request.url === "/get_transaction_pool_stats") {
        response.end(JSON.stringify({ pool_stats: { txs_total: 2 }, status: "OK" }));
        return;
      }
      if (request.url === "/get_peer_list") {
        response.end(JSON.stringify({ white_list: [], gray_list: [], status: "OK" }));
        return;
      }

      const body = JSON.parse(raw) as { method?: string; params?: Record<string, unknown> };
      if (body.method === "get_info") {
        response.end(JSON.stringify({ result: { height: 3_000_000, status: "OK" } }));
        return;
      }
      if (body.method === "get_block_count") {
        response.end(JSON.stringify({ result: { count: 3_000_001, status: "OK" } }));
        return;
      }
      if (body.method === "get_block_header_by_height") {
        response.end(
          JSON.stringify({
            result: { block_header: { height: body.params?.height, hash: HASH }, status: "OK" },
          }),
        );
        return;
      }
      if (body.method === "get_block") {
        response.end(
          JSON.stringify({
            result: {
              block_header: { height: body.params?.height ?? 1, hash: body.params?.hash ?? HASH },
              status: "OK",
            },
          }),
        );
        return;
      }
      if (body.method === "get_fee_estimate") {
        response.end(JSON.stringify({ result: { fee: 20_000, status: "OK" } }));
        return;
      }
      response.end(JSON.stringify({ error: { message: "unexpected method" } }));
    });
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${address.port}`;

  try {
    async function run(args: string[]): Promise<unknown> {
      const { stdout } = await execFileAsync(
        process.execPath,
        ["src/cli.ts", "monero", ...args, "--monero-url", baseUrl],
        { cwd: CHAIN_DIR },
      );
      return JSON.parse(stdout) as unknown;
    }

    assert.deepEqual(await run(["info"]), { height: 3_000_000, status: "OK" });
    assert.equal(await run(["height"]), 3_000_001);
    assert.deepEqual(await run(["header", "2999999"]), {
      block_header: { height: 2_999_999, hash: HASH },
      status: "OK",
    });
    assert.deepEqual(await run(["block", "2999998"]), {
      block_header: { height: 2_999_998, hash: HASH },
      status: "OK",
    });
    assert.deepEqual(await run(["block", HASH]), {
      block_header: { height: 1, hash: HASH },
      status: "OK",
    });
    assert.deepEqual(await run(["fees"]), { fee: 20_000, status: "OK" });
    assert.deepEqual(await run(["mempool"]), { pool_stats: { txs_total: 2 }, status: "OK" });
    assert.deepEqual(await run(["peers"]), {
      white_list: [],
      gray_list: [],
      status: "OK",
    });

    assert.equal(requests.filter((path) => path === "/json_rpc").length, 6);
    assert.ok(requests.includes("/get_transaction_pool_stats"));
    assert.ok(requests.includes("/get_peer_list"));
  } finally {
    server.close();
    await once(server, "close");
  }
});

test("monero CLI documents its read-only commands", async () => {
  const help = await execFileAsync(process.execPath, ["src/cli.ts", "--help"], {
    cwd: CHAIN_DIR,
  });
  assert.match(help.stdout, /^  monero info/m);
  assert.match(help.stdout, /--monero-url <url>/);
  assert.match(help.stdout, /MONERO_RPC_URL/);
});
