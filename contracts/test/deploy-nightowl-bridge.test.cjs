const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const ganache = require("ganache");
const { AbiCoder, JsonRpcProvider, Wallet, getAddress, id } = require("ethers");
const {
  DEFAULT_EXPLORER_API_URL,
  DEFAULT_SOURCIFY_URL,
  KNOWN_TESTNETS,
  assertTestnetChain,
  compile,
  encodeConstructorArguments,
  main,
  normalizeCompilerVersion,
  parseConfig,
  parseSourceVerifier,
  parseValidators,
  readDeploymentRecord,
  readServiceChainBridge,
  verifySourceOnEtherscan,
  verifySourceOnSourcify,
} = require("../deploy-nightowl-bridge.cjs");

const A = "0x1000000000000000000000000000000000000001";
const B = "0x2000000000000000000000000000000000000002";
const C = "0x3000000000000000000000000000000000000003";
const OWNER = "0x4000000000000000000000000000000000000004";
const ethersZeroAddress = "0x0000000000000000000000000000000000000000";
const PRIVATE_KEY = `0x${"11".repeat(32)}`;
const SECOND_PRIVATE_KEY = `0x${"22".repeat(32)}`;
const SECOND_ACCOUNT = new Wallet(SECOND_PRIVATE_KEY).address;
const RPC = "https://sepolia.example.test";
const CHAIN_ID = "11155111";
const DEPLOYMENT_RECORD = "nightowl-bridge.deployment.json";
const RECORD = JSON.parse(
  fs.readFileSync(path.resolve(__dirname, "../NightOwlBridge.build.json"), "utf8"),
);
const VALIDATORS_SELECTOR = id("validators(uint256)").slice(0, 10).toLowerCase();
const THRESHOLD_SELECTOR = id("threshold()").slice(0, 10).toLowerCase();

function args(overrides = {}) {
  const list = [
    "--rpc-url", overrides.rpcUrl ?? RPC,
    "--validators", overrides.validators ?? `${A},${B}`,
    "--threshold", overrides.threshold ?? "2",
  ];
  if (overrides.privateKey !== null) {
    list.push("--private-key", overrides.privateKey ?? PRIVATE_KEY);
  }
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
  assert.equal(config.privateKey, PRIVATE_KEY);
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

test("the deploy script needs an explicit flag to accept a threshold of 1", () => {
  assert.throws(
    () => parseConfig(args({ threshold: "1" }), {}),
    /--threshold 1 is weak and needs the explicit --allow-threshold-one flag/,
  );
  const deploy = parseConfig(
    args({ threshold: "1", extra: ["--allow-threshold-one"] }),
    {},
  );
  assert.equal(deploy.mode, "deploy");
  assert.equal(deploy.threshold, 1);
  const dryRun = parseConfig(
    args({
      threshold: "1",
      record: null,
      extra: ["--dry-run", "--allow-threshold-one"],
    }),
    {},
  );
  assert.equal(dryRun.mode, "dry-run");
  assert.equal(dryRun.threshold, 1);
  assert.throws(
    () => parseConfig(["--compile-only", "--allow-threshold-one"], {}),
    /--compile-only cannot be combined with --allow-threshold-one/,
  );
  assert.throws(
    () =>
      parseConfig(
        [
          "--verify",
          "--rpc-url",
          RPC,
          "--record",
          "r",
          "--service-config",
          "s",
          "--allow-threshold-one",
        ],
        {},
      ),
    /--verify cannot be combined with --allow-threshold-one/,
  );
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

test("ownership commands parse and reject bad combinations", () => {
  const env = { TESTNET_RPC_URL: RPC, DEPLOYER_PRIVATE_KEY: PRIVATE_KEY };
  const transfer = parseConfig(
    ["--transfer-ownership", C, "--record", "deployment.json"],
    env,
  );
  assert.equal(transfer.mode, "transfer-ownership");
  assert.equal(transfer.nextOwner, getAddress(C));
  assert.equal(transfer.rpcUrl, `${RPC}/`);
  assert.equal(transfer.privateKey, PRIVATE_KEY);
  assert.equal(transfer.recordPath, "deployment.json");
  assert.equal(transfer.confirmations, 1);
  assert.equal(transfer.verify, false);

  const accept = parseConfig(
    ["--accept-ownership", "--record", "deployment.json", "--confirmations", "3"],
    env,
  );
  assert.equal(accept.mode, "accept-ownership");
  assert.equal(accept.nextOwner, null);
  assert.equal(accept.confirmations, 3);

  assert.throws(
    () => parseConfig(["--transfer-ownership", C, "--accept-ownership", "--record", "r"], env),
    /either --transfer-ownership or --accept-ownership/,
  );
  assert.throws(
    () => parseConfig(["--transfer-ownership", ethersZeroAddress, "--record", "r"], env),
    /--transfer-ownership is the zero address/,
  );
  assert.throws(
    () => parseConfig(["--transfer-ownership", "bad", "--record", "r"], env),
    /--transfer-ownership is not a valid EVM address/,
  );
  assert.throws(
    () => parseConfig(["--accept-ownership"], env),
    /Missing --record/,
  );
  assert.throws(
    () => parseConfig(["--accept-ownership", "--record", "r"], { DEPLOYER_PRIVATE_KEY: PRIVATE_KEY }),
    /Missing --rpc-url/,
  );
  assert.throws(
    () => parseConfig(["--accept-ownership", "--record", "r"], { TESTNET_RPC_URL: RPC }),
    /Missing --private-key/,
  );
  assert.throws(
    () => parseConfig(["--accept-ownership", "--record", "r", "--owner", OWNER], env),
    /Ownership commands cannot be combined with --owner/,
  );
  assert.throws(
    () => parseConfig(["--accept-ownership", "--record", "r", "--validators", `${A},${B}`], env),
    /Ownership commands cannot be combined with --validators/,
  );
  assert.throws(
    () => parseConfig(["--accept-ownership", "--record", "r", "--threshold", "2"], env),
    /Ownership commands cannot be combined with --threshold/,
  );
  assert.throws(
    () => parseConfig(["--accept-ownership", "--record", "r", "--chain-id", CHAIN_ID], env),
    /Ownership commands cannot be combined with --chain-id/,
  );
  assert.throws(
    () => parseConfig(["--accept-ownership", "--record", "r", "--service-config", "s"], env),
    /Ownership commands cannot be combined with --service-config/,
  );
  assert.throws(
    () => parseConfig(["--accept-ownership", "--record", "r", "--expected-owner", OWNER], env),
    /Ownership commands cannot be combined with --expected-owner/,
  );
  assert.throws(
    () => parseConfig(["--accept-ownership", "--record", "r", "--publish-source"], env),
    /--publish-source is only for deploy/,
  );
  assert.throws(
    () => parseConfig(["--accept-ownership", "--record", "r", "--allow-threshold-one"], env),
    /--allow-threshold-one is only for deploy/,
  );
  assert.throws(
    () => parseConfig(["--accept-ownership", "--record", "r", "--compile-only"], env),
    /Ownership commands cannot be combined with --compile-only, --dry-run or --verify/,
  );
  assert.throws(
    () => parseConfig(["--accept-ownership", "--record", "r", "--dry-run"], env),
    /Ownership commands cannot be combined with --compile-only, --dry-run or --verify/,
  );
  assert.throws(
    () => parseConfig(["--accept-ownership", "--record", "r", "--verify"], env),
    /Ownership commands cannot be combined with --compile-only, --dry-run or --verify/,
  );
  assert.throws(
    () => parseConfig(["--accept-ownership=1", "--record", "r"], env),
    /does not take a value/,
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
  // Disable the 250 ms provider response cache so each nonce check reads the chain.
  const provider = new JsonRpcProvider(url, undefined, { cacheTimeout: -1 });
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
    assert.match(logs.join("\n"), /pending owner\s+0x0{40}/i);

    const saved = JSON.parse(fs.readFileSync(recordPath, "utf8"));
    assert.equal(saved.contract, "NightOwlBridge");
    assert.equal(saved.chainId, CHAIN_ID);
    assert.equal(saved.owner, getAddress(OWNER));
    assert.equal(saved.pendingOwner, ethersZeroAddress);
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
    assert.match(logs.join("\n"), /source match\s+not recorded/);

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

    const unmatchedSourcePath = path.join(tempDir, "unmatched-source.json");
    fs.writeFileSync(
      unmatchedSourcePath,
      JSON.stringify({
        ...saved,
        sourceVerification: {
          provider: "sourcify",
          matched: false,
          match: "none",
          verificationId: null,
          verificationUrl: null,
        },
      }),
    );
    await assert.rejects(
      () =>
        main([
          "--verify",
          "--rpc-url", url,
          "--record", unmatchedSourcePath,
          "--service-config", serviceConfigPath,
        ]),
      /source verification did not confirm a match/,
    );
  } finally {
    console.log = originalLog;
    provider.destroy();
    await server.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test("ownership commands update the record and verify checks the pending owner", async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "nightowl-bridge-ownership-"));
  const recordPath = path.join(tempDir, "deployment.json");
  const serviceConfigPath = path.join(tempDir, "service-chains.json");
  const server = ganache.server({
    chain: { chainId: Number(CHAIN_ID) },
    wallet: {
      accounts: [
        { secretKey: PRIVATE_KEY, balance: "0x56BC75E2D63100000" },
        { secretKey: SECOND_PRIVATE_KEY, balance: "0x56BC75E2D63100000" },
      ],
    },
    logging: { quiet: true },
  });
  await server.listen(0, "127.0.0.1");
  const rpcUrl = `http://127.0.0.1:${server.address().port}`;
  // Disable the 250 ms provider response cache so each nonce check reads the chain.
  const provider = new JsonRpcProvider(rpcUrl, undefined, { cacheTimeout: -1 });
  const deployer = new Wallet(PRIVATE_KEY).address;
  const logs = [];
  const originalLog = console.log;
  console.log = (...parts) => logs.push(parts.join(" "));
  const runOwnership = (overrides = {}) => {
    const argv = [
      "--rpc-url", rpcUrl,
      "--record", overrides.record ?? recordPath,
    ];
    if (overrides.accept) {
      argv.push("--accept-ownership");
    } else {
      argv.push("--transfer-ownership", overrides.newOwner ?? SECOND_ACCOUNT);
    }
    if (overrides.confirmations !== undefined) {
      argv.push("--confirmations", String(overrides.confirmations));
    }
    return main(argv, { DEPLOYER_PRIVATE_KEY: overrides.privateKey ?? PRIVATE_KEY });
  };
  try {
    await main(
      args({ rpcUrl, record: recordPath, owner: deployer, privateKey: null }),
      { DEPLOYER_PRIVATE_KEY: PRIVATE_KEY },
    );
    const saved = JSON.parse(fs.readFileSync(recordPath, "utf8"));
    assert.equal(saved.owner, getAddress(deployer));
    assert.equal(saved.pendingOwner, ethersZeroAddress);
    fs.writeFileSync(
      serviceConfigPath,
      JSON.stringify({ chains: { [CHAIN_ID]: { bridge: saved.address } } }, null, 2),
    );

    const legacyPath = path.join(tempDir, "legacy.json");
    const legacy = { ...saved };
    delete legacy.pendingOwner;
    fs.writeFileSync(legacyPath, JSON.stringify(legacy, null, 2));
    logs.length = 0;
    await main([
      "--verify",
      "--rpc-url", rpcUrl,
      "--record", legacyPath,
      "--service-config", serviceConfigPath,
    ]);
    assert.match(logs.join("\n"), /NightOwlBridge deployment verified/);
    assert.match(logs.join("\n"), /pending owner\s+0x0{40}/i);
    assert.equal(readDeploymentRecord(legacyPath).pendingOwner, ethersZeroAddress);

    const nonceBefore = await provider.getTransactionCount(deployer);
    await assert.rejects(
      () => runOwnership({ privateKey: SECOND_PRIVATE_KEY }),
      /signer .* is not owner/,
    );
    await assert.rejects(
      () => runOwnership({ accept: true, privateKey: SECOND_PRIVATE_KEY }),
      /deployment record has no pending owner/,
    );
    assert.equal(await provider.getTransactionCount(deployer), nonceBefore);

    fs.writeFileSync(
      recordPath,
      JSON.stringify({ ...saved, marker: "preserve" }, null, 2),
    );
    logs.length = 0;
    await runOwnership({ confirmations: 1 });
    assert.match(logs.join("\n"), /NightOwlBridge ownership transfer started/);
    assert.match(logs.join("\n"), new RegExp(`pending owner\\s+${getAddress(SECOND_ACCOUNT)}`, "i"));
    assert.notEqual(await provider.getTransactionCount(deployer), nonceBefore);
    const afterStart = readDeploymentRecord(recordPath);
    assert.equal(afterStart.owner, getAddress(deployer));
    assert.equal(afterStart.pendingOwner, getAddress(SECOND_ACCOUNT));
    assert.equal(JSON.parse(fs.readFileSync(recordPath, "utf8")).marker, "preserve");

    logs.length = 0;
    await main([
      "--verify",
      "--rpc-url", rpcUrl,
      "--record", recordPath,
      "--service-config", serviceConfigPath,
    ]);
    assert.match(logs.join("\n"), /NightOwlBridge deployment verified/);
    assert.match(logs.join("\n"), new RegExp(`pending owner\\s+${getAddress(SECOND_ACCOUNT)}`, "i"));

    const badPendingPath = path.join(tempDir, "bad-pending.json");
    fs.writeFileSync(
      badPendingPath,
      JSON.stringify({ ...saved, pendingOwner: getAddress(C) }, null, 2),
    );
    await assert.rejects(
      () =>
        main([
          "--verify",
          "--rpc-url", rpcUrl,
          "--record", badPendingPath,
          "--service-config", serviceConfigPath,
        ]),
      /deployed pending owner .* does not match record/,
    );

    await assert.rejects(
      () => runOwnership({ accept: true, privateKey: PRIVATE_KEY, confirmations: 1 }),
      /signer .* is not pending owner/,
    );
    logs.length = 0;
    await runOwnership({ accept: true, privateKey: SECOND_PRIVATE_KEY, confirmations: 1 });
    assert.match(logs.join("\n"), /NightOwlBridge ownership accepted/);
    assert.match(logs.join("\n"), new RegExp(`owner\\s+${getAddress(SECOND_ACCOUNT)}`, "i"));
    const afterAccept = readDeploymentRecord(recordPath);
    assert.equal(afterAccept.owner, getAddress(SECOND_ACCOUNT));
    assert.equal(afterAccept.pendingOwner, ethersZeroAddress);
    assert.equal(JSON.parse(fs.readFileSync(recordPath, "utf8")).marker, "preserve");

    logs.length = 0;
    await main([
      "--verify",
      "--rpc-url", rpcUrl,
      "--record", recordPath,
      "--service-config", serviceConfigPath,
      "--expected-owner", SECOND_ACCOUNT,
    ]);
    assert.match(logs.join("\n"), /NightOwlBridge deployment verified/);
    assert.match(logs.join("\n"), new RegExp(`owner\\s+${getAddress(SECOND_ACCOUNT)}`, "i"));
    assert.match(logs.join("\n"), /pending owner\s+0x0{40}/i);

    logs.length = 0;
    await main([
      "--verify",
      "--rpc-url", rpcUrl,
      "--record", recordPath,
      "--service-config", serviceConfigPath,
    ]);
    assert.match(logs.join("\n"), /NightOwlBridge deployment verified/);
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
  const warnings = [];
  const originalLog = console.log;
  const originalWarn = console.warn;
  console.log = (...parts) => logs.push(parts.join(" "));
  console.warn = (...parts) => warnings.push(parts.join(" "));
  try {
    await assert.rejects(
      () => main(args({ rpcUrl: url, record: null, extra: ["--dry-run"] })),
      /deployment simulation failed/,
    );
    assert.doesNotMatch(logs.join("\n"), /dry run; no transaction sent/);
    assert.match(
      warnings.join("\n"),
      /--private-key leaks through shell history and process lists/,
    );
    assert.match(warnings.join("\n"), /DEPLOYER_PRIVATE_KEY/);
    assert.doesNotMatch(warnings.join("\n"), new RegExp(PRIVATE_KEY.slice(2)));
  } finally {
    console.log = originalLog;
    console.warn = originalWarn;
    await new Promise((resolve) => server.close(resolve));
  }
});

test("main does not warn when the private key comes from the environment", async () => {
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...parts) => warnings.push(parts.join(" "));
  try {
    await assert.rejects(
      () =>
        main(
          args({ rpcUrl: "http://127.0.0.1:1", privateKey: null, record: null, extra: ["--dry-run"] }),
          { DEPLOYER_PRIVATE_KEY: PRIVATE_KEY },
        ),
      /cannot read the chain/,
    );
  } finally {
    console.warn = originalWarn;
  }
  assert.equal(warnings.join("\n").includes("--private-key"), false);
});

test("parseValidators normalizes valid checksummed addresses", () => {
  const parsed = parseValidators(`${getAddress(A)},${getAddress(B)}`);
  assert.deepEqual(parsed, [getAddress(A), getAddress(B)]);
});

async function withHttpServer(handler, run) {
  const server = http.createServer(async (request, response) => {
    try {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = Buffer.concat(chunks).toString("utf8");
      await handler(request, response, body);
    } catch (error) {
      response.writeHead(500, { "content-type": "application/json" });
      response.end(JSON.stringify({ message: error.message }));
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    return await run(base);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

function sendJson(response, status, payload) {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(payload));
}

test("source verification is opt-in and validates its provider options", () => {
  const plain = parseConfig(args(), {});
  assert.equal(plain.publishSource, false);
  assert.equal(plain.sourceVerification, null);
  assert.throws(
    () => parseConfig(args({ extra: ["--source-verifier", "sourcify"] }), {}),
    /requires --publish-source/,
  );

  const sourcify = parseConfig(args({ extra: ["--publish-source"] }), {});
  assert.equal(sourcify.publishSource, true);
  assert.deepEqual(sourcify.sourceVerification, {
    provider: "sourcify",
    apiUrl: DEFAULT_SOURCIFY_URL,
    apiKey: null,
    timeoutMs: 180000,
  });

  const explorer = parseConfig(
    args({
      extra: [
        "--publish-source",
        "--source-verifier",
        "explorer",
        "--source-verify-timeout",
        "30",
      ],
    }),
    { ETHERSCAN_API_KEY: "test-key" },
  );
  assert.deepEqual(explorer.sourceVerification, {
    provider: "etherscan",
    apiUrl: DEFAULT_EXPLORER_API_URL,
    apiKey: "test-key",
    timeoutMs: 30000,
  });
  assert.equal(parseSourceVerifier("etherscan"), "etherscan");

  assert.throws(
    () =>
      parseConfig(args({ extra: ["--publish-source", "--source-verifier", "etherscan"] }), {}),
    /Missing --explorer-api-key/,
  );
  assert.throws(
    () => parseConfig(args({ extra: ["--publish-source", "--source-verifier", "bad"] }), {}),
    /sourcify or etherscan/,
  );
  assert.throws(
    () => parseConfig(args({ extra: ["--publish-source", "--sourcify-url", "ftp://x"] }), {}),
    /http or https/,
  );
  assert.throws(
    () => parseConfig(args({ extra: ["--publish-source", "--explorer-api-key", "k"] }), {}),
    /require --source-verifier etherscan/,
  );
  assert.throws(
    () =>
      parseConfig(
        args({
          extra: [
            "--publish-source",
            "--source-verifier",
            "etherscan",
            "--explorer-api-key",
            "k",
            "--sourcify-url",
            "https://sourcify.example.test",
          ],
        }),
        {},
      ),
    /only for --source-verifier sourcify/,
  );
  assert.throws(
    () => parseConfig(args({ extra: ["--publish-source", "--source-verify-timeout", "0"] }), {}),
    /at least 1/,
  );
  assert.throws(
    () =>
      parseConfig(args({ record: null, extra: ["--dry-run", "--publish-source"] }), {}),
    /cannot be combined with --dry-run/,
  );
  assert.throws(
    () => parseConfig(["--compile-only", "--publish-source"], {}),
    /cannot be combined with --publish-source/,
  );
  assert.throws(
    () =>
      parseConfig(
        ["--verify", "--record", "r", "--service-config", "s", "--publish-source"],
        { TESTNET_RPC_URL: RPC },
      ),
    /only for deploy/,
  );
});

test("the source verification input matches the pinned compiler settings", () => {
  const compiled = compile();
  assert.equal(normalizeCompilerVersion(RECORD.compiler), "0.8.24+commit.e11b9ed9");
  assert.equal(compiled.compilerVersion, "0.8.24+commit.e11b9ed9");
  const input = compiled.verificationInput;
  assert.equal(input.language, "Solidity");
  assert.equal(input.sources["NightOwlBridge.sol"].content, fs.readFileSync(path.resolve(__dirname, "../NightOwlBridge.sol"), "utf8"));
  assert.deepEqual(input.settings.optimizer, { enabled: false, runs: 200 });
  assert.equal(input.settings.evmVersion, "shanghai");
  assert.equal(input.settings.viaIR, false);
  assert.deepEqual(input.settings.metadata, { bytecodeHash: "ipfs" });
  assert.deepEqual(input.settings.remappings, []);
  assert.deepEqual(
    input.settings.outputSelection,
    { "*": { "*": ["evm.bytecode.object", "evm.deployedBytecode.object", "metadata", "abi"] } },
  );
  const expectedArgs = AbiCoder.defaultAbiCoder()
    .encode(["address", "address[]", "uint256"], [getAddress(OWNER), [getAddress(A), getAddress(B)], 2])
    .replace(/^0x/, "")
    .toLowerCase();
  assert.equal(
    encodeConstructorArguments(getAddress(OWNER), [getAddress(A), getAddress(B)], 2),
    expectedArgs,
  );
});

test("Sourcify verification publishes standard JSON and confirms the match", async () => {
  const compiled = compile();
  let posted = null;
  let polls = 0;
  await withHttpServer(
    async (request, response, body) => {
      const url = new URL(request.url, "http://127.0.0.1");
      if (request.method === "POST" && url.pathname === `/server/v2/verify/${CHAIN_ID}/${OWNER}`) {
        posted = JSON.parse(body);
        return sendJson(response, 202, { verificationId: "verification-1" });
      }
      if (request.method === "GET" && url.pathname === "/server/v2/verify/verification-1") {
        polls += 1;
        if (polls === 1) {
          return sendJson(response, 200, {
            isJobCompleted: false,
            verificationId: "verification-1",
          });
        }
        return sendJson(response, 200, {
          isJobCompleted: true,
          verificationId: "verification-1",
          contract: {
            match: "exact_match",
            creationMatch: "exact_match",
            runtimeMatch: "exact_match",
            chainId: CHAIN_ID,
            address: OWNER,
          },
        });
      }
      if (
        request.method === "GET" &&
        url.pathname === `/server/v2/contract/${CHAIN_ID}/${OWNER}`
      ) {
        return sendJson(response, 200, {
          match: "exact_match",
          creationMatch: "exact_match",
          runtimeMatch: "exact_match",
          chainId: CHAIN_ID,
          address: OWNER,
        });
      }
      return sendJson(response, 404, { message: "unexpected request" });
    },
    async (base) => {
      const transactionHash = `0x${"ab".repeat(32)}`;
      const result = await verifySourceOnSourcify({
        apiUrl: `${base}/server`,
        chainId: 11155111n,
        address: OWNER,
        stdJsonInput: compiled.verificationInput,
        compilerVersion: compiled.compiler,
        creationTransactionHash: transactionHash,
        timeoutMs: 1000,
        pollIntervalMs: 1,
        requestTimeoutMs: 1000,
      });
      assert.equal(result.provider, "sourcify");
      assert.equal(result.matched, true);
      assert.equal(result.match, "exact_match");
      assert.equal(result.verificationId, "verification-1");
      assert.equal(polls, 2);
      assert.equal(posted.compilerVersion, "0.8.24+commit.e11b9ed9");
      assert.equal(posted.contractIdentifier, "NightOwlBridge.sol:NightOwlBridge");
      assert.equal(posted.creationTransactionHash, transactionHash);
      assert.deepEqual(posted.stdJsonInput, compiled.verificationInput);
    },
  );
});

test("Sourcify verification rejects a completed job without a match", async () => {
  const compiled = compile();
  await withHttpServer(
    async (request, response) => {
      const url = new URL(request.url, "http://127.0.0.1");
      if (request.method === "POST") {
        return sendJson(response, 202, { verificationId: "verification-fail" });
      }
      if (url.pathname === "/server/v2/verify/verification-fail") {
        return sendJson(response, 200, {
          isJobCompleted: true,
          verificationId: "verification-fail",
          contract: { match: null, creationMatch: null, runtimeMatch: null },
        });
      }
      return sendJson(response, 404, { message: "unexpected request" });
    },
    async (base) => {
      await assert.rejects(
        () =>
          verifySourceOnSourcify({
            apiUrl: `${base}/server`,
            chainId: 11155111n,
            address: OWNER,
            stdJsonInput: compiled.verificationInput,
            compilerVersion: compiled.compiler,
            timeoutMs: 1000,
            pollIntervalMs: 1,
            requestTimeoutMs: 1000,
          }),
        /finished without a bytecode match/,
      );
    },
  );
});

test("block explorer verification submits settings and confirms the match", async () => {
  const compiled = compile();
  const expectedArgs = encodeConstructorArguments(
    getAddress(OWNER),
    [getAddress(A), getAddress(B)],
    2,
  );
  let submitted = null;
  let submitQuery = null;
  let statusQuery = null;
  let checkPolls = 0;
  let sourceLookups = 0;
  await withHttpServer(
    async (request, response, body) => {
      const url = new URL(request.url, "http://127.0.0.1");
      if (request.method === "POST" && url.pathname === "/v2/api") {
        submitQuery = Object.fromEntries(url.searchParams);
        submitted = Object.fromEntries(new URLSearchParams(body));
        return sendJson(response, 200, { status: "1", message: "OK", result: "guid-123" });
      }
      if (
        request.method === "GET" &&
        url.pathname === "/v2/api" &&
        url.searchParams.get("action") === "checkverifystatus"
      ) {
        statusQuery = Object.fromEntries(url.searchParams);
        checkPolls += 1;
        if (checkPolls === 1) {
          return sendJson(response, 200, {
            status: "0",
            message: "NOTOK",
            result: "Pending in queue",
          });
        }
        return sendJson(response, 200, {
          status: "1",
          message: "OK",
          result: "Pass - Verified",
        });
      }
      if (
        request.method === "GET" &&
        url.pathname === "/v2/api" &&
        url.searchParams.get("action") === "getsourcecode"
      ) {
        sourceLookups += 1;
        return sendJson(response, 200, {
          status: "1",
          message: "OK",
          result: [
            {
              SourceCode: "{{...}}",
              ContractName: "NightOwlBridge",
              CompilerVersion: "v0.8.24+commit.e11b9ed9",
              ConstructorArguments: expectedArgs,
            },
          ],
        });
      }
      return sendJson(response, 404, { message: "unexpected request" });
    },
    async (base) => {
      const result = await verifySourceOnEtherscan({
        apiUrl: `${base}/v2/api`,
        apiKey: "test-key",
        chainId: 11155111n,
        address: OWNER,
        stdJsonInput: compiled.verificationInput,
        compilerVersion: compiled.compiler,
        contractIdentifier: "NightOwlBridge.sol:NightOwlBridge",
        constructorArguments: expectedArgs,
        timeoutMs: 1000,
        pollIntervalMs: 1,
        requestTimeoutMs: 1000,
      });
      assert.equal(result.provider, "etherscan");
      assert.equal(result.matched, true);
      assert.equal(result.verificationId, "guid-123");
      assert.equal(result.verificationUrl, `https://sepolia.etherscan.io/address/${OWNER}#code`);
      assert.equal(submitQuery.chainid, CHAIN_ID);
      assert.equal(submitQuery.module, "contract");
      assert.equal(submitQuery.action, "verifysourcecode");
      assert.equal(submitQuery.apikey, "test-key");
      assert.equal(submitted.contractaddress, OWNER);
      assert.equal(submitted.codeformat, "solidity-standard-json-input");
      assert.equal(submitted.contractname, "NightOwlBridge.sol:NightOwlBridge");
      assert.equal(submitted.compilerversion, "v0.8.24+commit.e11b9ed9");
      assert.equal(submitted.constructorArguments, expectedArgs);
      assert.deepEqual(JSON.parse(submitted.sourceCode), compiled.verificationInput);
      assert.equal(statusQuery.guid, "guid-123");
      assert.equal(checkPolls, 2);
      assert.equal(sourceLookups, 1);
    },
  );
});

test("block explorer verification rejects failed status and missing published source", async () => {
  const compiled = compile();
  const baseOptions = (base) => ({
    apiUrl: `${base}/v2/api`,
    apiKey: "test-key",
    chainId: 11155111n,
    address: OWNER,
    stdJsonInput: compiled.verificationInput,
    compilerVersion: compiled.compiler,
    timeoutMs: 1000,
    pollIntervalMs: 1,
    requestTimeoutMs: 1000,
  });

  await withHttpServer(
    async (request, response) => {
      return sendJson(response, 200, {
        status: "0",
        message: "NOTOK",
        result: "Invalid API Key",
      });
    },
    async (base) => {
      await assert.rejects(
        () => verifySourceOnEtherscan(baseOptions(base)),
        /rejected source verification: NOTOK: Invalid API Key/,
      );
    },
  );

  await withHttpServer(
    async (request, response) => {
      const url = new URL(request.url, "http://127.0.0.1");
      if (request.method === "POST") {
        return sendJson(response, 200, { status: "1", message: "OK", result: "guid-fail" });
      }
      if (url.searchParams.get("action") === "checkverifystatus") {
        return sendJson(response, 200, {
          status: "0",
          message: "NOTOK",
          result: "Fail - Unable to verify",
        });
      }
      return sendJson(response, 404, { message: "unexpected request" });
    },
    async (base) => {
      await assert.rejects(
        () => verifySourceOnEtherscan(baseOptions(base)),
        /verification failed: Fail - Unable to verify/,
      );
    },
  );

  await withHttpServer(
    async (request, response) => {
      const url = new URL(request.url, "http://127.0.0.1");
      if (request.method === "POST") {
        return sendJson(response, 200, { status: "1", message: "OK", result: "guid-empty" });
      }
      if (url.searchParams.get("action") === "checkverifystatus") {
        return sendJson(response, 200, {
          status: "1",
          message: "OK",
          result: "Pass - Verified",
        });
      }
      if (url.searchParams.get("action") === "getsourcecode") {
        return sendJson(response, 200, {
          status: "1",
          message: "OK",
          result: [{ SourceCode: "", ContractName: "NightOwlBridge" }],
        });
      }
      return sendJson(response, 404, { message: "unexpected request" });
    },
    async (base) => {
      await assert.rejects(
        () => verifySourceOnEtherscan(baseOptions(base)),
        /has no verified source/,
      );
    },
  );
});

test("deploy can publish source to Sourcify and save the confirmed match", async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "nightowl-bridge-publish-"));
  const recordPath = path.join(tempDir, "deployment.json");
  const ganacheServer = ganache.server({
    chain: { chainId: Number(CHAIN_ID) },
    wallet: {
      accounts: [{ secretKey: PRIVATE_KEY, balance: "0x56BC75E2D63100000" }],
    },
    logging: { quiet: true },
  });
  await ganacheServer.listen(0, "127.0.0.1");
  const rpcUrl = `http://127.0.0.1:${ganacheServer.address().port}`;
  const logs = [];
  const originalLog = console.log;
  console.log = (...parts) => logs.push(parts.join(" "));
  try {
    let posted = null;
    let lookupAddress = null;
    await withHttpServer(
      async (request, response, body) => {
        const url = new URL(request.url, "http://127.0.0.1");
        const verifyMatch = url.pathname.match(
          new RegExp(`^/server/v2/verify/${CHAIN_ID}/(0x[0-9a-fA-F]{40})$`),
        );
        if (request.method === "POST" && verifyMatch) {
          posted = { address: verifyMatch[1], payload: JSON.parse(body) };
          return sendJson(response, 202, { verificationId: "job-deploy" });
        }
        if (request.method === "GET" && url.pathname === "/server/v2/verify/job-deploy") {
          return sendJson(response, 200, {
            isJobCompleted: true,
            verificationId: "job-deploy",
            contract: {
              match: "exact_match",
              creationMatch: "exact_match",
              runtimeMatch: "exact_match",
              chainId: CHAIN_ID,
              address: posted ? posted.address : OWNER,
            },
          });
        }
        const lookupMatch = url.pathname.match(
          new RegExp(`^/server/v2/contract/${CHAIN_ID}/(0x[0-9a-fA-F]{40})$`),
        );
        if (request.method === "GET" && lookupMatch) {
          lookupAddress = lookupMatch[1];
          return sendJson(response, 200, {
            match: "exact_match",
            creationMatch: "exact_match",
            runtimeMatch: "exact_match",
            chainId: CHAIN_ID,
            address: lookupAddress,
          });
        }
        return sendJson(response, 404, { message: "unexpected request" });
      },
      async (base) => {
        await main(
          args({
            rpcUrl,
            record: recordPath,
            extra: ["--publish-source", "--sourcify-url", `${base}/server`],
          }),
          {},
          { pollIntervalMs: 1, requestTimeoutMs: 1000 },
        );
      },
    );
    const saved = JSON.parse(fs.readFileSync(recordPath, "utf8"));
    assert.equal(logs.join("\n").includes("source match   exact_match (sourcify)"), true);
    assert.ok(posted);
    assert.equal(posted.address, saved.address);
    assert.deepEqual(posted.payload.stdJsonInput, compile().verificationInput);
    assert.equal(posted.payload.compilerVersion, "0.8.24+commit.e11b9ed9");
    assert.equal(posted.payload.creationTransactionHash, saved.transactionHash);
    assert.deepEqual(saved.sourceVerification, {
      provider: "sourcify",
      matched: true,
      match: "exact_match",
      verificationId: "job-deploy",
      verificationUrl: null,
    });
    assert.equal(lookupAddress, saved.address);
    assert.deepEqual(readDeploymentRecord(recordPath).sourceVerification, saved.sourceVerification);

    const serviceConfigPath = path.join(tempDir, "service-chains.json");
    fs.writeFileSync(
      serviceConfigPath,
      JSON.stringify({ chains: { [CHAIN_ID]: { bridge: saved.address } } }, null, 2),
    );
    logs.length = 0;
    await main([
      "--verify",
      "--rpc-url",
      rpcUrl,
      "--record",
      recordPath,
      "--service-config",
      serviceConfigPath,
    ]);
    assert.match(logs.join("\n"), /NightOwlBridge deployment verified/);
    assert.match(logs.join("\n"), /source match\s+exact_match \(sourcify\)/);
    assert.match(logs.join("\n"), /source id\s+job-deploy/);
  } finally {
    console.log = originalLog;
    await ganacheServer.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

async function withRpcProxy(targetUrl, mutate, run) {
  const server = http.createServer(async (request, response) => {
    try {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = Buffer.concat(chunks).toString("utf8");
      const rpcRequest = JSON.parse(body);
      const upstream = await fetch(targetUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
      });
      const upstreamText = await upstream.text();
      const rpcResponse = JSON.parse(upstreamText);
      const requests = Array.isArray(rpcRequest) ? rpcRequest : [rpcRequest];
      const replies = Array.isArray(rpcResponse) ? rpcResponse : [rpcResponse];
      for (let i = 0; i < requests.length; i += 1) {
        const entry = requests[i];
        const reply = replies[i];
        if (!entry || !reply || reply.error) continue;
        await mutate(entry, reply);
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(rpcResponse));
    } catch (error) {
      response.writeHead(500, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: error.message }));
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const proxyUrl = `http://127.0.0.1:${server.address().port}`;
  try {
    return await run(proxyUrl);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

async function withDeployGanache(mutate, run) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "nightowl-bridge-failure-"));
  const recordPath = path.join(tempDir, "deployment.json");
  const ganacheServer = ganache.server({
    chain: { chainId: Number(CHAIN_ID) },
    wallet: {
      accounts: [{ secretKey: PRIVATE_KEY, balance: "0x56BC75E2D63100000" }],
    },
    logging: { quiet: true },
  });
  await ganacheServer.listen(0, "127.0.0.1");
  const directRpcUrl = `http://127.0.0.1:${ganacheServer.address().port}`;
  try {
    if (mutate) {
      await withRpcProxy(directRpcUrl, mutate, (rpcUrl) =>
        run({ rpcUrl, recordPath, tempDir }),
      );
    } else {
      await run({ rpcUrl: directRpcUrl, recordPath, tempDir });
    }
  } finally {
    await ganacheServer.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

test("deploy rejects an RPC chain id mismatch before sending a transaction", async () => {
  await withDeployGanache(null, async ({ rpcUrl, recordPath }) => {
    // Disable the 250 ms provider response cache so each nonce check reads the chain.
    const provider = new JsonRpcProvider(rpcUrl, undefined, { cacheTimeout: -1 });
    const deployer = new Wallet(PRIVATE_KEY).address;
    try {
      const nonceBefore = await provider.getTransactionCount(deployer);
      await assert.rejects(
        () => main(args({ rpcUrl, record: recordPath, chainId: "17000" })),
        /RPC chain id 11155111 does not match --chain-id 17000/,
      );
      assert.equal(await provider.getTransactionCount(deployer), nonceBefore);
      assert.equal(fs.existsSync(recordPath), false);
    } finally {
      provider.destroy();
    }
  });
});

test("deploy rejects missing contract code and writes no record", async () => {
  await withDeployGanache(
    (request, reply) => {
      if (request.method === "eth_getCode" && typeof reply.result === "string") {
        reply.result = "0x";
      }
    },
    async ({ rpcUrl, recordPath }) => {
      await assert.rejects(
        () => main(args({ rpcUrl, record: recordPath })),
        /no contract code at 0x[0-9a-fA-F]{40} after deployment/,
      );
      assert.equal(fs.existsSync(recordPath), false);
    },
  );
});

test("deploy rejects a runtime bytecode hash mismatch and writes no record", async () => {
  await withDeployGanache(
    (request, reply) => {
      if (request.method === "eth_getCode" && typeof reply.result === "string") {
        reply.result = "0x6001600055";
      }
    },
    async ({ rpcUrl, recordPath }) => {
      await assert.rejects(
        () => main(args({ rpcUrl, record: recordPath })),
        /deployed runtime bytecode hash 0x[0-9a-f]{64} does not match pinned build/,
      );
      assert.equal(fs.existsSync(recordPath), false);
    },
  );
});

test("deploy rejects a failed receipt and writes no record", async () => {
  await withDeployGanache(
    (request, reply) => {
      if (
        request.method === "eth_getTransactionReceipt" &&
        reply.result &&
        reply.result.blockNumber
      ) {
        reply.result = { ...reply.result, status: "0x0" };
      }
    },
    async ({ rpcUrl, recordPath }) => {
      await assert.rejects(
        () => main(args({ rpcUrl, record: recordPath })),
        /transaction execution reverted|deployment transaction .* did not succeed/,
      );
      assert.equal(fs.existsSync(recordPath), false);
    },
  );
});

test("deploy rejects a validator readback mismatch and writes no record", async () => {
  await withDeployGanache(
    (request, reply) => {
      if (request.method !== "eth_call" || !Array.isArray(request.params)) return;
      const call = request.params[0] || {};
      const data = String(call.data ?? call.input ?? "").toLowerCase();
      if (data.startsWith(VALIDATORS_SELECTOR)) {
        reply.result = AbiCoder.defaultAbiCoder().encode(["address"], [getAddress(C)]);
      }
    },
    async ({ rpcUrl, recordPath }) => {
      await assert.rejects(
        () => main(args({ rpcUrl, record: recordPath })),
        /the deployed validator set does not match the input/,
      );
      assert.equal(fs.existsSync(recordPath), false);
    },
  );
});

test("deploy rejects a threshold readback mismatch and writes no record", async () => {
  await withDeployGanache(
    (request, reply) => {
      if (request.method !== "eth_call" || !Array.isArray(request.params)) return;
      const call = request.params[0] || {};
      const data = String(call.data ?? call.input ?? "").toLowerCase();
      if (data.startsWith(THRESHOLD_SELECTOR)) {
        reply.result = AbiCoder.defaultAbiCoder().encode(["uint256"], [3]);
      }
    },
    async ({ rpcUrl, recordPath }) => {
      await assert.rejects(
        () => main(args({ rpcUrl, record: recordPath })),
        /deployed threshold 3 does not match 2/,
      );
      assert.equal(fs.existsSync(recordPath), false);
    },
  );
});
