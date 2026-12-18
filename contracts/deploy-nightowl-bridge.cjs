// Deploy NightOwlBridge to an EVM testnet.
//
//   TESTNET_RPC_URL=https://... \
//   DEPLOYER_PRIVATE_KEY=0x... \
//   node deploy-nightowl-bridge.cjs \
//     --chain-id 11155111 \
//     --validators 0x...,0x...,0x... \
//     --threshold 2
//
// The validator addresses must already be in ascending order. The script
// checks an explicit allowlisted testnet chain id, verifies the local build
// against the pinned build record, compiles the contract, deploys it, checks
// the on-chain runtime bytecode hash and reads the deployed validator set back.
// Use --compile-only to check the build without RPC access, or --dry-run to
// check the config, RPC chain and build without sending a transaction.

const {
  ContractFactory,
  JsonRpcProvider,
  Wallet,
  getAddress,
  isAddress,
  keccak256,
} = require("ethers");
const { compileVerified } = require("./build-nightowl-bridge.cjs");

const USAGE = `Usage:
  node deploy-nightowl-bridge.cjs --compile-only
  node deploy-nightowl-bridge.cjs --dry-run --chain-id <id> --validators <address,address,...> --threshold <n> [options]
  node deploy-nightowl-bridge.cjs --chain-id <id> --validators <address,address,...> --threshold <n> [options]

Options:
  --rpc-url <url>        EVM testnet JSON-RPC URL. Env: TESTNET_RPC_URL
  --private-key <key>    Deployer key. Env: DEPLOYER_PRIVATE_KEY
  --validators <list>    Sorted, comma-separated validator addresses
  --threshold <n>        Signature threshold, 1 to validator count
  --chain-id <id>        Required allowlisted testnet chain id. Env: TESTNET_CHAIN_ID
  --confirmations <n>    Blocks to wait after deployment (default: 1)
  --compile-only         Compile and check the pinned build record; no RPC or key needed
  --dry-run              Check the config, RPC chain and build; do not send a transaction
  --help                 Show this text

The validator list must be sorted from lowest to highest address. This script
is for testnets only. It does not accept a mainnet chain id or an unknown chain id.`;

const KNOWN_MAINNETS = new Set([
  1n, 10n, 56n, 100n, 137n, 250n, 324n, 1101n, 5000n, 8453n, 42161n, 43114n,
  59144n, 534352n, 81457n,
]);

const KNOWN_TESTNETS = new Map([
  [11155111n, "Sepolia"],
  [17000n, "Holesky"],
  [560048n, "Hoodi"],
  [5n, "Goerli"],
  [97n, "BSC Testnet"],
  [80001n, "Polygon Mumbai"],
  [80002n, "Polygon Amoy"],
  [421614n, "Arbitrum Sepolia"],
  [11155420n, "Optimism Sepolia"],
  [84532n, "Base Sepolia"],
  [43113n, "Avalanche Fuji"],
  [4002n, "Fantom Testnet"],
  [10200n, "Gnosis Chiado"],
  [534351n, "Scroll Sepolia"],
  [59141n, "Linea Sepolia"],
  [300n, "zkSync Sepolia"],
  [5611n, "opBNB Testnet"],
  [44787n, "Celo Alfajores"],
  [314159n, "Filecoin Calibration"],
  [5003n, "Mantle Sepolia"],
  [168587773n, "Blast Sepolia"],
]);

const VALUE_OPTIONS = [
  "rpc-url",
  "private-key",
  "validators",
  "threshold",
  "chain-id",
  "confirmations",
];

const BOOLEAN_OPTIONS = ["compile-only", "dry-run"];

class UsageError extends Error {}

function usageError(message) {
  return new UsageError(`${message}\n\n${USAGE}`);
}

function parseArgs(argv) {
  if (argv.includes("--help") || argv.includes("-h")) return { help: true };
  const values = new Map();
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith("--")) {
      throw usageError(`Unexpected argument: ${arg}`);
    }
    const eq = arg.indexOf("=");
    const name = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
    if (BOOLEAN_OPTIONS.includes(name)) {
      if (eq !== -1) throw usageError(`Option --${name} does not take a value`);
      if (values.has(name)) throw usageError(`Option given twice: --${name}`);
      values.set(name, true);
      continue;
    }
    if (!VALUE_OPTIONS.includes(name)) {
      throw usageError(`Unknown option: --${name}`);
    }
    let value = eq === -1 ? argv[i + 1] : arg.slice(eq + 1);
    if (eq === -1) {
      if (value === undefined || value.startsWith("--")) {
        throw usageError(`Missing value for --${name}`);
      }
      i += 1;
    }
    if (values.has(name)) throw usageError(`Option given twice: --${name}`);
    values.set(name, value);
  }
  return { help: false, values };
}

function parseUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw usageError("--rpc-url is not a valid URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw usageError("--rpc-url must use http or https");
  }
  return url.toString();
}

function parseKey(value) {
  const key = String(value).trim();
  if (!/^(0x)?[0-9a-fA-F]{64}$/.test(key)) {
    throw usageError("--private-key must be a 32-byte hex string");
  }
  try {
    new Wallet(key.startsWith("0x") ? key : `0x${key}`);
  } catch {
    throw usageError("--private-key is not a valid secp256k1 key");
  }
  return key.startsWith("0x") ? key : `0x${key}`;
}

function parseInteger(name, value, minimum) {
  if (!/^\d+$/.test(String(value).trim())) {
    throw usageError(`--${name} must be a whole number`);
  }
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < minimum) {
    throw usageError(`--${name} must be at least ${minimum}`);
  }
  return number;
}

function parseValidators(value) {
  const raw = String(value).split(",").map((entry) => entry.trim());
  if (raw.length === 0 || raw.some((entry) => entry === "")) {
    throw usageError("--validators must be a comma-separated list with no empty entries");
  }

  const seen = new Set();
  const validators = raw.map((entry, index) => {
    if (!isAddress(entry)) {
      throw usageError(`Validator ${index + 1} is not a valid EVM address: ${entry}`);
    }
    const address = getAddress(entry);
    if (BigInt(address) === 0n) {
      throw usageError(`Validator ${index + 1} is the zero address`);
    }
    const key = address.toLowerCase();
    if (seen.has(key)) {
      throw usageError(`Duplicate validator address: ${address}`);
    }
    seen.add(key);
    return address;
  });

  for (let i = 1; i < validators.length; i += 1) {
    if (BigInt(validators[i]) <= BigInt(validators[i - 1])) {
      throw usageError(
        `Validators must be sorted in ascending order: ${validators[i - 1]} is before ${validators[i]}`,
      );
    }
  }
  return validators;
}

function parseConfig(argv = process.argv.slice(2), env = process.env) {
  const parsed = parseArgs(argv);
  if (parsed.help) return { help: true };

  const compileOnly = parsed.values.get("compile-only") === true;
  const dryRun = parsed.values.get("dry-run") === true;
  if (compileOnly && dryRun) {
    throw usageError("Use either --compile-only or --dry-run, not both");
  }
  if (compileOnly) {
    const conflict = VALUE_OPTIONS.find((name) => parsed.values.has(name));
    if (conflict) {
      throw usageError(`--compile-only cannot be combined with --${conflict}`);
    }
    return { help: false, mode: "compile-only", compileOnly: true, dryRun: false };
  }

  const rpcValue = parsed.values.get("rpc-url") ?? env.TESTNET_RPC_URL;
  if (!rpcValue) throw usageError("Missing --rpc-url (or TESTNET_RPC_URL)");
  const keyValue = parsed.values.get("private-key") ?? env.DEPLOYER_PRIVATE_KEY;
  if (!keyValue) throw usageError("Missing --private-key (or DEPLOYER_PRIVATE_KEY)");
  const validatorValue = parsed.values.get("validators");
  if (!validatorValue) throw usageError("Missing --validators");
  const thresholdValue = parsed.values.get("threshold");
  if (!thresholdValue) throw usageError("Missing --threshold");

  const chainIdValue = parsed.values.get("chain-id") ?? env.TESTNET_CHAIN_ID;
  if (chainIdValue === undefined || String(chainIdValue).trim() === "") {
    throw usageError("Missing --chain-id (or TESTNET_CHAIN_ID)");
  }
  const chainId = BigInt(parseInteger("chain-id", chainIdValue, 1));
  assertTestnetChain(chainId);

  const validators = parseValidators(validatorValue);
  const threshold = parseInteger("threshold", thresholdValue, 1);
  if (threshold > validators.length) {
    throw usageError(
      `--threshold ${threshold} is larger than the ${validators.length} validator(s)`,
    );
  }

  const confirmationsValue = parsed.values.get("confirmations") ?? "1";
  const confirmations = parseInteger("confirmations", confirmationsValue, 1);

  return {
    help: false,
    mode: dryRun ? "dry-run" : "deploy",
    compileOnly: false,
    dryRun,
    rpcUrl: parseUrl(String(rpcValue)),
    privateKey: parseKey(keyValue),
    validators,
    threshold,
    chainId,
    confirmations,
  };
}

function assertTestnetChain(chainId) {
  const id = BigInt(chainId);
  if (KNOWN_MAINNETS.has(id)) {
    throw new Error(`chain ${id} is a known mainnet; this script is for testnets only`);
  }
  if (!KNOWN_TESTNETS.has(id)) {
    throw new Error(
      `chain ${id} is not an allowed testnet; allowed chain ids: ${[...KNOWN_TESTNETS.keys()].join(", ")}`,
    );
  }
}

function compile() {
  const { compiled, creation, runtime, record } = compileVerified();
  return {
    abi: compiled.abi,
    bytecode: `0x${creation}`,
    runtimeBytecode: `0x${runtime}`,
    creationBytecodeKeccak256: record.creationBytecodeKeccak256,
    runtimeBytecodeKeccak256: record.runtimeBytecodeKeccak256,
    compiler: record.compiler,
  };
}

async function main(argv = process.argv.slice(2)) {
  const config = parseConfig(argv);
  if (config.help) {
    console.log(USAGE);
    return;
  }

  if (config.mode === "compile-only") {
    const compiled = compile();
    console.log("NightOwlBridge compile-only; no RPC calls or transactions");
    console.log(`  compiler       ${compiled.compiler}`);
    console.log(`  creation hash  ${compiled.creationBytecodeKeccak256}`);
    console.log(`  runtime hash   ${compiled.runtimeBytecodeKeccak256}`);
    console.log(`  creation bytes ${(compiled.bytecode.length - 2) / 2}`);
    console.log(`  runtime bytes  ${(compiled.runtimeBytecode.length - 2) / 2}`);
    console.log("  build record   matches NightOwlBridge.build.json");
    return;
  }

  const provider = new JsonRpcProvider(config.rpcUrl);
  try {
    let network;
    try {
      network = await provider.getNetwork();
    } catch (error) {
      throw new Error(`cannot read the chain from ${config.rpcUrl}: ${error.message}`);
    }
    if (network.chainId !== config.chainId) {
      throw new Error(
        `RPC chain id ${network.chainId} does not match --chain-id ${config.chainId}`,
      );
    }
    assertTestnetChain(network.chainId);

    const compiled = compile();
    const wallet = new Wallet(config.privateKey, provider);
    const factory = new ContractFactory(compiled.abi, compiled.bytecode, wallet);

    if (config.dryRun) {
      let balance;
      try {
        balance = await provider.getBalance(wallet.address);
      } catch (error) {
        throw new Error(`cannot read the deployer balance: ${error.message}`);
      }
      console.log("NightOwlBridge dry run; no transaction sent");
      console.log(`  chain id       ${network.chainId}`);
      console.log(`  deployer       ${wallet.address}`);
      console.log(`  balance        ${balance}`);
      console.log(`  threshold      ${config.threshold}`);
      console.log(`  validators     ${config.validators.join(",")}`);
      console.log(`  compiler       ${compiled.compiler}`);
      console.log(`  creation hash  ${compiled.creationBytecodeKeccak256}`);
      console.log(`  runtime hash   ${compiled.runtimeBytecodeKeccak256}`);
      console.log(`  confirmations  ${config.confirmations}`);
      return;
    }

    const bridge = await factory.deploy(config.validators, config.threshold);
    const deployTx = bridge.deploymentTransaction();
    if (!deployTx) throw new Error("the deployment transaction was not created");
    const receipt = await deployTx.wait(config.confirmations);
    if (!receipt || receipt.status !== 1) {
      throw new Error(`deployment transaction ${deployTx.hash} did not succeed`);
    }

    const address = await bridge.getAddress();
    const code = await provider.getCode(address);
    if (code === "0x") {
      throw new Error(`no contract code at ${address} after deployment`);
    }
    const deployedRuntimeHash = keccak256(code);
    if (deployedRuntimeHash.toLowerCase() !== compiled.runtimeBytecodeKeccak256.toLowerCase()) {
      throw new Error(
        `deployed runtime bytecode hash ${deployedRuntimeHash} does not match pinned build ${compiled.runtimeBytecodeKeccak256}`,
      );
    }

    const deployedValidators = [];
    for (let i = 0; i < config.validators.length; i += 1) {
      deployedValidators.push(await bridge.validators(i));
    }
    if (
      deployedValidators.length !== config.validators.length ||
      deployedValidators.some(
        (validator, index) =>
          validator.toLowerCase() !== config.validators[index].toLowerCase(),
      )
    ) {
      throw new Error("the deployed validator set does not match the input");
    }
    const deployedThreshold = await bridge.threshold();
    if (deployedThreshold !== BigInt(config.threshold)) {
      throw new Error(
        `deployed threshold ${deployedThreshold} does not match ${config.threshold}`,
      );
    }

    console.log("NightOwlBridge deployed");
    console.log(`  address        ${address}`);
    console.log(`  transaction    ${deployTx.hash}`);
    console.log(`  block          ${receipt.blockNumber}`);
    console.log(`  chain id       ${network.chainId}`);
    console.log(`  owner          ${await bridge.owner()}`);
    console.log(`  threshold      ${deployedThreshold}`);
    console.log(`  validators     ${deployedValidators.join(",")}`);
    console.log(`  compiler       ${compiled.compiler}`);
    console.log(`  runtime hash   ${deployedRuntimeHash}`);
    console.log(`  confirmations  ${config.confirmations}`);
  } finally {
    provider.destroy();
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(`error: ${error.message}`);
    if (error instanceof UsageError) console.error(`\n${USAGE}`);
    process.exitCode = 1;
  });
}

module.exports = {
  KNOWN_MAINNETS,
  KNOWN_TESTNETS,
  UsageError,
  assertTestnetChain,
  compile,
  main,
  parseConfig,
  parseValidators,
};
