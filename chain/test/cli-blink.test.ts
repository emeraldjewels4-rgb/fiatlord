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
const API_KEY = "blink_test_read_key";

test("blink CLI reads account data and public prices", async () => {
  const queries: string[] = [];
  const variables: Record<string, unknown>[] = [];
  const server = createServer((request, response) => {
    let raw = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => {
      raw += chunk;
    });
    request.on("end", () => {
      const body = JSON.parse(raw) as { query: string; variables: Record<string, unknown> };
      queries.push(body.query);
      variables.push(body.variables);
      response.setHeader("content-type", "application/json");

      if (body.query.includes("BlinkAccount")) {
        response.end(
          JSON.stringify({
            data: { me: { id: "user-1", defaultAccount: { wallets: [] } } },
          }),
        );
        return;
      }
      if (body.query.includes("BlinkTransactions")) {
        const after = body.variables.after;
        const transactions =
          after === "cursor-1"
            ? {
                edges: [{ cursor: "cursor-2", node: { id: "tx-2" } }],
                pageInfo: { hasNextPage: false, endCursor: "cursor-2" },
              }
            : {
                edges: [{ cursor: "cursor-1", node: { id: "tx-1" } }],
                pageInfo: { hasNextPage: true, endCursor: "cursor-1" },
              };
        response.end(JSON.stringify({ data: { me: { defaultAccount: { transactions } } } }));
        return;
      }
      if (body.query.includes("BlinkAuthorization")) {
        response.end(JSON.stringify({ data: { authorization: { scopes: ["READ"] } } }));
        return;
      }
      if (body.query.includes("BlinkPrice")) {
        response.end(
          JSON.stringify({
            data: { realtimePrice: { denominatorCurrency: "AUD", btcSatPrice: { base: 1, offset: 8 } } },
          }),
        );
        return;
      }
      response.end(JSON.stringify({ errors: [{ message: "unexpected query" }] }));
    });
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${address.port}/graphql`;

  try {
    async function run(args: string[], env: NodeJS.ProcessEnv = process.env): Promise<unknown> {
      const { stdout } = await execFileAsync(
        process.execPath,
        ["src/cli.ts", "blink", ...args, "--blink-url", baseUrl],
        { cwd: CHAIN_DIR, env },
      );
      return JSON.parse(stdout) as unknown;
    }

    const authenticated = { ...process.env, BLINK_API_KEY: API_KEY };
    assert.deepEqual(await run(["account"], authenticated), {
      me: { id: "user-1", defaultAccount: { wallets: [] } },
    });
    const firstPage = (await run(["transactions", "--limit", "2"], authenticated)) as {
      me: { defaultAccount: { transactions: { pageInfo: { endCursor: string } } } };
    };
    assert.equal(
      firstPage.me.defaultAccount.transactions.pageInfo.endCursor,
      "cursor-1",
    );
    assert.deepEqual(
      await run(["transactions", "--limit", "2", "--cursor", "cursor-1"], authenticated),
      {
        me: {
          defaultAccount: {
            transactions: {
              edges: [{ cursor: "cursor-2", node: { id: "tx-2" } }],
              pageInfo: { hasNextPage: false, endCursor: "cursor-2" },
            },
          },
        },
      },
    );
    const all = (await run(["transactions", "--limit", "2", "--all"], authenticated)) as {
      edges: { node: { id: string } }[];
      pageInfo: { hasNextPage: boolean; endCursor: string };
      pages: number;
    };
    assert.deepEqual(all.edges.map((edge) => edge.node.id), ["tx-1", "tx-2"]);
    assert.deepEqual(all.pageInfo, { hasNextPage: false, endCursor: "cursor-2" });
    assert.equal(all.pages, 2);
    assert.deepEqual(await run(["auth"], authenticated), {
      authorization: { scopes: ["READ"] },
    });
    assert.deepEqual(await run(["price", "AUD"], { ...process.env, BLINK_API_KEY: "" }), {
      realtimePrice: { denominatorCurrency: "AUD", btcSatPrice: { base: 1, offset: 8 } },
    });

    assert.equal(queries.length, 7);
    assert.match(queries[0]!, /query BlinkAccount/);
    assert.match(queries[1]!, /query BlinkTransactions/);
    assert.match(queries[2]!, /query BlinkTransactions/);
    assert.match(queries[3]!, /query BlinkTransactions/);
    assert.match(queries[4]!, /query BlinkTransactions/);
    assert.match(queries[5]!, /query BlinkAuthorization/);
    assert.match(queries[6]!, /query BlinkPrice/);
    assert.deepEqual(variables[1], { first: 2 });
    assert.deepEqual(variables[2], { first: 2, after: "cursor-1" });
    assert.deepEqual(variables[3], { first: 2 });
    assert.deepEqual(variables[4], { first: 2, after: "cursor-1" });
    assert.ok(queries.every((query) => !query.includes("mutation")));

    for (const limit of ["0", "101"]) {
      await assert.rejects(
        () => run(["transactions", "--limit", limit], authenticated),
        (error: unknown) => {
          const failure = error as { code?: number; stdout?: string; stderr?: string };
          assert.equal(failure.code, 1);
          assert.equal(failure.stdout, "");
          assert.match(failure.stderr ?? "", /integer from 1 to 100/);
          return true;
        },
      );
    }

    await assert.rejects(
      () => run(["transactions", "--pages", "2"], authenticated),
      (error: unknown) => {
        const failure = error as { code?: number; stdout?: string; stderr?: string };
        assert.equal(failure.code, 1);
        assert.equal(failure.stdout, "");
        assert.match(failure.stderr ?? "", /--pages requires --all/);
        return true;
      },
    );

    await assert.rejects(
      () => run(["account"], { ...process.env, BLINK_API_KEY: "" }),
      (error: unknown) => {
        const failure = error as { code?: number; stdout?: string; stderr?: string };
        assert.equal(failure.code, 1);
        assert.equal(failure.stdout, "");
        assert.match(failure.stderr ?? "", /BLINK_API_KEY/);
        return true;
      },
    );
  } finally {
    server.close();
    await once(server, "close");
  }
});

test("blink CLI auto-pages from a starting cursor", async () => {
  const variables: Record<string, unknown>[] = [];
  const server = createServer((request, response) => {
    let raw = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => {
      raw += chunk;
    });
    request.on("end", () => {
      const body = JSON.parse(raw) as { query: string; variables: Record<string, unknown> };
      assert.match(body.query, /query BlinkTransactions/);
      variables.push(body.variables);
      response.setHeader("content-type", "application/json");
      const after = body.variables.after;
      const transactions =
        after === "cursor-1"
          ? {
              edges: [{ cursor: "cursor-2", node: { id: "tx-2" } }],
              pageInfo: { hasNextPage: true, endCursor: "cursor-2" },
            }
          : after === "cursor-2"
            ? {
                edges: [{ cursor: "cursor-3", node: { id: "tx-3" } }],
                pageInfo: { hasNextPage: false, endCursor: "cursor-3" },
              }
            : {
                edges: [{ cursor: "cursor-1", node: { id: "tx-1" } }],
                pageInfo: { hasNextPage: false, endCursor: "cursor-1" },
              };
      response.end(JSON.stringify({ data: { me: { defaultAccount: { transactions } } } }));
    });
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${address.port}/graphql`;

  try {
    const { stdout } = await execFileAsync(
      process.execPath,
      [
        "src/cli.ts",
        "blink",
        "transactions",
        "--limit",
        "2",
        "--all",
        "--cursor",
        "cursor-1",
        "--blink-url",
        baseUrl,
      ],
      { cwd: CHAIN_DIR, env: { ...process.env, BLINK_API_KEY: API_KEY } },
    );
    const result = JSON.parse(stdout) as {
      edges: { node: { id: string } }[];
      pageInfo: { hasNextPage: boolean; endCursor: string };
      pages: number;
    };

    assert.deepEqual(result.edges.map((edge) => edge.node.id), ["tx-2", "tx-3"]);
    assert.deepEqual(result.pageInfo, { hasNextPage: false, endCursor: "cursor-3" });
    assert.equal(result.pages, 2);
    assert.deepEqual(variables, [
      { first: 2, after: "cursor-1" },
      { first: 2, after: "cursor-2" },
    ]);
  } finally {
    server.close();
    await once(server, "close");
  }
});

test("blink CLI documents its read-only commands", async () => {
  const help = await execFileAsync(process.execPath, ["src/cli.ts", "--help"], {
    cwd: CHAIN_DIR,
  });
  assert.match(help.stdout, /^  blink account/m);
  assert.match(help.stdout, /--blink-url <url>/);
  assert.match(help.stdout, /--cursor <cursor>/);
  assert.match(help.stdout, /--all/);
  assert.match(help.stdout, /--pages <n>/);
  assert.match(help.stdout, /BLINK_API_KEY/);
});
