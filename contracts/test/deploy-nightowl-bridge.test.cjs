const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const ganache = require("ganache");
const { JsonRpcProvider, Wallet, getAddress } = require("ethers");
const {
  KNOWN_TESTNETS,
  assertTestnetChain,
  compile,
  main,
  parseConfig,
  parseValidators,
  readServiceChainBridge,
} = require("../deploy-nightowl-bridge.cjs");

const A = "0x1000000000000000000000000000000000000001";
const B = "0x2000000000000000000000000000000000000002";
const C = "0x3000000000000000000000000000000000000003";
const OWNER = "0x4000000000000000000000000000000000000004";
const ethersZeroAddress = "0x0000000000000000000000000000000000000000";
const PRIVATE_KEY = `0x${"11".repeat(32)}`;
const RPC = "https://sepolia.example.test";
const CHAIN_ID = "11155111";
const DEPLOYMENT_RECORD = "nightowl-bridge.deployment.json";
const RECORD = JSON.parse(
  fs.readFileSync(path.resolve(__dirname, "../NightOwlBridge.build.json"), "utf8"),
);

function args(overrides = {}) {
  const list = [
    "--rpc-url", overrides.rpcUrl ?? RPC,
    "--private-key", overrides.privateKey ?? PRIVATE_KEY,
    "--validators", overrides.validators ?? `${A},${B}`,
    "--threshold", overrides.threshold ?? "2",
  ];
  if (overrides.chainId !== null) {
    list.push("--chain-id", overrides.chainId ?? CHAIN_ID);
  }
  if (overrides.owner !== null) {
    list.push("--owner", overrides.owner ?? OWNER);
  }
  if (overrides.record !== null) {
    list.push("--record", overrides.record ?? DEPLOYMENT_RECORD);
  }
  list.push(...(overrides.extra ?? []));
  return list;
}

test("the deploy script accepts sorted validators, a threshold and an explicit testnet chain id", () => {
  const config = parseConfig(args(), {});
  assert.equal(config.mode, "deploy");
  assert.equal(config.compileOnly, false);
  assert.equal(config.dryRun, false);
  assert.equal(config.rpcUrl, `${RPC}/`);
  assert.equal(config.owner, getAddress(OWNER));
  assert.deepEqual(config.validators, [getAddress(A), getAddress(B)]);
  assert.equal(config.threshold, 2);
  assert.equal(config.confirmations, 1);
  assert.equal(config.chainId, 11155111n);
  assert.equal(config.recordPath, DEPLOYMENT_RECORD);
});

test("the deploy script reads the RPC, key and chain id from the environment", () => {
  const config = parseConfig(
    [
      "--owner", OWNER,
      "--validators", `${A},${B},${C}`,
      "--threshold", "2",
      "--record", DEPLOYMENT_RECORD,
    ],
    {
      TESTNET_RPC_URL: RPC,
      DEPLOYER_PRIVATE_KEY: PRIVATE_KEY,
      TESTNET_CHAIN_ID: CHAIN_ID,
    },
  );
  assert.equal(config.owner, getAddress(OWNER));
  assert.equal(config.validators.length, 3);
  assert.equal(config.threshold, 2);
  assert.equal(config.chainId, 11155111n);
});

test("the deploy script requires an explicit testnet chain id", () => {
  assert.throws(
    () => parseConfig(args({ chainId: null }), {}),
    /Missing --chain-id/,
  );
  assert.throws(() => parseConfig(args({ chainId: "1" }), {}), /known mainnet/);
  assert.throws(
    () => parseConfig(args({ chainId: "999999" }), {}),
    /not an allowed testnet/,
  );
});

test("the deploy script requires a nonzero explicit owner", () => {
  assert.throws(() => parseConfig(args({ owner: null }), {}), /Missing --owner/);
  assert.throws(
    () => parseConfig(args({ owner: "not-an-address" }), {}),
    /--owner is not a valid EVM address/,
  );
  assert.throws(
    () => parseConfig(args({ owner: "0x0000000000000000000000000000000000000000" }), {}),
    /--owner is the zero address/,
  );
});

test("the deploy script rejects bad validator input", () => {
  assert.throws(
    () => parseConfig(args({ validators: `${B},${A}` }), {}),
    /sorted in ascending order/,
  );
  assert.throws(
    () => parseConfig(args({ validators: `${A},${A}` }), {}),
    /Duplicate validator/,
  );
  assert.throws(
    () => parseConfig(args({ validators: "0x0000000000000000000000000000000000000000" }), {}),
    /zero address/,
  );
  assert.throws(
    () => parseConfig(args({ validators: "not-an-address" }), {}),
    /not a valid EVM address/,
  );
  assert.throws(
    () => parseConfig(args({ validators: `${A},` }), {}),
    /no empty entries/,
  );
});

test("the deploy script rejects a bad threshold", () => {
  assert.throws(() => parseConfig(args({ threshold: "0" }), {}), /at least 1/);
  assert.throws(
    () => parseConfig(args({ threshold: "3" }), {}),
    /larger than the 2 validator/,
  );
  assert.throws(() => parseConfig(args({ threshold: "1.5" }), {}), /whole number/);
});

test("the deploy script rejects bad connection input", () => {
  assert.throws(
    () => parseConfig(args({ rpcUrl: "ftp://example.test" }), {}),
    /http or https/,
  );
  assert.throws(
    () => parseConfig(args({ privateKey: "0x1234" }), {}),
    /32-byte hex/,
  );
  assert.throws(
    () => parseConfig(["--rpc-url", RPC, "--validators", `${A},${B}`], {}),
    /Missing --private-key/,
  );
  assert.throws(
    () => parseConfig([...args(), "--unknown", "x"], {}),
    /Unknown option/,
  );
});

test("the deploy script accepts only allowlisted testnet chain ids and refuses mainnets", () => {
  assert.throws(() => assertTestnetChain(1n), /known mainnet/);
  assert.throws(() => assertTestnetChain(999999n), /not an allowed testnet/);
  assert.doesNotThrow(() => assertTestnetChain(11155111n));
  assert.doesNotThrow(() => assertTestnetChain(84532n));
  assert.ok(KNOWN_TESTNETS.has(11155111n));
});

test("compile-only needs no RPC, key, validators, threshold or chain id", () => {
  const config = parseConfig(["--compile-only"], {
    TESTNET_RPC_URL: "not a url",
    DEPLOYER_PRIVATE_KEY: "bad key",
    TESTNET_CHAIN_ID: "1",
  });
  assert.deepEqual(config, {
    help: false,
    mode: "compile-only",
    compileOnly: true,
    dryRun: false,
  });
  assert.throws(
    () => parseConfig(["--compile-only", "--dry-run"], {}),
    /either --compile-only or --dry-run/,
  );
  assert.throws(
    () => parseConfig(["--compile-only", "--chain-id", CHAIN_ID], {}),
    /cannot be combined with --chain-id/,
  );
  assert.throws(
    () => parseConfig(["--compile-only", "--owner", OWNER], {}),
    /cannot be combined with --owner/,
  );
  assert.throws(
    () => parseConfig(["--compile-only", "--record", DEPLOYMENT_RECORD], {}),
    /cannot be combined with --record/,
  );
  assert.throws(
    () => parseConfig(["--compile-only=1"], {}),
    /does not take a value/,
  );
});

test("dry-run mode keeps the full deployment config and skips sending", () => {
  const config = parseConfig(args({ record: null, extra: ["--dry-run"] }), {});
  assert.equal(config.mode, "dry-run");
  assert.equal(config.compileOnly, false);
  assert.equal(config.dryRun, true);
  assert.equal(config.chainId, 11155111n);
  assert.equal(config.recordPath, null);
  assert.throws(
    () => parseConfig(args({ extra: ["--dry-run"] }), {}),
    /--dry-run cannot be combined with --record/,
  );
  assert.throws(
    () => parseConfig(["--dry-run", "--rpc-url", RPC], {}),
    /Missing --private-key/,
  );
});

test("deploy requires a record path and rejects verify-only options", () => {
  assert.throws(() => parseConfig(args({ record: null }), {}), /Missing --record/);
  assert.throws(
    () =>
      parseConfig(
        [...args(), "--service-config", "service-chains.json"],
        {},
      ),
    /--service-config is only for --verify/,
  );
  assert.throws(
    () => parseConfig([...args(), "--expected-owner", OWNER], {}),
    /--expected-owner is only for --verify/,
  );
});

test("verify mode needs a record, a service config and RPC, but no key", () => {
  const config = parseConfig(
    [
      "--verify",
      "--record", "deployment.json",
      "--service-config", "service-chains.json",
    ],
    { TESTNET_RPC_URL: RPC },
  );
  assert.equal(config.mode, "verify");
  assert.equal(config.verify, true);
  assert.equal(config.rpcUrl, `${RPC}/`);
  assert.equal(config.recordPath, "deployment.json");
  assert.equal(config.serviceConfigPath, "service-chains.json");
  assert.equal(config.expectedOwner, null);
  const withExpectedOwner = parseConfig(
    [
      "--verify",
      "--record", "deployment.json",
      "--service-config", "service-chains.json",
      "--expected-owner", OWNER,
    ],
    { TESTNET_RPC_URL: RPC },
  );
  assert.equal(withExpectedOwner.expectedOwner, getAddress(OWNER));
  assert.throws(
    () =>
      parseConfig(
        ["--verify", "--rpc-url", RPC, "--record", "r", "--service-config", "s", "--expected-owner", "not-an-address"],
        {},
      ),
    /--expected-owner is not a valid EVM address/,
  );
  assert.throws(
    () =>
      parseConfig(
        ["--verify", "--rpc-url", RPC, "--record", "r", "--service-config", "s", "--expected-owner", ethersZeroAddress],
        {},
      ),
    /--expected-owner is the zero address/,
  );
  assert.throws(
    () => parseConfig(["--verify", "--service-config", "service-chains.json"], { TESTNET_RPC_URL: RPC }),
    /Missing --record/,
  );
  assert.throws(
    () => parseConfig(["--verify", "--record", "deployment.json"], { TESTNET_RPC_URL: RPC }),
    /Missing --service-config/,
  );
  assert.throws(
    () => parseConfig(["--verify"], {}),
    /Missing --rpc-url/,
  );
  assert.throws(
    () =>
      parseConfig(
        ["--verify", "--rpc-url", RPC, "--record", "deployment.json", "--service-config", "service-chains.json", "--private-key", PRIVATE_KEY],
        {},
      ),
    /--verify cannot be combined with --private-key/,
  );
  assert.throws(
    () => parseConfig(["--verify", "--compile-only"], {}),
    /--verify cannot be combined with --compile-only or --dry-run/,
  );
  assert.throws(
    () => parseConfig(["--verify", "--dry-run"], {}),
    /--verify cannot be combined with --compile-only or --dry-run/,
  );
});

test("service chain config lookup accepts wrapped and direct chain maps", () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "nightowl-bridge-service-"));
  try {
    const wrapped = path.join(tempDir, "wrapped.json");
    const direct = path.join(tempDir, "direct.json");
    fs.writeFileSync(
      wrapped,
      JSON.stringify({ chains: { [CHAIN_ID]: { bridge: A } } }),
    );
    fs.writeFileSync(direct, JSON.stringify({ [CHAIN_ID]: { bridge: A } }));
    assert.equal(readServiceChainBridge(wrapped, 11155111n), getAddress(A));
    assert.equal(readServiceChainBridge(direct, 11155111n), getAddress(A));
    assert.throws(
      () => readServiceChainBridge(wrapped, 17000n),
      /no bridge entry for chain 17000/,
    );
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test("the deploy script compiles the local bridge contract and matches its pinned record", () => {
  const { abi, bytecode, runtimeBytecode, runtimeBytecodeKeccak256, compiler } = compile();
  assert.ok(abi.some((entry) => entry.type === "constructor"));
  assert.match(bytecode, /^0x[0-9a-f]+$/i);
  assert.match(runtimeBytecode, /^0x[0-9a-f]+$/i);
  assert.equal(runtimeBytecodeKeccak256, RECORD.runtimeBytecodeKeccak256);
  assert.match(compiler, /^0\.8\.24/);
});

test("dry-run, deploy and verify check the deployment, record and service config", async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "nightowl-bridge-deploy-"));
  const recordPath = path.join(tempDir, "deployment.json");
  const serviceConfigPath = path.join(tempDir, "service-chains.json");
  const server = ganache.server({
    chain: { chainId: Number(CHAIN_ID) },
    wallet: {
      accounts: [{ secretKey: PRIVATE_KEY, balance: "0x56BC75E2D63100000" }],
    },
    logging: { quiet: true },
  });
  await server.listen(0, "127.0.0.1");
  const url = `http://127.0.0.1:${server.address().port}`;
  const provider = new JsonRpcProvider(url);
  const deployer = new Wallet(PRIVATE_KEY).address;
  const logs = [];
  const originalLog = console.log;
  console.log = (...parts) => logs.push(parts.join(" "));
  try {
    const before = await provider.getTransactionCount(deployer);
    await main(args({ rpcUrl: url, record: null, extra: ["--dry-run"] }));
    assert.equal(await provider.getTransactionCount(deployer), before);
    assert.match(logs.join("\n"), /dry run; no transaction sent/);
    assert.match(logs.join("\n"), new RegExp(RECORD.runtimeBytecodeKeccak256));
    assert.match(logs.join("\n"), new RegExp(`owner\\s+${getAddress(OWNER)}`, "i"));
    assert.match(logs.join("\n"), /gas estimate\s+\d+/);
    assert.match(logs.join("\n"), /estimated cost\s+\d+/);
    assert.equal(fs.existsSync(recordPath), false);

    logs.length = 0;
    await main(args({ rpcUrl: url, record: recordPath }));
    assert.equal(await provider.getTransactionCount(deployer), before + 1);
    assert.match(logs.join("\n"), /NightOwlBridge deployed/);
    assert.match(logs.join("\n"), new RegExp(RECORD.runtimeBytecodeKeccak256));
    assert.match(logs.join("\n"), new RegExp(`owner\\s+${getAddress(OWNER)}`, "i"));

    const saved = JSON.parse(fs.readFileSync(recordPath, "utf8"));
    assert.equal(saved.contract, "NightOwlBridge");
    assert.equal(saved.chainId, CHAIN_ID);
    assert.equal(saved.owner, getAddress(OWNER));
    assert.deepEqual(saved.validators, [getAddress(A), getAddress(B)]);
    assert.equal(saved.threshold, 2);
    assert.equal(saved.runtimeBytecodeKeccak256, RECORD.runtimeBytecodeKeccak256);
    assert.equal(saved.creationBytecodeKeccak256, RECORD.creationBytecodeKeccak256);
    assert.equal(saved.sourceSha256, RECORD.sourceSha256);
    assert.equal(saved.compiler, RECORD.compiler);
    assert.match(saved.address, /^0x[0-9a-fA-F]{40}$/);
    assert.match(saved.transactionHash, /^0x[0-9a-f]{64}$/);
    assert.ok(saved.blockNumber > 0);

    fs.writeFileSync(
      serviceConfigPath,
      JSON.stringify({ chains: { [CHAIN_ID]: { bridge: saved.address } } }, null, 2),
    );
    logs.length = 0;
    await main([
      "--verify",
      "--rpc-url", url,
      "--record", recordPath,
      "--service-config", serviceConfigPath,
      "--expected-owner", OWNER,
    ]);
    assert.equal(await provider.getTransactionCount(deployer), before + 1);
    assert.match(logs.join("\n"), /NightOwlBridge deployment verified/);
    assert.match(logs.join("\n"), new RegExp(saved.address, "i"));
    assert.match(logs.join("\n"), new RegExp(saved.runtimeBytecodeKeccak256));

    await assert.rejects(
      () =>
        main([
          "--verify",
          "--rpc-url", url,
          "--record", recordPath,
          "--service-config", serviceConfigPath,
          "--expected-owner", C,
        ]),
      /expected owner .* does not match deployment record owner/,
    );

    const badServicePath = path.join(tempDir, "bad-service.json");
    fs.writeFileSync(
      badServicePath,
      JSON.stringify({ chains: { [CHAIN_ID]: { bridge: C } } }),
    );
    await assert.rejects(
      () =>
        main([
          "--verify",
          "--rpc-url", url,
          "--record", recordPath,
          "--service-config", badServicePath,
        ]),
      /does not match deployment record address/,
    );

    const badHashPath = path.join(tempDir, "bad-hash.json");
    fs.writeFileSync(
      badHashPath,
      JSON.stringify({ ...saved, runtimeBytecodeKeccak256: `0x${"0".repeat(64)}` }),
    );
    await assert.rejects(
      () =>
        main([
          "--verify",
          "--rpc-url", url,
          "--record", badHashPath,
          "--service-config", serviceConfigPath,
        ]),
      /does not match record/,
    );

    const badOwnerPath = path.join(tempDir, "bad-owner.json");
    fs.writeFileSync(badOwnerPath, JSON.stringify({ ...saved, owner: getAddress(C) }));
    await assert.rejects(
      () =>
        main([
          "--verify",
          "--rpc-url", url,
          "--record", badOwnerPath,
          "--service-config", serviceConfigPath,
        ]),
      /deployed owner .* does not match record/,
    );
  } finally {
    console.log = originalLog;
    provider.destroy();
    await server.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test("dry-run fails when the deployment simulation fails", async () => {
  const server = http.createServer((request, response) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => {
      body += chunk;
    });
    request.on("end", () => {
      const payload = JSON.parse(body);
      const answer = (call) => {
        if (call.method === "eth_chainId") {
          return { jsonrpc: "2.0", id: call.id, result: `0x${Number(CHAIN_ID).toString(16)}` };
        }
        if (call.method === "eth_estimateGas") {
          return {
            jsonrpc: "2.0",
            id: call.id,
            error: { code: -32000, message: "execution reverted: simulated deployment failure" },
          };
        }
        return {
          jsonrpc: "2.0",
          id: call.id,
          error: { code: -32601, message: `unexpected method ${call.method}` },
        };
      };
      const result = Array.isArray(payload) ? payload.map(answer) : answer(payload);
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(result));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  const logs = [];
  const originalLog = console.log;
  console.log = (...parts) => logs.push(parts.join(" "));
  try {
    await assert.rejects(
      () => main(args({ rpcUrl: url, record: null, extra: ["--dry-run"] })),
      /deployment simulation failed/,
    );
    assert.doesNotMatch(logs.join("\n"), /dry run; no transaction sent/);
  } finally {
    console.log = originalLog;
    await new Promise((resolve) => server.close(resolve));
  }
});

test("parseValidators normalizes valid checksummed addresses", () => {
  const parsed = parseValidators(`${getAddress(A)},${getAddress(B)}`);
  assert.deepEqual(parsed, [getAddress(A), getAddress(B)]);
});
