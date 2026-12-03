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

const RAW_SCRIPTHASH = "8B01DF4E368EA28F8DC0423BCF7A4923E3A12D307C875E47A0CFBF90B5C39161";
const TXID = "a".repeat(64);
const MISSING_RESULT_TXID = "b".repeat(64);
const GENESIS_HEADER =
  "0100000000000000000000000000000000000000000000000000000000000000000000003ba3edfd7a7b12b27ac72c3e67768f617fc81bc3888a51323a9fb8aa4b1e5e4a29ab5f49ffff001d1dac2b7c";
const GENESIS_HASH = "000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f";

interface RpcRequest {
  method?: string;
  params?: unknown[];
}

function resultFor(request: RpcRequest): unknown {
  switch (request.method) {
    case "blockchain.headers.subscribe":
      return { height: 0, hex: GENESIS_HEADER };
    case "blockchain.block.header":
      return GENESIS_HEADER;
    case "blockchain.transaction.get":
      return request.params?.[1] === false ? "00ff" : { txid: TXID, confirmations: 1 };
    case "blockchain.estimatefee":
      return 0.0001;
    case "blockchain.scripthash.get_balance":
      return { confirmed: 1000, unconfirmed: 0 };
    case "blockchain.scripthash.listunspent":
      return [{}, {}];
    case "blockchain.scripthash.get_history":
      return [{}];
    default:
      return {};
  }
}

test("bitcoin CLI drives every verb with raw scripthashes", async () => {
  const requests: RpcRequest[] = [];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk: Buffer) => {
      body += chunk.toString("utf8");
    });
    request.on("end", () => {
      const rpc = JSON.parse(body) as RpcRequest;
      requests.push(rpc);
      response.writeHead(200, { "content-type": "application/json" });
      const reply =
        rpc.method === "blockchain.transaction.get" && rpc.params?.[0] === MISSING_RESULT_TXID
          ? { jsonrpc: "2.0", id: 1 }
          : { jsonrpc: "2.0", id: 1, result: resultFor(rpc) };
      response.end(JSON.stringify(reply));
    });
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address() as AddressInfo;

  try {
    async function run(args: string[]): Promise<{ request: RpcRequest; stdout: string }> {
      const before = requests.length;
      const { stdout } = await execFileAsync(
        process.execPath,
        ["src/cli.ts", "bitcoin", ...args, "--rpc-url", `http://127.0.0.1:${address.port}`],
        { cwd: CHAIN_DIR },
      );
      assert.equal(requests.length, before + 1, `${args.join(" ")} made one request`);
      return { request: requests[before]!, stdout };
    }

    const fixed: Array<{
      args: string[];
      method: string;
      params: unknown[];
      output: unknown;
    }> = [
      {
        args: ["tip"],
        method: "blockchain.headers.subscribe",
        params: [],
        output: { height: 0, header: GENESIS_HEADER, hash: GENESIS_HASH },
      },
      {
        args: ["header", "0"],
        method: "blockchain.block.header",
        params: [0],
        output: { height: 0, header: GENESIS_HEADER },
      },
      {
        args: ["tx", TXID],
        method: "blockchain.transaction.get",
        params: [TXID, true],
        output: { txid: TXID, confirmations: 1 },
      },
      {
        args: ["tx", TXID, "--hex"],
        method: "blockchain.transaction.get",
        params: [TXID, false],
        output: { txid: TXID, hex: "00ff" },
      },
      {
        args: ["fees", "--blocks", "6"],
        method: "blockchain.estimatefee",
        params: [6],
        output: { blocks: 6, btcPerKB: 0.0001, satPerVByte: 10 },
      },
    ];

    for (const item of fixed) {
      const { request, stdout } = await run(item.args);
      assert.equal(request.method, item.method);
      assert.deepEqual(request.params, item.params);
      assert.deepEqual(JSON.parse(stdout), item.output);
    }

    const lookups: Array<[string, string, unknown]> = [
      ["balance", "blockchain.scripthash.get_balance", { confirmed: 1000, unconfirmed: 0 }],
      ["utxos", "blockchain.scripthash.listunspent", [{}, {}]],
      ["history", "blockchain.scripthash.get_history", [{}]],
    ];

    for (const [command, method, output] of lookups) {
      const { request, stdout } = await run([command, RAW_SCRIPTHASH]);
      assert.equal(request.method, method);
      assert.deepEqual(request.params, [RAW_SCRIPTHASH.toLowerCase()]);
      assert.deepEqual(JSON.parse(stdout), output);
    }

    const beforeSummary = requests.length;
    const { stdout: summary } = await execFileAsync(
      process.execPath,
      [
        "src/cli.ts",
        "bitcoin",
        "scripthash",
        RAW_SCRIPTHASH,
        "--rpc-url",
        `http://127.0.0.1:${address.port}`,
      ],
      { cwd: CHAIN_DIR },
    );
    assert.equal(requests.length, beforeSummary + 3, "scripthash made three requests");
    assert.deepEqual(
      requests.slice(beforeSummary).map((request) => request.method),
      [
        "blockchain.scripthash.get_balance",
        "blockchain.scripthash.listunspent",
        "blockchain.scripthash.get_history",
      ],
    );
    assert.deepEqual(JSON.parse(summary), {
      balance: { confirmed: 1000, unconfirmed: 0 },
      utxos: 2,
      history: 1,
    });

    // A successful HTTP/JSON-RPC reply without `result` must not print undefined.
    await assert.rejects(
      () =>
        execFileAsync(
          process.execPath,
          [
            "src/cli.ts",
            "bitcoin",
            "tx",
            MISSING_RESULT_TXID,
            "--rpc-url",
            `http://127.0.0.1:${address.port}`,
          ],
          { cwd: CHAIN_DIR },
        ),
      (error: unknown) => {
        const failure = error as { code?: number; stdout?: string; stderr?: string };
        assert.equal(failure.code, 1);
        assert.equal(failure.stdout, "");
        assert.match(failure.stderr ?? "", /returned no result for blockchain\.transaction\.get/);
        return true;
      },
    );
  } finally {
    server.close();
    await once(server, "close");
  }
});
