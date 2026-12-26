// Tests for contracts/preflight-mainnet.cjs.
//
// These tests use an ephemeral key and a local ganache chain. They never
// contact a mainnet RPC and never use a real key.

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const ganache = require("ganache");
const { JsonRpcProvider, Wallet } = require("ethers");
const {
  TATUM_ARBITRUM_URL,
  main,
  makeProvider,
  parseConfig,
  readDeployer,
  requireConfirmMainnet,
  resolveRpc,
  runPreflight,
} = require("../preflight-mainnet.cjs");

const PRIVATE_KEY = `0x${"22".repeat(32)}`;
const DEPLOYER = new Wallet(PRIVATE_KEY).address;
const NO_FUNDS = "0x000000000000000000000000000000000000dEaD";
const CONFIRMED_ENV = { CONFIRM_MAINNET: "1", DEPLOYER_PRIVATE_KEY: PRIVATE_KEY };

test("CONFIRM_MAINNET must be exactly 1 before any other check runs", async () => {
  assert.throws(() => requireConfirmMainnet({}), /CONFIRM_MAINNET must be set to 1/);
  assert.throws(() => requireConfirmMainnet({ CONFIRM_MAINNET: "0" }), /CONFIRM_MAINNET/);
  assert.throws(() => requireConfirmMainnet({ CONFIRM_MAINNET: "yes" }), /CONFIRM_MAINNET/);
  assert.doesNotThrow(() => requireConfirmMainnet({ CONFIRM_MAINNET: "1" }));

  let called = false;
  await assert.rejects(
    () =>
      runPreflight({
        chainId: 42161n,
        provider: {
          getNetwork: async () => {
            called = true;
            return { chainId: 42161n };
          },
        },
        deployer: DEPLOYER,
        env: {},
        gasUnits: 21000n,
      }),
    /CONFIRM_MAINNET must be set to 1/,
  );
  assert.equal(called, false, "no RPC call may happen before CONFIRM_MAINNET=1");
});

test("parseConfig validates the chain id and gas inputs", () => {
  assert.equal(parseConfig(["--help"], {}).help, true);
  assert.throws(() => parseConfig([], {}), /--chain-id must be a positive whole number/);
  assert.throws(
    () => parseConfig(["--chain-id", "1"], {}),
    /--data or --gas-units is required/,
  );
  assert.throws(
    () => parseConfig(["--chain-id", "1", "--gas-units", "0"], {}),
    /--gas-units must be a positive whole number/,
  );
  assert.throws(
    () => parseConfig(["--chain-id", "1", "--data", "hello"], {}),
    /--data must be 0x-prefixed hex/,
  );
  assert.throws(
    () => parseConfig(["--chain-id", "1", "--gas-units", "21000", "--to", "bad"], {}),
    /--to is not a valid EVM address/,
  );
  const parsed = parseConfig(
    ["--chain-id", "42161", "--gas-units", "21000", "--rpc-url", "https://arb.example"],
    {},
  );
  assert.equal(parsed.chainId, 42161n);
  assert.equal(parsed.gasUnits, 21000n);
});

test("resolveRpc reads the secret JSON keyed by chain id without echoing URLs", () => {
  const env = { MAINNET_RPC_URLS: JSON.stringify({ "1": "https://eth.example", "137": "https://poly.example" }) };
  const one = resolveRpc({ chainId: 1n, rpcUrl: null }, env);
  assert.equal(one.blockers.length, 0);
  assert.equal(one.url, "https://eth.example");

  const missing = resolveRpc({ chainId: 8453n, rpcUrl: null }, env);
  assert.ok(missing.blockers.some((line) => line.includes("missing chain 8453")));

  const badJson = resolveRpc({ chainId: 1n, rpcUrl: null }, { MAINNET_RPC_URLS: "not json" });
  assert.ok(badJson.blockers.includes("MAINNET_RPC_URLS is not valid JSON"));

  const badProtocol = resolveRpc({ chainId: 1n, rpcUrl: "ftp://one.example" }, {});
  assert.ok(badProtocol.blockers.some((line) => line.includes("http or https")));
});

test("Arbitrum Tatum gateway requires TATUM_API_KEY and carries it when set", () => {
  const keyless = resolveRpc(
    { chainId: 42161n, rpcUrl: null },
    { MAINNET_RPC_URLS: JSON.stringify({ "1": "https://eth.example" }) },
  );
  assert.equal(keyless.url, TATUM_ARBITRUM_URL);
  assert.equal(keyless.source, "default Tatum Arbitrum gateway");
  assert.equal(keyless.tatumApiKey, null);
  assert.ok(
    keyless.blockers.some((line) => line.includes("TATUM_API_KEY") && line.includes("HTTP 402")),
    keyless.blockers.join("; "),
  );

  const keyed = resolveRpc({ chainId: 42161n, rpcUrl: null }, { TATUM_API_KEY: " test-gateway-key " });
  assert.equal(keyed.url, TATUM_ARBITRUM_URL);
  assert.equal(keyed.tatumApiKey, "test-gateway-key");
  assert.deepEqual(keyed.blockers, []);

  const explicitTatum = resolveRpc({ chainId: 42161n, rpcUrl: `${TATUM_ARBITRUM_URL}/` }, {});
  assert.ok(explicitTatum.blockers.some((line) => line.includes("TATUM_API_KEY")));

  const custom = resolveRpc({ chainId: 42161n, rpcUrl: "https://arb.example" }, {});
  assert.equal(custom.tatumApiKey, null);
  assert.deepEqual(custom.blockers, []);
});

test("keyless Tatum default blocks preflight before any RPC call", async () => {
  let called = false;
  const provider = {
    getNetwork: async () => {
      called = true;
      return { chainId: 42161n };
    },
  };
  await assert.rejects(
    () =>
      main(
        ["--chain-id", "42161", "--gas-units", "21000"],
        { CONFIRM_MAINNET: "1", DEPLOYER_PRIVATE_KEY: PRIVATE_KEY },
        { provider },
      ),
    (error) => {
      assert.match(error.message, /TATUM_API_KEY/);
      assert.match(error.message, /HTTP 402/);
      assert.equal(error.message.includes("arbitrum-one-mainnet"), false);
      return true;
    },
  );
  assert.equal(called, false, "no RPC call may happen without the gateway key");
});

test("makeProvider sends TATUM_API_KEY as x-api-key and omits it when unset", async (t) => {
  const seen = [];
  const server = http.createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => {
      body += chunk;
    });
    request.on("end", () => {
      seen.push(request.headers);
      const parsed = JSON.parse(body);
      const reply = (item) => ({ jsonrpc: "2.0", id: item.id, result: "0xa4b1" });
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(Array.isArray(parsed) ? parsed.map(reply) : reply(parsed)));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const url = `http://127.0.0.1:${address.port}`;
  t.after(async () => {
    await new Promise((resolve) => server.close(() => resolve()));
  });

  const keyed = makeProvider(url, "test-gateway-key");
  t.after(() => keyed.destroy());
  const network = await keyed.getNetwork();
  assert.equal(network.chainId, 42161n);
  assert.ok(seen.length > 0);
  assert.ok(seen.every((headers) => headers["x-api-key"] === "test-gateway-key"));

  const before = seen.length;
  const keyless = makeProvider(url, null);
  t.after(() => keyless.destroy());
  await keyless.getNetwork();
  const keylessRequests = seen.slice(before);
  assert.ok(keylessRequests.length > 0);
  assert.ok(keylessRequests.every((headers) => headers["x-api-key"] === undefined));
});

test("readDeployer validates the key without echoing it", () => {
  assert.equal(readDeployer({}).blocker, "DEPLOYER_PRIVATE_KEY is not set");
  const bad = readDeployer({ DEPLOYER_PRIVATE_KEY: "not-a-key" });
  assert.equal(bad.blocker, "DEPLOYER_PRIVATE_KEY is not valid");
  assert.equal(bad.blocker.includes("not-a-key"), false);
  assert.equal(readDeployer({ DEPLOYER_PRIVATE_KEY: PRIVATE_KEY }).address, DEPLOYER);
});

test("runPreflight checks chain id, gas estimate and balance on a local chain", async (t) => {
  const server = ganache.server({
    chain: { chainId: 1 },
    wallet: { accounts: [{ secretKey: PRIVATE_KEY, balance: "0x56BC75E2D63100000" }] },
    logging: { quiet: true },
  });
  await server.listen(0, "127.0.0.1");
  const url = `http://127.0.0.1:${server.address().port}`;
  const provider = new JsonRpcProvider(url, undefined, { cacheTimeout: -1 });
  t.after(async () => {
    provider.destroy();
    await server.close();
  });

  // Wrong chain id fails even when the confirmation flag is set.
  await assert.rejects(
    () => runPreflight({ chainId: 42161n, provider, deployer: DEPLOYER, env: CONFIRMED_ENV, gasUnits: 21000n }),
    /RPC chain id 1 does not match expected chain 42161/,
  );

  // A zero-balance deployer is refused.
  await assert.rejects(
    () => runPreflight({ chainId: 1n, provider, deployer: NO_FUNDS, env: CONFIRMED_ENV, gasUnits: 21000n }),
    /has no native balance on chain 1/,
  );

  // A gas estimate larger than the balance is refused.
  await assert.rejects(
    () => runPreflight({ chainId: 1n, provider, deployer: DEPLOYER, env: CONFIRMED_ENV, gasUnits: 10n ** 30n }),
    /is below estimated cost/,
  );

  // A zero gas estimate is refused.
  await assert.rejects(
    () => runPreflight({ chainId: 1n, provider, deployer: DEPLOYER, env: CONFIRMED_ENV, gasUnits: 0n }),
    /gas estimate must be a positive integer/,
  );

  // A normal estimate passes and returns the balance and cost.
  const withUnits = await runPreflight({
    chainId: 1n,
    provider,
    deployer: DEPLOYER,
    env: CONFIRMED_ENV,
    gasUnits: 21000n,
  });
  assert.equal(withUnits.ok, true);
  assert.equal(withUnits.chainId, "1");
  assert.equal(withUnits.deployer, DEPLOYER);
  assert.equal(withUnits.gasUnits, "21000");
  assert.ok(BigInt(withUnits.balance) >= BigInt(withUnits.estimatedCost));

  // The estimateGas callback path also works.
  const withEstimate = await runPreflight({
    chainId: 1n,
    provider,
    deployer: DEPLOYER,
    env: CONFIRMED_ENV,
    estimateGas: async () => 25000n,
  });
  assert.equal(withEstimate.gasUnits, "25000");
});

test("CLI prints PASS and hides the key and RPC URL", async (t) => {
  const server = ganache.server({
    chain: { chainId: 1 },
    wallet: { accounts: [{ secretKey: PRIVATE_KEY, balance: "0x56BC75E2D63100000" }] },
    logging: { quiet: true },
  });
  await server.listen(0, "127.0.0.1");
  const url = `http://127.0.0.1:${server.address().port}`;
  const provider = new JsonRpcProvider(url, undefined, { cacheTimeout: -1 });
  t.after(async () => {
    provider.destroy();
    await server.close();
  });

  const logs = [];
  const originalLog = console.log;
  console.log = (...parts) => logs.push(parts.join(" "));
  try {
    const env = {
      ...CONFIRMED_ENV,
      MAINNET_RPC_URLS: JSON.stringify({ "1": "https://eth.example.test" }),
    };
    const summary = await main(
      ["--chain-id", "1", "--gas-units", "21000"],
      env,
      { provider },
    );
    assert.equal(summary.ok, true);
    const text = logs.join("\n");
    assert.match(text, /Mainnet preflight PASS/);
    assert.match(text, /CONFIRM_MAINNET=1/);
    assert.equal(text.includes(PRIVATE_KEY.slice(2)), false);
    assert.equal(text.includes("eth.example.test"), false);
    assert.equal(text.includes(url), false);
  } finally {
    console.log = originalLog;
  }
});
