const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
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
} = require("../deploy-nightowl-bridge.cjs");

const A = "0x1000000000000000000000000000000000000001";
const B = "0x2000000000000000000000000000000000000002";
const C = "0x3000000000000000000000000000000000000003";
const PRIVATE_KEY = `0x${"11".repeat(32)}`;
const RPC = "https://sepolia.example.test";
const CHAIN_ID = "11155111";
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
  list.push(...(overrides.extra ?? []));
  return list;
}

test("the deploy script accepts sorted validators, a threshold and an explicit testnet chain id", () => {
  const config = parseConfig(args(), {});
  assert.equal(config.mode, "deploy");
  assert.equal(config.compileOnly, false);
  assert.equal(config.dryRun, false);
  assert.equal(config.rpcUrl, `${RPC}/`);
  assert.deepEqual(config.validators, [getAddress(A), getAddress(B)]);
  assert.equal(config.threshold, 2);
  assert.equal(config.confirmations, 1);
  assert.equal(config.chainId, 11155111n);
});

test("the deploy script reads the RPC, key and chain id from the environment", () => {
  const config = parseConfig(
    ["--validators", `${A},${B},${C}`, "--threshold", "2"],
    {
      TESTNET_RPC_URL: RPC,
      DEPLOYER_PRIVATE_KEY: PRIVATE_KEY,
      TESTNET_CHAIN_ID: CHAIN_ID,
    },
  );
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
    () => parseConfig(["--compile-only=1"], {}),
    /does not take a value/,
  );
});

test("dry-run mode keeps the full deployment config and skips sending", () => {
  const config = parseConfig(args({ extra: ["--dry-run"] }), {});
  assert.equal(config.mode, "dry-run");
  assert.equal(config.compileOnly, false);
  assert.equal(config.dryRun, true);
  assert.equal(config.chainId, 11155111n);
  assert.throws(
    () => parseConfig(["--dry-run", "--rpc-url", RPC], {}),
    /Missing --private-key/,
  );
});

test("the deploy script compiles the local bridge contract and matches its pinned record", () => {
  const { abi, bytecode, runtimeBytecode, runtimeBytecodeKeccak256, compiler } = compile();
  assert.ok(abi.some((entry) => entry.type === "constructor"));
  assert.match(bytecode, /^0x[0-9a-f]+$/i);
  assert.match(runtimeBytecode, /^0x[0-9a-f]+$/i);
  assert.equal(runtimeBytecodeKeccak256, RECORD.runtimeBytecodeKeccak256);
  assert.match(compiler, /^0\.8\.24/);
});

test("dry-run and deploy check the RPC chain and post-deploy runtime hash", async () => {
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
    await main(args({ rpcUrl: url, extra: ["--dry-run"] }));
    assert.equal(await provider.getTransactionCount(deployer), before);
    assert.match(logs.join("\n"), /dry run; no transaction sent/);
    assert.match(logs.join("\n"), new RegExp(RECORD.runtimeBytecodeKeccak256));

    logs.length = 0;
    await main(args({ rpcUrl: url }));
    assert.equal(await provider.getTransactionCount(deployer), before + 1);
    assert.match(logs.join("\n"), /NightOwlBridge deployed/);
    assert.match(logs.join("\n"), new RegExp(RECORD.runtimeBytecodeKeccak256));
  } finally {
    console.log = originalLog;
    provider.destroy();
    await server.close();
  }
});

test("parseValidators normalizes valid checksummed addresses", () => {
  const parsed = parseValidators(`${getAddress(A)},${getAddress(B)}`);
  assert.deepEqual(parsed, [getAddress(A), getAddress(B)]);
});
