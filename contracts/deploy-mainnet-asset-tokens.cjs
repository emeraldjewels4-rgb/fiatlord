// Prepare and optionally broadcast ERC-20 AssetToken deployments on mainnets.
//
//   node deploy-mainnet-asset-tokens.cjs --out mainnet-asset-tokens.dry-run.json
//   node deploy-mainnet-asset-tokens.cjs --broadcast --record <ignored-path>
//
// Dry-run is the default. It compiles AssetToken, verifies the pinned build
// record, resolves the public addresses and writes the manifest. It does not
// connect to an RPC endpoint and does not send a transaction.
//
// Broadcast requires all four inputs and the mainnet confirmation:
//   CONFIRM_MAINNET=1          Confirms this is a real mainnet deployment.
//   DEPLOYER_PRIVATE_KEY       Project secret. Never pass it on the command line.
//   MAINNET_RPC_URLS           Project secret JSON keyed by chain id.
//   TATUM_API_KEY              Required when a Tatum RPC host is used; sent as x-api-key.
//   ASSET_TOKEN_OWNER          Shared owner address, or --owner.
//   ASSET_TOKEN_FEE_WALLET     Shared fee wallet address, or --fee-wallet.
//
// Before any transaction on each chain, the broadcast path runs
// preflight-mainnet.cjs: it checks CONFIRM_MAINNET, the RPC chain id, the
// deployer balance and the gas estimate for all seven tokens.
//
// The four chains are fixed: 1 (Ethereum), 137 (Polygon), 8453 (Base) and
// 42161 (Arbitrum One). The seven assets are fixed: NIGHTOWL, BTC, ETH, USDC,
// USDT, AVAX and AUD. Each token has a 1,000,000,000 whole-token supply and
// standard decimals: BTC 8, USDC and USDT 6, all others 18.
//
// The manifest never includes the private key or RPC URLs. The broadcast path
// refuses to start when any required secret or address is missing.

const fs = require("node:fs");
const path = require("node:path");
const {
  Contract,
  ContractFactory,
  FetchRequest,
  JsonRpcProvider,
  Wallet,
  getAddress,
  isAddress,
  keccak256,
} = require("ethers");
const {
  compileVerified,
  record: readBuildRecord,
} = require("./build-asset-token.cjs");
const { requireConfirmMainnet, runPreflight } = require("./preflight-mainnet.cjs");

const CHAIN_SPECS = Object.freeze([
  { chainId: 1n, name: "Ethereum" },
  { chainId: 137n, name: "Polygon" },
  { chainId: 8453n, name: "Base" },
  { chainId: 42161n, name: "Arbitrum One" },
]);

const ASSET_SPECS = Object.freeze([
  { asset: "NIGHTOWL", name: "NightOwl", symbol: "NIGHTOWL", decimals: 18 },
  { asset: "BTC", name: "Bitcoin", symbol: "BTC", decimals: 8 },
  { asset: "ETH", name: "Ether", symbol: "ETH", decimals: 18 },
  { asset: "USDC", name: "USD Coin", symbol: "USDC", decimals: 6 },
  { asset: "USDT", name: "Tether USD", symbol: "USDT", decimals: 6 },
  { asset: "AVAX", name: "Avalanche", symbol: "AVAX", decimals: 18 },
  { asset: "AUD", name: "Australian Dollar", symbol: "AUD", decimals: 18 },
]);

const INITIAL_SUPPLY = 1_000_000_000n;
const REQUIRED_SECRETS = Object.freeze(["DEPLOYER_PRIVATE_KEY", "MAINNET_RPC_URLS"]);
const REQUIRED_ADDRESSES = Object.freeze(["ASSET_TOKEN_OWNER", "ASSET_TOKEN_FEE_WALLET"]);
const NOTICE =
  "These are new ERC-20 tokens with no reserve, backing or redemption. " +
  "They are not bridged BTC, ETH, USDC, USDT, AVAX or AUD. " +
  "The ERC-20 NIGHTOWL uses 18 decimals; the native NIGHTOWL chain coin uses 8.";

const USAGE = `Usage:
  node deploy-mainnet-asset-tokens.cjs [--dry-run] [options]
  node deploy-mainnet-asset-tokens.cjs --broadcast --record <path> [options]

Dry-run never connects to an RPC endpoint and never sends a transaction.

Options:
  --dry-run                   Prepare the manifest and stop (default)
  --broadcast                 Send all 28 deployments; requires secrets and addresses
  --out <path>                Write the dry-run manifest JSON to a file
  --record <path>             Deployment record path for --broadcast
  --owner <address>           Shared owner address; env: ASSET_TOKEN_OWNER
  --fee-wallet <address>      Shared fee wallet address; env: ASSET_TOKEN_FEE_WALLET
  --confirmations <n>         Blocks to wait per deployment (default: 1)
  --help                      Show this text

Required project secrets for --broadcast:
  CONFIRM_MAINNET=1           Confirms this is a real mainnet deployment.
  DEPLOYER_PRIVATE_KEY        Funded deployer key. Do not pass it on the command line.
  MAINNET_RPC_URLS            JSON keyed by chain id: {"1":"https://...","137":"...","8453":"...","42161":"..."}
  TATUM_API_KEY               Required when any RPC URL uses a Tatum host; sent as
                              x-api-key (Tatum returns HTTP 402 without it).

Before any transaction on each chain, --broadcast checks CONFIRM_MAINNET, the
RPC chain id, the deployer balance and the gas estimate. A failed check stops
the deploy before that chain sends a transaction.
`;

function usageError(message) {
  return new Error(message);
}

function nonZeroAddress(value, label) {
  if (typeof value !== "string" || !isAddress(value)) {
    throw usageError(`${label} is not a valid EVM address`);
  }
  const address = getAddress(value);
  if (BigInt(address) === 0n) throw usageError(`${label} is the zero address`);
  return address;
}

function parseConfig(argv = process.argv.slice(2), env = process.env) {
  if (argv.includes("--help") || argv.includes("-h")) {
    return { help: true };
  }

  const values = new Map();
  let dryRun = false;
  let broadcast = false;
  const valueFlags = new Set(["--owner", "--fee-wallet", "--out", "--record", "--confirmations"]);

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--broadcast") {
      broadcast = true;
    } else if (valueFlags.has(arg)) {
      const next = argv[index + 1];
      if (next === undefined || next.startsWith("--")) {
        throw usageError(`Missing value for ${arg}`);
      }
      values.set(arg, next);
      index += 1;
    } else if (arg.startsWith("--")) {
      throw usageError(`Unknown option ${arg}`);
    } else {
      throw usageError(`Unexpected argument ${arg}`);
    }
  }

  if (dryRun && broadcast) {
    throw usageError("Use either --dry-run or --broadcast, not both");
  }
  const mode = broadcast ? "broadcast" : "dry-run";

  if (mode === "dry-run" && values.has("--record")) {
    throw usageError("--record is only allowed with --broadcast");
  }
  if (mode === "broadcast" && values.has("--out")) {
    throw usageError("--out is only allowed with --dry-run");
  }

  let recordPath = values.get("--record") ?? null;
  if (mode === "broadcast" && !recordPath) {
    throw usageError("Missing --record for --broadcast");
  }

  let outPath = values.get("--out") ?? null;
  if (outPath !== null && outPath.trim() === "") {
    throw usageError("--out must not be empty");
  }

  const confirmationsRaw = values.get("--confirmations") ?? "1";
  if (!/^\d+$/.test(confirmationsRaw) || BigInt(confirmationsRaw) < 1n) {
    throw usageError("--confirmations must be a whole number of at least 1");
  }
  const confirmations = Number(confirmationsRaw);
  if (!Number.isSafeInteger(confirmations)) {
    throw usageError("--confirmations is too large");
  }

  const ownerFlag = values.get("--owner");
  const ownerRaw = ownerFlag ?? env.ASSET_TOKEN_OWNER;
  const owner =
    ownerRaw === undefined || ownerRaw === null || ownerRaw === ""
      ? null
      : nonZeroAddress(ownerRaw, ownerFlag !== undefined ? "--owner" : "ASSET_TOKEN_OWNER");

  const feeFlag = values.get("--fee-wallet");
  const feeRaw = feeFlag ?? env.ASSET_TOKEN_FEE_WALLET;
  const feeWallet =
    feeRaw === undefined || feeRaw === null || feeRaw === ""
      ? null
      : nonZeroAddress(
          feeRaw,
          feeFlag !== undefined ? "--fee-wallet" : "ASSET_TOKEN_FEE_WALLET",
        );

  return {
    help: false,
    mode,
    dryRun: mode === "dry-run",
    broadcast: mode === "broadcast",
    owner,
    feeWallet,
    outPath,
    recordPath,
    confirmations,
  };
}

function expectedTotalSupply(asset) {
  return INITIAL_SUPPLY * 10n ** BigInt(asset.decimals);
}

function constructorArgs(asset, owner, feeWallet) {
  return [
    asset.name,
    asset.symbol,
    asset.decimals,
    INITIAL_SUPPLY.toString(),
    owner,
    feeWallet,
  ];
}

function readDeployer(env) {
  const raw = env.DEPLOYER_PRIVATE_KEY;
  if (typeof raw !== "string" || raw.trim() === "") {
    return { address: null, wallet: null, blocker: "DEPLOYER_PRIVATE_KEY is not set" };
  }
  try {
    const wallet = new Wallet(raw.trim());
    return { address: wallet.address, wallet, blocker: null };
  } catch {
    return { address: null, wallet: null, blocker: "DEPLOYER_PRIVATE_KEY is not valid" };
  }
}

function isTatumRpcUrl(raw) {
  try {
    const host = new URL(raw).hostname.toLowerCase();
    return host === "gateway.tatum.io" || host.endsWith(".gateway.tatum.io");
  } catch {
    return false;
  }
}

function readRpcUrls(env) {
  const raw = env.MAINNET_RPC_URLS;
  const urls = new Map();
  const tatumApiKeys = new Map();
  if (typeof raw !== "string" || raw.trim() === "") {
    return { urls, tatumApiKeys, blockers: ["MAINNET_RPC_URLS is not set"] };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { urls, tatumApiKeys, blockers: ["MAINNET_RPC_URLS is not valid JSON"] };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      urls,
      tatumApiKeys,
      blockers: ["MAINNET_RPC_URLS must be a JSON object keyed by chain id"],
    };
  }

  const blockers = [];
  for (const chain of CHAIN_SPECS) {
    const key = chain.chainId.toString();
    const value = parsed[key];
    if (typeof value !== "string" || value.trim() === "") {
      blockers.push(`MAINNET_RPC_URLS is missing chain ${key}`);
      continue;
    }
    let url;
    try {
      url = new URL(value.trim());
    } catch {
      blockers.push(`MAINNET_RPC_URLS chain ${key} is not a valid URL`);
      continue;
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      blockers.push(`MAINNET_RPC_URLS chain ${key} must use http or https`);
      continue;
    }
    urls.set(chain.chainId, value.trim());
    if (isTatumRpcUrl(value.trim())) {
      const rawKey = env.TATUM_API_KEY;
      if (typeof rawKey !== "string" || rawKey.trim() === "") {
        blockers.push(
          `TATUM_API_KEY is not set for the Tatum RPC URL on chain ${key} (HTTP 402 without a key); set TATUM_API_KEY or use another RPC URL`,
        );
      } else {
        tatumApiKeys.set(chain.chainId, rawKey.trim());
      }
    }
  }
  return { urls, tatumApiKeys, blockers };
}

function resolveAddressInput(raw, envName, flagName, blockers) {
  if (typeof raw !== "string" || raw.trim() === "") {
    blockers.push(`${envName} (or ${flagName}) is not set`);
    return null;
  }
  try {
    return nonZeroAddress(raw.trim(), envName);
  } catch (error) {
    blockers.push(error.message);
    return null;
  }
}

function contractRecord(buildRecord) {
  return {
    name: "AssetToken",
    source: buildRecord.source,
    buildRecord: "contracts/AssetToken.build.json",
    compiler: buildRecord.compiler,
    sourceSha256: buildRecord.sourceSha256,
    creationBytecodeKeccak256: buildRecord.creationBytecodeKeccak256,
    runtimeBytecodeKeccak256: buildRecord.runtimeBytecodeKeccak256,
    creationBytes: buildRecord.creationBytes,
    runtimeBytes: buildRecord.runtimeBytes,
  };
}

function buildManifest({
  env = {},
  owner = null,
  feeWallet = null,
  record = null,
} = {}) {
  const buildRecord = record ?? readBuildRecord();
  const blockers = [];

  const deployer = readDeployer(env);
  if (deployer.blocker) blockers.push(deployer.blocker);

  const rpc = readRpcUrls(env);
  blockers.push(...rpc.blockers);

  const ownerValue =
    owner !== null && owner !== undefined
      ? owner
      : env.ASSET_TOKEN_OWNER;
  const feeValue =
    feeWallet !== null && feeWallet !== undefined
      ? feeWallet
      : env.ASSET_TOKEN_FEE_WALLET;

  const resolvedOwner = resolveAddressInput(
    ownerValue,
    "ASSET_TOKEN_OWNER",
    "--owner",
    blockers,
  );
  const resolvedFeeWallet = resolveAddressInput(
    feeValue,
    "ASSET_TOKEN_FEE_WALLET",
    "--fee-wallet",
    blockers,
  );

  const ready = blockers.length === 0;
  const deployments = [];
  for (const chain of CHAIN_SPECS) {
    for (const asset of ASSET_SPECS) {
      deployments.push({
        id: `${chain.chainId}:${asset.asset}`,
        chainId: chain.chainId.toString(),
        chainName: chain.name,
        contract: "AssetToken",
        asset: asset.asset,
        name: asset.name,
        symbol: asset.symbol,
        decimals: asset.decimals,
        initialSupply: INITIAL_SUPPLY.toString(),
        totalSupply: expectedTotalSupply(asset).toString(),
        owner: resolvedOwner,
        feeWallet: resolvedFeeWallet,
        constructorArgs: constructorArgs(asset, resolvedOwner, resolvedFeeWallet),
        status: ready ? "ready" : "blocked",
      });
    }
  }

  return {
    schema: "fiatlord.mainnet-asset-tokens.dry-run.v1",
    mode: "dry-run",
    broadcasted: false,
    readyToBroadcast: ready,
    notice: NOTICE,
    requiredSecrets: [...REQUIRED_SECRETS],
    requiredAddresses: [...REQUIRED_ADDRESSES],
    deployer: deployer.address,
    owner: resolvedOwner,
    feeWallet: resolvedFeeWallet,
    blockers,
    summary: {
      chains: CHAIN_SPECS.length,
      assets: ASSET_SPECS.length,
      deployments: deployments.length,
      ready: ready ? deployments.length : 0,
      blocked: ready ? 0 : deployments.length,
    },
    contract: contractRecord(buildRecord),
    chains: CHAIN_SPECS.map((chain) => ({
      chainId: chain.chainId.toString(),
      name: chain.name,
    })),
    assets: ASSET_SPECS.map((asset) => ({
      asset: asset.asset,
      name: asset.name,
      symbol: asset.symbol,
      decimals: asset.decimals,
      initialSupply: INITIAL_SUPPLY.toString(),
      totalSupply: expectedTotalSupply(asset).toString(),
    })),
    deployments,
  };
}

function writeJsonFile(filePath, value) {
  const resolved = path.resolve(filePath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  fs.writeFileSync(resolved, JSON.stringify(value, null, 2) + "\n");
}

function safeErrorMessage(error) {
  const text =
    error && typeof error === "object" && error.message
      ? String(error.message)
      : String(error);
  return text.replace(/https?:\/\/[^\s)"']+/g, "<rpc>");
}

function makeProvider(rpcUrl, tatumApiKey = null) {
  const request = new FetchRequest(rpcUrl);
  const key = typeof tatumApiKey === "string" ? tatumApiKey.trim() : "";
  if (key !== "") {
    request.setHeader("x-api-key", key);
  }
  return new JsonRpcProvider(request, undefined, { cacheTimeout: -1 });
}

async function deployChain({
  chain,
  provider,
  wallet,
  build,
  owner,
  feeWallet,
  confirmations = 1,
  onDeployed = null,
  env = process.env,
}) {
  let network;
  try {
    network = await provider.getNetwork();
  } catch (error) {
    throw new Error(`cannot read chain from the RPC endpoint: ${safeErrorMessage(error)}`);
  }
  if (network.chainId !== chain.chainId) {
    throw new Error(
      `RPC chain id ${network.chainId} does not match expected chain ${chain.chainId}`,
    );
  }

  const balance = await provider.getBalance(wallet.address);
  if (balance === 0n) {
    throw new Error(`deployer ${wallet.address} has no native balance on chain ${chain.chainId}`);
  }

  const factory = new ContractFactory(
    build.compiled.abi,
    `0x${build.creation}`,
    wallet,
  );

  const feeData = await provider.getFeeData();
  const gasPrice = feeData.maxFeePerGas ?? feeData.gasPrice;
  let totalGas = 0n;
  for (const asset of ASSET_SPECS) {
    const deployTx = await factory.getDeployTransaction(
      ...constructorArgs(asset, owner, feeWallet),
    );
    const gas = await provider.estimateGas({
      from: wallet.address,
      data: deployTx.data,
    });
    totalGas += gas;
  }
  if (gasPrice !== null && gasPrice !== undefined) {
    const estimatedCost = totalGas * gasPrice;
    if (balance < estimatedCost) {
      throw new Error(
        `deployer balance ${balance} is below estimated deployment cost ${estimatedCost} on chain ${chain.chainId}`,
      );
    }
  }

  // Mainnet gate: CONFIRM_MAINNET, chain id, gas estimate and balance must
  // all pass before any create transaction on this chain is sent.
  await runPreflight({
    chainId: chain.chainId,
    provider,
    deployer: wallet.address,
    gasUnits: totalGas,
    env,
  });

  const deployed = [];
  for (const asset of ASSET_SPECS) {
    const contract = await factory.deploy(...constructorArgs(asset, owner, feeWallet));
    const tx = contract.deploymentTransaction();
    if (!tx) throw new Error(`no deployment transaction for ${asset.symbol}`);
    const receipt = await tx.wait(confirmations);
    if (!receipt || receipt.status !== 1) {
      throw new Error(`deployment transaction ${tx.hash} for ${asset.symbol} did not succeed`);
    }

    const address = await contract.getAddress();
    const code = await provider.getCode(address);
    if (code === "0x") throw new Error(`no contract code at ${address} after deployment`);
    const runtimeHash = keccak256(code).toLowerCase();
    if (runtimeHash !== build.record.runtimeBytecodeKeccak256.toLowerCase()) {
      throw new Error(
        `deployed runtime hash ${runtimeHash} does not match pinned build ${build.record.runtimeBytecodeKeccak256}`,
      );
    }

    const token = new Contract(address, build.compiled.abi, provider);
    const expectedSupply = expectedTotalSupply(asset);
    const deployedName = await token.name();
    const deployedSymbol = await token.symbol();
    const deployedDecimals = await token.decimals();
    const deployedSupply = await token.totalSupply();
    const deployedOwner = getAddress(await token.owner());
    const deployedFeeWallet = getAddress(await token.feeWallet());
    const ownerBalance = await token.balanceOf(owner);

    if (deployedName !== asset.name) throw new Error(`${asset.symbol} name mismatch`);
    if (deployedSymbol !== asset.symbol) throw new Error(`${asset.symbol} symbol mismatch`);
    if (BigInt(deployedDecimals) !== BigInt(asset.decimals)) {
      throw new Error(`${asset.symbol} decimals mismatch`);
    }
    if (deployedSupply !== expectedSupply) throw new Error(`${asset.symbol} supply mismatch`);
    if (deployedOwner !== getAddress(owner)) throw new Error(`${asset.symbol} owner mismatch`);
    if (deployedFeeWallet !== getAddress(feeWallet)) {
      throw new Error(`${asset.symbol} fee wallet mismatch`);
    }
    if (ownerBalance !== expectedSupply) {
      throw new Error(`${asset.symbol} owner balance mismatch`);
    }

    const entry = {
      chainId: chain.chainId.toString(),
      chainName: chain.name,
      asset: asset.asset,
      name: asset.name,
      symbol: asset.symbol,
      decimals: asset.decimals,
      initialSupply: INITIAL_SUPPLY.toString(),
      totalSupply: expectedSupply.toString(),
      owner: getAddress(owner),
      feeWallet: getAddress(feeWallet),
      address,
      transactionHash: tx.hash,
      blockNumber: receipt.blockNumber,
      runtimeBytecodeKeccak256: runtimeHash,
    };
    deployed.push(entry);
    if (onDeployed) await onDeployed(entry);
  }
  return deployed;
}

async function main(argv = process.argv.slice(2), env = process.env, runtime = {}) {
  const config = parseConfig(argv, env);
  if (config.help) {
    console.log(USAGE);
    return null;
  }

  const build = runtime.build ?? compileVerified();
  const manifest = buildManifest({
    env,
    owner: config.owner,
    feeWallet: config.feeWallet,
    record: build.record,
  });

  if (config.mode === "dry-run") {
    if (config.outPath) writeJsonFile(config.outPath, manifest);
    console.log("AssetToken dry run; no transaction sent");
    console.log(`  deployments ${manifest.summary.deployments}`);
    console.log(`  ready       ${manifest.readyToBroadcast ? "yes" : "no"}`);
    if (manifest.deployer) console.log(`  deployer    ${manifest.deployer}`);
    if (manifest.blockers.length) {
      console.log(`  blockers    ${manifest.blockers.join("; ")}`);
    }
    if (config.outPath) console.log(`  manifest    ${config.outPath}`);
    return manifest;
  }

  if (!manifest.readyToBroadcast) {
    throw new Error(`cannot broadcast: ${manifest.blockers.join("; ")}`);
  }
  if (!config.recordPath) throw new Error("Missing --record for --broadcast");
  if (fs.existsSync(config.recordPath)) {
    throw new Error(`record path already exists: ${config.recordPath}`);
  }
  requireConfirmMainnet(env);

  const deployer = readDeployer(env);
  if (!deployer.wallet) {
    throw new Error(`cannot broadcast: ${deployer.blocker ?? "DEPLOYER_PRIVATE_KEY is not valid"}`);
  }
  const rpc = readRpcUrls(env);
  if (rpc.blockers.length) {
    throw new Error(`cannot broadcast: ${rpc.blockers.join("; ")}`);
  }
  if (!manifest.owner || !manifest.feeWallet) {
    throw new Error("cannot broadcast: shared owner or fee wallet is missing");
  }

  const record = {
    schema: "fiatlord.mainnet-asset-tokens.record.v1",
    contract: "AssetToken",
    broadcasted: true,
    deployer: deployer.wallet.address,
    owner: manifest.owner,
    feeWallet: manifest.feeWallet,
    build: {
      source: build.record.source,
      compiler: build.record.compiler,
      sourceSha256: build.record.sourceSha256,
      creationBytecodeKeccak256: build.record.creationBytecodeKeccak256,
      runtimeBytecodeKeccak256: build.record.runtimeBytecodeKeccak256,
    },
    deployments: [],
  };

  for (const chain of CHAIN_SPECS) {
    const provider = makeProvider(
      rpc.urls.get(chain.chainId),
      rpc.tatumApiKeys.get(chain.chainId) ?? null,
    );
    try {
      console.log(`chain ${chain.chainId} (${chain.name}) deployment starting`);
      await deployChain({
        chain,
        provider,
        wallet: deployer.wallet.connect(provider),
        build,
        owner: manifest.owner,
        feeWallet: manifest.feeWallet,
        confirmations: config.confirmations,
        env,
        onDeployed: (entry) => {
          record.deployments.push(entry);
          writeJsonFile(config.recordPath, record);
          console.log(
            `  ${chain.name} ${entry.symbol} ${entry.address} ${entry.transactionHash}`,
          );
        },
      });
    } catch (error) {
      throw new Error(
        `chain ${chain.chainId} (${chain.name}) failed: ${safeErrorMessage(error)}`,
      );
    } finally {
      provider.destroy();
    }
  }

  console.log(`AssetToken deployment complete; ${record.deployments.length} tokens deployed`);
  return record;
}

if (require.main === module) {
  main().catch((error) => {
    console.error(safeErrorMessage(error));
    process.exit(1);
  });
}

module.exports = {
  ASSET_SPECS,
  CHAIN_SPECS,
  INITIAL_SUPPLY,
  NOTICE,
  REQUIRED_ADDRESSES,
  REQUIRED_SECRETS,
  USAGE,
  buildManifest,
  constructorArgs,
  deployChain,
  expectedTotalSupply,
  isTatumRpcUrl,
  main,
  makeProvider,
  nonZeroAddress,
  parseConfig,
  readDeployer,
  readRpcUrls,
  safeErrorMessage,
  writeJsonFile,
};
