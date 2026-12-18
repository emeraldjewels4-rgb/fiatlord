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
// Set DEPLOYER_PRIVATE_KEY in the environment. Do not pass --private-key on
// the command line; it is visible in shell history and process lists. The
// script warns when --private-key is used.
// Use --compile-only to check the build without RPC access, --dry-run to check
// the config, RPC chain and build and simulate the deployment with a gas
// estimate and balance check without sending a transaction, or --verify to
// recheck an existing deployment against its record and the service config.
// Add --publish-source to a deploy to publish the source and compiler settings
// to Sourcify or an Etherscan-compatible block explorer and wait until the
// published source matches the deployed bytecode.

const fs = require("node:fs");
const path = require("node:path");
const {
  AbiCoder,
  Contract,
  ContractFactory,
  JsonRpcProvider,
  Wallet,
  getAddress,
  isAddress,
  keccak256,
} = require("ethers");
const { compileVerified, verificationInput } = require("./build-nightowl-bridge.cjs");

const USAGE = `Usage:
  node deploy-nightowl-bridge.cjs --compile-only
  node deploy-nightowl-bridge.cjs --dry-run --chain-id <id> --owner <address> --validators <address,address,...> --threshold <n> [options]
  node deploy-nightowl-bridge.cjs --chain-id <id> --owner <address> --validators <address,address,...> --threshold <n> --record <path> [options]
  node deploy-nightowl-bridge.cjs --verify --record <path> --service-config <path> [--expected-owner <address>] [options]
  node deploy-nightowl-bridge.cjs --transfer-ownership <newOwner> --record <path> [options]
  node deploy-nightowl-bridge.cjs --accept-ownership --record <path> [options]

Options:
  --rpc-url <url>         EVM testnet JSON-RPC URL. Env: TESTNET_RPC_URL
  --private-key <key>     Deployer key; leaks through shell history and process lists. Prefer env: DEPLOYER_PRIVATE_KEY
  --owner <address>       Contract owner address (required; may be a multisig)
  --validators <list>     Sorted, comma-separated validator addresses
  --threshold <n>         Signature threshold, 2 to validator count (1 needs --allow-threshold-one)
  --allow-threshold-one   Accept a weak 1-of-N threshold; deploy and dry-run only
  --chain-id <id>         Required allowlisted testnet chain id. Env: TESTNET_CHAIN_ID
  --confirmations <n>     Blocks to wait after deployment (default: 1)
  --record <path>         Deployment record to write on deploy or read with --verify
  --service-config <path> Service chain config to check with --verify
  --expected-owner <address> Expected owner to check with --verify
  --compile-only          Compile and check the pinned build record; no RPC or key needed
  --dry-run               Check config, simulate deploy, estimate gas and check balance; no transaction
  --verify                Recheck a deployment against --record and --service-config
  --transfer-ownership <address> Start ownership transfer to a new owner (current owner key)
  --accept-ownership      Accept ownership as the pending owner (pending owner key)
  --publish-source        After deploy, publish the source and wait for a confirmed match
  --source-verifier <name> Sourcify or Etherscan-compatible explorer API (default: sourcify). Env: SOURCE_VERIFIER
  --sourcify-url <url>    Sourcify server URL (default: https://sourcify.dev/server). Env: SOURCIFY_API_URL
  --explorer-api-url <url> Explorer API URL (default: https://api.etherscan.io/v2/api). Env: EXPLORER_API_URL
  --explorer-api-key <key> Explorer API key. Env: ETHERSCAN_API_KEY or EXPLORER_API_KEY
  --source-verify-timeout <seconds> Match wait limit (default: 180). Env: SOURCE_VERIFY_TIMEOUT
  --help                  Show this text

The owner must be a nonzero address. It does not have to be the deployer.
The validator list must be sorted from lowest to highest address. A threshold
of 1 is weak; deploy and dry-run reject it unless you also pass
--allow-threshold-one. Deploy and dry-run require an explicit testnet chain id.
Verify and the ownership commands read the chain id from the record. The
ownership commands use the key of the current owner to start a transfer and
the key of the pending owner to accept it. Both update the deployment record.
This script is for testnets only. It does not accept a mainnet chain id or an
unknown chain id. Source verification is optional and needs --publish-source.
It cannot be combined with --compile-only, --dry-run or --verify.
Use DEPLOYER_PRIVATE_KEY in the environment. --private-key is kept for
compatibility and prints a warning because it can leak through shell history
and process lists.`;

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

const PUBLISH_SOURCE_OPTIONS = [
  "source-verifier",
  "sourcify-url",
  "explorer-api-url",
  "explorer-api-key",
  "source-verify-timeout",
];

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
  "transfer-ownership",
  ...PUBLISH_SOURCE_OPTIONS,
];

const BOOLEAN_OPTIONS = [
  "compile-only",
  "dry-run",
  "verify",
  "publish-source",
  "allow-threshold-one",
  "accept-ownership",
];
const HASH_PATTERN = /^0x[0-9a-fA-F]{64}$/;
const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
const DEFAULT_SOURCIFY_URL = "https://sourcify.dev/server";
const DEFAULT_EXPLORER_API_URL = "https://api.etherscan.io/v2/api";
const DEFAULT_SOURCE_VERIFY_TIMEOUT_SECONDS = 180;
const SOURCIFY_MATCHES = new Set(["match", "exact_match"]);
const EXPLORER_PAGE_BASES = new Map([
  ["11155111", "https://sepolia.etherscan.io"],
  ["17000", "https://holesky.etherscan.io"],
  ["560048", "https://hoodi.etherscan.io"],
  ["5", "https://goerli.etherscan.io"],
  ["97", "https://testnet.bscscan.com"],
  ["80002", "https://amoy.polygonscan.com"],
  ["421614", "https://sepolia.arbiscan.io"],
  ["11155420", "https://sepolia-optimism.etherscan.io"],
  ["84532", "https://sepolia.basescan.org"],
  ["43113", "https://testnet.snowtrace.io"],
  ["534351", "https://sepolia.scrollscan.com"],
  ["59141", "https://sepolia.lineascan.build"],
]);
const BRIDGE_READ_ABI = [
  "function owner() view returns (address)",
  "function pendingOwner() view returns (address)",
  "function threshold() view returns (uint256)",
  "function validators(uint256) view returns (address)",
];
const BRIDGE_OWNERSHIP_ABI = [
  "function owner() view returns (address)",
  "function pendingOwner() view returns (address)",
  "function transferOwnership(address nextOwner)",
  "function acceptOwnership()",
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

function parseApiUrl(value, option) {
  let url;
  try {
    url = new URL(String(value).trim());
  } catch {
    throw usageError(`${option} is not a valid URL`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw usageError(`${option} must use http or https`);
  }
  if (url.search || url.hash) {
    throw usageError(`${option} must not have a query or hash`);
  }
  return url.toString().replace(/\/+$/, "");
}

function parseSourceVerifier(value) {
  const raw = String(value).trim().toLowerCase();
  if (raw === "sourcify") return "sourcify";
  if (raw === "etherscan" || raw === "explorer") return "etherscan";
  throw usageError("--source-verifier must be sourcify or etherscan");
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
  const publishSource = parsed.values.get("publish-source") === true;
  const allowThresholdOne = parsed.values.get("allow-threshold-one") === true;
  const transferOwnership = parsed.values.has("transfer-ownership");
  const acceptOwnership = parsed.values.get("accept-ownership") === true;
  const ownershipMode = transferOwnership || acceptOwnership;
  if (transferOwnership && acceptOwnership) {
    throw usageError("Use either --transfer-ownership or --accept-ownership, not both");
  }
  if (ownershipMode && (compileOnly || dryRun || verify)) {
    throw usageError(
      "Ownership commands cannot be combined with --compile-only, --dry-run or --verify",
    );
  }
  if (ownershipMode && publishSource) {
    throw usageError("--publish-source is only for deploy");
  }
  if (ownershipMode && allowThresholdOne) {
    throw usageError("--allow-threshold-one is only for deploy");
  }
  if (compileOnly && dryRun) {
    throw usageError("Use either --compile-only or --dry-run, not both");
  }
  if (verify && (compileOnly || dryRun)) {
    throw usageError("--verify cannot be combined with --compile-only or --dry-run");
  }
  if (publishSource && dryRun) {
    throw usageError("--publish-source cannot be combined with --dry-run");
  }
  if (publishSource && verify) {
    throw usageError("--publish-source is only for deploy");
  }
  if (compileOnly) {
    const conflict = VALUE_OPTIONS.find((name) => parsed.values.has(name));
    if (conflict) {
      throw usageError(`--compile-only cannot be combined with --${conflict}`);
    }
    if (publishSource) {
      throw usageError("--compile-only cannot be combined with --publish-source");
    }
    if (allowThresholdOne) {
      throw usageError("--compile-only cannot be combined with --allow-threshold-one");
    }
    return { help: false, mode: "compile-only", compileOnly: true, dryRun: false };
  }

  if (verify) {
    const conflict = [
      "private-key",
      "owner",
      "validators",
      "threshold",
      "chain-id",
      "confirmations",
      "allow-threshold-one",
      ...PUBLISH_SOURCE_OPTIONS,
    ].find((name) => parsed.values.has(name));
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
  if (!keyValue) {
    throw usageError(
      "Missing --private-key (or DEPLOYER_PRIVATE_KEY); prefer DEPLOYER_PRIVATE_KEY in the environment",
    );
  }
  if (ownershipMode) {
    const conflict = [
      "owner",
      "validators",
      "threshold",
      "chain-id",
      "service-config",
      "expected-owner",
      ...PUBLISH_SOURCE_OPTIONS,
    ].find((name) => parsed.values.has(name));
    if (conflict) {
      throw usageError(`Ownership commands cannot be combined with --${conflict}`);
    }
    const recordValue = parsed.values.get("record");
    if (!recordValue) throw usageError("Missing --record");
    const confirmationsValue = parsed.values.get("confirmations") ?? "1";
    const confirmations = parseInteger("confirmations", confirmationsValue, 1);
    const nextOwner = transferOwnership
      ? parseOwner(parsed.values.get("transfer-ownership"), "--transfer-ownership")
      : null;
    return {
      help: false,
      mode: transferOwnership ? "transfer-ownership" : "accept-ownership",
      compileOnly: false,
      dryRun: false,
      verify: false,
      rpcUrl: parseUrl(String(rpcValue)),
      privateKey: parseKey(keyValue),
      recordPath: String(recordValue),
      confirmations,
      nextOwner,
    };
  }
  const serviceConfigValue = parsed.values.get("service-config");
  if (serviceConfigValue) {
    throw usageError("--service-config is only for --verify");
  }
  if (parsed.values.has("expected-owner")) {
    throw usageError("--expected-owner is only for --verify");
  }
  const sourceOption = PUBLISH_SOURCE_OPTIONS.find((name) => parsed.values.has(name));
  if (!publishSource && sourceOption) {
    throw usageError(`--${sourceOption} requires --publish-source`);
  }
  let sourceVerification = null;
  if (publishSource) {
    const verifierValue =
      parsed.values.get("source-verifier") ?? env.SOURCE_VERIFIER ?? "sourcify";
    const provider = parseSourceVerifier(verifierValue);
    if (
      provider === "sourcify" &&
      (parsed.values.has("explorer-api-url") || parsed.values.has("explorer-api-key"))
    ) {
      throw usageError(
        "--explorer-api-url and --explorer-api-key require --source-verifier etherscan",
      );
    }
    if (provider === "etherscan" && parsed.values.has("sourcify-url")) {
      throw usageError("--sourcify-url is only for --source-verifier sourcify");
    }
    const timeoutValue =
      parsed.values.get("source-verify-timeout") ??
      env.SOURCE_VERIFY_TIMEOUT ??
      String(DEFAULT_SOURCE_VERIFY_TIMEOUT_SECONDS);
    const timeoutSeconds = parseInteger("source-verify-timeout", timeoutValue, 1);
    if (timeoutSeconds > 3600) {
      throw usageError("--source-verify-timeout must be at most 3600 seconds");
    }
    if (provider === "sourcify") {
      sourceVerification = {
        provider,
        apiUrl: parseApiUrl(
          parsed.values.get("sourcify-url") ?? env.SOURCIFY_API_URL ?? DEFAULT_SOURCIFY_URL,
          "--sourcify-url",
        ),
        apiKey: null,
        timeoutMs: timeoutSeconds * 1000,
      };
    } else {
      const keyValue =
        parsed.values.get("explorer-api-key") ?? env.EXPLORER_API_KEY ?? env.ETHERSCAN_API_KEY;
      if (keyValue === undefined || String(keyValue).trim() === "") {
        throw usageError(
          "Missing --explorer-api-key (or ETHERSCAN_API_KEY) for --source-verifier etherscan",
        );
      }
      sourceVerification = {
        provider,
        apiUrl: parseApiUrl(
          parsed.values.get("explorer-api-url") ??
            env.EXPLORER_API_URL ??
            DEFAULT_EXPLORER_API_URL,
          "--explorer-api-url",
        ),
        apiKey: String(keyValue).trim(),
        timeoutMs: timeoutSeconds * 1000,
      };
    }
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
  if (threshold === 1 && !allowThresholdOne) {
    throw usageError(
      "--threshold 1 is weak and needs the explicit --allow-threshold-one flag",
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
    publishSource,
    sourceVerification,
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

function readSourceVerification(raw) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("deployment record sourceVerification must be an object");
  }
  if (raw.provider !== "sourcify" && raw.provider !== "etherscan") {
    throw new Error(
      "deployment record sourceVerification provider must be sourcify or etherscan",
    );
  }
  if (typeof raw.matched !== "boolean") {
    throw new Error("deployment record sourceVerification matched must be true or false");
  }
  if (typeof raw.match !== "string" || raw.match.trim() === "") {
    throw new Error("deployment record sourceVerification match must be a non-empty string");
  }
  let verificationId = null;
  if (raw.verificationId !== undefined && raw.verificationId !== null) {
    if (typeof raw.verificationId !== "string" || raw.verificationId.trim() === "") {
      throw new Error(
        "deployment record sourceVerification verificationId must be a non-empty string or null",
      );
    }
    verificationId = raw.verificationId;
  }
  let verificationUrl = null;
  if (raw.verificationUrl !== undefined && raw.verificationUrl !== null) {
    if (typeof raw.verificationUrl !== "string" || raw.verificationUrl.trim() === "") {
      throw new Error(
        "deployment record sourceVerification verificationUrl must be a URL string or null",
      );
    }
    let url;
    try {
      url = new URL(raw.verificationUrl);
    } catch {
      throw new Error(
        "deployment record sourceVerification verificationUrl must be a valid URL or null",
      );
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      throw new Error(
        "deployment record sourceVerification verificationUrl must use http or https",
      );
    }
    verificationUrl = raw.verificationUrl;
  }
  return {
    provider: raw.provider,
    matched: raw.matched,
    match: raw.match,
    verificationId,
    verificationUrl,
  };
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
  let pendingOwner = getAddress(ZERO_ADDRESS);
  if (raw.pendingOwner !== undefined) {
    if (typeof raw.pendingOwner !== "string" || !isAddress(raw.pendingOwner)) {
      throw new Error("deployment record pendingOwner is not a valid EVM address");
    }
    pendingOwner = getAddress(raw.pendingOwner);
  }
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
    pendingOwner,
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
    sourceVerification: readSourceVerification(raw.sourceVerification),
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

function updateDeploymentRecord(recordPath, updates) {
  const raw = readJsonFile(recordPath, "deployment record");
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("deployment record must be a JSON object");
  }
  return writeDeploymentRecord(recordPath, { ...raw, ...updates });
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

function normalizeCompilerVersion(compiler) {
  const version = String(compiler)
    .trim()
    .replace(/^v/, "")
    .replace(/\.Emscripten\.clang$/, "");
  if (!/^\d+\.\d+\.\d+\+commit\.[0-9a-fA-F]+$/.test(version)) {
    throw new Error(`compiler version ${compiler} is not a pinned commit build`);
  }
  return version;
}

function encodeConstructorArguments(owner, validators, threshold) {
  return AbiCoder.defaultAbiCoder()
    .encode(["address", "address[]", "uint256"], [owner, validators, threshold])
    .replace(/^0x/, "")
    .toLowerCase();
}

function compile() {
  const { source, compiled, creation, runtime, record } = compileVerified();
  return {
    abi: compiled.abi,
    bytecode: `0x${creation}`,
    runtimeBytecode: `0x${runtime}`,
    creationBytecodeKeccak256: record.creationBytecodeKeccak256,
    runtimeBytecodeKeccak256: record.runtimeBytecodeKeccak256,
    sourceSha256: record.sourceSha256,
    compiler: record.compiler,
    compilerVersion: normalizeCompilerVersion(record.compiler),
    verificationInput: verificationInput(source, record),
  };
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function apiEndpoint(base, suffix) {
  return `${String(base).replace(/\/+$/, "")}${suffix}`;
}

function explorerRequestUrl(apiUrl, params) {
  const url = new URL(apiUrl);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
  }
  return url.toString();
}

function explorerPageUrl(chainId, address) {
  const base = EXPLORER_PAGE_BASES.get(String(chainId));
  return base ? `${base}/address/${address}#code` : null;
}

function responseDetail(data, text) {
  if (data && typeof data === "object") {
    if (data.error && typeof data.error === "object") {
      const code = data.error.customCode ? `${data.error.customCode}: ` : "";
      if (data.error.message) return `${code}${data.error.message}`;
    }
    if (typeof data.error === "string" && data.error) return data.error;
    if (data.customCode && data.message) return `${data.customCode}: ${data.message}`;
    if (typeof data.message === "string" && data.message) {
      const result = typeof data.result === "string" ? data.result : "";
      if (result && !/^OK$/i.test(data.message)) return `${data.message}: ${result}`;
      return data.message;
    }
    if (typeof data.result === "string" && data.result) return data.result;
  }
  return String(text || "").replace(/\s+/g, " ").trim().slice(0, 240);
}

function httpError(label, response, data, text) {
  const detail = responseDetail(data, text);
  return new Error(
    `${label} failed (HTTP ${response.status}): ${detail || "no response body"}`,
  );
}

async function requestJson({ fetchImpl, url, label, init = {}, timeoutMs = 30000 }) {
  if (typeof fetchImpl !== "function") {
    throw new Error("this Node runtime has no fetch; use Node 18 or newer");
  }
  let response;
  try {
    response = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  } catch (error) {
    const timedOut =
      error?.name === "TimeoutError" || error?.name === "AbortError";
    const reason = timedOut
      ? "request timed out"
      : error?.cause?.message || error?.message || String(error);
    throw new Error(`${label} request failed: ${reason}`);
  }
  let text;
  try {
    text = await response.text();
  } catch (error) {
    throw new Error(`${label} response could not be read: ${error.message}`);
  }
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
  }
  return { response, data, text };
}

async function waitForCheck(
  label,
  check,
  { timeoutMs, pollIntervalMs = 2000, sleepImpl = defaultSleep, now = Date.now },
) {
  const deadline = now() + timeoutMs;
  let lastDetail = "";
  for (;;) {
    const state = await check();
    if (state.done) return state.value;
    if (state.detail) lastDetail = state.detail;
    const remaining = deadline - now();
    if (remaining <= 0) {
      throw new Error(
        `timed out after ${Math.max(1, Math.round(timeoutMs / 1000))}s waiting for ${label}` +
          (lastDetail ? ` (${lastDetail})` : ""),
      );
    }
    await sleepImpl(Math.min(pollIntervalMs, remaining));
  }
}

async function confirmSourcifyMatch({
  apiUrl,
  chainId,
  address,
  fetchImpl = globalThis.fetch,
  requestTimeoutMs = 30000,
}) {
  const url = apiEndpoint(
    apiUrl,
    `/v2/contract/${chainId}/${encodeURIComponent(address)}`,
  );
  const { response, data, text } = await requestJson({
    fetchImpl,
    url,
    label: "Sourcify contract lookup",
    init: { method: "GET" },
    timeoutMs: requestTimeoutMs,
  });
  if (!response.ok) throw httpError("Sourcify contract lookup", response, data, text);
  const match = data && typeof data === "object" ? data.match : null;
  if (!SOURCIFY_MATCHES.has(match)) {
    throw new Error(
      `Sourcify did not confirm a bytecode match for ${address} (match: ${match ?? "none"})`,
    );
  }
  for (const field of ["creationMatch", "runtimeMatch"]) {
    if (
      data[field] !== undefined &&
      data[field] !== null &&
      !SOURCIFY_MATCHES.has(data[field])
    ) {
      throw new Error(
        `Sourcify did not confirm a ${field === "creationMatch" ? "creation" : "runtime"} bytecode match for ${address} (${field}: ${data[field]})`,
      );
    }
  }
  return {
    match,
    creationMatch: data.creationMatch ?? null,
    runtimeMatch: data.runtimeMatch ?? null,
  };
}

async function verifySourceOnSourcify(options) {
  const {
    apiUrl,
    chainId,
    address,
    stdJsonInput,
    compilerVersion,
    contractIdentifier = "NightOwlBridge.sol:NightOwlBridge",
    creationTransactionHash,
    transactionHash,
    timeoutMs = 180000,
    pollIntervalMs = 2000,
    fetchImpl = globalThis.fetch,
    sleepImpl = defaultSleep,
    now = Date.now,
    requestTimeoutMs = 30000,
  } = options;
  let verificationUrl = null;
  try {
    const host = new URL(apiUrl).hostname;
    if (host === "sourcify.dev" || host.endsWith(".sourcify.dev")) {
      verificationUrl = `https://repo.sourcify.dev/${chainId}/${address}`;
    }
  } catch {
    // apiUrl is already validated when it comes from parseConfig.
  }
  const postUrl = apiEndpoint(
    apiUrl,
    `/v2/verify/${chainId}/${encodeURIComponent(address)}`,
  );
  const payload = {
    stdJsonInput,
    compilerVersion: normalizeCompilerVersion(compilerVersion),
    contractIdentifier,
  };
  const creationTxHash = creationTransactionHash ?? transactionHash;
  if (creationTxHash) {
    payload.creationTransactionHash = String(creationTxHash).toLowerCase();
  }
  const post = await requestJson({
    fetchImpl,
    url: postUrl,
    label: "Sourcify verification",
    init: {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    },
    timeoutMs: requestTimeoutMs,
  });
  if (post.response.status === 409) {
    const confirmed = await confirmSourcifyMatch({
      apiUrl,
      chainId,
      address,
      fetchImpl,
      requestTimeoutMs,
    });
    return {
      provider: "sourcify",
      matched: true,
      match: confirmed.match,
      creationMatch: confirmed.creationMatch,
      runtimeMatch: confirmed.runtimeMatch,
      verificationId: null,
      status: "already_verified",
      verificationUrl,
    };
  }
  if (!post.response.ok) {
    throw httpError("Sourcify verification", post.response, post.data, post.text);
  }
  const verificationId = post.data?.verificationId;
  if (typeof verificationId !== "string" || verificationId.trim() === "") {
    throw new Error("Sourcify verification response has no verificationId");
  }
  await waitForCheck(
    "Sourcify verification",
    async () => {
      const statusUrl = apiEndpoint(
        apiUrl,
        `/v2/verify/${encodeURIComponent(verificationId)}`,
      );
      const res = await requestJson({
        fetchImpl,
        url: statusUrl,
        label: "Sourcify verification status",
        init: { method: "GET" },
        timeoutMs: requestTimeoutMs,
      });
      if (res.response.status === 429 || res.response.status >= 500) {
        return { done: false, detail: `HTTP ${res.response.status}` };
      }
      if (!res.response.ok) {
        throw httpError(
          "Sourcify verification status",
          res.response,
          res.data,
          res.text,
        );
      }
      const data = res.data;
      if (data?.error) {
        const code = data.error.customCode ? `${data.error.customCode}: ` : "";
        throw new Error(
          `Sourcify verification failed: ${code}${data.error.message || "unknown error"}`,
        );
      }
      const hasContract =
        data && typeof data === "object" && data.contract && typeof data.contract === "object";
      const finished =
        data?.isJobCompleted === true ||
        (data?.isJobCompleted === undefined && hasContract);
      if (!finished) {
        return {
          done: false,
          detail: typeof data?.isJobCompleted === "boolean" ? "pending" : "no status",
        };
      }
      const match = hasContract ? data.contract.match : null;
      if (!SOURCIFY_MATCHES.has(match)) {
        throw new Error(
          `Sourcify verification finished without a bytecode match (match: ${match ?? "none"})`,
        );
      }
      return { done: true, value: data };
    },
    { timeoutMs, pollIntervalMs, sleepImpl, now },
  );
  const confirmed = await confirmSourcifyMatch({
    apiUrl,
    chainId,
    address,
    fetchImpl,
    requestTimeoutMs,
  });
  return {
    provider: "sourcify",
    matched: true,
    match: confirmed.match,
    creationMatch: confirmed.creationMatch,
    runtimeMatch: confirmed.runtimeMatch,
    verificationId,
    status: "verified",
    verificationUrl,
  };
}

async function confirmEtherscanSource({
  apiUrl,
  apiKey,
  chainId,
  address,
  compilerVersion,
  contractIdentifier,
  constructorArguments,
  fetchImpl = globalThis.fetch,
  requestTimeoutMs = 30000,
}) {
  const url = explorerRequestUrl(apiUrl, {
    chainid: String(chainId),
    module: "contract",
    action: "getsourcecode",
    address,
    apikey: apiKey,
  });
  const { response, data, text } = await requestJson({
    fetchImpl,
    url,
    label: "block explorer source lookup",
    init: { method: "GET" },
    timeoutMs: requestTimeoutMs,
  });
  if (!response.ok) {
    throw httpError("block explorer source lookup", response, data, text);
  }
  if (!data || String(data.status) !== "1") {
    throw new Error(
      `block explorer source lookup failed: ${responseDetail(data, text) || "unknown response"}`,
    );
  }
  const entry = Array.isArray(data.result) ? data.result[0] : null;
  if (!entry || typeof entry.SourceCode !== "string" || entry.SourceCode.trim() === "") {
    throw new Error(`block explorer has no verified source for ${address}`);
  }
  const expectedName = String(contractIdentifier).split(":").pop();
  if (
    entry.ContractName &&
    entry.ContractName !== expectedName &&
    !String(entry.ContractName).endsWith(`:${expectedName}`)
  ) {
    throw new Error(
      `block explorer contract name ${entry.ContractName} does not match ${expectedName}`,
    );
  }
  const expectedCompiler = `v${normalizeCompilerVersion(compilerVersion)}`;
  if (
    entry.CompilerVersion &&
    String(entry.CompilerVersion).trim().toLowerCase() !== expectedCompiler.toLowerCase()
  ) {
    throw new Error(
      `block explorer compiler ${entry.CompilerVersion} does not match ${expectedCompiler}`,
    );
  }
  if (constructorArguments && entry.ConstructorArguments) {
    const expected = String(constructorArguments).replace(/^0x/i, "").toLowerCase();
    const actual = String(entry.ConstructorArguments).replace(/^0x/i, "").toLowerCase();
    if (actual && actual !== expected) {
      throw new Error(
        `block explorer constructor arguments ${actual} do not match ${expected}`,
      );
    }
  }
  return entry;
}

async function verifySourceOnEtherscan(options) {
  const {
    apiUrl,
    apiKey,
    chainId,
    address,
    stdJsonInput,
    compilerVersion,
    contractIdentifier = "NightOwlBridge.sol:NightOwlBridge",
    constructorArguments = "",
    timeoutMs = 180000,
    pollIntervalMs = 2000,
    fetchImpl = globalThis.fetch,
    sleepImpl = defaultSleep,
    now = Date.now,
    requestTimeoutMs = 30000,
  } = options;
  if (!apiKey) throw new Error("block explorer API key is required");
  const expectedCompiler = `v${normalizeCompilerVersion(compilerVersion)}`;
  const baseParams = {
    chainid: String(chainId),
    module: "contract",
    apikey: apiKey,
  };
  const form = new URLSearchParams({
    contractaddress: address,
    sourceCode: JSON.stringify(stdJsonInput),
    codeformat: "solidity-standard-json-input",
    contractname: contractIdentifier,
    compilerversion: expectedCompiler,
  });
  if (constructorArguments) {
    form.set(
      "constructorArguments",
      String(constructorArguments).replace(/^0x/i, "").toLowerCase(),
    );
  }
  const submitUrl = explorerRequestUrl(apiUrl, {
    ...baseParams,
    action: "verifysourcecode",
  });
  const post = await requestJson({
    fetchImpl,
    url: submitUrl,
    label: "block explorer verification",
    init: {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: form.toString(),
    },
    timeoutMs: requestTimeoutMs,
  });
  if (!post.response.ok) {
    throw httpError("block explorer verification", post.response, post.data, post.text);
  }
  const result = post.data && typeof post.data === "object" ? String(post.data.result ?? "") : "";
  const message = post.data && typeof post.data === "object" ? String(post.data.message ?? "") : "";
  if (/already verified/i.test(`${message} ${result}`)) {
    await confirmEtherscanSource({
      apiUrl,
      apiKey,
      chainId,
      address,
      compilerVersion,
      contractIdentifier,
      constructorArguments,
      fetchImpl,
      requestTimeoutMs,
    });
    return {
      provider: "etherscan",
      matched: true,
      match: "verified",
      creationMatch: null,
      runtimeMatch: null,
      verificationId: null,
      status: "already_verified",
      verificationUrl: explorerPageUrl(chainId, address),
    };
  }
  if (String(post.data?.status) !== "1" || result.trim() === "") {
    throw new Error(
      `block explorer rejected source verification: ${responseDetail(post.data, post.text) || "unknown error"}`,
    );
  }
  const guid = result.trim();
  await waitForCheck(
    "block explorer verification",
    async () => {
      const statusUrl = explorerRequestUrl(apiUrl, {
        ...baseParams,
        action: "checkverifystatus",
        guid,
      });
      const res = await requestJson({
        fetchImpl,
        url: statusUrl,
        label: "block explorer verification status",
        init: { method: "GET" },
        timeoutMs: requestTimeoutMs,
      });
      if (res.response.status === 429 || res.response.status >= 500) {
        return { done: false, detail: `HTTP ${res.response.status}` };
      }
      if (!res.response.ok) {
        throw httpError(
          "block explorer verification status",
          res.response,
          res.data,
          res.text,
        );
      }
      const payload = res.data && typeof res.data === "object" ? res.data : {};
      const status = String(payload.status ?? "");
      const checkMessage = String(payload.message ?? "");
      const checkResult = String(payload.result ?? "");
      if (status === "1" && /^Pass - Verified/i.test(checkResult)) {
        return { done: true };
      }
      if (/already verified/i.test(checkResult)) return { done: true };
      if (
        /pending|queue|processing/i.test(checkResult) ||
        (status === "0" && /pending|queue/i.test(checkMessage))
      ) {
        return { done: false, detail: checkResult || checkMessage || "pending" };
      }
      throw new Error(
        `block explorer verification failed: ${checkResult || checkMessage || "unknown response"}`,
      );
    },
    { timeoutMs, pollIntervalMs, sleepImpl, now },
  );
  await confirmEtherscanSource({
    apiUrl,
    apiKey,
    chainId,
    address,
    compilerVersion,
    contractIdentifier,
    constructorArguments,
    fetchImpl,
    requestTimeoutMs,
  });
  return {
    provider: "etherscan",
    matched: true,
    match: "verified",
    creationMatch: null,
    runtimeMatch: null,
    verificationId: guid,
    status: "verified",
    verificationUrl: explorerPageUrl(chainId, address),
  };
}

async function publishSourceVerification(options) {
  if (options.provider === "sourcify") return verifySourceOnSourcify(options);
  if (options.provider === "etherscan") return verifySourceOnEtherscan(options);
  throw new Error(`unsupported source verifier: ${options.provider}`);
}

async function verifyDeployment(config) {
  const record = readDeploymentRecord(config.recordPath);
  if (record.sourceVerification && !record.sourceVerification.matched) {
    throw new Error("deployment record source verification did not confirm a match");
  }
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
    let deployedPendingOwner;
    try {
      deployedPendingOwner = await bridge.pendingOwner();
    } catch (error) {
      throw new Error(`cannot read the deployed pending owner: ${error.message}`);
    }
    if (deployedPendingOwner.toLowerCase() !== record.pendingOwner.toLowerCase()) {
      throw new Error(
        `deployed pending owner ${deployedPendingOwner} does not match record ${record.pendingOwner}`,
      );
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
    console.log(`  pending owner  ${deployedPendingOwner}`);
    console.log(`  threshold      ${deployedThreshold}`);
    console.log(`  validators     ${deployedValidators.join(",")}`);
    console.log(`  runtime hash   ${runtimeHash}`);
    if (record.sourceVerification) {
      const source = record.sourceVerification;
      console.log(`  source match   ${source.match} (${source.provider})`);
      if (source.verificationId) console.log(`  source id      ${source.verificationId}`);
      if (source.verificationUrl) console.log(`  source url     ${source.verificationUrl}`);
    } else {
      console.log("  source match   not recorded");
    }
    console.log(`  record         ${path.resolve(config.recordPath)}`);
    console.log(`  service config ${path.resolve(config.serviceConfigPath)}`);
  } finally {
    provider.destroy();
  }
}

function errorReason(error) {
  return error?.reason || error?.shortMessage || error?.message || String(error);
}

async function startOwnershipTransfer(config) {
  const record = readDeploymentRecord(config.recordPath);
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

    const bridge = new Contract(record.address, BRIDGE_OWNERSHIP_ABI, provider);
    let deployedOwner;
    try {
      deployedOwner = await bridge.owner();
    } catch (error) {
      throw new Error(`cannot read the deployed owner: ${error.message}`);
    }
    if (deployedOwner.toLowerCase() !== record.owner.toLowerCase()) {
      throw new Error(`deployed owner ${deployedOwner} does not match record ${record.owner}`);
    }
    let deployedPendingOwner;
    try {
      deployedPendingOwner = await bridge.pendingOwner();
    } catch (error) {
      throw new Error(`cannot read the deployed pending owner: ${error.message}`);
    }
    if (deployedPendingOwner.toLowerCase() !== record.pendingOwner.toLowerCase()) {
      throw new Error(
        `deployed pending owner ${deployedPendingOwner} does not match record ${record.pendingOwner}`,
      );
    }

    const wallet = new Wallet(config.privateKey, provider);
    if (wallet.address.toLowerCase() !== deployedOwner.toLowerCase()) {
      throw new Error(`signer ${wallet.address} is not owner ${deployedOwner}`);
    }
    let transaction;
    try {
      transaction = await bridge.connect(wallet).transferOwnership(config.nextOwner);
    } catch (error) {
      throw new Error(`ownership transfer failed: ${errorReason(error)}`);
    }
    const receipt = await transaction.wait(config.confirmations);
    if (!receipt || receipt.status !== 1) {
      throw new Error(`ownership transfer transaction ${transaction.hash} did not succeed`);
    }
    let nextPendingOwner;
    try {
      nextPendingOwner = await bridge.pendingOwner();
    } catch (error) {
      throw new Error(`cannot read the deployed pending owner: ${error.message}`);
    }
    if (nextPendingOwner.toLowerCase() !== config.nextOwner.toLowerCase()) {
      throw new Error(
        `deployed pending owner ${nextPendingOwner} does not match requested ${config.nextOwner}`,
      );
    }
    const savedRecordPath = updateDeploymentRecord(config.recordPath, {
      pendingOwner: nextPendingOwner,
    });

    console.log("NightOwlBridge ownership transfer started");
    console.log(`  address        ${record.address}`);
    console.log(`  owner          ${deployedOwner}`);
    console.log(`  pending owner  ${nextPendingOwner}`);
    console.log(`  transaction    ${transaction.hash}`);
    console.log(`  block          ${receipt.blockNumber}`);
    console.log(`  record         ${savedRecordPath}`);
  } finally {
    provider.destroy();
  }
}

async function acceptOwnership(config) {
  const record = readDeploymentRecord(config.recordPath);
  if (BigInt(record.pendingOwner) === 0n) {
    throw new Error("deployment record has no pending owner");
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

    const bridge = new Contract(record.address, BRIDGE_OWNERSHIP_ABI, provider);
    let deployedOwner;
    try {
      deployedOwner = await bridge.owner();
    } catch (error) {
      throw new Error(`cannot read the deployed owner: ${error.message}`);
    }
    if (deployedOwner.toLowerCase() !== record.owner.toLowerCase()) {
      throw new Error(`deployed owner ${deployedOwner} does not match record ${record.owner}`);
    }
    let deployedPendingOwner;
    try {
      deployedPendingOwner = await bridge.pendingOwner();
    } catch (error) {
      throw new Error(`cannot read the deployed pending owner: ${error.message}`);
    }
    if (deployedPendingOwner.toLowerCase() !== record.pendingOwner.toLowerCase()) {
      throw new Error(
        `deployed pending owner ${deployedPendingOwner} does not match record ${record.pendingOwner}`,
      );
    }

    const wallet = new Wallet(config.privateKey, provider);
    if (wallet.address.toLowerCase() !== deployedPendingOwner.toLowerCase()) {
      throw new Error(`signer ${wallet.address} is not pending owner ${deployedPendingOwner}`);
    }
    let transaction;
    try {
      transaction = await bridge.connect(wallet).acceptOwnership();
    } catch (error) {
      throw new Error(`ownership acceptance failed: ${errorReason(error)}`);
    }
    const receipt = await transaction.wait(config.confirmations);
    if (!receipt || receipt.status !== 1) {
      throw new Error(`ownership acceptance transaction ${transaction.hash} did not succeed`);
    }
    let nextOwner;
    try {
      nextOwner = await bridge.owner();
    } catch (error) {
      throw new Error(`cannot read the deployed owner: ${error.message}`);
    }
    let nextPendingOwner;
    try {
      nextPendingOwner = await bridge.pendingOwner();
    } catch (error) {
      throw new Error(`cannot read the deployed pending owner: ${error.message}`);
    }
    if (nextOwner.toLowerCase() !== deployedPendingOwner.toLowerCase()) {
      throw new Error(
        `deployed owner ${nextOwner} does not match pending owner ${deployedPendingOwner}`,
      );
    }
    if (BigInt(nextPendingOwner) !== 0n) {
      throw new Error(`pending owner ${nextPendingOwner} is not cleared after acceptance`);
    }
    const savedRecordPath = updateDeploymentRecord(config.recordPath, {
      owner: nextOwner,
      pendingOwner: nextPendingOwner,
    });

    console.log("NightOwlBridge ownership accepted");
    console.log(`  address        ${record.address}`);
    console.log(`  owner          ${nextOwner}`);
    console.log(`  pending owner  ${nextPendingOwner}`);
    console.log(`  transaction    ${transaction.hash}`);
    console.log(`  block          ${receipt.blockNumber}`);
    console.log(`  record         ${savedRecordPath}`);
  } finally {
    provider.destroy();
  }
}

function usesCommandLinePrivateKey(argv) {
  return argv.some((arg) => arg === "--private-key" || arg.startsWith("--private-key="));
}

function warnAboutCommandLinePrivateKey(argv) {
  if (!usesCommandLinePrivateKey(argv)) return;
  console.warn(
    "warning: --private-key leaks through shell history and process lists. Prefer DEPLOYER_PRIVATE_KEY in the environment.",
  );
}

async function main(argv = process.argv.slice(2), env = process.env, runtime = {}) {
  const config = parseConfig(argv, env);
  if (config.help) {
    console.log(USAGE);
    return;
  }
  warnAboutCommandLinePrivateKey(argv);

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

  if (config.mode === "transfer-ownership") {
    await startOwnershipTransfer(config);
    return;
  }

  if (config.mode === "accept-ownership") {
    await acceptOwnership(config);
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
    const deployedPendingOwner = await bridge.pendingOwner();
    if (BigInt(deployedPendingOwner) !== 0n) {
      throw new Error(`new deployment has pending owner ${deployedPendingOwner}`);
    }

    const baseRecord = {
      contract: "NightOwlBridge",
      chainId: network.chainId.toString(),
      address,
      deployer: wallet.address,
      owner: deployedOwner,
      pendingOwner: deployedPendingOwner,
      validators: deployedValidators,
      threshold: Number(deployedThreshold),
      transactionHash: deployTx.hash.toLowerCase(),
      blockNumber: receipt.blockNumber,
      runtimeBytecodeKeccak256: deployedRuntimeHash.toLowerCase(),
      creationBytecodeKeccak256: compiled.creationBytecodeKeccak256.toLowerCase(),
      sourceSha256: compiled.sourceSha256.toLowerCase(),
      compiler: compiled.compiler,
      confirmations: config.confirmations,
    };
    const savedRecordPath = writeDeploymentRecord(config.recordPath, baseRecord);
    let sourceVerification = null;
    if (config.publishSource) {
      try {
        sourceVerification = await publishSourceVerification({
          ...runtime,
          provider: config.sourceVerification.provider,
          apiUrl: config.sourceVerification.apiUrl,
          apiKey: config.sourceVerification.apiKey,
          timeoutMs: config.sourceVerification.timeoutMs,
          chainId: network.chainId,
          address,
          creationTransactionHash: deployTx.hash.toLowerCase(),
          stdJsonInput: compiled.verificationInput,
          compilerVersion: compiled.compilerVersion,
          contractIdentifier: "NightOwlBridge.sol:NightOwlBridge",
          constructorArguments: encodeConstructorArguments(
            deployedOwner,
            deployedValidators,
            deployedThreshold,
          ),
        });
      } catch (error) {
        throw new Error(
          `source verification failed: ${error.message}; deployment record saved at ${savedRecordPath}`,
        );
      }
      writeDeploymentRecord(config.recordPath, {
        ...baseRecord,
        sourceVerification: {
          provider: sourceVerification.provider,
          matched: true,
          match: sourceVerification.match,
          verificationId: sourceVerification.verificationId ?? null,
          verificationUrl: sourceVerification.verificationUrl ?? null,
        },
      });
    }

    console.log("NightOwlBridge deployed");
    console.log(`  address        ${address}`);
    console.log(`  transaction    ${deployTx.hash}`);
    console.log(`  block          ${receipt.blockNumber}`);
    console.log(`  chain id       ${network.chainId}`);
    console.log(`  owner          ${deployedOwner}`);
    console.log(`  pending owner  ${deployedPendingOwner}`);
    console.log(`  threshold      ${deployedThreshold}`);
    console.log(`  validators     ${deployedValidators.join(",")}`);
    console.log(`  compiler       ${compiled.compiler}`);
    console.log(`  runtime hash   ${deployedRuntimeHash}`);
    console.log(`  confirmations  ${config.confirmations}`);
    console.log(`  record         ${savedRecordPath}`);
    if (sourceVerification) {
      console.log(
        `  source match   ${sourceVerification.match} (${sourceVerification.provider})`,
      );
      if (sourceVerification.verificationId) {
        console.log(`  verification   ${sourceVerification.verificationId}`);
      }
      if (sourceVerification.verificationUrl) {
        console.log(`  source url     ${sourceVerification.verificationUrl}`);
      }
    }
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
  DEFAULT_EXPLORER_API_URL,
  DEFAULT_SOURCIFY_URL,
  KNOWN_MAINNETS,
  KNOWN_TESTNETS,
  UsageError,
  acceptOwnership,
  assertTestnetChain,
  compile,
  encodeConstructorArguments,
  main,
  normalizeCompilerVersion,
  parseConfig,
  parseSourceVerifier,
  parseValidators,
  publishSourceVerification,
  readDeploymentRecord,
  readServiceChainBridge,
  readSourceVerification,
  startOwnershipTransfer,
  updateDeploymentRecord,
  usesCommandLinePrivateKey,
  verifyDeployment,
  verifySourceOnEtherscan,
  verifySourceOnSourcify,
  writeDeploymentRecord,
};
