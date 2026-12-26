// Deploy the ERC-20 NIGHTOWL asset and seed a QuickSwap V2 USDC pool.
//
//   node launch-quickswap.cjs [--dry-run] [options]
//   node launch-quickswap.cjs --broadcast --record <ignored-path> [options]
//
// Dry-run is the default. It reads the pinned AssetToken build, resolves the
// public QuickSwap V2 addresses and writes a manifest. It does not connect to
// an RPC endpoint and does not send a transaction.
//
// Broadcast requires CONFIRM_MAINNET=1, DEPLOYER_PRIVATE_KEY and a chain RPC
// URL through MAINNET_RPC_URLS or POLYGON_RPC_URL/BASE_RPC_URL. When the RPC
// URL uses a Tatum host, TATUM_API_KEY is required and sent as x-api-key.
// Before every transaction stage it runs preflight-mainnet.cjs: chain id, gas
// estimate and deployer balance must pass. No key or RPC URL is written to the
// record.
//
// The launch is a separate 18-decimal ERC-20 NIGHTOWL token with no reserve,
// backing or redemption for native NIGHTOWL. It is not a bridge. QuickSwap
// listing is permissionless once a pool has liquidity; the default token list
// still needs QuickSwap's own review process.
//
// For a multi-wallet launch, pass --liquidity-wallet-dir <dir> with the ignored
// liquidity wallet key files. The first wallet deploys the token and sends each
// other wallet its NIGHTOWL share. Every wallet then approves and adds its own
// NIGHTOWL/USDC share. Keys and RPC URLs never enter the manifest or record.

const fs = require('node:fs');
const path = require('node:path');
const {
  Contract,
  ContractFactory,
  Wallet,
  ZeroAddress,
  getAddress,
  isAddress,
  keccak256,
  parseUnits,
} = require('ethers');
const { compileVerified } = require('./build-asset-token.cjs');
const {
  ASSET_SPECS,
  constructorArgs,
  isTatumRpcUrl,
  makeProvider,
  nonZeroAddress,
  readDeployer,
  safeErrorMessage,
  writeJsonFile,
} = require('./deploy-mainnet-asset-tokens.cjs');
const {
  requireConfirmMainnet,
  runPreflight,
} = require('./preflight-mainnet.cjs');

const QUICKSWAP_V2 = Object.freeze({
  137: Object.freeze({
    chainId: 137n,
    name: 'Polygon',
    factory: '0x5757371414417b8C6CAad45bAeF941aBc7d3Ab32',
    router: '0xa5E0829CaCEd8fFDD4De3c43696c57F7D7A678ff',
    quoteToken: '0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174',
    quoteSymbol: 'USDC',
    quoteDecimals: 6,
    rpcEnv: 'POLYGON_RPC_URL',
  }),
  8453: Object.freeze({
    chainId: 8453n,
    name: 'Base',
    factory: '0xEC6540261aaaE13F236A032d454dc9287E52e56A',
    router: '0x4a012af2b05616Fb390ED32452641C3F04633bb5',
    quoteToken: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
    quoteSymbol: 'USDC',
    quoteDecimals: 6,
    rpcEnv: 'BASE_RPC_URL',
  }),
});

const NIGHTOWL = ASSET_SPECS.find((asset) => asset.asset === 'NIGHTOWL');
if (!NIGHTOWL) throw new Error('NIGHTOWL asset spec is missing');

const INITIAL_SUPPLY = 1_000_000_000n;
const ONE_NIGHTOWL = 10n ** 18n;
const DEFAULT_SLIPPAGE_BPS = 500;
const MAX_LIQUIDITY_WALLETS = 20;
const ADD_LIQUIDITY_GAS_UNITS = 350_000n;
const NOTICE =
  'ERC-20 NIGHTOWL is a separate 18-decimal token with no reserve, backing or ' +
  'redemption for native NIGHTOWL. It is not bridged. QuickSwap listing is ' +
  'permissionless once a pool has liquidity; the default token list needs ' +
  'QuickSwap business-development approval.';

const TOKEN_ABI = [
  'function name() view returns (string)',
  'function symbol() view returns (string)',
  'function decimals() view returns (uint8)',
  'function totalSupply() view returns (uint256)',
  'function balanceOf(address owner) view returns (uint256)',
  'function transfer(address to, uint256 value) returns (bool)',
  'function allowance(address owner, address spender) view returns (uint256)',
  'function owner() view returns (address)',
  'function feeWallet() view returns (address)',
  'function approve(address spender, uint256 value) returns (bool)',
];
const FACTORY_ABI = ['function getPair(address tokenA, address tokenB) view returns (address pair)'];
const PAIR_ABI = [
  'function token0() view returns (address)',
  'function token1() view returns (address)',
  'function getReserves() view returns (uint112 reserve0, uint112 reserve1, uint32 blockTimestampLast)',
  'function balanceOf(address owner) view returns (uint256)',
];
const ROUTER_ABI = [
  'function addLiquidity(address tokenA, address tokenB, uint amountADesired, uint amountBDesired, uint amountAMin, uint amountBMin, address to, uint deadline) returns (uint amountA, uint amountB, uint liquidity)',
];

const USAGE = `Usage:
  node launch-quickswap.cjs [--dry-run] [options]
  node launch-quickswap.cjs --broadcast --record <path> [options]

Dry-run never connects to an RPC endpoint and never sends a transaction.

Options:
  --dry-run                   Prepare the manifest and stop (default)
  --broadcast                 Deploy (if needed), approve and add liquidity
  --chain-id <137|8453>       Polygon (default) or Base QuickSwap V2
  --token <address>           Existing funded NIGHTOWL ERC-20 address
  --asset-record <path>       Read NIGHTOWL from a deployment record
  --token-amount <decimal>    NIGHTOWL amount for the pool; env: QUICKSWAP_TOKEN_AMOUNT
  --quote-amount <decimal>    USDC amount for the pool; env: QUICKSWAP_QUOTE_AMOUNT
  --owner <address>           Token owner when deploying; env: ASSET_TOKEN_OWNER
  --fee-wallet <address>      Token fee wallet when deploying; env: ASSET_TOKEN_FEE_WALLET
  --lp-recipient <address>    LP token recipient; env: QUICKSWAP_LP_RECIPIENT
  --liquidity-wallet-dir <dir> Directory of EVM wallet JSON files; env: QUICKSWAP_LIQUIDITY_WALLET_DIR
                              The first wallet deploys and funds token shares; every wallet adds liquidity.
  --slippage-bps <n>          Minimum amount slippage in bps (default: 500)
  --rpc-url <url>             Chain RPC; env: MAINNET_RPC_URLS or POLYGON_RPC_URL/BASE_RPC_URL
                              A Tatum host requires TATUM_API_KEY.
  --confirmations <n>         Blocks to wait per transaction (default: 1)
  --out <path>                Write the dry-run manifest JSON (--dry-run only)
  --record <path>             New record path for --broadcast
  --help                      Show this text

Required project secrets for --broadcast:
  CONFIRM_MAINNET=1           Confirms this is a real mainnet launch.
  DEPLOYER_PRIVATE_KEY        Funded deployer key for a single-wallet launch, or
  QUICKSWAP_LIQUIDITY_WALLET_DIR  ignored folder of funded liquidity wallet JSON files.
  MAINNET_RPC_URLS            JSON keyed by chain id, or POLYGON_RPC_URL / BASE_RPC_URL.
  TATUM_API_KEY               Required when a Tatum RPC host is used; sent as
                              x-api-key (HTTP 402 without it).
  Never pass a private key on the command line.
`;

function usageError(message) {
  return new Error(message);
}

function resolveAddress(raw, envName, flagName, blockers, required) {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    if (required) blockers.push(`${envName} (or ${flagName}) is not set`);
    return null;
  }
  try {
    return nonZeroAddress(String(raw).trim(), flagName !== null ? envName : flagName);
  } catch (error) {
    blockers.push(error.message);
    return null;
  }
}

function readAmount(raw, decimals, label, blockers, required) {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    if (required) blockers.push(`${label} is not set`);
    return null;
  }
  try {
    const value = parseUnits(String(raw).trim(), decimals);
    if (value <= 0n) throw new Error('must be positive');
    return value;
  } catch {
    blockers.push(`${label} must be a positive decimal amount`);
    return null;
  }
}

function parseConfig(argv = process.argv.slice(2), env = process.env) {
  if (argv.includes('--help') || argv.includes('-h')) return { help: true };

  const values = new Map();
  let dryRun = false;
  let broadcast = false;
  const valueFlags = new Set([
    '--chain-id',
    '--token',
    '--asset-record',
    '--token-amount',
    '--quote-amount',
    '--owner',
    '--fee-wallet',
    '--lp-recipient',
    '--liquidity-wallet-dir',
    '--slippage-bps',
    '--rpc-url',
    '--confirmations',
    '--out',
    '--record',
  ]);
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--dry-run') dryRun = true;
    else if (arg === '--broadcast') broadcast = true;
    else if (valueFlags.has(arg)) {
      const next = argv[index + 1];
      if (next === undefined || next.startsWith('--')) throw usageError(`Missing value for ${arg}`);
      values.set(arg, next);
      index += 1;
    } else if (arg.startsWith('--')) {
      throw usageError(`Unknown option ${arg}`);
    } else {
      throw usageError(`Unexpected argument ${arg}`);
    }
  }
  if (dryRun && broadcast) throw usageError('Use either --dry-run or --broadcast, not both');
  const mode = broadcast ? 'broadcast' : 'dry-run';

  if (mode === 'dry-run' && values.has('--record')) {
    throw usageError('--record is only allowed with --broadcast');
  }
  if (mode === 'broadcast' && values.has('--out')) {
    throw usageError('--out is only allowed with --dry-run');
  }
  const recordPath = values.get('--record') ?? null;
  if (mode === 'broadcast' && !recordPath) throw usageError('Missing --record for --broadcast');
  const outPath = values.get('--out') ?? null;
  if (outPath !== null && outPath.trim() === '') throw usageError('--out must not be empty');

  const chainIdRaw = values.get('--chain-id') ?? '137';
  if (!/^\d+$/.test(chainIdRaw) || !QUICKSWAP_V2[Number(chainIdRaw)]) {
    throw usageError('--chain-id must be 137 (Polygon) or 8453 (Base)');
  }
  const chainId = Number(chainIdRaw);

  const tokenRaw = values.get('--token');
  const assetRecord = values.get('--asset-record') ?? null;
  if (tokenRaw !== undefined && assetRecord !== null) {
    throw usageError('Use either --token or --asset-record, not both');
  }
  const token = tokenRaw === undefined ? null : nonZeroAddress(tokenRaw, '--token');

  const ownerFlag = values.get('--owner');
  const owner = ownerFlag === undefined ? null : nonZeroAddress(ownerFlag, '--owner');
  const feeFlag = values.get('--fee-wallet');
  const feeWallet = feeFlag === undefined ? null : nonZeroAddress(feeFlag, '--fee-wallet');
  const lpFlag = values.get('--lp-recipient');
  const lpRecipient = lpFlag === undefined ? null : nonZeroAddress(lpFlag, '--lp-recipient');
  const walletDirRaw = values.get('--liquidity-wallet-dir') ?? env.QUICKSWAP_LIQUIDITY_WALLET_DIR ?? null;
  let liquidityWalletDir = null;
  if (walletDirRaw !== null && String(walletDirRaw).trim() !== '') {
    liquidityWalletDir = path.resolve(String(walletDirRaw).trim());
  } else if (walletDirRaw !== null) {
    throw usageError('--liquidity-wallet-dir must not be empty');
  }

  const slippageRaw = values.get('--slippage-bps') ?? String(DEFAULT_SLIPPAGE_BPS);
  if (!/^\d+$/.test(slippageRaw) || Number(slippageRaw) > 5_000) {
    throw usageError('--slippage-bps must be a whole number from 0 to 5000');
  }
  const slippageBps = Number(slippageRaw);

  const confirmationsRaw = values.get('--confirmations') ?? '1';
  if (!/^\d+$/.test(confirmationsRaw) || BigInt(confirmationsRaw) < 1n) {
    throw usageError('--confirmations must be a whole number of at least 1');
  }
  const confirmations = Number(confirmationsRaw);
  if (!Number.isSafeInteger(confirmations)) throw usageError('--confirmations is too large');

  const rpcFlag = values.get('--rpc-url');
  if (rpcFlag !== undefined) {
    try {
      const url = new URL(rpcFlag);
      if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error();
    } catch {
      throw usageError('--rpc-url must be an http(s) URL');
    }
  }

  return {
    help: false,
    mode,
    dryRun: mode === 'dry-run',
    broadcast: mode === 'broadcast',
    chainId,
    token,
    assetRecord,
    tokenAmount: values.get('--token-amount') ?? env.QUICKSWAP_TOKEN_AMOUNT ?? null,
    quoteAmount: values.get('--quote-amount') ?? env.QUICKSWAP_QUOTE_AMOUNT ?? null,
    owner,
    feeWallet,
    lpRecipient,
    liquidityWalletDir,
    slippageBps,
    rpcUrl: rpcFlag ?? null,
    confirmations,
    outPath,
    recordPath,
  };
}

function resolveRpc(config, env, chain) {
  const chainKey = chain.chainId.toString();
  const blockers = [];
  const finish = (url) => {
    if (url === null) return { url: null, tatumApiKey: null, blockers };
    let tatumApiKey = null;
    if (isTatumRpcUrl(url)) {
      const rawKey = typeof env.TATUM_API_KEY === 'string' ? env.TATUM_API_KEY.trim() : '';
      if (rawKey === '') {
        blockers.push(
          `TATUM_API_KEY is not set for the Tatum RPC URL on chain ${chainKey} ` +
            `(HTTP 402 without a key); set TATUM_API_KEY or use another RPC URL`,
        );
      } else {
        tatumApiKey = rawKey;
      }
    }
    return { url, tatumApiKey, blockers };
  };
  if (config.rpcUrl) return finish(validateRpcUrl(config.rpcUrl, blockers));
  if (typeof env.MAINNET_RPC_URLS === 'string' && env.MAINNET_RPC_URLS.trim() !== '') {
    try {
      const parsed = JSON.parse(env.MAINNET_RPC_URLS);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        blockers.push('MAINNET_RPC_URLS must be a JSON object keyed by chain id');
      } else if (typeof parsed[chainKey] === 'string' && parsed[chainKey].trim() !== '') {
        return finish(validateRpcUrl(parsed[chainKey], blockers));
      } else {
        blockers.push(`MAINNET_RPC_URLS is missing chain ${chainKey}`);
      }
    } catch {
      blockers.push('MAINNET_RPC_URLS is not valid JSON');
    }
  }
  const direct = env[chain.rpcEnv];
  if (typeof direct === 'string' && direct.trim() !== '') {
    return finish(validateRpcUrl(direct, blockers));
  }
  if (blockers.length === 0) {
    blockers.push(`${chain.rpcEnv} or MAINNET_RPC_URLS[${chainKey}] is not set`);
  }
  return { url: null, tatumApiKey: null, blockers };
}

function validateRpcUrl(raw, blockers) {
  try {
    const url = new URL(String(raw).trim());
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error();
    return String(raw).trim();
  } catch {
    blockers.push('RPC URL must be an http(s) URL');
    return null;
  }
}

function readAssetRecord(recordPath, chainId) {
  if (!recordPath) return { token: null, blockers: [] };
  try {
    const record = JSON.parse(fs.readFileSync(path.resolve(recordPath), 'utf8'));
    const entries = Array.isArray(record.deployments) ? record.deployments : [];
    const match = entries.find(
      (entry) =>
        String(entry.chainId) === String(chainId) &&
        String(entry.asset).toUpperCase() === 'NIGHTOWL' &&
        typeof entry.address === 'string' &&
        isAddress(entry.address),
    );
    if (!match) {
      return {
        token: null,
        blockers: [`asset record has no NIGHTOWL deployment for chain ${chainId}`],
      };
    }
    return { token: getAddress(match.address), blockers: [] };
  } catch {
    return { token: null, blockers: ['asset record is not readable JSON'] };
  }
}

function readLiquidityWalletDir(dir) {
  const blockers = [];
  let names;
  try {
    names = fs
      .readdirSync(dir)
      .filter((name) => name.toLowerCase().endsWith('.json'))
      .sort();
  } catch {
    return { wallets: [], blockers: ['liquidity wallet directory is not readable'] };
  }
  if (names.length === 0) {
    return { wallets: [], blockers: ['liquidity wallet directory has no .json wallet files'] };
  }
  if (names.length > MAX_LIQUIDITY_WALLETS) {
    blockers.push(`liquidity wallet directory has more than ${MAX_LIQUIDITY_WALLETS} wallets`);
  }

  const wallets = [];
  const seen = new Set();
  for (const name of names) {
    const filePath = path.join(dir, name);
    if (process.platform !== 'win32') {
      try {
        if ((fs.statSync(filePath).mode & 0o077) !== 0) {
          blockers.push(`liquidity wallet ${name} is accessible by group or others; chmod 600 it`);
          continue;
        }
      } catch {
        blockers.push(`liquidity wallet ${name} is not readable`);
        continue;
      }
    }
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch {
      blockers.push(`liquidity wallet ${name} is not valid JSON`);
      continue;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      blockers.push(`liquidity wallet ${name} must be a JSON object`);
      continue;
    }
    const rawKey = parsed.privateKey ?? parsed.key;
    if (typeof rawKey !== 'string' || rawKey.trim() === '') {
      blockers.push(`liquidity wallet ${name} has no privateKey`);
      continue;
    }
    let wallet;
    try {
      wallet = new Wallet(rawKey.trim());
    } catch {
      blockers.push(`liquidity wallet ${name} has an invalid privateKey`);
      continue;
    }
    if (parsed.address !== undefined && parsed.address !== null) {
      if (!isAddress(parsed.address) || getAddress(parsed.address) !== wallet.address) {
        blockers.push(`liquidity wallet ${name} address does not match its privateKey`);
        continue;
      }
    }
    const key = wallet.address.toLowerCase();
    if (seen.has(key)) {
      blockers.push(`liquidity wallet ${name} duplicates another wallet address`);
      continue;
    }
    seen.add(key);
    const label =
      typeof parsed.label === 'string' && parsed.label.trim() !== ''
        ? parsed.label.trim()
        : name.replace(/\.json$/i, '');
    wallets.push({ label, address: wallet.address, wallet });
  }
  if (wallets.length === 0 && blockers.length === 0) {
    blockers.push('liquidity wallet directory has no usable wallets');
  }
  return { wallets, blockers };
}

function splitAmount(total, count, label, blockers) {
  if (total === null || count < 1) return Array.from({ length: count }, () => null);
  const base = total / BigInt(count);
  if (base <= 0n) {
    blockers.push(`${label} total is too small to split across ${count} liquidity wallets`);
    return Array.from({ length: count }, () => null);
  }
  return Array.from({ length: count }, (_, index) =>
    index === 0 ? total - base * BigInt(count - 1) : base,
  );
}

function priceChangeBpsForOneToken(tokenAmount) {
  if (tokenAmount === null || tokenAmount <= 0n) return null;
  const numerator = 1_000n * tokenAmount * tokenAmount;
  const denominator =
    (1_000n * tokenAmount + 997n * ONE_NIGHTOWL) * (tokenAmount + ONE_NIGHTOWL);
  if (denominator <= 0n) return null;
  const change = ((denominator - numerator) * 10_000n) / denominator;
  return Number(change);
}

function buildManifest({
  chain = QUICKSWAP_V2[137],
  config = {},
  env = {},
  build = null,
  assetRecordPath = null,
  liquidityWallets = null,
  walletMode = false,
  walletBlockers = [],
} = {}) {
  const blockers = [];
  const resolvedBuild = build ?? compileVerified();
  const buildRecord = resolvedBuild.record;
  const multiWallet = walletMode === true;
  if (multiWallet) blockers.push(...walletBlockers);
  const deployer = multiWallet
    ? { address: liquidityWallets?.[0]?.address ?? null, wallet: null, blocker: null }
    : readDeployer(env);
  if (deployer.blocker) blockers.push(deployer.blocker);
  if (multiWallet && (!Array.isArray(liquidityWallets) || liquidityWallets.length === 0)) {
    if (walletBlockers.length === 0) blockers.push('no liquidity wallets were loaded');
  }

  const rpc = resolveRpc(config, env, chain);
  blockers.push(...rpc.blockers);

  const tokenSource = config.token
    ? 'provided'
    : assetRecordPath
      ? 'asset-record'
      : 'deploy';
  let tokenAddress = config.token ? getAddress(config.token) : null;
  if (tokenSource === 'asset-record') {
    const found = readAssetRecord(assetRecordPath, chain.chainId);
    blockers.push(...found.blockers);
    tokenAddress = found.token;
  }

  const ownerInput =
    config.owner ??
    env.ASSET_TOKEN_OWNER ??
    (multiWallet ? deployer.address : null);
  const owner = resolveAddress(
    ownerInput,
    'ASSET_TOKEN_OWNER',
    '--owner',
    blockers,
    tokenSource === 'deploy' && !multiWallet,
  );
  if (multiWallet && tokenSource === 'deploy' && ownerInput === null) {
    blockers.push('ASSET_TOKEN_OWNER (or --owner) is not set');
  }
  const feeWalletInput =
    config.feeWallet ??
    env.ASSET_TOKEN_FEE_WALLET ??
    (multiWallet ? owner : null);
  const feeWallet = resolveAddress(
    feeWalletInput,
    'ASSET_TOKEN_FEE_WALLET',
    '--fee-wallet',
    blockers,
    tokenSource === 'deploy' && !multiWallet,
  );
  if (multiWallet && tokenSource === 'deploy' && feeWalletInput === null) {
    blockers.push('ASSET_TOKEN_FEE_WALLET (or --fee-wallet) is not set');
  }
  if (
    tokenSource === 'deploy' &&
    owner &&
    deployer.address &&
    getAddress(owner) !== getAddress(deployer.address)
  ) {
    blockers.push(
      (multiWallet ? 'ASSET_TOKEN_OWNER must equal the first liquidity wallet' : 'ASSET_TOKEN_OWNER must equal the deployer') +
        ' when deploying NIGHTOWL, because that wallet supplies the first liquidity; use an existing funded token with --token instead',
    );
  }

  const globalLpInput = config.lpRecipient ?? env.QUICKSWAP_LP_RECIPIENT ?? null;
  const lpRecipient = multiWallet
    ? resolveAddress(globalLpInput, 'QUICKSWAP_LP_RECIPIENT', '--lp-recipient', blockers, false)
    : resolveAddress(
        config.lpRecipient ?? env.QUICKSWAP_LP_RECIPIENT ?? owner ?? deployer.address,
        'QUICKSWAP_LP_RECIPIENT',
        '--lp-recipient',
        blockers,
        false,
      );
  if (!multiWallet && !lpRecipient) blockers.push('LP recipient is not set');

  const tokenAmount = readAmount(
    config.tokenAmount ?? env.QUICKSWAP_TOKEN_AMOUNT ?? null,
    18,
    'QUICKSWAP_TOKEN_AMOUNT (or --token-amount)',
    blockers,
    true,
  );
  const quoteAmount = readAmount(
    config.quoteAmount ?? env.QUICKSWAP_QUOTE_AMOUNT ?? null,
    chain.quoteDecimals,
    'QUICKSWAP_QUOTE_AMOUNT (or --quote-amount)',
    blockers,
    true,
  );
  const slippageBps = config.slippageBps ?? DEFAULT_SLIPPAGE_BPS;
  const tokenAmountMin =
    tokenAmount === null ? null : (tokenAmount * BigInt(10_000 - slippageBps)) / 10_000n;
  const quoteAmountMin =
    quoteAmount === null ? null : (quoteAmount * BigInt(10_000 - slippageBps)) / 10_000n;

  let walletAllocations = null;
  if (multiWallet && Array.isArray(liquidityWallets) && liquidityWallets.length > 0) {
    const tokenShares = splitAmount(
      tokenAmount,
      liquidityWallets.length,
      'QUICKSWAP_TOKEN_AMOUNT',
      blockers,
    );
    const quoteShares = splitAmount(
      quoteAmount,
      liquidityWallets.length,
      'QUICKSWAP_QUOTE_AMOUNT',
      blockers,
    );
    walletAllocations = liquidityWallets.map((entry, index) => {
      const walletTokenAmount = tokenShares[index];
      const walletQuoteAmount = quoteShares[index];
      return {
        index,
        label: entry.label,
        address: entry.address,
        tokenAmount: walletTokenAmount === null ? null : walletTokenAmount.toString(),
        quoteAmount: walletQuoteAmount === null ? null : walletQuoteAmount.toString(),
        tokenAmountMin:
          walletTokenAmount === null
            ? null
            : ((walletTokenAmount * BigInt(10_000 - slippageBps)) / 10_000n).toString(),
        quoteAmountMin:
          walletQuoteAmount === null
            ? null
            : ((walletQuoteAmount * BigInt(10_000 - slippageBps)) / 10_000n).toString(),
        lpRecipient: lpRecipient ?? entry.address,
      };
    });
  }

  const walletCount = multiWallet ? (liquidityWallets?.length ?? 0) : 1;
  if (multiWallet && walletCount < 1) {
    blockers.push('at least one liquidity wallet is required');
  }
  const priceChangeBps = priceChangeBpsForOneToken(tokenAmount);
  const ready = blockers.length === 0;
  const tokenAction = tokenSource === 'deploy'
    ? `deploy the pinned 18-decimal AssetToken NIGHTOWL to the ${multiWallet ? 'first liquidity wallet/owner' : 'deployer/owner'}`
    : `use the existing NIGHTOWL token at ${tokenAddress ?? '<missing>'}`;
  const steps = [
    { id: 'token', action: tokenAction, status: ready ? 'ready' : 'blocked' },
    ...(multiWallet
      ? [
          {
            id: 'distribution',
            action: 'send each NIGHTOWL share from the first liquidity wallet to the other liquidity wallets',
            status: ready ? 'ready' : 'blocked',
          },
        ]
      : []),
    {
      id: 'approvals',
      action: multiWallet
        ? `approve NIGHTOWL and ${chain.quoteSymbol} to the QuickSwap V2 router from each liquidity wallet`
        : `approve NIGHTOWL and ${chain.quoteSymbol} to the QuickSwap V2 router when allowance is short`,
      status: ready ? 'ready' : 'blocked',
    },
    {
      id: 'liquidity',
      action: multiWallet
        ? `add NIGHTOWL/${chain.quoteSymbol} liquidity from ${walletCount} liquidity wallets on QuickSwap V2`
        : `add NIGHTOWL/${chain.quoteSymbol} liquidity on QuickSwap V2`,
      status: ready ? 'ready' : 'blocked',
    },
    {
      id: 'verify',
      action: 'verify the pair, reserves and LP balance, then write the launch record',
      status: ready ? 'ready' : 'blocked',
    },
  ];

  const requiredSecrets = multiWallet
    ? ['CONFIRM_MAINNET=1', 'QUICKSWAP_LIQUIDITY_WALLET_DIR', 'MAINNET_RPC_URLS', chain.rpcEnv]
    : ['DEPLOYER_PRIVATE_KEY', 'MAINNET_RPC_URLS', chain.rpcEnv];
  if (rpc.url && isTatumRpcUrl(rpc.url)) requiredSecrets.push('TATUM_API_KEY');

  return {
    schema: 'fiatlord.quickswap-launch.dry-run.v1',
    mode: 'dry-run',
    broadcasted: false,
    readyToBroadcast: ready,
    notice: NOTICE,
    requiredSecrets,
    requiredAddresses: tokenSource === 'deploy' && !multiWallet
      ? ['ASSET_TOKEN_OWNER', 'ASSET_TOKEN_FEE_WALLET']
      : [],
    deployer: deployer.address,
    liquidityWallets: multiWallet ? walletCount : 0,
    chain: { chainId: chain.chainId.toString(), name: chain.name },
    quickSwap: {
      version: 'v2',
      factory: chain.factory,
      router: chain.router,
      quoteToken: {
        address: chain.quoteToken,
        symbol: chain.quoteSymbol,
        decimals: chain.quoteDecimals,
      },
    },
    token: {
      address: tokenAddress,
      source: tokenSource,
      name: NIGHTOWL.name,
      symbol: NIGHTOWL.symbol,
      decimals: NIGHTOWL.decimals,
      initialSupply: INITIAL_SUPPLY.toString(),
      totalSupply: (INITIAL_SUPPLY * 10n ** BigInt(NIGHTOWL.decimals)).toString(),
      owner: tokenSource === 'deploy' ? owner : null,
      feeWallet: tokenSource === 'deploy' ? feeWallet : null,
      buildRecord: buildRecord.source ?? 'contracts/AssetToken.build.json',
      sourceSha256: buildRecord.sourceSha256 ?? null,
      runtimeBytecodeKeccak256: buildRecord.runtimeBytecodeKeccak256 ?? null,
    },
    liquidity: {
      tokenAmount: tokenAmount === null ? null : tokenAmount.toString(),
      quoteAmount: quoteAmount === null ? null : quoteAmount.toString(),
      tokenAmountMin: tokenAmountMin === null ? null : tokenAmountMin.toString(),
      quoteAmountMin: quoteAmountMin === null ? null : quoteAmountMin.toString(),
      slippageBps,
      lpRecipient,
      priceImpact: {
        trade: 'sell 1 NIGHTOWL into the new pool',
        feeBps: 30,
        priceChangeBps,
        note: priceChangeBps === null
          ? 'set the pool amounts to estimate the price move'
          : 'estimated pool price change after the trade; smaller NIGHTOWL liquidity gives a larger move',
      },
      ...(walletAllocations ? { wallets: walletAllocations } : {}),
    },
    blockers,
    summary: {
      steps: steps.length,
      ready: ready ? steps.length : 0,
      blocked: ready ? 0 : steps.length,
    },
    steps,
  };
}

function progress(recordPath, record, message) {
  if (recordPath) writeJsonFile(recordPath, record);
  if (message) console.log(message);
}

async function tokenMetadata(provider, address) {
  const token = new Contract(address, TOKEN_ABI, provider);
  return {
    token,
    name: await token.name(),
    symbol: await token.symbol(),
    decimals: BigInt(await token.decimals()),
    totalSupply: BigInt(await token.totalSupply()),
  };
}

async function verifyNightOwlToken(provider, address, build, expectedOwner = null, expectedFeeWallet = null) {
  const meta = await tokenMetadata(provider, address);
  if (meta.name !== NIGHTOWL.name) throw new Error('NIGHTOWL name mismatch');
  if (meta.symbol !== NIGHTOWL.symbol) throw new Error('NIGHTOWL symbol mismatch');
  if (meta.decimals !== BigInt(NIGHTOWL.decimals)) throw new Error('NIGHTOWL decimals mismatch');
  if (meta.totalSupply !== INITIAL_SUPPLY * 10n ** BigInt(NIGHTOWL.decimals)) {
    throw new Error('NIGHTOWL supply mismatch');
  }
  if (expectedOwner !== null) {
    if (getAddress(await meta.token.owner()) !== getAddress(expectedOwner)) {
      throw new Error('NIGHTOWL owner mismatch');
    }
  }
  if (expectedFeeWallet !== null) {
    if (getAddress(await meta.token.feeWallet()) !== getAddress(expectedFeeWallet)) {
      throw new Error('NIGHTOWL fee wallet mismatch');
    }
  }
  const code = await provider.getCode(address);
  if (code === '0x') throw new Error(`no contract code at ${address}`);
  if (build?.record?.runtimeBytecodeKeccak256) {
    const runtimeHash = keccak256(code).toLowerCase();
    if (runtimeHash !== build.record.runtimeBytecodeKeccak256.toLowerCase()) {
      throw new Error(`deployed runtime hash ${runtimeHash} does not match pinned build`);
    }
  }
  return meta.token;
}

async function runLaunch({
  chain,
  config,
  manifest,
  build,
  provider,
  wallet,
  env,
  confirmations = 1,
  recordPath = null,
  record = null,
}) {
  requireConfirmMainnet(env);
  if (!manifest.readyToBroadcast) {
    throw new Error(`cannot broadcast: ${manifest.blockers.join('; ')}`);
  }
  const network = await provider.getNetwork();
  if (network.chainId !== chain.chainId) {
    throw new Error(`RPC chain id ${network.chainId} does not match expected chain ${chain.chainId}`);
  }
  for (const field of ['owner', 'feeWallet']) {
    if (manifest.token.source === 'deploy') {
      const expected = manifest.token[field];
      if (!expected) throw new Error(`NIGHTOWL ${field} is missing`);
    }
  }

  const record_ = record ?? {
    schema: 'fiatlord.quickswap-launch.record.v1',
    broadcasted: true,
    deployer: wallet.address,
    chain: manifest.chain,
    quickSwap: manifest.quickSwap,
    token: {
      address: manifest.token.address,
      source: manifest.token.source,
      name: NIGHTOWL.name,
      symbol: NIGHTOWL.symbol,
      decimals: NIGHTOWL.decimals,
      initialSupply: INITIAL_SUPPLY.toString(),
      totalSupply: manifest.token.totalSupply,
      owner: manifest.token.owner,
      feeWallet: manifest.token.feeWallet,
      build: build
        ? {
            source: build.record.source,
            compiler: build.record.compiler,
            sourceSha256: build.record.sourceSha256,
            creationBytecodeKeccak256: build.record.creationBytecodeKeccak256,
            runtimeBytecodeKeccak256: build.record.runtimeBytecodeKeccak256,
          }
        : null,
    },
    approvals: [],
    liquidity: {
      tokenAmount: manifest.liquidity.tokenAmount,
      quoteAmount: manifest.liquidity.quoteAmount,
      tokenAmountMin: manifest.liquidity.tokenAmountMin,
      quoteAmountMin: manifest.liquidity.quoteAmountMin,
      slippageBps: manifest.liquidity.slippageBps,
      lpRecipient: manifest.liquidity.lpRecipient,
    },
    pair: null,
  };
  progress(recordPath, record_, `QuickSwap launch starting on chain ${chain.chainId} (${chain.name})`);

  let tokenAddress = manifest.token.address;
  if (manifest.token.source === 'deploy') {
    if (getAddress(manifest.token.owner) !== getAddress(wallet.address)) {
      throw new Error('ASSET_TOKEN_OWNER must equal the deployer for the first liquidity add');
    }
    const factory = new ContractFactory(
      build.compiled.abi,
      `0x${build.creation}`,
      wallet,
    );
    const deployArgs = constructorArgs(NIGHTOWL, manifest.token.owner, manifest.token.feeWallet);
    const deployTx = await factory.getDeployTransaction(...deployArgs);
    const gas = await provider.estimateGas({ from: wallet.address, data: deployTx.data });
    await runPreflight({
      chainId: chain.chainId,
      provider,
      deployer: wallet.address,
      gasUnits: gas,
      env,
    });
    const contract = await factory.deploy(...deployArgs);
    const tx = contract.deploymentTransaction();
    if (!tx) throw new Error('no NIGHTOWL deployment transaction');
    const receipt = await tx.wait(confirmations);
    if (!receipt || receipt.status !== 1) {
      throw new Error(`NIGHTOWL deployment transaction ${tx.hash} did not succeed`);
    }
    tokenAddress = await contract.getAddress();
    record_.token.address = tokenAddress;
    record_.token.deployTxHash = tx.hash;
    record_.token.deployBlockNumber = receipt.blockNumber;
    progress(recordPath, record_, `  deployed NIGHTOWL ${tokenAddress} ${tx.hash}`);
  }

  await verifyNightOwlToken(
    provider,
    tokenAddress,
    manifest.token.source === 'deploy' ? build : null,
    manifest.token.source === 'deploy' ? manifest.token.owner : null,
    manifest.token.source === 'deploy' ? manifest.token.feeWallet : null,
  );
  if (manifest.token.source !== 'deploy') {
    record_.token.address = tokenAddress;
  }

  const tokenAmount = BigInt(manifest.liquidity.tokenAmount);
  const quoteAmount = BigInt(manifest.liquidity.quoteAmount);
  const tokenAmountMin = BigInt(manifest.liquidity.tokenAmountMin);
  const quoteAmountMin = BigInt(manifest.liquidity.quoteAmountMin);
  const lpRecipient = manifest.liquidity.lpRecipient;

  const token = new Contract(tokenAddress, TOKEN_ABI, provider);
  const quote = new Contract(chain.quoteToken, TOKEN_ABI, provider);
  const tokenBalance = BigInt(await token.balanceOf(wallet.address));
  const quoteBalance = BigInt(await quote.balanceOf(wallet.address));
  if (tokenBalance < tokenAmount) {
    throw new Error(
      `deployer ${wallet.address} holds ${tokenBalance} units of NIGHTOWL, below the requested ${tokenAmount}`,
    );
  }
  if (quoteBalance < quoteAmount) {
    throw new Error(
      `deployer ${wallet.address} holds ${quoteBalance} units of ${chain.quoteSymbol}, below the requested ${quoteAmount}`,
    );
  }
  const quoteMeta = await tokenMetadata(provider, chain.quoteToken);
  if (quoteMeta.decimals !== BigInt(chain.quoteDecimals)) {
    throw new Error(`${chain.quoteSymbol} decimals mismatch on chain ${chain.chainId}`);
  }

  const approvals = [];
  for (const [label, tokenAddressForApproval, amount] of [
    ['NIGHTOWL', tokenAddress, tokenAmount],
    [chain.quoteSymbol, chain.quoteToken, quoteAmount],
  ]) {
    const erc20 = new Contract(tokenAddressForApproval, TOKEN_ABI, provider);
    const allowance = BigInt(await erc20.allowance(wallet.address, chain.router));
    if (allowance >= amount) continue;
    const data = erc20.interface.encodeFunctionData('approve', [chain.router, amount]);
    const gas = await provider.estimateGas({
      from: wallet.address,
      to: tokenAddressForApproval,
      data,
    });
    approvals.push({ label, token: tokenAddressForApproval, amount, data, gas });
  }
  const approveGasTotal = approvals.reduce((sum, item) => sum + item.gas, 0n);
  await runPreflight({
    chainId: chain.chainId,
    provider,
    deployer: wallet.address,
    gasUnits: approveGasTotal + ADD_LIQUIDITY_GAS_UNITS,
    env,
  });
  for (const approval of approvals) {
    const gasLimit = approval.gas + approval.gas / 5n;
    const tx = await wallet.sendTransaction({
      to: approval.token,
      data: approval.data,
      gasLimit,
    });
    const receipt = await tx.wait(confirmations);
    if (!receipt || receipt.status !== 1) {
      throw new Error(`${approval.label} approval transaction ${tx.hash} did not succeed`);
    }
    record_.approvals.push({
      token: approval.label,
      address: approval.token,
      amount: approval.amount.toString(),
      txHash: tx.hash,
      blockNumber: receipt.blockNumber,
    });
    progress(recordPath, record_, `  approved ${approval.label} ${tx.hash}`);
  }

  const deadline = BigInt(Math.floor(Date.now() / 1_000) + 1_200);
  const router = new Contract(chain.router, ROUTER_ABI, provider);
  const liquidityData = router.interface.encodeFunctionData('addLiquidity', [
    tokenAddress,
    chain.quoteToken,
    tokenAmount,
    quoteAmount,
    tokenAmountMin,
    quoteAmountMin,
    lpRecipient,
    deadline,
  ]);
  const liquidityGas = await provider.estimateGas({
    from: wallet.address,
    to: chain.router,
    data: liquidityData,
  });
  await runPreflight({
    chainId: chain.chainId,
    provider,
    deployer: wallet.address,
    gasUnits: liquidityGas,
    env,
  });
  const liquidityTx = await wallet.sendTransaction({
    to: chain.router,
    data: liquidityData,
    gasLimit: liquidityGas + liquidityGas / 5n,
  });
  const liquidityReceipt = await liquidityTx.wait(confirmations);
  if (!liquidityReceipt || liquidityReceipt.status !== 1) {
    throw new Error(`addLiquidity transaction ${liquidityTx.hash} did not succeed`);
  }

  const factory = new Contract(chain.factory, FACTORY_ABI, provider);
  const pairAddress = await factory.getPair(tokenAddress, chain.quoteToken);
  if (!isAddress(pairAddress) || pairAddress === ZeroAddress) {
    throw new Error('QuickSwap factory has no pair after addLiquidity');
  }
  const pair = new Contract(pairAddress, PAIR_ABI, provider);
  const token0 = getAddress(await pair.token0());
  const token1 = getAddress(await pair.token1());
  const reserves = await pair.getReserves();
  const reserve0 = BigInt(reserves[0]);
  const reserve1 = BigInt(reserves[1]);
  if (reserve0 <= 0n || reserve1 <= 0n) throw new Error('QuickSwap pair has no reserves');
  const lpBalance = BigInt(await pair.balanceOf(lpRecipient));
  if (lpBalance <= 0n) throw new Error('LP recipient holds no QuickSwap LP tokens');
  const reservesNighthowl =
    token0.toLowerCase() === tokenAddress.toLowerCase() ? reserve0 : reserve1;
  const reservesQuote =
    token0.toLowerCase() === tokenAddress.toLowerCase() ? reserve1 : reserve0;

  record_.liquidity.txHash = liquidityTx.hash;
  record_.liquidity.blockNumber = liquidityReceipt.blockNumber;
  record_.liquidity.lpBalance = lpBalance.toString();
  record_.pair = {
    address: pairAddress,
    token0,
    token1,
    reserve0: reserve0.toString(),
    reserve1: reserve1.toString(),
    reserveNIGHTOWL: reservesNighthowl.toString(),
    reserveQuote: reservesQuote.toString(),
    quoteToken: chain.quoteSymbol,
  };
  progress(recordPath, record_, `  added liquidity ${liquidityTx.hash}`);
  progress(recordPath, record_, `QuickSwap pair ${pairAddress} reserves updated`);
  return record_;
}

async function runLiquidityWalletsLaunch({
  chain,
  config,
  manifest,
  build,
  provider,
  wallets,
  env,
  confirmations = 1,
  recordPath = null,
  record = null,
}) {
  requireConfirmMainnet(env);
  if (!manifest.readyToBroadcast) {
    throw new Error(`cannot broadcast: ${manifest.blockers.join('; ')}`);
  }
  if (!Array.isArray(wallets) || wallets.length === 0) {
    throw new Error('no liquidity wallets were provided');
  }
  const allocated = manifest.liquidity.wallets;
  if (!Array.isArray(allocated) || allocated.length !== wallets.length) {
    throw new Error('liquidity wallet list does not match the manifest');
  }
  const network = await provider.getNetwork();
  if (network.chainId !== chain.chainId) {
    throw new Error(`RPC chain id ${network.chainId} does not match expected chain ${chain.chainId}`);
  }
  const connected = wallets.map((entry, index) => {
    const wallet = entry.wallet.provider ? entry.wallet : entry.wallet.connect(provider);
    if (getAddress(wallet.address) !== getAddress(allocated[index].address)) {
      throw new Error(`liquidity wallet ${index + 1} address does not match the manifest`);
    }
    if (entry.address && getAddress(entry.address) !== wallet.address) {
      throw new Error(`liquidity wallet ${index + 1} label does not match its address`);
    }
    return { ...entry, wallet, address: wallet.address };
  });
  const primary = connected[0];

  const quoteMeta = await tokenMetadata(provider, chain.quoteToken);
  if (quoteMeta.decimals !== BigInt(chain.quoteDecimals)) {
    throw new Error(`${chain.quoteSymbol} decimals mismatch on chain ${chain.chainId}`);
  }
  const quote = new Contract(chain.quoteToken, TOKEN_ABI, provider);
  for (let index = 0; index < connected.length; index += 1) {
    const entry = connected[index];
    const nativeBalance = await provider.getBalance(entry.address);
    if (nativeBalance === 0n) {
      throw new Error(`liquidity wallet ${entry.label} (${entry.address}) has no native balance for gas`);
    }
    const quoteBalance = BigInt(await quote.balanceOf(entry.address));
    const needQuote = BigInt(allocated[index].quoteAmount);
    if (quoteBalance < needQuote) {
      throw new Error(
        `liquidity wallet ${entry.label} (${entry.address}) holds ${quoteBalance} units of ${chain.quoteSymbol}, below its share of ${needQuote}; fund it before launch`,
      );
    }
  }

  const record_ = record ?? {
    schema: 'fiatlord.quickswap-launch.record.v1',
    broadcasted: true,
    mode: 'liquidity-wallets',
    deployer: primary.address,
    liquidityWallets: connected.map((entry, index) => ({
      label: entry.label,
      address: entry.address,
      share: {
        tokenAmount: allocated[index].tokenAmount,
        quoteAmount: allocated[index].quoteAmount,
      },
    })),
    chain: manifest.chain,
    quickSwap: manifest.quickSwap,
    token: {
      address: manifest.token.address,
      source: manifest.token.source,
      name: NIGHTOWL.name,
      symbol: NIGHTOWL.symbol,
      decimals: NIGHTOWL.decimals,
      initialSupply: INITIAL_SUPPLY.toString(),
      totalSupply: manifest.token.totalSupply,
      owner: manifest.token.owner,
      feeWallet: manifest.token.feeWallet,
      build: build
        ? {
            source: build.record.source,
            compiler: build.record.compiler,
            sourceSha256: build.record.sourceSha256,
            creationBytecodeKeccak256: build.record.creationBytecodeKeccak256,
            runtimeBytecodeKeccak256: build.record.runtimeBytecodeKeccak256,
          }
        : null,
    },
    transfers: [],
    approvals: [],
    liquidity: {
      walletCount: connected.length,
      tokenAmount: manifest.liquidity.tokenAmount,
      quoteAmount: manifest.liquidity.quoteAmount,
      slippageBps: manifest.liquidity.slippageBps,
      lpRecipient: manifest.liquidity.lpRecipient,
      priceImpact: manifest.liquidity.priceImpact,
      wallets: allocated.map((entry) => ({
        ...entry,
        addLiquidityTxHash: null,
        blockNumber: null,
        lpBalance: null,
      })),
    },
    pair: null,
  };
  progress(
    recordPath,
    record_,
    `QuickSwap launch starting on chain ${chain.chainId} (${chain.name}) from ${connected.length} liquidity wallets`,
  );

  let tokenAddress = manifest.token.address;
  if (manifest.token.source === 'deploy') {
    if (getAddress(manifest.token.owner) !== primary.address) {
      throw new Error('ASSET_TOKEN_OWNER must equal the first liquidity wallet for the first liquidity add');
    }
    const factory = new ContractFactory(build.compiled.abi, `0x${build.creation}`, primary.wallet);
    const deployArgs = constructorArgs(NIGHTOWL, manifest.token.owner, manifest.token.feeWallet);
    const deployTx = await factory.getDeployTransaction(...deployArgs);
    const gas = await provider.estimateGas({ from: primary.address, data: deployTx.data });
    await runPreflight({
      chainId: chain.chainId,
      provider,
      deployer: primary.address,
      gasUnits: gas,
      env,
    });
    const contract = await factory.deploy(...deployArgs);
    const tx = contract.deploymentTransaction();
    if (!tx) throw new Error('no NIGHTOWL deployment transaction');
    const receipt = await tx.wait(confirmations);
    if (!receipt || receipt.status !== 1) {
      throw new Error(`NIGHTOWL deployment transaction ${tx.hash} did not succeed`);
    }
    tokenAddress = await contract.getAddress();
    record_.token.address = tokenAddress;
    record_.token.deployTxHash = tx.hash;
    record_.token.deployBlockNumber = receipt.blockNumber;
    progress(recordPath, record_, `  deployed NIGHTOWL ${tokenAddress} ${tx.hash}`);
  }

  await verifyNightOwlToken(
    provider,
    tokenAddress,
    manifest.token.source === 'deploy' ? build : null,
    manifest.token.source === 'deploy' ? manifest.token.owner : null,
    manifest.token.source === 'deploy' ? manifest.token.feeWallet : null,
  );
  if (manifest.token.source !== 'deploy') record_.token.address = tokenAddress;

  const tokenAmount = BigInt(manifest.liquidity.tokenAmount);
  const token = new Contract(tokenAddress, TOKEN_ABI, provider);
  const primaryTokenBalance = BigInt(await token.balanceOf(primary.address));
  if (primaryTokenBalance < tokenAmount) {
    throw new Error(
      `first liquidity wallet (${primary.address}) holds ${primaryTokenBalance} units of NIGHTOWL, below the total requested ${tokenAmount}`,
    );
  }

  const recipients = connected.slice(1);
  if (recipients.length > 0) {
    const transfers = [];
    let transferGas = 0n;
    for (let index = 1; index < connected.length; index += 1) {
      const entry = connected[index];
      const amount = BigInt(allocated[index].tokenAmount);
      const data = token.interface.encodeFunctionData('transfer', [entry.address, amount]);
      const gas = await provider.estimateGas({ from: primary.address, to: tokenAddress, data });
      transferGas += gas;
      transfers.push({ entry, amount, data, gas });
    }
    await runPreflight({
      chainId: chain.chainId,
      provider,
      deployer: primary.address,
      gasUnits: transferGas,
      env,
    });
    for (const item of transfers) {
      const tx = await primary.wallet.sendTransaction({
        to: tokenAddress,
        data: item.data,
        gasLimit: item.gas + item.gas / 5n,
      });
      const receipt = await tx.wait(confirmations);
      if (!receipt || receipt.status !== 1) {
        throw new Error(`NIGHTOWL transfer transaction ${tx.hash} did not succeed`);
      }
      record_.transfers.push({
        from: primary.address,
        to: item.entry.address,
        amount: item.amount.toString(),
        txHash: tx.hash,
        blockNumber: receipt.blockNumber,
      });
      progress(
        recordPath,
        record_,
        `  sent NIGHTOWL share to ${item.entry.label} ${tx.hash}`,
      );
    }
  }

  const router = new Contract(chain.router, ROUTER_ABI, provider);
  for (let index = 0; index < connected.length; index += 1) {
    const entry = connected[index];
    const share = allocated[index];
    const walletTokenAmount = BigInt(share.tokenAmount);
    const walletQuoteAmount = BigInt(share.quoteAmount);
    const walletTokenAmountMin = BigInt(share.tokenAmountMin);
    const walletQuoteAmountMin = BigInt(share.quoteAmountMin);
    const lpRecipient = share.lpRecipient;

    const tokenBalance = BigInt(await token.balanceOf(entry.address));
    if (tokenBalance < walletTokenAmount) {
      throw new Error(
        `liquidity wallet ${entry.label} (${entry.address}) holds ${tokenBalance} units of NIGHTOWL, below its share of ${walletTokenAmount}`,
      );
    }
    const quoteBalance = BigInt(await quote.balanceOf(entry.address));
    if (quoteBalance < walletQuoteAmount) {
      throw new Error(
        `liquidity wallet ${entry.label} (${entry.address}) holds ${quoteBalance} units of ${chain.quoteSymbol}, below its share of ${walletQuoteAmount}`,
      );
    }

    const approvals = [];
    for (const [label, tokenAddressForApproval, amount] of [
      ['NIGHTOWL', tokenAddress, walletTokenAmount],
      [chain.quoteSymbol, chain.quoteToken, walletQuoteAmount],
    ]) {
      const erc20 = new Contract(tokenAddressForApproval, TOKEN_ABI, provider);
      const allowance = BigInt(await erc20.allowance(entry.address, chain.router));
      if (allowance >= amount) continue;
      const data = erc20.interface.encodeFunctionData('approve', [chain.router, amount]);
      const gas = await provider.estimateGas({
        from: entry.address,
        to: tokenAddressForApproval,
        data,
      });
      approvals.push({ label, token: tokenAddressForApproval, amount, data, gas });
    }
    const approveGasTotal = approvals.reduce((sum, item) => sum + item.gas, 0n);
    await runPreflight({
      chainId: chain.chainId,
      provider,
      deployer: entry.address,
      gasUnits: approveGasTotal + ADD_LIQUIDITY_GAS_UNITS,
      env,
    });
    for (const approval of approvals) {
      const gasLimit = approval.gas + approval.gas / 5n;
      const tx = await entry.wallet.sendTransaction({
        to: approval.token,
        data: approval.data,
        gasLimit,
      });
      const receipt = await tx.wait(confirmations);
      if (!receipt || receipt.status !== 1) {
        throw new Error(`${approval.label} approval transaction ${tx.hash} did not succeed`);
      }
      record_.approvals.push({
        wallet: entry.address,
        token: approval.label,
        address: approval.token,
        amount: approval.amount.toString(),
        txHash: tx.hash,
        blockNumber: receipt.blockNumber,
      });
      progress(recordPath, record_, `  ${entry.label} approved ${approval.label} ${tx.hash}`);
    }

    const deadline = BigInt(Math.floor(Date.now() / 1_000) + 1_200);
    const liquidityData = router.interface.encodeFunctionData('addLiquidity', [
      tokenAddress,
      chain.quoteToken,
      walletTokenAmount,
      walletQuoteAmount,
      walletTokenAmountMin,
      walletQuoteAmountMin,
      lpRecipient,
      deadline,
    ]);
    const liquidityGas = await provider.estimateGas({
      from: entry.address,
      to: chain.router,
      data: liquidityData,
    });
    await runPreflight({
      chainId: chain.chainId,
      provider,
      deployer: entry.address,
      gasUnits: liquidityGas,
      env,
    });
    const liquidityTx = await entry.wallet.sendTransaction({
      to: chain.router,
      data: liquidityData,
      gasLimit: liquidityGas + liquidityGas / 5n,
    });
    const liquidityReceipt = await liquidityTx.wait(confirmations);
    if (!liquidityReceipt || liquidityReceipt.status !== 1) {
      throw new Error(`addLiquidity transaction ${liquidityTx.hash} did not succeed`);
    }
    record_.liquidity.wallets[index].addLiquidityTxHash = liquidityTx.hash;
    record_.liquidity.wallets[index].blockNumber = liquidityReceipt.blockNumber;
    progress(recordPath, record_, `  ${entry.label} added liquidity ${liquidityTx.hash}`);
  }

  const factory = new Contract(chain.factory, FACTORY_ABI, provider);
  const pairAddress = await factory.getPair(tokenAddress, chain.quoteToken);
  if (!isAddress(pairAddress) || pairAddress === ZeroAddress) {
    throw new Error('QuickSwap factory has no pair after addLiquidity');
  }
  const pair = new Contract(pairAddress, PAIR_ABI, provider);
  const token0 = getAddress(await pair.token0());
  const token1 = getAddress(await pair.token1());
  const reserves = await pair.getReserves();
  const reserve0 = BigInt(reserves[0]);
  const reserve1 = BigInt(reserves[1]);
  if (reserve0 <= 0n || reserve1 <= 0n) throw new Error('QuickSwap pair has no reserves');
  const reservesNighthowl =
    token0.toLowerCase() === tokenAddress.toLowerCase() ? reserve0 : reserve1;
  const reservesQuote =
    token0.toLowerCase() === tokenAddress.toLowerCase() ? reserve1 : reserve0;
  if (reservesNighthowl <= 0n || reservesQuote <= 0n) {
    throw new Error('QuickSwap pair does not hold both NIGHTOWL and the quote token');
  }
  for (let index = 0; index < record_.liquidity.wallets.length; index += 1) {
    const walletRecord = record_.liquidity.wallets[index];
    const lpBalance = BigInt(await pair.balanceOf(walletRecord.lpRecipient));
    if (lpBalance <= 0n) {
      throw new Error(`LP recipient for ${walletRecord.label} holds no QuickSwap LP tokens`);
    }
    walletRecord.lpBalance = lpBalance.toString();
  }

  record_.pair = {
    address: pairAddress,
    token0,
    token1,
    reserve0: reserve0.toString(),
    reserve1: reserve1.toString(),
    reserveNIGHTOWL: reservesNighthowl.toString(),
    reserveQuote: reservesQuote.toString(),
    quoteToken: chain.quoteSymbol,
  };
  progress(recordPath, record_, `QuickSwap pair ${pairAddress} reserves updated`);
  return record_;
}

async function main(argv = process.argv.slice(2), env = process.env, runtime = {}) {
  const config = parseConfig(argv, env);
  if (config.help) {
    console.log(USAGE);
    return null;
  }
  const chain = runtime.chain ?? QUICKSWAP_V2[config.chainId];
  if (!chain) throw usageError(`unsupported QuickSwap chain ${config.chainId}`);
  const build = runtime.build ?? compileVerified();
  const walletMode = config.liquidityWalletDir !== null;
  const walletLoad = walletMode
    ? readLiquidityWalletDir(config.liquidityWalletDir)
    : { wallets: [], blockers: [] };
  const manifest = buildManifest({
    chain,
    config,
    env,
    build,
    assetRecordPath: config.assetRecord,
    liquidityWallets: walletLoad.wallets,
    walletMode,
    walletBlockers: walletLoad.blockers,
  });

  if (config.mode === 'dry-run') {
    if (config.outPath) writeJsonFile(config.outPath, manifest);
    console.log('QuickSwap launch dry run; no transaction sent');
    console.log(`  chain       ${manifest.chain.name} (${manifest.chain.chainId})`);
    console.log(`  token       ${manifest.token.address ?? `deploy new ${manifest.token.symbol}`}`);
    console.log(`  pool        NIGHTOWL/${manifest.quickSwap.quoteToken.symbol}`);
    if (walletMode) console.log(`  wallets     ${manifest.liquidityWallets}`);
    if (manifest.liquidity.priceImpact?.priceChangeBps !== null && manifest.liquidity.priceImpact?.priceChangeBps !== undefined) {
      console.log(
        `  1-token     sell 1 NIGHTOWL moves the pool price about ${(manifest.liquidity.priceImpact.priceChangeBps / 100).toFixed(2)}%`,
      );
    }
    console.log(`  ready       ${manifest.readyToBroadcast ? 'yes' : 'no'}`);
    if (manifest.blockers.length) console.log(`  blockers    ${manifest.blockers.join('; ')}`);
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
  let deployer = null;
  if (!walletMode) {
    deployer = readDeployer(env);
    if (!deployer.wallet) {
      throw new Error(`cannot broadcast: ${deployer.blocker ?? 'DEPLOYER_PRIVATE_KEY is not valid'}`);
    }
  } else if (walletLoad.wallets.length === 0) {
    throw new Error('cannot broadcast: no liquidity wallets were loaded');
  }
  const rpc = resolveRpc(config, env, chain);
  if (rpc.blockers.length || !rpc.url) {
    throw new Error(`cannot broadcast: ${rpc.blockers.join('; ')}`);
  }

  const provider = runtime.provider ?? makeProvider(rpc.url, rpc.tatumApiKey);
  try {
    let record;
    if (walletMode) {
      record = await runLiquidityWalletsLaunch({
        chain,
        config,
        manifest,
        build,
        provider,
        wallets: walletLoad.wallets,
        env,
        confirmations: config.confirmations,
        recordPath: config.recordPath,
      });
    } else {
      const wallet = runtime.wallet ?? deployer.wallet.connect(provider);
      record = await runLaunch({
        chain,
        config,
        manifest,
        build,
        provider,
        wallet,
        env,
        confirmations: config.confirmations,
        recordPath: config.recordPath,
      });
    }
    console.log(`QuickSwap launch complete; pair ${record.pair.address}`);
    return record;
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
  DEFAULT_SLIPPAGE_BPS,
  NIGHTOWL,
  NOTICE,
  QUICKSWAP_V2,
  USAGE,
  buildManifest,
  isTatumRpcUrl,
  main,
  makeProvider,
  parseConfig,
  priceChangeBpsForOneToken,
  readAssetRecord,
  readLiquidityWalletDir,
  resolveRpc,
  runLaunch,
  runLiquidityWalletsLaunch,
  verifyNightOwlToken,
};
