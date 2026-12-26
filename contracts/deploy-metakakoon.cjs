// Deploy MetaKakoon.sol to Arbitrum One.
//
//   node deploy-metakakoon.cjs [--dry-run] [constructor options]
//   node deploy-metakakoon.cjs --broadcast --record <path> [constructor options]
//
// Dry-run is the default. It compiles the source, verifies it against the
// pinned hashes in MetaKakoon.build.json, checks the constructor values and
// stops. It never connects to an RPC endpoint and never needs a private key.
//
// Constructor values come from flags first, then environment variables:
//   --name <text>            METAKAKOON_NAME
//   --symbol <text>          METAKAKOON_SYMBOL
//   --fee-wallet <address>   METAKAKOON_FEE_WALLET
//   --treasury <address>     METAKAKOON_TREASURY
//   --liquidity <address>    METAKAKOON_LIQUIDITY
//   --admins <a1,...,a9>     METAKAKOON_ADMINS (nine addresses, comma separated)
//   --epoch <unix|YYYY-MM-DD> METAKAKOON_EPOCH (1 January 00:00 UTC, not future)
//   --rpc-url <url>          ARBITRUM_ONE_RPC_URL, MAINNET_RPC_URLS key "42161",
//                            or the default Tatum Arbitrum One gateway
//
// --broadcast also needs the project secret DEPLOYER_PRIVATE_KEY, a new
// --record path and CONFIRM_MAINNET=1. Before any transaction, the broadcast
// path runs preflight-mainnet.cjs: it checks CONFIRM_MAINNET, the RPC chain id,
// the deployer balance and the gas estimate. The default RPC is the Tatum
// Arbitrum One gateway. TATUM_API_KEY is required for that gateway and is sent
// as the x-api-key header; without it the deploy stops with a clear blocker.
// No key is ever read from or written to a file by this script, and the record
// never contains a key or an RPC URL.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const solc = require('solc');
const { requireConfirmMainnet, runPreflight } = require("./preflight-mainnet.cjs");
const {
  Contract,
  ContractFactory,
  FetchRequest,
  Interface,
  JsonRpcProvider,
  Wallet,
  getAddress,
  isAddress,
  keccak256,
} = require('ethers');

const SOURCE = path.join(__dirname, 'MetaKakoon.sol');
const RECORD = path.join(__dirname, 'MetaKakoon.build.json');
const RECORD_RELATIVE = 'contracts/MetaKakoon.build.json';

const CHAIN = Object.freeze({ chainId: 42161n, name: 'Arbitrum One' });
const TATUM_ARBITRUM_URL = 'https://arbitrum-one-mainnet.gateway.tatum.io';
const MAX_RUNTIME_BYTES = 24576; // EIP-170 deployed code size limit
const ADMIN_COUNT = 9;

const USAGE = `Usage:
  node deploy-metakakoon.cjs [--dry-run] [options]
  node deploy-metakakoon.cjs --broadcast --record <path> [options]

Dry-run never connects to an RPC endpoint and never sends a transaction.

Options:
  --dry-run                   Verify the build and check the inputs (default)
  --broadcast                 Send one MetaKakoon deployment on Arbitrum One
  --record <path>             New JSON file for the deployment record (--broadcast only)
  --out <path>                Write the dry-run manifest JSON (--dry-run only)
  --confirmations <n>         Blocks to wait for the deployment (default: 1)
  --name <text>               Token name; env: METAKAKOON_NAME
  --symbol <text>             Token symbol; env: METAKAKOON_SYMBOL
  --fee-wallet <address>      Fee wallet; env: METAKAKOON_FEE_WALLET
  --treasury <address>        Treasury; env: METAKAKOON_TREASURY
  --liquidity <address>       Liquidity seat; env: METAKAKOON_LIQUIDITY
  --admins <a1,...,a9>        Nine admin addresses; env: METAKAKOON_ADMINS
  --epoch <unix|YYYY-MM-DD>   1 January 00:00 UTC anchor; env: METAKAKOON_EPOCH
  --rpc-url <url>             Arbitrum One RPC; env: ARBITRUM_ONE_RPC_URL or MAINNET_RPC_URLS.42161
                              Default: https://arbitrum-one-mainnet.gateway.tatum.io
  --help                      Show this text

Required project secrets for --broadcast:
  CONFIRM_MAINNET=1           Confirms this is a real mainnet deployment.
  DEPLOYER_PRIVATE_KEY        Funded deployer key. Never pass it on the command line.
  TATUM_API_KEY               Required for the Tatum Arbitrum gateway; sent as
                              x-api-key (the gateway returns HTTP 402 without it).

Before any transaction, --broadcast checks CONFIRM_MAINNET, the RPC chain id,
the deployer balance and the gas estimate. A failed check stops the deploy.
`;

const CONSTRUCTOR_FLAGS = Object.freeze([
  ['--name', 'name', 'METAKAKOON_NAME', 'text'],
  ['--symbol', 'symbol', 'METAKAKOON_SYMBOL', 'text'],
  ['--fee-wallet', 'feeWallet', 'METAKAKOON_FEE_WALLET', 'address'],
  ['--treasury', 'treasury', 'METAKAKOON_TREASURY', 'address'],
  ['--liquidity', 'liquidity', 'METAKAKOON_LIQUIDITY', 'address'],
  ['--admins', 'admins', 'METAKAKOON_ADMINS', 'admins'],
  ['--epoch', 'epoch', 'METAKAKOON_EPOCH', 'epoch'],
]);

function usageError(message) {
  return new Error(message);
}

function nonZeroAddress(value, label) {
  if (typeof value !== 'string' || !isAddress(value)) {
    throw usageError(`${label} is not a valid EVM address`);
  }
  const address = getAddress(value);
  if (BigInt(address) === 0n) throw usageError(`${label} is the zero address`);
  return address;
}

function parseAdmins(raw, label) {
  const parts = String(raw)
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (parts.length !== ADMIN_COUNT) {
    throw usageError(`${label} must list exactly ${ADMIN_COUNT} comma-separated addresses, got ${parts.length}`);
  }
  const admins = parts.map((part, index) => nonZeroAddress(part, `${label}[${index}]`));
  const seen = new Set();
  for (const admin of admins) {
    const key = admin.toLowerCase();
    if (seen.has(key)) throw usageError(`${label} repeats admin ${admin}`);
    seen.add(key);
  }
  return admins;
}

function parseEpoch(raw, label) {
  const text = String(raw).trim();
  let seconds;
  if (/^\d+$/.test(text)) {
    seconds = BigInt(text);
  } else if (/^\d{4}-\d{2}-\d{2}$/.test(text)) {
    const [year, month, day] = text.split('-').map(Number);
    const millis = Date.UTC(year, month - 1, day);
    const date = new Date(millis);
    if (
      date.getUTCFullYear() !== year ||
      date.getUTCMonth() !== month - 1 ||
      date.getUTCDate() !== day
    ) {
      throw usageError(`${label} is not a valid calendar date`);
    }
    seconds = BigInt(Math.floor(millis / 1000));
  } else {
    throw usageError(`${label} must be unix seconds or YYYY-MM-DD`);
  }
  if (seconds <= 0n) throw usageError(`${label} must be positive`);
  // The contract requires the anchor to be 00:00 UTC on 1 January of its year.
  const year = Number(seconds / (365n * 24n * 3600n)) + 1970;
  let anchorYear = year;
  for (let candidate = Math.max(1970, year - 2); candidate <= year + 2; candidate += 1) {
    if (BigInt(Date.UTC(candidate, 0, 1) / 1000) === seconds) {
      anchorYear = candidate;
      break;
    }
  }
  if (BigInt(Date.UTC(anchorYear, 0, 1) / 1000) !== seconds) {
    throw usageError(`${label} must be 00:00 UTC on 1 January (got ${seconds})`);
  }
  return { seconds, iso: `${anchorYear}-01-01T00:00:00Z` };
}

function parseConfig(argv = process.argv.slice(2), env = process.env) {
  if (argv.includes('--help') || argv.includes('-h')) {
    return { help: true };
  }

  const values = new Map();
  let dryRun = false;
  let broadcast = false;
  const valueFlags = new Set([
    '--record',
    '--out',
    '--confirmations',
    '--rpc-url',
    ...CONSTRUCTOR_FLAGS.map(([flag]) => flag),
  ]);

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg === '--broadcast') {
      broadcast = true;
    } else if (valueFlags.has(arg)) {
      const next = argv[index + 1];
      if (next === undefined || next.startsWith('--')) {
        throw usageError(`Missing value for ${arg}`);
      }
      values.set(arg, next);
      index += 1;
    } else if (arg.startsWith('--')) {
      throw usageError(`Unknown option ${arg}`);
    } else {
      throw usageError(`Unexpected argument ${arg}`);
    }
  }

  if (dryRun && broadcast) {
    throw usageError('Use either --dry-run or --broadcast, not both');
  }
  const mode = broadcast ? 'broadcast' : 'dry-run';

  if (mode === 'dry-run' && values.has('--record')) {
    throw usageError('--record is only allowed with --broadcast');
  }
  if (mode === 'broadcast' && values.has('--out')) {
    throw usageError('--out is only allowed with --dry-run');
  }
  if (mode === 'broadcast' && !values.has('--record')) {
    throw usageError('Missing --record for --broadcast');
  }

  const outPath = values.get('--out') ?? null;
  if (outPath !== null && outPath.trim() === '') {
    throw usageError('--out must not be empty');
  }
  const recordPath = values.get('--record') ?? null;

  const confirmationsRaw = values.get('--confirmations') ?? '1';
  if (!/^\d+$/.test(confirmationsRaw) || BigInt(confirmationsRaw) < 1n) {
    throw usageError('--confirmations must be a whole number of at least 1');
  }
  const confirmations = Number(confirmationsRaw);
  if (!Number.isSafeInteger(confirmations)) {
    throw usageError('--confirmations is too large');
  }

  const inputs = {};
  for (const [flag, key, envName] of CONSTRUCTOR_FLAGS) {
    const raw = values.has(flag) ? values.get(flag) : env[envName];
    inputs[key] = { raw, source: values.has(flag) ? flag : envName };
  }

  const rpcFlag = values.get('--rpc-url');
  const rpcInput = {
    raw: rpcFlag ?? env.ARBITRUM_ONE_RPC_URL ?? null,
    source: rpcFlag !== undefined ? '--rpc-url' : 'ARBITRUM_ONE_RPC_URL',
  };

  return {
    help: false,
    mode,
    dryRun: mode === 'dry-run',
    broadcast: mode === 'broadcast',
    outPath,
    recordPath,
    confirmations,
    inputs,
    rpcInput,
    mainnetRpcUrls: env.MAINNET_RPC_URLS,
    tatumApiKey: env.TATUM_API_KEY,
  };
}

function compileSource() {
  const source = fs.readFileSync(SOURCE, 'utf8');
  const input = {
    language: 'Solidity',
    sources: { 'MetaKakoon.sol': { content: source } },
    settings: {
      optimizer: { enabled: false, runs: 200 },
      outputSelection: {
        '*': {
          '*': ['evm.bytecode.object', 'evm.deployedBytecode.object', 'metadata', 'abi'],
        },
      },
    },
  };
  const out = JSON.parse(solc.compile(JSON.stringify(input)));
  const errors = (out.errors || []).filter((error) => error.severity === 'error');
  if (errors.length) {
    throw new Error(errors.map((error) => error.formattedMessage).join('\n'));
  }
  const compiled = out.contracts['MetaKakoon.sol'].MetaKakoon;
  const creation = compiled.evm.bytecode.object;
  const runtime = compiled.evm.deployedBytecode.object;
  if (!creation || !runtime) throw new Error('compiler returned no bytecode');
  const runtimeBytes = runtime.length / 2;
  if (runtimeBytes > MAX_RUNTIME_BYTES) {
    throw new Error(
      `runtime bytecode is ${runtimeBytes} bytes, above the EIP-170 limit of ${MAX_RUNTIME_BYTES}`,
    );
  }
  return { source, compiled, creation, runtime, warnings: (out.errors || []).length };
}

function makeRecord({ source, compiled, creation, runtime, warnings }) {
  const metadata = JSON.parse(compiled.metadata);
  const compiler = solc.version();
  if (!compiler.startsWith('0.8.24')) {
    throw new Error(`solc ${compiler} is not the pinned 0.8.24; run npm ci`);
  }
  return {
    contract: 'MetaKakoon',
    source: 'contracts/MetaKakoon.sol',
    sourceSha256: '0x' + crypto.createHash('sha256').update(source).digest('hex'),
    compiler,
    settings: {
      optimizer: metadata.settings.optimizer.enabled,
      optimizerRuns: metadata.settings.optimizer.runs,
      evmVersion: metadata.settings.evmVersion,
      viaIR: metadata.settings.viaIR || false,
      metadataBytecodeHash: metadata.settings.metadata.bytecodeHash,
      remappings: metadata.settings.remappings || [],
    },
    creationBytecodeKeccak256: keccak256('0x' + creation),
    runtimeBytecodeKeccak256: keccak256('0x' + runtime),
    creationBytes: creation.length / 2,
    runtimeBytes: runtime.length / 2,
    warnings,
  };
}

function verifyBuild(compiled = compileSource()) {
  const fresh = makeRecord(compiled);
  if (!fs.existsSync(RECORD)) {
    throw new Error(`missing ${RECORD_RELATIVE}; run npm run build`);
  }
  const committed = JSON.parse(fs.readFileSync(RECORD, 'utf8'));
  const differing = [...new Set([...Object.keys(committed), ...Object.keys(fresh)])].filter(
    (key) => key !== 'note' && JSON.stringify(committed[key]) !== JSON.stringify(fresh[key]),
  );
  if (differing.length) {
    const details = differing
      .map((key) => `  ${key}: committed ${JSON.stringify(committed[key])}, rebuilt ${JSON.stringify(fresh[key])}`)
      .join('\n');
    throw new Error(
      `MetaKakoon build does not match ${RECORD_RELATIVE}:\n${details}\n` +
        'run npm run build and review the diff before deploying',
    );
  }
  return { ...compiled, record: committed };
}

function readRpc(config, env = process.env) {
  const blockers = [];
  let url = null;
  let source = null;

  if (typeof config.rpcInput.raw === 'string' && config.rpcInput.raw.trim() !== '') {
    url = config.rpcInput.raw.trim();
    source = config.rpcInput.source;
  } else if (typeof config.mainnetRpcUrls === 'string' && config.mainnetRpcUrls.trim() !== '') {
    let parsed;
    try {
      parsed = JSON.parse(config.mainnetRpcUrls);
    } catch {
      blockers.push('MAINNET_RPC_URLS is not valid JSON');
    }
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const value = parsed[CHAIN.chainId.toString()];
      if (typeof value === 'string' && value.trim() !== '') {
        url = value.trim();
        source = 'MAINNET_RPC_URLS.42161';
      }
    }
  }

  if (url === null) {
    url = TATUM_ARBITRUM_URL;
    source = 'default Tatum Arbitrum gateway';
  }

  let parsedUrl;
  try {
    parsedUrl = new URL(url);
  } catch {
    blockers.push(`${source} is not a valid URL`);
    return { url: null, source, tatumApiKey: null, blockers };
  }
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    blockers.push(`${source} must use http or https`);
    return { url: null, source, tatumApiKey: null, blockers };
  }

  let tatumApiKey = null;
  if (url.replace(/\/+$/, '') === TATUM_ARBITRUM_URL) {
    const rawKey = env.TATUM_API_KEY ?? config.tatumApiKey;
    if (typeof rawKey === 'string' && rawKey.trim() !== '') {
      tatumApiKey = rawKey.trim();
    } else {
      blockers.push(
        'TATUM_API_KEY is not set for the Tatum Arbitrum gateway (HTTP 402 without a key); set TATUM_API_KEY or use another RPC URL',
      );
    }
  }
  return { url, source, tatumApiKey, blockers };
}

function resolveConstructor(config, env = process.env) {
  const blockers = [];
  const resolved = {};

  for (const [flag, key, envName, kind] of CONSTRUCTOR_FLAGS) {
    const { raw, source } = config.inputs[key];
    if (raw === undefined || raw === null || String(raw).trim() === '') {
      blockers.push(`${envName} (or ${flag}) is not set`);
      resolved[key] = null;
      continue;
    }
    try {
      if (kind === 'text') {
        resolved[key] = String(raw).trim();
        if (resolved[key].length === 0) throw usageError(`${source} must not be empty`);
      } else if (kind === 'address') {
        resolved[key] = nonZeroAddress(String(raw).trim(), source === flag ? flag : envName);
      } else if (kind === 'admins') {
        resolved[key] = parseAdmins(raw, source === flag ? flag : envName);
      } else if (kind === 'epoch') {
        resolved.epoch = parseEpoch(raw, source === flag ? flag : envName);
      }
    } catch (error) {
      blockers.push(error.message);
      resolved[key] = null;
    }
  }

  if (resolved.epoch && resolved.epoch.seconds > BigInt(Math.floor(Date.now() / 1000))) {
    blockers.push(`epoch ${resolved.epoch.iso} is later than now`);
  }

  const args =
    resolved.name !== null &&
    resolved.symbol !== null &&
    resolved.feeWallet !== null &&
    resolved.treasury !== null &&
    resolved.liquidity !== null &&
    resolved.admins !== null &&
    resolved.epoch !== null
      ? [
          resolved.name,
          resolved.symbol,
          resolved.feeWallet,
          resolved.treasury,
          resolved.liquidity,
          resolved.admins,
          resolved.epoch.seconds.toString(),
        ]
      : null;

  return { resolved, args, blockers };
}

function readDeployer(env) {
  const raw = env.DEPLOYER_PRIVATE_KEY;
  if (typeof raw !== 'string' || raw.trim() === '') {
    return { address: null, wallet: null, blocker: 'DEPLOYER_PRIVATE_KEY is not set' };
  }
  try {
    const wallet = new Wallet(raw.trim());
    return { address: wallet.address, wallet, blocker: null };
  } catch {
    return { address: null, wallet: null, blocker: 'DEPLOYER_PRIVATE_KEY is not valid' };
  }
}

function buildManifest({ config, env = process.env, build = null } = {}) {
  const verified = build ?? verifyBuild();
  const blockers = [];
  const constructorValues = resolveConstructor(config, env);
  blockers.push(...constructorValues.blockers);
  const rpc = readRpc(config, env);
  blockers.push(...rpc.blockers);
  const deployer = readDeployer(env);
  if (deployer.blocker) blockers.push(deployer.blocker);

  let encodedConstructorArgs = null;
  if (constructorValues.args) {
    const iface = new Interface(verified.compiled.abi);
    encodedConstructorArgs = iface.encodeDeploy(constructorValues.args);
  }

  return {
    schema: 'fiatlord.metakakoon.deploy.v1',
    contract: 'MetaKakoon',
    chain: { chainId: CHAIN.chainId.toString(), name: CHAIN.name },
    build: {
      name: verified.record.contract,
      source: verified.record.source,
      buildRecord: RECORD_RELATIVE,
      compiler: verified.record.compiler,
      sourceSha256: verified.record.sourceSha256,
      creationBytecodeKeccak256: verified.record.creationBytecodeKeccak256,
      runtimeBytecodeKeccak256: verified.record.runtimeBytecodeKeccak256,
      creationBytes: verified.record.creationBytes,
      runtimeBytes: verified.record.runtimeBytes,
    },
    constructorArgs: constructorValues.args,
    encodedConstructorArgs,
    values: {
      name: constructorValues.resolved.name,
      symbol: constructorValues.resolved.symbol,
      feeWallet: constructorValues.resolved.feeWallet,
      treasury: constructorValues.resolved.treasury,
      liquidity: constructorValues.resolved.liquidity,
      admins: constructorValues.resolved.admins,
      epoch: constructorValues.resolved.epoch ? constructorValues.resolved.epoch.seconds.toString() : null,
      epochIso: constructorValues.resolved.epoch ? constructorValues.resolved.epoch.iso : null,
    },
    deployer: deployer.address,
    rpc: { configured: rpc.url !== null, source: rpc.source },
    readyToBroadcast: blockers.length === 0,
    blockers,
  };
}

function safeErrorMessage(error) {
  const text =
    error && typeof error === 'object' && error.message ? String(error.message) : String(error);
  return text.replace(/https?:\/\/[^\s)"']+/g, '<rpc>');
}

function writeJsonFile(filePath, value) {
  const resolved = path.resolve(filePath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  fs.writeFileSync(resolved, JSON.stringify(value, null, 2) + '\n');
}

function makeProvider(rpcUrl, tatumApiKey) {
  const request = new FetchRequest(rpcUrl);
  const key = typeof tatumApiKey === 'string' ? tatumApiKey.trim() : '';
  if (key !== '') {
    request.setHeader('x-api-key', key);
  }
  return new JsonRpcProvider(request, undefined, { cacheTimeout: -1 });
}

async function deploy({ config, env = process.env, build, manifest, provider, wallet, confirmations = 1, recordPath, log = console.log }) {
  const args = manifest.constructorArgs;
  if (!args) throw new Error('cannot deploy without complete constructor arguments');

  const network = await provider.getNetwork();
  if (network.chainId !== CHAIN.chainId) {
    throw new Error(`RPC chain id ${network.chainId} does not match expected chain ${CHAIN.chainId}`);
  }
  const balance = await provider.getBalance(wallet.address);
  if (balance === 0n) {
    throw new Error(`deployer ${wallet.address} has no ETH on chain ${CHAIN.chainId}`);
  }

  const factory = new ContractFactory(build.compiled.abi, `0x${build.creation}`, wallet);
  const deployTx = await factory.getDeployTransaction(...args);
  const gas = await provider.estimateGas({ from: wallet.address, data: deployTx.data });
  const feeData = await provider.getFeeData();
  const gasPrice = feeData.maxFeePerGas ?? feeData.gasPrice;
  if (gasPrice !== null && gasPrice !== undefined) {
    const estimatedCost = gas * gasPrice;
    if (balance < estimatedCost) {
      throw new Error(
        `deployer balance ${balance} is below estimated deployment cost ${estimatedCost}`,
      );
    }
  }

  // Mainnet gate: CONFIRM_MAINNET, chain id, gas estimate and balance must
  // all pass before the create transaction is sent.
  await runPreflight({
    chainId: CHAIN.chainId,
    provider,
    deployer: wallet.address,
    gasUnits: gas,
    env,
  });

  log(`deploying MetaKakoon on ${CHAIN.name} (${CHAIN.chainId}) from ${wallet.address}`);
  const contract = await factory.deploy(...args);
  const tx = contract.deploymentTransaction();
  if (!tx) throw new Error('no deployment transaction was created');
  const receipt = await tx.wait(confirmations);
  if (!receipt || receipt.status !== 1) {
    throw new Error(`deployment transaction ${tx.hash} did not succeed`);
  }

  const address = await contract.getAddress();
  const record = {
    schema: 'fiatlord.metakakoon.deploy.record.v1',
    contract: 'MetaKakoon',
    broadcasted: true,
    chain: { chainId: CHAIN.chainId.toString(), name: CHAIN.name },
    deployer: wallet.address,
    address,
    transactionHash: tx.hash,
    blockNumber: receipt.blockNumber,
    confirmations,
    constructorArgs: args,
    values: manifest.values,
    build: manifest.build,
    verified: false,
  };
  writeJsonFile(recordPath, record);

  const code = await provider.getCode(address);
  if (code === '0x') throw new Error(`no contract code at ${address} after deployment`);
  const runtimeHash = keccak256(code).toLowerCase();
  if (runtimeHash !== manifest.build.runtimeBytecodeKeccak256.toLowerCase()) {
    throw new Error(
      `deployed runtime hash ${runtimeHash} does not match pinned build ${manifest.build.runtimeBytecodeKeccak256}`,
    );
  }

  const token = new Contract(address, build.compiled.abi, provider);
  const checks = [
    ['name', await token.name(), args[0]],
    ['symbol', await token.symbol(), args[1]],
    ['feeWallet', getAddress(await token.feeWallet()), getAddress(args[2])],
    ['treasury', getAddress(await token.treasury()), getAddress(args[3])],
    ['epoch', (await token.epoch()).toString(), args[6]],
  ];
  for (const [label, actual, expected] of checks) {
    if (actual !== expected) {
      throw new Error(`deployed ${label} is ${actual}, expected ${expected}`);
    }
  }
  for (let index = 0; index < ADMIN_COUNT; index += 1) {
    const seat = getAddress(await token.admins(index));
    if (seat !== getAddress(args[5][index])) {
      throw new Error(`deployed admin ${index} is ${seat}, expected ${getAddress(args[5][index])}`);
    }
  }

  record.verified = true;
  record.runtimeBytecodeKeccak256 = runtimeHash;
  record.totalSupply = (await token.totalSupply()).toString();
  writeJsonFile(recordPath, record);
  log(`MetaKakoon deployed at ${address}`);
  log(`  transaction ${tx.hash}`);
  log(`  block       ${receipt.blockNumber}`);
  log(`  record      ${recordPath}`);
  return record;
}

async function main(argv = process.argv.slice(2), env = process.env, runtime = {}) {
  const config = parseConfig(argv, env);
  if (config.help) {
    console.log(USAGE);
    return null;
  }

  const build = verifyBuild(runtime.compiled);
  const manifest = buildManifest({ config, env, build });

  if (config.mode === 'dry-run') {
    if (config.outPath) writeJsonFile(config.outPath, manifest);
    console.log('MetaKakoon dry run; no transaction sent');
    console.log(`  chain       ${manifest.chain.name} (${manifest.chain.chainId})`);
    console.log(`  build       verified ${manifest.build.creationBytecodeKeccak256}`);
    console.log(`  ready       ${manifest.readyToBroadcast ? 'yes' : 'no'}`);
    if (manifest.constructorArgs) {
      console.log(`  name        ${manifest.values.name}`);
      console.log(`  symbol      ${manifest.values.symbol}`);
      console.log(`  feeWallet   ${manifest.values.feeWallet}`);
      console.log(`  treasury    ${manifest.values.treasury}`);
      console.log(`  liquidity   ${manifest.values.liquidity}`);
      console.log(`  admins      ${manifest.values.admins.join(',')}`);
      console.log(`  epoch       ${manifest.values.epoch} (${manifest.values.epochIso})`);
    }
    if (manifest.blockers.length) {
      console.log(`  blockers    ${manifest.blockers.join('; ')}`);
    }
    if (config.outPath) console.log(`  manifest    ${config.outPath}`);
    return manifest;
  }

  if (!manifest.readyToBroadcast) {
    throw new Error(`cannot broadcast: ${manifest.blockers.join('; ')}`);
  }
  if (!config.recordPath) throw new Error('Missing --record for --broadcast');
  if (fs.existsSync(config.recordPath)) {
    throw new Error(`record path already exists: ${config.recordPath}`);
  }
  requireConfirmMainnet(env);
  const deployer = readDeployer(env);
  if (!deployer.wallet) {
    throw new Error(`cannot broadcast: ${deployer.blocker ?? 'DEPLOYER_PRIVATE_KEY is not valid'}`);
  }
  const rpc = readRpc(config, env);
  if (!rpc.url) throw new Error(`cannot broadcast: ${rpc.blockers.join('; ')}`);

  const provider =
    runtime.provider ?? makeProvider(rpc.url, rpc.tatumApiKey);
  try {
    const wallet = runtime.wallet ?? deployer.wallet.connect(provider);
    return await deploy({
      config,
      env,
      build,
      manifest,
      provider,
      wallet,
      confirmations: config.confirmations,
      recordPath: config.recordPath,
    });
  } catch (error) {
    throw new Error(`Arbitrum One deployment failed: ${safeErrorMessage(error)}`);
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
  CHAIN,
  CONSTRUCTOR_FLAGS,
  RECORD,
  RECORD_RELATIVE,
  SOURCE,
  TATUM_ARBITRUM_URL,
  USAGE,
  buildManifest,
  compileSource,
  deploy,
  makeProvider,
  makeRecord,
  main,
  nonZeroAddress,
  parseAdmins,
  parseConfig,
  parseEpoch,
  readDeployer,
  readRpc,
  resolveConstructor,
  safeErrorMessage,
  verifyBuild,
  writeJsonFile,
};
