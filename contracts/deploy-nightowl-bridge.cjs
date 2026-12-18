// Deploy NightOwlBridge to an EVM testnet.
//
//   TESTNET_RPC_URL=https://... \
//   DEPLOYER_PRIVATE_KEY=0x... \
//   node deploy-nightowl-bridge.cjs \
//     --chain-id 11155111 \
//     --owner 0x... \
//     --validators 0x...,0x...,0x... \
//     --threshold 2 \
//     --record deployments/sepolia.json
//
// The owner must be a nonzero address and can differ from the deployer. The
// validator addresses must already be in ascending order. The script checks an
// explicit allowlisted testnet chain id, verifies the local build against the
// pinned build record, compiles the contract, deploys it, checks the on-chain
// runtime bytecode hash, reads the deployed owner, validator set and threshold
// back, and saves the deployment record.
// Use --compile-only to check the build without RPC access, --dry-run to check
// the config, RPC chain and build and simulate the deployment with a gas
// estimate and balance check without sending a transaction, or --verify to
// recheck an existing deployment against its record and the service config.

const fs = require("node:fs");
const path = require("node:path");
const {
  Contract,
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
  node deploy-nightowl-bridge.cjs --dry-run --chain-id <id> --owner <address> --validators <address,address,...> --threshold <n> [options]
  node deploy-nightowl-bridge.cjs --chain-id <id> --owner <address> --validators <address,address,...> --threshold <n> --record <path> [options]
  node deploy-nightowl-bridge.cjs --verify --record <path> --service-config <path> [--expected-owner <address>] [options]

Options:
  --rpc-url <url>         EVM testnet JSON-RPC URL. Env: TESTNET_RPC_URL
  --private-key <key>     Deployer key. Env: DEPLOYER_PRIVATE_KEY
  --owner <address>       Contract owner address (required; may be a multisig)
  --validators <list>     Sorted, comma-separated validator addresses
  --threshold <n>         Signature threshold, 1 to validator count
  --chain-id <id>         Required allowlisted testnet chain id. Env: TESTNET_CHAIN_ID
  --confirmations <n>     Blocks to wait after deployment (default: 1)
  --record <path>         Deployment record to write on deploy or read with --verify
  --service-config <path> Service chain config to check with --verify
  --expected-owner <address> Expected owner to check with --verify
  --compile-only          Compile and check the pinned build record; no RPC or key needed
  --dry-run               Check config, simulate deploy, estimate gas and check balance; no transaction
  --verify                Recheck a deployment against --record and --service-config
  --help                  Show this text

The owner must be a nonzero address. It does not have to be the deployer.
The validator list must be sorted from lowest to highest address. Deploy and
dry-run require an explicit testnet chain id. Verify reads the chain id from the
record. This script is for testnets only. It does not accept a mainnet chain id
or an unknown chain id.`;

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
  "owner",
  "validators",
  "threshold",
  "chain-id",
  "confirmations",
  "record",
  "service-config",
  "expected-owner",
];

const BOOLEAN_OPTIONS = ["compile-only", "dry-run", "verify"];
const HASH_PATTERN = /^0x[0-9a-fA-F]{64}$/;
const BRIDGE_READ_ABI = [
  "function owner() view returns (address)",
  "function threshold() view returns (uint256)",
  "function validators(uint256) view returns (address)",
];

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

function parseOwner(value, option = "--owner") {
  const raw = String(value).trim();
  if (!isAddress(raw)) {
    throw usageError(`${option} is not a valid EVM address: ${raw}`);
  }
  const owner = getAddress(raw);
  if (BigInt(owner) === 0n) {
    throw usageError(`${option} is the zero address`);
  }
  return owner;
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
  const verify = parsed.values.get("verify") === true;
  if (compileOnly && dryRun) {
    throw usageError("Use either --compile-only or --dry-run, not both");
  }
  if (verify && (compileOnly || dryRun)) {
    throw usageError("--verify cannot be combined with --compile-only or --dry-run");
  }
  if (compileOnly) {
    const conflict = VALUE_OPTIONS.find((name) => parsed.values.has(name));
    if (conflict) {
      throw usageError(`--compile-only cannot be combined with --${conflict}`);
    }
    return { help: false, mode: "compile-only", compileOnly: true, dryRun: false };
  }

  if (verify) {
    const conflict = ["private-key", "owner", "validators", "threshold", "chain-id", "confirmations"]
      .find((name) => parsed.values.has(name));
    if (conflict) {
      throw usageError(`--verify cannot be combined with --${conflict}`);
    }
    const rpcValue = parsed.values.get("rpc-url") ?? env.TESTNET_RPC_URL;
    if (!rpcValue) throw usageError("Missing --rpc-url (or TESTNET_RPC_URL)");
    const recordValue = parsed.values.get("record");
    if (!recordValue) throw usageError("Missing --record");
    const serviceConfigValue = parsed.values.get("service-config");
    if (!serviceConfigValue) throw usageError("Missing --service-config");
    const expectedOwnerValue = parsed.values.get("expected-owner");
    const expectedOwner = expectedOwnerValue
      ? parseOwner(expectedOwnerValue, "--expected-owner")
      : null;
    return {
      help: false,
      mode: "verify",
      compileOnly: false,
      dryRun: false,
      verify: true,
      rpcUrl: parseUrl(String(rpcValue)),
      recordPath: String(recordValue),
      serviceConfigPath: String(serviceConfigValue),
      expectedOwner,
    };
  }

  const rpcValue = parsed.values.get("rpc-url") ?? env.TESTNET_RPC_URL;
  if (!rpcValue) throw usageError("Missing --rpc-url (or TESTNET_RPC_URL)");
  const keyValue = parsed.values.get("private-key") ?? env.DEPLOYER_PRIVATE_KEY;
  if (!keyValue) throw usageError("Missing --private-key (or DEPLOYER_PRIVATE_KEY)");
  const serviceConfigValue = parsed.values.get("service-config");
  if (serviceConfigValue) {
    throw usageError("--service-config is only for --verify");
  }
  if (parsed.values.has("expected-owner")) {
    throw usageError("--expected-owner is only for --verify");
  }
  const recordValue = parsed.values.get("record");
  if (dryRun && recordValue) {
    throw usageError("--dry-run cannot be combined with --record");
  }
  if (!dryRun && !recordValue) throw usageError("Missing --record");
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
  const ownerValue = parsed.values.get("owner");
  if (!ownerValue) throw usageError("Missing --owner");
  const owner = parseOwner(ownerValue);

  const confirmationsValue = parsed.values.get("confirmations") ?? "1";
  const confirmations = parseInteger("confirmations", confirmationsValue, 1);

  return {
    help: false,
    mode: dryRun ? "dry-run" : "deploy",
    compileOnly: false,
    dryRun,
    rpcUrl: parseUrl(String(rpcValue)),
    privateKey: parseKey(keyValue),
    owner,
    validators,
    threshold,
    chainId,
    confirmations,
    recordPath: dryRun ? null : String(recordValue),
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

function nonZeroAddress(value, label) {
  if (typeof value !== "string" || !isAddress(value)) {
    throw new Error(`${label} is not a valid EVM address`);
  }
  const address = getAddress(value);
  if (BigInt(address) === 0n) throw new Error(`${label} is the zero address`);
  return address;
}

function validateHash(value, label) {
  if (typeof value !== "string" || !HASH_PATTERN.test(value)) {
    throw new Error(`${label} must be a 32-byte hex string`);
  }
  return value.toLowerCase();
}

function readJsonFile(filePath, label) {
  let text;
  try {
    text = fs.readFileSync(filePath, "utf8");
  } catch (error) {
    throw new Error(`cannot read ${label} ${filePath}: ${error.message}`);
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`${label} ${filePath} is not valid JSON: ${error.message}`);
  }
}

function readDeploymentRecord(recordPath) {
  const raw = readJsonFile(recordPath, "deployment record");
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("deployment record must be a JSON object");
  }
  if (raw.contract !== "NightOwlBridge") {
    throw new Error("deployment record contract must be NightOwlBridge");
  }
  if (typeof raw.chainId !== "string" || !/^[1-9]\d*$/.test(raw.chainId)) {
    throw new Error("deployment record chainId must be a positive decimal string");
  }
  const chainId = BigInt(raw.chainId);
  assertTestnetChain(chainId);

  const address = nonZeroAddress(raw.address, "deployment record address");
  const deployer = nonZeroAddress(raw.deployer, "deployment record deployer");
  const owner = nonZeroAddress(raw.owner, "deployment record owner");
  if (!Array.isArray(raw.validators) || raw.validators.length === 0) {
    throw new Error("deployment record validators must be a non-empty array");
  }
  const validators = raw.validators.map((value, index) =>
    nonZeroAddress(value, `deployment record validators[${index}]`),
  );
  for (let i = 1; i < validators.length; i += 1) {
    if (BigInt(validators[i]) <= BigInt(validators[i - 1])) {
      throw new Error("deployment record validators must be strictly ascending");
    }
  }
  if (!Number.isInteger(raw.threshold) || raw.threshold < 1 || raw.threshold > validators.length) {
    throw new Error("deployment record threshold must be from 1 to the validator count");
  }
  if (typeof raw.transactionHash !== "string" || !HASH_PATTERN.test(raw.transactionHash)) {
    throw new Error("deployment record transactionHash must be a 32-byte hex string");
  }
  if (!Number.isSafeInteger(raw.blockNumber) || raw.blockNumber < 0) {
    throw new Error("deployment record blockNumber must be a non-negative whole number");
  }
  if (typeof raw.compiler !== "string" || raw.compiler.trim() === "") {
    throw new Error("deployment record compiler must be a non-empty string");
  }
  if (
    raw.confirmations !== undefined &&
    (!Number.isSafeInteger(raw.confirmations) || raw.confirmations < 1)
  ) {
    throw new Error("deployment record confirmations must be a whole number of at least 1");
  }

  return {
    contract: raw.contract,
    chainId,
    address,
    deployer,
    owner,
    validators,
    threshold: raw.threshold,
    transactionHash: raw.transactionHash.toLowerCase(),
    blockNumber: raw.blockNumber,
    runtimeBytecodeKeccak256: validateHash(
      raw.runtimeBytecodeKeccak256,
      "deployment record runtimeBytecodeKeccak256",
    ),
    creationBytecodeKeccak256: validateHash(
      raw.creationBytecodeKeccak256,
      "deployment record creationBytecodeKeccak256",
    ),
    sourceSha256: validateHash(raw.sourceSha256, "deployment record sourceSha256"),
    compiler: raw.compiler,
    confirmations: raw.confirmations,
  };
}

function readServiceChainBridge(serviceConfigPath, chainId) {
  const raw = readJsonFile(serviceConfigPath, "service chain config");
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("service chain config must be a JSON object");
  }
  const chains = Object.prototype.hasOwnProperty.call(raw, "chains") ? raw.chains : raw;
  if (!chains || typeof chains !== "object" || Array.isArray(chains)) {
    throw new Error("service chain config chains must be a JSON object");
  }
  const key = chainId.toString();
  if (!Object.prototype.hasOwnProperty.call(chains, key)) {
    throw new Error(`service chain config has no bridge entry for chain ${key}`);
  }
  const entry = chains[key];
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    throw new Error(`service chain config entry for chain ${key} must be an object`);
  }
  return nonZeroAddress(entry.bridge, `service chain config bridge for chain ${key}`);
}

function writeDeploymentRecord(recordPath, record) {
  const target = path.resolve(recordPath);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const temporary = `${target}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(temporary, JSON.stringify(record, null, 2) + "\n", "utf8");
    fs.renameSync(temporary, target);
  } catch (error) {
    try {
      fs.unlinkSync(temporary);
    } catch {
      // Ignore cleanup errors; report the write error below.
    }
    throw new Error(`cannot write deployment record ${target}: ${error.message}`);
  }
  return target;
}

function compile() {
  const { compiled, creation, runtime, record } = compileVerified();
  return {
    abi: compiled.abi,
    bytecode: `0x${creation}`,
    runtimeBytecode: `0x${runtime}`,
    creationBytecodeKeccak256: record.creationBytecodeKeccak256,
    runtimeBytecodeKeccak256: record.runtimeBytecodeKeccak256,
    sourceSha256: record.sourceSha256,
    compiler: record.compiler,
  };
}

async function verifyDeployment(config) {
  const record = readDeploymentRecord(config.recordPath);
  if (
    config.expectedOwner &&
    config.expectedOwner.toLowerCase() !== record.owner.toLowerCase()
  ) {
    throw new Error(
      `expected owner ${config.expectedOwner} does not match deployment record owner ${record.owner}`,
    );
  }
  const serviceBridge = readServiceChainBridge(config.serviceConfigPath, record.chainId);
  if (serviceBridge.toLowerCase() !== record.address.toLowerCase()) {
    throw new Error(
      `service chain config bridge ${serviceBridge} does not match deployment record address ${record.address}`,
    );
  }

  const provider = new JsonRpcProvider(config.rpcUrl);
  try {
    let network;
    try {
      network = await provider.getNetwork();
    } catch (error) {
      throw new Error(`cannot read the chain from ${config.rpcUrl}: ${error.message}`);
    }
    if (network.chainId !== record.chainId) {
      throw new Error(
        `RPC chain id ${network.chainId} does not match deployment record chain id ${record.chainId}`,
      );
    }
    assertTestnetChain(network.chainId);

    let code;
    try {
      code = await provider.getCode(record.address);
    } catch (error) {
      throw new Error(`cannot read contract code at ${record.address}: ${error.message}`);
    }
    if (code === "0x") {
      throw new Error(`no contract code at ${record.address}`);
    }
    const runtimeHash = keccak256(code);
    if (runtimeHash.toLowerCase() !== record.runtimeBytecodeKeccak256) {
      throw new Error(
        `deployed runtime bytecode hash ${runtimeHash} does not match record ${record.runtimeBytecodeKeccak256}`,
      );
    }

    const bridge = new Contract(record.address, BRIDGE_READ_ABI, provider);
    let deployedOwner;
    try {
      deployedOwner = await bridge.owner();
    } catch (error) {
      throw new Error(`cannot read the deployed owner: ${error.message}`);
    }
    if (deployedOwner.toLowerCase() !== record.owner.toLowerCase()) {
      throw new Error(`deployed owner ${deployedOwner} does not match record ${record.owner}`);
    }
    if (
      config.expectedOwner &&
      deployedOwner.toLowerCase() !== config.expectedOwner.toLowerCase()
    ) {
      throw new Error(
        `deployed owner ${deployedOwner} does not match expected owner ${config.expectedOwner}`,
      );
    }

    const deployedValidators = [];
    for (let i = 0; i < record.validators.length; i += 1) {
      let validator;
      try {
        validator = await bridge.validators(i);
      } catch (error) {
        throw new Error(`cannot read deployed validator ${i}: ${error.message}`);
      }
      if (validator.toLowerCase() !== record.validators[i].toLowerCase()) {
        throw new Error(
          `deployed validator ${i} ${validator} does not match record ${record.validators[i]}`,
        );
      }
      deployedValidators.push(validator);
    }
    let extraValidator = null;
    try {
      extraValidator = await bridge.validators(record.validators.length);
    } catch (error) {
      if (error?.code !== "CALL_EXCEPTION") {
        throw new Error(`cannot check deployed validator count: ${error.message}`);
      }
    }
    if (extraValidator !== null) {
      throw new Error(
        `deployed validator set has more than ${record.validators.length} validator(s)`,
      );
    }

    let deployedThreshold;
    try {
      deployedThreshold = await bridge.threshold();
    } catch (error) {
      throw new Error(`cannot read the deployed threshold: ${error.message}`);
    }
    if (deployedThreshold !== BigInt(record.threshold)) {
      throw new Error(
        `deployed threshold ${deployedThreshold} does not match record ${record.threshold}`,
      );
    }

    console.log("NightOwlBridge deployment verified");
    console.log(`  address        ${record.address}`);
    console.log(`  chain id       ${network.chainId}`);
    console.log(`  owner          ${deployedOwner}`);
    console.log(`  threshold      ${deployedThreshold}`);
    console.log(`  validators     ${deployedValidators.join(",")}`);
    console.log(`  runtime hash   ${runtimeHash}`);
    console.log(`  record         ${path.resolve(config.recordPath)}`);
    console.log(`  service config ${path.resolve(config.serviceConfigPath)}`);
  } finally {
    provider.destroy();
  }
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

  if (config.mode === "verify") {
    await verifyDeployment(config);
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
      let deploymentTransaction;
      try {
        deploymentTransaction = await factory.getDeployTransaction(
          config.owner,
          config.validators,
          config.threshold,
        );
      } catch (error) {
        throw new Error(`cannot build the deployment transaction: ${error.message}`);
      }
      let gasEstimate;
      try {
        gasEstimate = await provider.estimateGas({
          ...deploymentTransaction,
          from: wallet.address,
        });
      } catch (error) {
        const reason = error?.info?.error?.message || error?.shortMessage || error?.message || String(error);
        throw new Error(`deployment simulation failed: ${reason}`);
      }
      let feeData;
      try {
        feeData = await provider.getFeeData();
      } catch (error) {
        throw new Error(`cannot read gas price data: ${error.message}`);
      }
      const gasPrice = feeData.maxFeePerGas ?? feeData.gasPrice;
      if (gasPrice === null || gasPrice === undefined) {
        throw new Error("cannot read a gas price for the deployer chain");
      }
      const estimatedCost = gasEstimate * gasPrice;
      let balance;
      try {
        balance = await provider.getBalance(wallet.address);
      } catch (error) {
        throw new Error(`cannot read the deployer balance: ${error.message}`);
      }
      if (balance < estimatedCost) {
        throw new Error(
          `deployer balance ${balance} is below the estimated deployment cost ${estimatedCost} (gas ${gasEstimate} at ${gasPrice} wei per gas)`,
        );
      }
      console.log("NightOwlBridge dry run; no transaction sent");
      console.log(`  chain id       ${network.chainId}`);
      console.log(`  deployer       ${wallet.address}`);
      console.log(`  owner          ${config.owner}`);
      console.log(`  balance        ${balance}`);
      console.log(`  gas estimate   ${gasEstimate}`);
      console.log(`  gas price      ${gasPrice}`);
      console.log(`  estimated cost ${estimatedCost}`);
      console.log(`  threshold      ${config.threshold}`);
      console.log(`  validators     ${config.validators.join(",")}`);
      console.log(`  compiler       ${compiled.compiler}`);
      console.log(`  creation hash  ${compiled.creationBytecodeKeccak256}`);
      console.log(`  runtime hash   ${compiled.runtimeBytecodeKeccak256}`);
      console.log(`  confirmations  ${config.confirmations}`);
      return;
    }

    const bridge = await factory.deploy(config.owner, config.validators, config.threshold);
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

    const deployedOwner = await bridge.owner();
    if (deployedOwner.toLowerCase() !== config.owner.toLowerCase()) {
      throw new Error(
        `deployed owner ${deployedOwner} does not match --owner ${config.owner}`,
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

    const savedRecordPath = writeDeploymentRecord(config.recordPath, {
      contract: "NightOwlBridge",
      chainId: network.chainId.toString(),
      address,
      deployer: wallet.address,
      owner: deployedOwner,
      validators: deployedValidators,
      threshold: Number(deployedThreshold),
      transactionHash: deployTx.hash.toLowerCase(),
      blockNumber: receipt.blockNumber,
      runtimeBytecodeKeccak256: deployedRuntimeHash.toLowerCase(),
      creationBytecodeKeccak256: compiled.creationBytecodeKeccak256.toLowerCase(),
      sourceSha256: compiled.sourceSha256.toLowerCase(),
      compiler: compiled.compiler,
      confirmations: config.confirmations,
    });

    console.log("NightOwlBridge deployed");
    console.log(`  address        ${address}`);
    console.log(`  transaction    ${deployTx.hash}`);
    console.log(`  block          ${receipt.blockNumber}`);
    console.log(`  chain id       ${network.chainId}`);
    console.log(`  owner          ${deployedOwner}`);
    console.log(`  threshold      ${deployedThreshold}`);
    console.log(`  validators     ${deployedValidators.join(",")}`);
    console.log(`  compiler       ${compiled.compiler}`);
    console.log(`  runtime hash   ${deployedRuntimeHash}`);
    console.log(`  confirmations  ${config.confirmations}`);
    console.log(`  record         ${savedRecordPath}`);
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
  readDeploymentRecord,
  readServiceChainBridge,
  verifyDeployment,
  writeDeploymentRecord,
};
