const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const ganache = require("ganache");
const { FetchRequest, JsonRpcProvider, Wallet, getAddress, keccak256 } = require("ethers");
const { compileVerified } = require("../build-asset-token.cjs");
const {
  ASSET_SPECS,
  CHAIN_SPECS,
  INITIAL_SUPPLY,
  buildManifest,
  deployChain,
  isTatumRpcUrl,
  main,
  makeProvider,
  parseConfig,
  readDeployer,
  readRpcUrls,
} = require("../deploy-mainnet-asset-tokens.cjs");

const build = compileVerified();
const OWNER = "0x4000000000000000000000000000000000000004";
const FEE_WALLET = "0x5000000000000000000000000000000000000005";
const PRIVATE_KEY = `0x${"11".repeat(32)}`;
const DEPLOYER = new Wallet(PRIVATE_KEY).address;
const RPC_URLS = JSON.stringify({
  "1": "https://eth.example.test",
  "137": "https://polygon.example.test",
  "8453": "https://base.example.test",
  "42161": "https://arbitrum.example.test",
});
const FULL_ENV = {
  DEPLOYER_PRIVATE_KEY: PRIVATE_KEY,
  MAINNET_RPC_URLS: RPC_URLS,
  ASSET_TOKEN_OWNER: OWNER,
  ASSET_TOKEN_FEE_WALLET: FEE_WALLET,
};

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "asset-token-deploy-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("the manifest covers the 7 assets on the 4 mainnet chains with standard decimals", () => {
  assert.deepEqual(
    CHAIN_SPECS.map((chain) => [chain.chainId.toString(), chain.name]),
    [
      ["1", "Ethereum"],
      ["137", "Polygon"],
      ["8453", "Base"],
      ["42161", "Arbitrum One"],
    ],
  );
  assert.deepEqual(
    ASSET_SPECS.map((asset) => [asset.asset, asset.symbol, asset.decimals]),
    [
      ["NIGHTOWL", "NIGHTOWL", 18],
      ["BTC", "BTC", 8],
      ["ETH", "ETH", 18],
      ["USDC", "USDC", 6],
      ["USDT", "USDT", 6],
      ["AVAX", "AVAX", 18],
      ["AUD", "AUD", 18],
    ],
  );
  assert.equal(INITIAL_SUPPLY, 1_000_000_000n);
});

test("the committed dry-run manifest matches the current deployer output", () => {
  const committed = JSON.parse(
    fs.readFileSync(path.resolve(__dirname, "../mainnet-asset-tokens.dry-run.json"), "utf8"),
  );
  assert.deepEqual(committed, buildManifest({ env: {}, record: build.record }));
});

test("the default dry-run manifest blocks broadcast until secrets and addresses exist", () => {
  const manifest = buildManifest({ env: {}, record: build.record });

  assert.equal(manifest.mode, "dry-run");
  assert.equal(manifest.broadcasted, false);
  assert.equal(manifest.readyToBroadcast, false);
  assert.equal(manifest.summary.chains, 4);
  assert.equal(manifest.summary.assets, 7);
  assert.equal(manifest.summary.deployments, 28);
  assert.equal(manifest.summary.ready, 0);
  assert.equal(manifest.summary.blocked, 28);
  assert.equal(manifest.deployer, null);
  assert.equal(manifest.owner, null);
  assert.equal(manifest.feeWallet, null);
  assert.deepEqual(manifest.blockers, [
    "DEPLOYER_PRIVATE_KEY is not set",
    "MAINNET_RPC_URLS is not set",
    "ASSET_TOKEN_OWNER (or --owner) is not set",
    "ASSET_TOKEN_FEE_WALLET (or --fee-wallet) is not set",
  ]);
  assert.equal(manifest.contract.name, "AssetToken");
  assert.equal(manifest.contract.buildRecord, "contracts/AssetToken.build.json");
  assert.equal(
    manifest.contract.runtimeBytecodeKeccak256,
    build.record.runtimeBytecodeKeccak256,
  );
  assert.match(manifest.notice, /no reserve, backing or redemption/);

  const deployments = manifest.deployments;
  assert.equal(deployments.length, 28);
  assert.equal(new Set(deployments.map((item) => item.id)).size, 28);
  assert.ok(deployments.every((item) => item.status === "blocked"));
  assert.ok(deployments.every((item) => item.owner === null && item.feeWallet === null));

  const btc = deployments.find((item) => item.chainId === "1" && item.asset === "BTC");
  assert.equal(btc.decimals, 8);
  assert.equal(btc.symbol, "BTC");
  assert.equal(btc.name, "Bitcoin");
  assert.equal(btc.initialSupply, "1000000000");
  assert.equal(btc.totalSupply, "100000000000000000");
  assert.deepEqual(btc.constructorArgs, [
    "Bitcoin",
    "BTC",
    8,
    "1000000000",
    null,
    null,
  ]);
});

test("the dry-run manifest is ready only when all four inputs exist and never includes secrets", () => {
  const manifest = buildManifest({ env: FULL_ENV, record: build.record });

  assert.equal(manifest.readyToBroadcast, true);
  assert.deepEqual(manifest.blockers, []);
  assert.equal(manifest.deployer, DEPLOYER);
  assert.equal(manifest.owner, getAddress(OWNER));
  assert.equal(manifest.feeWallet, getAddress(FEE_WALLET));
  assert.equal(manifest.summary.ready, 28);
  assert.equal(manifest.summary.blocked, 0);
  assert.ok(manifest.deployments.every((item) => item.status === "ready"));
  assert.ok(
    manifest.deployments.every(
      (item) =>
        item.owner === getAddress(OWNER) &&
        item.feeWallet === getAddress(FEE_WALLET) &&
        item.constructorArgs[4] === getAddress(OWNER) &&
        item.constructorArgs[5] === getAddress(FEE_WALLET),
    ),
  );

  const serialized = JSON.stringify(manifest);
  assert.equal(serialized.includes(PRIVATE_KEY.slice(2)), false);
  assert.equal(serialized.includes("eth.example.test"), false);
  assert.equal(serialized.includes("polygon.example.test"), false);
});

test("the manifest reports each missing RPC chain and invalid address input", () => {
  const manifest = buildManifest({
    env: {
      ...FULL_ENV,
      MAINNET_RPC_URLS: JSON.stringify({ "1": "https://eth.example.test" }),
      ASSET_TOKEN_OWNER: "not-an-address",
    },
    record: build.record,
  });

  assert.equal(manifest.readyToBroadcast, false);
  assert.ok(manifest.blockers.includes("MAINNET_RPC_URLS is missing chain 137"));
  assert.ok(manifest.blockers.includes("MAINNET_RPC_URLS is missing chain 8453"));
  assert.ok(manifest.blockers.includes("MAINNET_RPC_URLS is missing chain 42161"));
  assert.ok(manifest.blockers.includes("ASSET_TOKEN_OWNER is not a valid EVM address"));
});

test("parseConfig accepts dry-run and guarded broadcast options", () => {
  const dry = parseConfig([], {});
  assert.equal(dry.mode, "dry-run");
  assert.equal(dry.owner, null);
  assert.equal(dry.feeWallet, null);

  const broadcast = parseConfig(
    [
      "--broadcast",
      "--record",
      "mainnet-assets.record.json",
      "--owner",
      OWNER,
      "--fee-wallet",
      FEE_WALLET,
      "--confirmations",
      "3",
    ],
    {},
  );
  assert.equal(broadcast.mode, "broadcast");
  assert.equal(broadcast.owner, getAddress(OWNER));
  assert.equal(broadcast.feeWallet, getAddress(FEE_WALLET));
  assert.equal(broadcast.recordPath, "mainnet-assets.record.json");
  assert.equal(broadcast.confirmations, 3);

  const fromEnv = parseConfig(["--dry-run", "--out", "plan.json"], FULL_ENV);
  assert.equal(fromEnv.mode, "dry-run");
  assert.equal(fromEnv.owner, getAddress(OWNER));
  assert.equal(fromEnv.feeWallet, getAddress(FEE_WALLET));
  assert.equal(fromEnv.outPath, "plan.json");
});

test("parseConfig rejects unsafe or incomplete options", () => {
  assert.throws(
    () => parseConfig(["--private-key", PRIVATE_KEY], {}),
    /Unknown option --private-key/,
  );
  assert.throws(
    () => parseConfig(["--dry-run", "--broadcast"], {}),
    /not both/,
  );
  assert.throws(
    () => parseConfig(["--record", "plan.json"], {}),
    /only allowed with --broadcast/,
  );
  assert.throws(
    () => parseConfig(["--broadcast"], {}),
    /Missing --record/,
  );
  assert.throws(
    () => parseConfig(["--owner", "not-an-address"], {}),
    /--owner is not a valid EVM address/,
  );
  assert.throws(
    () => parseConfig(["--fee-wallet", "0x0000000000000000000000000000000000000000"], {}),
    /--fee-wallet is the zero address/,
  );
  assert.throws(
    () => parseConfig(["--confirmations", "0"], {}),
    /at least 1/,
  );
  assert.throws(
    () => parseConfig(["--confirmations", "1.5"], {}),
    /whole number/,
  );
});

test("readRpcUrls validates the secret JSON without exposing URLs", () => {
  assert.deepEqual(readRpcUrls({}).blockers, ["MAINNET_RPC_URLS is not set"]);
  assert.deepEqual(readRpcUrls({ MAINNET_RPC_URLS: "not json" }).blockers, [
    "MAINNET_RPC_URLS is not valid JSON",
  ]);
  assert.deepEqual(
    readRpcUrls({ MAINNET_RPC_URLS: JSON.stringify({ "1": "ftp://one.example.test" }) }).blockers,
    [
      "MAINNET_RPC_URLS chain 1 must use http or https",
      "MAINNET_RPC_URLS is missing chain 137",
      "MAINNET_RPC_URLS is missing chain 8453",
      "MAINNET_RPC_URLS is missing chain 42161",
    ],
  );
  const good = readRpcUrls({ MAINNET_RPC_URLS: RPC_URLS });
  assert.deepEqual(good.blockers, []);
  assert.equal(good.urls.size, 4);
  assert.equal(good.urls.get(1n), "https://eth.example.test");
  assert.equal(good.tatumApiKeys.size, 0);
});

test("Tatum RPC URLs require TATUM_API_KEY and carry it per chain", () => {
  const tatumUrls = JSON.stringify({
    "1": "https://ethereum-mainnet.gateway.tatum.io",
    "137": "https://polygon.example.test",
    "8453": "https://base.example.test",
    "42161": "https://arbitrum-one-mainnet.gateway.tatum.io/",
  });

  const missing = readRpcUrls({ MAINNET_RPC_URLS: tatumUrls });
  assert.equal(missing.urls.size, 4);
  assert.equal(missing.tatumApiKeys.size, 0);
  assert.equal(missing.blockers.length, 2);
  assert.ok(
    missing.blockers.some(
      (line) => line.includes("chain 1") && line.includes("TATUM_API_KEY") && line.includes("HTTP 402"),
    ),
    missing.blockers.join("; "),
  );
  assert.ok(
    missing.blockers.some(
      (line) => line.includes("chain 42161") && line.includes("TATUM_API_KEY") && line.includes("HTTP 402"),
    ),
    missing.blockers.join("; "),
  );
  assert.equal(missing.blockers.some((line) => line.includes("gateway.tatum.io")), false);

  const blankKey = readRpcUrls({ MAINNET_RPC_URLS: tatumUrls, TATUM_API_KEY: "   " });
  assert.equal(blankKey.blockers.length, 2);

  const keyed = readRpcUrls({
    MAINNET_RPC_URLS: tatumUrls,
    TATUM_API_KEY: "  test-gateway-key  ",
  });
  assert.deepEqual(keyed.blockers, []);
  assert.equal(keyed.tatumApiKeys.get(1n), "test-gateway-key");
  assert.equal(keyed.tatumApiKeys.get(42161n), "test-gateway-key");
  assert.equal(keyed.tatumApiKeys.has(137n), false);
  assert.equal(isTatumRpcUrl("https://ethereum-mainnet.gateway.tatum.io/"), true);
  assert.equal(isTatumRpcUrl("https://eth.example.test"), false);
  assert.equal(isTatumRpcUrl("https://notgateway.tatum.io"), false);
});

test("the manifest blocks keyless Tatum RPC URLs and never includes the key", () => {
  const tatumEnv = {
    ...FULL_ENV,
    MAINNET_RPC_URLS: JSON.stringify({
      "1": "https://ethereum-mainnet.gateway.tatum.io",
      "137": "https://polygon.example.test",
      "8453": "https://base.example.test",
      "42161": "https://arbitrum.example.test",
    }),
  };

  const blocked = buildManifest({ env: tatumEnv, record: build.record });
  assert.equal(blocked.readyToBroadcast, false);
  assert.ok(
    blocked.blockers.some(
      (line) => line.includes("chain 1") && line.includes("TATUM_API_KEY") && line.includes("HTTP 402"),
    ),
    blocked.blockers.join("; "),
  );
  assert.equal(JSON.stringify(blocked).includes("gateway.tatum.io"), false);

  const ready = buildManifest({
    env: { ...tatumEnv, TATUM_API_KEY: "test-gateway-key" },
    record: build.record,
  });
  assert.equal(ready.readyToBroadcast, true, ready.blockers.join("; "));
  assert.deepEqual(ready.blockers, []);
  const serialized = JSON.stringify(ready);
  assert.equal(serialized.includes("test-gateway-key"), false);
  assert.equal(serialized.includes("gateway.tatum.io"), false);
});

test("makeProvider sends TATUM_API_KEY as x-api-key for a Tatum RPC URL", async () => {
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
  const localUrl = `http://127.0.0.1:${address.port}`;
  const tatumUrl = "https://arbitrum-one-mainnet.gateway.tatum.io";
  const originalGetUrl = FetchRequest.createGetUrlFunc();

  try {
    FetchRequest.registerGetUrl((request, signal) => {
      if (request.url.startsWith(tatumUrl)) {
        const rewritten = new FetchRequest(localUrl);
        if (request.body !== null) rewritten.body = request.body;
        rewritten.method = request.method;
        for (const [key, value] of request) rewritten.setHeader(key, value);
        return originalGetUrl(rewritten, signal);
      }
      return originalGetUrl(request, signal);
    });

    const provider = makeProvider(tatumUrl, "  test-gateway-key  ");
    try {
      const network = await provider.getNetwork();
      assert.equal(network.chainId, 42161n);
    } finally {
      provider.destroy();
    }
    assert.ok(seen.length > 0, "the provider must send an RPC request");
    assert.ok(seen.every((headers) => headers["x-api-key"] === "test-gateway-key"));
  } finally {
    FetchRequest.registerGetUrl(originalGetUrl);
    await new Promise((resolve) => server.close(() => resolve()));
  }
});

test("readDeployer validates the key without echoing it", () => {
  assert.deepEqual(readDeployer({}), {
    address: null,
    wallet: null,
    blocker: "DEPLOYER_PRIVATE_KEY is not set",
  });
  const bad = readDeployer({ DEPLOYER_PRIVATE_KEY: "not-a-key" });
  assert.equal(bad.address, null);
  assert.equal(bad.blocker, "DEPLOYER_PRIVATE_KEY is not valid");
  assert.equal(bad.blocker.includes("not-a-key"), false);
  const good = readDeployer({ DEPLOYER_PRIVATE_KEY: PRIVATE_KEY });
  assert.equal(good.address, DEPLOYER);
  assert.equal(good.blocker, null);
});

test("CLI dry-run writes the manifest and never sends a transaction", async (t) => {
  const dir = tempDir(t);
  const outPath = path.join(dir, "manifest.json");
  const logs = [];
  const originalLog = console.log;
  console.log = (...parts) => logs.push(parts.join(" "));
  try {
    const manifest = await main(["--out", outPath], {}, { build });
    assert.equal(manifest.broadcasted, false);
    assert.equal(manifest.readyToBroadcast, false);
    assert.match(logs.join("\n"), /dry run; no transaction sent/);
    assert.match(logs.join("\n"), /ready\s+no/);

    const written = JSON.parse(fs.readFileSync(outPath, "utf8"));
    assert.deepEqual(written, manifest);
    assert.equal(written.broadcasted, false);
    assert.equal(written.deployments.length, 28);
  } finally {
    console.log = originalLog;
  }
});

test("broadcast refuses to start when secrets or addresses are missing", async (t) => {
  const dir = tempDir(t);
  const recordPath = path.join(dir, "record.json");

  await assert.rejects(
    () => main(["--broadcast", "--record", recordPath], {}, { build }),
    /cannot broadcast: DEPLOYER_PRIVATE_KEY is not set/,
  );
  assert.equal(fs.existsSync(recordPath), false);

  await assert.rejects(
    () =>
      main(["--broadcast", "--record", recordPath], { ...FULL_ENV, ASSET_TOKEN_OWNER: "" }, { build }),
    /cannot broadcast: .*ASSET_TOKEN_OWNER/,
  );
  assert.equal(fs.existsSync(recordPath), false);

  await assert.rejects(
    () =>
      main(
        ["--broadcast", "--record", recordPath],
        {
          ...FULL_ENV,
          MAINNET_RPC_URLS: JSON.stringify({ "1": "https://eth.example.test" }),
        },
        { build },
      ),
    /cannot broadcast: MAINNET_RPC_URLS is missing chain 137/,
  );
  assert.equal(fs.existsSync(recordPath), false);
});

test("broadcast refuses to overwrite an existing record before any RPC call", async (t) => {
  const dir = tempDir(t);
  const recordPath = path.join(dir, "record.json");
  fs.writeFileSync(recordPath, "existing\n");
  await assert.rejects(
    () => main(["--broadcast", "--record", recordPath], FULL_ENV, { build }),
    /record path already exists/,
  );
  assert.equal(fs.readFileSync(recordPath, "utf8"), "existing\n");
});

test("deployChain deploys all seven tokens and verifies the pinned runtime on a local chain", async () => {
  const server = ganache.server({
    chain: { chainId: 1 },
    wallet: {
      accounts: [{ secretKey: PRIVATE_KEY, balance: "0x56BC75E2D63100000" }],
    },
    logging: { quiet: true },
  });
  await server.listen(0, "127.0.0.1");
  const url = `http://127.0.0.1:${server.address().port}`;
  const provider = new JsonRpcProvider(url, undefined, { cacheTimeout: -1 });
  const wallet = new Wallet(PRIVATE_KEY, provider);
  try {
    const before = await provider.getTransactionCount(DEPLOYER);

    // The mainnet gate refuses before sending any transaction.
    await assert.rejects(
      () =>
        deployChain({
          chain: CHAIN_SPECS[0],
          provider,
          wallet,
          build,
          owner: OWNER,
          feeWallet: FEE_WALLET,
          env: {},
        }),
      /CONFIRM_MAINNET must be set to 1/,
    );
    assert.equal(await provider.getTransactionCount(DEPLOYER), before);

    const entries = await deployChain({
      chain: CHAIN_SPECS[0],
      provider,
      wallet,
      build,
      owner: OWNER,
      feeWallet: FEE_WALLET,
      confirmations: 1,
      env: { CONFIRM_MAINNET: "1" },
    });
    assert.equal(entries.length, 7);
    assert.equal(await provider.getTransactionCount(DEPLOYER), before + 7);
    assert.equal(new Set(entries.map((entry) => entry.address)).size, 7);
    for (const entry of entries) {
      assert.equal(entry.chainId, "1");
      assert.equal(entry.owner, getAddress(OWNER));
      assert.equal(entry.feeWallet, getAddress(FEE_WALLET));
      assert.equal(entry.runtimeBytecodeKeccak256, build.record.runtimeBytecodeKeccak256);
      assert.match(entry.address, /^0x[0-9a-fA-F]{40}$/);
      assert.match(entry.transactionHash, /^0x[0-9a-f]{64}$/);
      const code = await provider.getCode(entry.address);
      assert.equal(keccak256(code), build.record.runtimeBytecodeKeccak256);
    }
    const btc = entries.find((entry) => entry.asset === "BTC");
    assert.equal(btc.name, "Bitcoin");
    assert.equal(btc.decimals, 8);
    assert.equal(btc.totalSupply, "100000000000000000");
    const usdc = entries.find((entry) => entry.asset === "USDC");
    assert.equal(usdc.totalSupply, "1000000000000000");
    const nightowl = entries.find((entry) => entry.asset === "NIGHTOWL");
    assert.equal(nightowl.totalSupply, "1000000000000000000000000000");

    await assert.rejects(
      () =>
        deployChain({
          chain: CHAIN_SPECS[1],
          provider,
          wallet,
          build,
          owner: OWNER,
          feeWallet: FEE_WALLET,
          env: { CONFIRM_MAINNET: "1" },
        }),
      /RPC chain id 1 does not match expected chain 137/,
    );
  } finally {
    provider.destroy();
    await server.close();
  }
});
