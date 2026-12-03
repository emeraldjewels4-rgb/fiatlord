import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { BlinkClient, createBlinkClient } from "../src/blink.ts";

const API_KEY = "blink_test_read_key";

test("Blink client sends read-only GraphQL queries", async () => {
  const requests: { query: string; variables: Record<string, unknown>; key?: string }[] = [];
  const server = createServer((request, response) => {
    let raw = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => {
      raw += chunk;
    });
    request.on("end", () => {
      const body = JSON.parse(raw) as { query: string; variables: Record<string, unknown> };
      requests.push({
        query: body.query,
        variables: body.variables,
        key: typeof request.headers["x-api-key"] === "string" ? request.headers["x-api-key"] : undefined,
      });
      response.setHeader("content-type", "application/json");

      if (body.query.includes("BlinkAccount")) {
        response.end(
          JSON.stringify({
            data: {
              me: {
                id: "user-1",
                username: "satoshi",
                defaultAccount: {
                  id: "account-1",
                  defaultWalletId: "btc-wallet",
                  displayCurrency: "USD",
                  wallets: [
                    {
                      __typename: "BTCWallet",
                      id: "btc-wallet",
                      walletCurrency: "BTC",
                      balance: 21_000,
                      pendingIncomingBalance: 0,
                    },
                  ],
                },
              },
            },
          }),
        );
        return;
      }

      if (body.query.includes("BlinkTransactions")) {
        response.end(
          JSON.stringify({
            data: {
              me: {
                defaultAccount: {
                  transactions: {
                    edges: [
                      {
                        cursor: "cursor-1",
                        node: {
                          id: "tx-1",
                          direction: "RECEIVE",
                          status: "SUCCESS",
                          settlementAmount: 1_000,
                          settlementCurrency: "BTC",
                          initiationVia: { __typename: "InitiationViaLn" },
                          settlementVia: { __typename: "SettlementViaLn" },
                        },
                      },
                    ],
                    pageInfo: { hasNextPage: false, endCursor: "cursor-1" },
                  },
                },
              },
            },
          }),
        );
        return;
      }

      if (body.query.includes("BlinkAuthorization")) {
        response.end(JSON.stringify({ data: { authorization: { scopes: ["READ"] } } }));
        return;
      }

      if (body.query.includes("BlinkPrice")) {
        response.end(
          JSON.stringify({
            data: {
              realtimePrice: {
                timestamp: 1_700_000_000,
                denominatorCurrency: "USD",
                btcSatPrice: { base: 1, offset: 2 },
              },
            },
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

  try {
    const client = new BlinkClient({
      baseUrl: `http://127.0.0.1:${address.port}/graphql/`,
      apiKey: API_KEY,
    });

    assert.deepEqual(await client.account(), {
      me: {
        id: "user-1",
        username: "satoshi",
        defaultAccount: {
          id: "account-1",
          defaultWalletId: "btc-wallet",
          displayCurrency: "USD",
          wallets: [
            {
              __typename: "BTCWallet",
              id: "btc-wallet",
              walletCurrency: "BTC",
              balance: 21_000,
              pendingIncomingBalance: 0,
            },
          ],
        },
      },
    });
    assert.deepEqual(await client.transactions(2), {
      me: {
        defaultAccount: {
          transactions: {
            edges: [
              {
                cursor: "cursor-1",
                node: {
                  id: "tx-1",
                  direction: "RECEIVE",
                  status: "SUCCESS",
                  settlementAmount: 1_000,
                  settlementCurrency: "BTC",
                  initiationVia: { __typename: "InitiationViaLn" },
                  settlementVia: { __typename: "SettlementViaLn" },
                },
              },
            ],
            pageInfo: { hasNextPage: false, endCursor: "cursor-1" },
          },
        },
      },
    });
    assert.deepEqual(await client.authorization(), { authorization: { scopes: ["READ"] } });
    assert.deepEqual(await client.price("aud"), {
      realtimePrice: {
        timestamp: 1_700_000_000,
        denominatorCurrency: "USD",
        btcSatPrice: { base: 1, offset: 2 },
      },
    });

    assert.equal(requests.length, 4);
    assert.match(requests[0]!.query, /query BlinkAccount/);
    assert.equal(requests[0]!.key, API_KEY);
    assert.match(requests[1]!.query, /query BlinkTransactions/);
    assert.deepEqual(requests[1]!.variables, { first: 2 });
    assert.equal(requests[1]!.key, API_KEY);
    assert.match(requests[2]!.query, /query BlinkAuthorization/);
    assert.equal(requests[2]!.key, API_KEY);
    assert.match(requests[3]!.query, /query BlinkPrice/);
    assert.deepEqual(requests[3]!.variables, { currency: "AUD" });
    assert.equal(requests[3]!.key, undefined);
    assert.ok(requests.every((request) => !request.query.includes("mutation")));
  } finally {
    server.close();
    await once(server, "close");
  }
});

test("Blink transaction cursor continues from pageInfo.endCursor", async () => {
  const variables: Record<string, unknown>[] = [];
  const client = new BlinkClient({
    baseUrl: "https://api.blink.sv/graphql",
    apiKey: API_KEY,
    fetchImpl: async (_input, init) => {
      const body = JSON.parse(String(init?.body)) as { variables: Record<string, unknown> };
      variables.push(body.variables);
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
      return new Response(
        JSON.stringify({ data: { me: { defaultAccount: { transactions } } } }),
        { headers: { "content-type": "application/json" } },
      );
    },
  });

  type Page = {
    me: { defaultAccount: { transactions: { edges: { node: { id: string } }[]; pageInfo: { endCursor: string } } } };
  };
  const first = (await client.transactions(2)) as Page;
  const cursor = first.me.defaultAccount.transactions.pageInfo.endCursor;
  assert.equal(cursor, "cursor-1");

  const second = (await client.transactions(2, cursor)) as Page;
  assert.equal(second.me.defaultAccount.transactions.edges[0]!.node.id, "tx-2");
  assert.deepEqual(variables, [{ first: 2 }, { first: 2, after: "cursor-1" }]);
});

test("Blink transactionsAll follows pageInfo.endCursor", async () => {
  const variables: Record<string, unknown>[] = [];
  const pages = {
    "": {
      edges: [{ cursor: "cursor-1", node: { id: "tx-1" } }],
      pageInfo: { hasNextPage: true, endCursor: "cursor-1" },
    },
    "cursor-1": {
      edges: [{ cursor: "cursor-2", node: { id: "tx-2" } }],
      pageInfo: { hasNextPage: true, endCursor: "cursor-2" },
    },
    "cursor-2": {
      edges: [{ cursor: "cursor-3", node: { id: "tx-3" } }],
      pageInfo: { hasNextPage: false, endCursor: "cursor-3" },
    },
  } as const;
  const client = new BlinkClient({
    baseUrl: "https://api.blink.sv/graphql",
    apiKey: API_KEY,
    fetchImpl: async (_input, init) => {
      const body = JSON.parse(String(init?.body)) as { variables: Record<string, unknown> };
      variables.push(body.variables);
      const after = typeof body.variables.after === "string" ? body.variables.after : "";
      const transactions = pages[after as keyof typeof pages];
      return new Response(
        JSON.stringify({ data: { me: { defaultAccount: { transactions } } } }),
        { headers: { "content-type": "application/json" } },
      );
    },
  });

  const history = await client.transactionsAll(2);
  assert.deepEqual(
    history.edges.map((edge) => (edge as { node: { id: string } }).node.id),
    ["tx-1", "tx-2", "tx-3"],
  );
  assert.equal(history.pages, 3);
  assert.deepEqual(history.pageInfo, { hasNextPage: false, endCursor: "cursor-3" });
  assert.deepEqual(variables, [
    { first: 2 },
    { first: 2, after: "cursor-1" },
    { first: 2, after: "cursor-2" },
  ]);
});

test("Blink transactionsAll enforces its page cap", async () => {
  let calls = 0;
  const client = new BlinkClient({
    baseUrl: "https://api.blink.sv/graphql",
    apiKey: API_KEY,
    fetchImpl: async () => {
      calls += 1;
      return new Response(
        JSON.stringify({
          data: {
            me: {
              defaultAccount: {
                transactions: {
                  edges: [{ node: { id: `tx-${calls}` } }],
                  pageInfo: { hasNextPage: true, endCursor: `cursor-${calls}` },
                },
              },
            },
          },
        }),
        { headers: { "content-type": "application/json" } },
      );
    },
  });

  await assert.rejects(() => client.transactionsAll(1, 2), (error: unknown) => {
    assert.equal((error as { code?: string }).code, "blink_page_limit");
    assert.match((error as Error).message, /stopped after 2 page/);
    return true;
  });
  assert.equal(calls, 2);
});

test("Blink transactionsAll retries transient page failures", async () => {
  let calls = 0;
  const delays: number[] = [];
  const client = new BlinkClient({
    baseUrl: "https://api.blink.sv/graphql",
    apiKey: API_KEY,
    retrySleep: async (ms) => {
      delays.push(ms);
    },
    fetchImpl: async () => {
      calls += 1;
      if (calls === 1) {
        return new Response("rate limited", { status: 429, headers: { "retry-after": "1" } });
      }
      if (calls === 2) return new Response("unavailable", { status: 503 });
      return new Response(
        JSON.stringify({
          data: {
            me: {
              defaultAccount: {
                transactions: {
                  edges: [{ node: { id: "tx-1" } }],
                  pageInfo: { hasNextPage: false, endCursor: "cursor-1" },
                },
              },
            },
          },
        }),
        { headers: { "content-type": "application/json" } },
      );
    },
  });

  const history = await client.transactionsAll(1);
  assert.equal(history.pages, 1);
  assert.equal(calls, 3);
  assert.deepEqual(delays, [1_000, 500]);
});

test("Blink does not retry before a Retry-After longer than its cap", async () => {
  let calls = 0;
  const delays: number[] = [];
  const client = new BlinkClient({
    baseUrl: "https://api.blink.sv/graphql",
    apiKey: API_KEY,
    retrySleep: async (ms) => {
      delays.push(ms);
    },
    fetchImpl: async () => {
      calls += 1;
      return new Response("rate limited", {
        status: 429,
        headers: { "retry-after": "3" },
      });
    },
  });

  await assert.rejects(() => client.transactionsAll(1), (error: unknown) => {
    assert.equal((error as { code?: string }).code, "blink_rate_limited");
    assert.equal((error as { retryAfterMs?: number }).retryAfterMs, 3_000);
    return true;
  });
  assert.equal(calls, 1);
  assert.deepEqual(delays, []);
});

test("Blink stops retrying transient page failures at the retry budget", async () => {
  let calls = 0;
  const client = new BlinkClient({
    baseUrl: "https://api.blink.sv/graphql",
    apiKey: API_KEY,
    retrySleep: async () => undefined,
    fetchImpl: async () => {
      calls += 1;
      return new Response("unavailable", { status: 500 });
    },
  });

  await assert.rejects(() => client.transactionsAll(1), (error: unknown) => {
    assert.equal((error as { code?: string }).code, "blink_error");
    return true;
  });
  assert.equal(calls, 3);
});

test("Blink transactionsAll refuses a cursor that does not advance", async () => {
  let calls = 0;
  const client = new BlinkClient({
    baseUrl: "https://api.blink.sv/graphql",
    apiKey: API_KEY,
    fetchImpl: async () => {
      calls += 1;
      return new Response(
        JSON.stringify({
          data: {
            me: {
              defaultAccount: {
                transactions: {
                  edges: [],
                  pageInfo: { hasNextPage: true, endCursor: "same-cursor" },
                },
              },
            },
          },
        }),
        { headers: { "content-type": "application/json" } },
      );
    },
  });

  await assert.rejects(() => client.transactionsAll(1, 5), (error: unknown) => {
    assert.equal((error as { code?: string }).code, "blink_bad_response");
    assert.match((error as Error).message, /cursor did not advance/);
    return true;
  });
  assert.equal(calls, 2);
});

test("Blink client requires a key only for account data", async () => {
  let calls = 0;
  const client = new BlinkClient({
    baseUrl: "https://api.blink.sv/graphql",
    fetchImpl: async (_input, init) => {
      calls += 1;
      const headers = new Headers(init?.headers);
      assert.equal(headers.get("x-api-key"), null);
      return new Response(JSON.stringify({ data: { realtimePrice: {} } }), {
        headers: { "content-type": "application/json" },
      });
    },
  });

  await assert.rejects(() => client.account(), (error: unknown) => {
    assert.equal((error as { code?: string }).code, "blink_key_missing");
    return true;
  });
  await assert.rejects(() => client.transactions(), (error: unknown) => {
    assert.equal((error as { code?: string }).code, "blink_key_missing");
    return true;
  });
  assert.deepEqual(await client.price(), { realtimePrice: {} });
  assert.equal(calls, 1);
});

test("Blink client maps GraphQL and HTTP failures", async () => {
  const unauthorized = new BlinkClient({
    baseUrl: "https://api.blink.sv/graphql",
    apiKey: API_KEY,
    fetchImpl: async () =>
      new Response(JSON.stringify({ errors: [{ message: "not authorized" }] }), {
        headers: { "content-type": "application/json" },
      }),
  });
  await assert.rejects(() => unauthorized.account(), (error: unknown) => {
    assert.equal((error as { code?: string }).code, "blink_unauthorized");
    assert.match((error as Error).message, /not authorized/);
    return true;
  });

  const rejected = new BlinkClient({
    baseUrl: "https://api.blink.sv/graphql",
    apiKey: API_KEY,
    fetchImpl: async () => new Response("nope", { status: 401 }),
  });
  await assert.rejects(() => rejected.account(), (error: unknown) => {
    assert.equal((error as { code?: string }).code, "blink_unauthorized");
    return true;
  });
});

test("Blink suppresses upstream error bodies when the API key is sent", async () => {
  const client = new BlinkClient({
    baseUrl: "https://api.blink.sv/graphql",
    apiKey: API_KEY,
    fetchImpl: async (_input, init) => {
      assert.equal(new Headers(init?.headers).get("x-api-key"), API_KEY);
      return new Response(`upstream echoed ${API_KEY}`, { status: 500 });
    },
  });

  await assert.rejects(() => client.account(), (error: unknown) => {
    assert.equal((error as { code?: string }).code, "blink_error");
    assert.match((error as Error).message, /Blink request failed with HTTP 500/);
    assert.doesNotMatch((error as Error).message, /blink_test_read_key|upstream echoed/);
    return true;
  });
});

test("Blink redacts the API key from a 200 GraphQL error", async () => {
  const client = new BlinkClient({
    baseUrl: "https://api.blink.sv/graphql",
    apiKey: API_KEY,
    fetchImpl: async (_input, init) => {
      assert.equal(new Headers(init?.headers).get("x-api-key"), API_KEY);
      return new Response(
        JSON.stringify({ errors: [{ message: `invalid api key ${API_KEY}` }] }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    },
  });

  await assert.rejects(() => client.account(), (error: unknown) => {
    assert.equal((error as { code?: string }).code, "blink_unauthorized");
    assert.match((error as Error).message, /invalid api key \[redacted\]/);
    assert.equal((error as Error).message.includes(API_KEY), false);
    return true;
  });
});

test("Blink configuration and arguments fail closed", async () => {
  assert.throws(() => new BlinkClient({ baseUrl: "ftp://blink.example" }), /must use http or https/);
  assert.throws(
    () => new BlinkClient({ baseUrl: "https://user:pass@blink.example" }),
    /must not include credentials/,
  );
  assert.throws(
    () => new BlinkClient({ baseUrl: "https://blink.example/?token=x" }),
    /must not include a query/,
  );

  const client = new BlinkClient({ baseUrl: "https://api.blink.sv/graphql" });
  await assert.rejects(() => client.transactions(0), /integer from 1 to 100/);
  await assert.rejects(() => client.transactions(101), /integer from 1 to 100/);
  await assert.rejects(() => client.transactions(2, "  "), /cursor must not be empty/);
  await assert.rejects(() => client.transactionsAll(2, 0), /auto-page limit/);
  await assert.rejects(() => client.transactionsAll(2, 101), /auto-page limit/);
  await assert.rejects(() => client.price("US"), /3-5 letter code/);
  await assert.rejects(() => client.price("US/D"), /3-5 letter code/);
});

test("Blink client reads BLINK_API_URL and BLINK_API_KEY", () => {
  const env = {
    BLINK_API_URL: "https://api.staging.blink.sv/graphql/",
    BLINK_API_KEY: API_KEY,
  } as NodeJS.ProcessEnv;
  const client = createBlinkClient(env);
  assert.equal(client.baseUrl, "https://api.staging.blink.sv/graphql");
});
