// Preflight check for mainnet deployments.
//
//   CONFIRM_MAINNET=1 DEPLOYER_PRIVATE_KEY=0x... \
//   ARBITRUM_ONE_RPC_URL=https://... \
//   node preflight-mainnet.cjs --chain-id 42161 --gas-units 2000000
//
//   CONFIRM_MAINNET=1 DEPLOYER_PRIVATE_KEY=0x... \
//   MAINNET_RPC_URLS='{"1":"https://..."}' \
//   node preflight-mainnet.cjs --chain-id 1 --data 0x6080...
//
// The gate runs before a mainnet deploy sends a transaction. It checks, in
// order:
//   1. CONFIRM_MAINNET is exactly "1". Nothing else runs without it.
//   2. DEPLOYER_PRIVATE_KEY is a valid key. The key is read from the
//      environment only and is never printed or written to a file.
//   3. The RPC answers with the expected chain id.
//   4. Gas can be estimated (from --data, or a positive --gas-units value).
//   5. The deployer holds enough native balance to pay the gas estimate.
//
// Errors name the failed check and never include the private key or RPC URL.
// The deploy scripts call runPreflight() inside their broadcast path, so a
// direct call cannot skip the gate. Dry-run never calls this script.

const {
  FetchRequest,
  JsonRpcProvider,
  Wallet,
  formatEther,
  getAddress,
  isAddress,
} = require("ethers");

const TATUM_ARBITRUM_URL = "https://arbitrum-one-mainnet.gateway.tatum.io";

const USAGE = `Usage:
  node preflight-mainnet.cjs --chain-id <id> (--data <hex> | --gas-units <n>) [options]

Options:
  --chain-id <id>    Expected mainnet chain id, e.g. 42161 for Arbitrum One
  --gas-units <n>    Total gas units the deploy will use
  --data <hex>       Deployment bytecode; estimates gas from it instead of --gas-units
  --to <address>     Optional recipient for --data (default: contract creation)
  --rpc-url <url>    RPC endpoint; env: MAINNET_RPC_URLS[chain-id],
                     ARBITRUM_ONE_RPC_URL (42161), or the default Tatum
                     Arbitrum One gateway for chain 42161
  --help             Show this text

Required environment:
  CONFIRM_MAINNET=1           Must be exactly 1 or the check refuses to run
  DEPLOYER_PRIVATE_KEY        Funded deployer key; read from env only
  TATUM_API_KEY               Required for the Tatum Arbitrum gateway; sent as
                              x-api-key (the gateway returns HTTP 402 without it)
`;

function requireConfirmMainnet(env = process.env) {
  const value = env.CONFIRM_MAINNET;
  if (typeof value !== "string" || value.trim() !== "1") {
    throw new Error(
      "CONFIRM_MAINNET must be set to 1 before a mainnet deployment can run",
    );
  }
}

function readDeployer(env = process.env) {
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

function safeErrorMessage(error) {
  const text =
    error && typeof error === "object" && error.message
      ? String(error.message)
      : String(error);
  return text.replace(/https?:\/\/[^\s)"']+/g, "<rpc>");
}

function parseConfig(argv = process.argv.slice(2), env = process.env) {
  if (argv.includes("--help") || argv.includes("-h")) return { help: true };

  const values = new Map();
  const valueFlags = new Set(["--chain-id", "--gas-units", "--data", "--to", "--rpc-url"]);
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!valueFlags.has(arg)) {
      throw new Error(arg.startsWith("--") ? `Unknown option ${arg}` : `Unexpected argument ${arg}`);
    }
    const next = argv[index + 1];
    if (next === undefined || next.startsWith("--")) {
      throw new Error(`Missing value for ${arg}`);
    }
    if (values.has(arg)) throw new Error(`Option given twice: ${arg}`);
    values.set(arg, next);
    index += 1;
  }

  const chainIdRaw = values.get("--chain-id");
  if (chainIdRaw === undefined || !/^\d+$/.test(chainIdRaw) || BigInt(chainIdRaw) <= 0n) {
    throw new Error("--chain-id must be a positive whole number");
  }
  const chainId = BigInt(chainIdRaw);

  let gasUnits = null;
  const gasRaw = values.get("--gas-units");
  if (gasRaw !== undefined) {
    if (!/^\d+$/.test(gasRaw) || BigInt(gasRaw) <= 0n) {
      throw new Error("--gas-units must be a positive whole number");
    }
    gasUnits = BigInt(gasRaw);
  }

  const data = values.get("--data") ?? null;
  if (data !== null && !/^0x[0-9a-fA-F]+$/.test(data)) {
    throw new Error("--data must be 0x-prefixed hex");
  }
  if (data === null && gasUnits === null) {
    throw new Error("--data or --gas-units is required to check the gas estimate");
  }

  const to = values.get("--to") ?? null;
  if (to !== null && (typeof to !== "string" || !isAddress(to))) {
    throw new Error("--to is not a valid EVM address");
  }

  const rpcUrl = values.get("--rpc-url") ?? null;
  if (rpcUrl !== null && rpcUrl.trim() === "") {
    throw new Error("--rpc-url must not be empty");
  }

  return { help: false, chainId, gasUnits, data, to, rpcUrl, env };
}

function resolveRpc(config, env = process.env) {
  const blockers = [];
  let url = null;
  let source = null;
  let tatumApiKey = null;
  const chainKey = config.chainId.toString();

  let rpcJsonMissingChain = false;
  if (config.rpcUrl) {
    url = config.rpcUrl.trim();
    source = "--rpc-url";
  } else if (typeof env.MAINNET_RPC_URLS === "string" && env.MAINNET_RPC_URLS.trim() !== "") {
    let parsed;
    try {
      parsed = JSON.parse(env.MAINNET_RPC_URLS);
    } catch {
      blockers.push("MAINNET_RPC_URLS is not valid JSON");
    }
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const value = parsed[chainKey];
      if (typeof value === "string" && value.trim() !== "") {
        url = value.trim();
        source = `MAINNET_RPC_URLS.${chainKey}`;
      } else {
        rpcJsonMissingChain = true;
      }
    }
  }

  if (
    url === null &&
    chainKey === "42161" &&
    typeof env.ARBITRUM_ONE_RPC_URL === "string" &&
    env.ARBITRUM_ONE_RPC_URL.trim() !== ""
  ) {
    url = env.ARBITRUM_ONE_RPC_URL.trim();
    source = "ARBITRUM_ONE_RPC_URL";
  }

  if (url === null && chainKey === "42161") {
    url = TATUM_ARBITRUM_URL;
    source = "default Tatum Arbitrum gateway";
  }

  if (url === null) {
    if (blockers.length === 0) {
      blockers.push(
        rpcJsonMissingChain
          ? `MAINNET_RPC_URLS is missing chain ${chainKey}`
          : `no RPC URL for chain ${chainKey} (set --rpc-url or MAINNET_RPC_URLS)`,
      );
    }
    return { url: null, source: null, tatumApiKey: null, blockers };
  }

  let parsedUrl;
  try {
    parsedUrl = new URL(url);
  } catch {
    blockers.push(`${source} is not a valid URL`);
    return { url: null, source, tatumApiKey: null, blockers };
  }
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    blockers.push(`${source} must use http or https`);
    return { url: null, source, tatumApiKey: null, blockers };
  }

  const isTatumArbitrumGateway =
    chainKey === "42161" && url.replace(/\/+$/, "") === TATUM_ARBITRUM_URL;
  if (isTatumArbitrumGateway) {
    if (typeof env.TATUM_API_KEY === "string" && env.TATUM_API_KEY.trim() !== "") {
      tatumApiKey = env.TATUM_API_KEY.trim();
    } else {
      blockers.push(
        "TATUM_API_KEY is not set for the Tatum Arbitrum gateway (HTTP 402 without a key); set TATUM_API_KEY or use another RPC URL",
      );
    }
  }
  return { url, source, tatumApiKey, blockers };
}

function makeProvider(rpcUrl, tatumApiKey = null) {
  const request = new FetchRequest(rpcUrl);
  const key = typeof tatumApiKey === "string" ? tatumApiKey.trim() : "";
  if (key !== "") {
    request.setHeader("x-api-key", key);
  }
  return new JsonRpcProvider(request, undefined, { cacheTimeout: -1 });
}

async function runPreflight({
  chainId,
  provider,
  deployer,
  env = process.env,
  gasUnits = null,
  estimateGas = null,
} = {}) {
  requireConfirmMainnet(env);

  if (chainId === undefined || chainId === null) {
    throw new Error("expected chain id is required");
  }
  const expected = BigInt(chainId);
  if (typeof deployer !== "string" || !isAddress(deployer)) {
    throw new Error("deployer is not a valid EVM address");
  }
  const deployerAddress = getAddress(deployer);

  let network;
  try {
    network = await provider.getNetwork();
  } catch (error) {
    throw new Error(`cannot read chain from the RPC endpoint: ${safeErrorMessage(error)}`);
  }
  if (network.chainId !== expected) {
    throw new Error(
      `RPC chain id ${network.chainId} does not match expected chain ${expected}`,
    );
  }

  let gas;
  if (typeof estimateGas === "function") {
    try {
      gas = BigInt(await estimateGas());
    } catch (error) {
      throw new Error(`cannot estimate gas on chain ${expected}: ${safeErrorMessage(error)}`);
    }
  } else if (gasUnits !== null && gasUnits !== undefined) {
    gas = BigInt(gasUnits);
  } else {
    throw new Error("gas estimate is required");
  }
  if (gas <= 0n) {
    throw new Error(`gas estimate must be a positive integer on chain ${expected}`);
  }

  let feeData;
  try {
    feeData = await provider.getFeeData();
  } catch (error) {
    throw new Error(`cannot read the gas price on chain ${expected}: ${safeErrorMessage(error)}`);
  }
  const gasPrice = feeData.maxFeePerGas ?? feeData.gasPrice;
  if (gasPrice === null || gasPrice === undefined) {
    throw new Error(`RPC did not return a gas price on chain ${expected}`);
  }
  const gasPriceBig = BigInt(gasPrice);
  const estimatedCost = gas * gasPriceBig;

  const balance = await provider.getBalance(deployerAddress);
  if (balance === 0n) {
    throw new Error(`deployer ${deployerAddress} has no native balance on chain ${expected}`);
  }
  if (balance < estimatedCost) {
    throw new Error(
      `deployer balance ${balance} wei is below estimated cost ${estimatedCost} wei on chain ${expected}`,
    );
  }

  return {
    ok: true,
    chainId: expected.toString(),
    deployer: deployerAddress,
    balance: balance.toString(),
    gasUnits: gas.toString(),
    gasPrice: gasPriceBig.toString(),
    estimatedCost: estimatedCost.toString(),
  };
}

async function main(argv = process.argv.slice(2), env = process.env, runtime = {}) {
  const config = parseConfig(argv, env);
  if (config.help) {
    console.log(USAGE);
    return null;
  }

  // Refuse before reading the key or contacting any RPC.
  requireConfirmMainnet(env);

  const deployer = readDeployer(env);
  if (!deployer.wallet) throw new Error(deployer.blocker);

  const rpc = resolveRpc(config, env);
  if (rpc.blockers.length) throw new Error(rpc.blockers.join("; "));

  const provider = runtime.provider ?? makeProvider(rpc.url, rpc.tatumApiKey);
  try {
    const summary = await runPreflight({
      chainId: config.chainId,
      provider,
      deployer: deployer.address,
      env,
      gasUnits: config.gasUnits,
      estimateGas:
        config.data !== null
          ? () =>
              provider.estimateGas({
                from: deployer.address,
                ...(config.to ? { to: config.to } : {}),
                data: config.data,
              })
          : null,
    });
    console.log("Mainnet preflight PASS");
    console.log(`  chain       ${summary.chainId}`);
    console.log(`  deployer    ${summary.deployer}`);
    console.log(`  balance     ${formatEther(summary.balance)} native`);
    console.log(`  gas         ${summary.gasUnits}`);
    console.log(`  gas price   ${summary.gasPrice} wei`);
    console.log(`  max cost    ${formatEther(summary.estimatedCost)} native`);
    console.log("  confirmed   CONFIRM_MAINNET=1");
    return summary;
  } finally {
    if (!runtime.provider) provider.destroy();
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(safeErrorMessage(error));
    process.exit(1);
  });
}

module.exports = {
  TATUM_ARBITRUM_URL,
  USAGE,
  main,
  makeProvider,
  parseConfig,
  readDeployer,
  requireConfirmMainnet,
  resolveRpc,
  runPreflight,
  safeErrorMessage,
};
