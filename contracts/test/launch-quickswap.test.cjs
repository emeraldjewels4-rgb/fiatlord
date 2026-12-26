const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const ganache = require('ganache');
const solc = require('solc');
const { ContractFactory, FetchRequest, JsonRpcProvider, Wallet, getAddress } = require('ethers');
const { compileVerified } = require('../build-asset-token.cjs');
const {
  QUICKSWAP_V2,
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
} = require('../launch-quickswap.cjs');

const build = compileVerified();
const PRIVATE_KEY = `0x${'11'.repeat(32)}`;
const DEPLOYER = new Wallet(PRIVATE_KEY).address;
const FEE_WALLET = '0x5000000000000000000000000000000000000005';
const OTHER = '0x4000000000000000000000000000000000000004';
const TOKEN = '0x1111111111111111111111111111111111111111';
const RPC_URL = 'https://polygon.example.test';

const FULL_ENV = {
  CONFIRM_MAINNET: '1',
  DEPLOYER_PRIVATE_KEY: PRIVATE_KEY,
  MAINNET_RPC_URLS: JSON.stringify({ '137': RPC_URL, '8453': 'https://base.example.test' }),
  ASSET_TOKEN_OWNER: DEPLOYER,
  ASSET_TOKEN_FEE_WALLET: FEE_WALLET,
  QUICKSWAP_TOKEN_AMOUNT: '100000',
  QUICKSWAP_QUOTE_AMOUNT: '5000',
};

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quickswap-launch-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeLiquidityWallets(t, count) {
  const dir = tempDir(t);
  const wallets = [];
  for (let index = 0; index < count; index += 1) {
    const privateKey = `0x${(BigInt(`0x${"22".repeat(32)}`) + BigInt(index))
      .toString(16)
      .padStart(64, '0')}`;
    const wallet = new Wallet(privateKey);
    const label = `liquidity-${String(index + 1).padStart(2, '0')}`;
    const filePath = path.join(dir, `${label}.json`);
    fs.writeFileSync(
      filePath,
      JSON.stringify({ label, address: wallet.address, privateKey }),
    );
    fs.chmodSync(filePath, 0o600);
    wallets.push({ label, address: wallet.address, privateKey, wallet });
  }
  return { dir, wallets };
}

const MOCK_SOURCE = `// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

interface IERC20 {
    function transferFrom(address from, address to, uint256 value) external returns (bool);
}

contract MockPair {
    address public token0;
    address public token1;
    uint112 private reserve0;
    uint112 private reserve1;
    mapping(address => uint256) public balanceOf;

    function setTokens(address a, address b) external {
        token0 = a;
        token1 = b;
    }

    function addLiquidity(uint256 amount0, uint256 amount1, address to) external {
        reserve0 += uint112(amount0);
        reserve1 += uint112(amount1);
        balanceOf[to] += amount0 + amount1;
    }

    function getReserves() external view returns (uint112, uint112, uint32) {
        return (reserve0, reserve1, 0);
    }
}

contract MockFactory {
    mapping(address => mapping(address => address)) private pairs;

    function setPair(address a, address b, address pair) external {
        pairs[a][b] = pair;
        pairs[b][a] = pair;
    }

    function getPair(address a, address b) external view returns (address) {
        return pairs[a][b];
    }
}

contract MockRouter {
    address public factory;

    constructor(address f) {
        factory = f;
    }

    function addLiquidity(
        address tokenA,
        address tokenB,
        uint256 amountA,
        uint256 amountB,
        uint256 amountAMin,
        uint256 amountBMin,
        address to,
        uint256 deadline
    ) external returns (uint256, uint256, uint256) {
        require(block.timestamp <= deadline, "expired");
        require(amountA >= amountAMin && amountB >= amountBMin, "slippage");
        address pair = MockFactory(factory).getPair(tokenA, tokenB);
        if (pair == address(0)) {
            MockPair newPair = new MockPair();
            newPair.setTokens(tokenA, tokenB);
            pair = address(newPair);
            MockFactory(factory).setPair(tokenA, tokenB, pair);
        }
        require(IERC20(tokenA).transferFrom(msg.sender, address(this), amountA), "tokenA");
        require(IERC20(tokenB).transferFrom(msg.sender, address(this), amountB), "tokenB");
        MockPair(pair).addLiquidity(amountA, amountB, to);
        return (amountA, amountB, amountA + amountB);
    }
}
`;

function compileMocks() {
  const input = {
    language: 'Solidity',
    sources: { 'MockQuickSwap.sol': { content: MOCK_SOURCE } },
    settings: {
      optimizer: { enabled: false, runs: 200 },
      outputSelection: { '*': { '*': ['abi', 'evm.bytecode.object'] } },
    },
  };
  const out = JSON.parse(solc.compile(JSON.stringify(input)));
  const errors = (out.errors || []).filter((error) => error.severity === 'error');
  if (errors.length) throw new Error(errors.map((error) => error.formattedMessage).join('\n'));
  const contracts = out.contracts['MockQuickSwap.sol'];
  return {
    factory: contracts.MockFactory,
    router: contracts.MockRouter,
  };
}

test('QuickSwap launch manifest is ready only with every input and no secrets', () => {
  const chain = QUICKSWAP_V2[137];
  const manifest = buildManifest({ chain, config: {}, env: FULL_ENV, build });

  assert.equal(manifest.schema, 'fiatlord.quickswap-launch.dry-run.v1');
  assert.equal(manifest.mode, 'dry-run');
  assert.equal(manifest.broadcasted, false);
  assert.equal(manifest.readyToBroadcast, true);
  assert.deepEqual(manifest.blockers, []);
  assert.equal(manifest.chain.chainId, '137');
  assert.equal(manifest.quickSwap.version, 'v2');
  assert.equal(manifest.quickSwap.factory, chain.factory);
  assert.equal(manifest.quickSwap.router, chain.router);
  assert.equal(manifest.quickSwap.quoteToken.symbol, 'USDC');
  assert.equal(manifest.token.source, 'deploy');
  assert.equal(manifest.token.symbol, 'NIGHTOWL');
  assert.equal(manifest.token.decimals, 18);
  assert.equal(manifest.token.owner, DEPLOYER);
  assert.equal(manifest.token.feeWallet, FEE_WALLET);
  assert.equal(manifest.liquidity.tokenAmount, (100000n * 10n ** 18n).toString());
  assert.equal(manifest.liquidity.quoteAmount, '5000000000');
  assert.equal(manifest.liquidity.lpRecipient, DEPLOYER);
  assert.ok(manifest.steps.every((step) => step.status === 'ready'));
  assert.equal(manifest.summary.ready, 4);

  const serialized = JSON.stringify(manifest);
  assert.equal(serialized.includes(PRIVATE_KEY.slice(2)), false);
  assert.equal(serialized.includes('polygon.example.test'), false);
  assert.match(manifest.notice, /not bridged/);
});

test('QuickSwap launch dry-run blocks missing secrets, addresses and liquidity', () => {
  const manifest = buildManifest({ chain: QUICKSWAP_V2[137], config: {}, env: {}, build });
  assert.equal(manifest.readyToBroadcast, false);
  assert.ok(manifest.blockers.includes('DEPLOYER_PRIVATE_KEY is not set'));
  assert.ok(manifest.blockers.includes('POLYGON_RPC_URL or MAINNET_RPC_URLS[137] is not set'));
  assert.ok(manifest.blockers.includes('ASSET_TOKEN_OWNER (or --owner) is not set'));
  assert.ok(manifest.blockers.includes('ASSET_TOKEN_FEE_WALLET (or --fee-wallet) is not set'));
  assert.ok(manifest.blockers.includes('LP recipient is not set'));
  assert.ok(manifest.blockers.some((item) => item.startsWith('QUICKSWAP_TOKEN_AMOUNT')));
  assert.ok(manifest.blockers.some((item) => item.startsWith('QUICKSWAP_QUOTE_AMOUNT')));
  assert.equal(manifest.summary.ready, 0);
  assert.ok(manifest.steps.every((step) => step.status === 'blocked'));

  const wrongOwner = buildManifest({
    chain: QUICKSWAP_V2[137],
    config: {},
    env: { ...FULL_ENV, ASSET_TOKEN_OWNER: OTHER },
    build,
  });
  assert.equal(wrongOwner.readyToBroadcast, false);
  assert.ok(wrongOwner.blockers.some((item) => item.includes('must equal the deployer')));
});

test('QuickSwap launch can use a NIGHTOWL address from an asset deployment record', (t) => {
  const dir = tempDir(t);
  const recordPath = path.join(dir, 'asset-record.json');
  fs.writeFileSync(
    recordPath,
    JSON.stringify({
      deployments: [{ chainId: '137', asset: 'NIGHTOWL', address: TOKEN }],
    }),
  );
  const found = readAssetRecord(recordPath, 137);
  assert.equal(found.token, getAddress(TOKEN));
  assert.deepEqual(found.blockers, []);

  const env = {
    DEPLOYER_PRIVATE_KEY: PRIVATE_KEY,
    POLYGON_RPC_URL: RPC_URL,
  };
  const manifest = buildManifest({
    chain: QUICKSWAP_V2[137],
    config: {
      tokenAmount: '100',
      quoteAmount: '25',
      lpRecipient: DEPLOYER,
    },
    env,
    build,
    assetRecordPath: recordPath,
  });
  assert.equal(manifest.readyToBroadcast, true, manifest.blockers.join('; '));
  assert.equal(manifest.token.source, 'asset-record');
  assert.equal(manifest.token.address, getAddress(TOKEN));
  assert.deepEqual(manifest.requiredAddresses, []);
  assert.equal(resolveRpc({}, env, QUICKSWAP_V2[137]).url, RPC_URL);
});

test('QuickSwap RPC resolution requires TATUM_API_KEY for a Tatum URL', () => {
  const chain = QUICKSWAP_V2[137];
  const tatumUrl = 'https://polygon-mainnet.gateway.tatum.io';
  const baseTatumUrl = 'https://base-mainnet.gateway.tatum.io';

  const keyless = resolveRpc(
    {},
    { MAINNET_RPC_URLS: JSON.stringify({ 137: tatumUrl }) },
    chain,
  );
  assert.equal(keyless.url, tatumUrl);
  assert.equal(keyless.tatumApiKey, null);
  assert.equal(keyless.blockers.length, 1);
  assert.ok(keyless.blockers[0].includes('chain 137'), keyless.blockers[0]);
  assert.ok(keyless.blockers[0].includes('TATUM_API_KEY'));
  assert.ok(keyless.blockers[0].includes('HTTP 402'));
  assert.equal(keyless.blockers[0].includes('gateway.tatum.io'), false);

  const blank = resolveRpc(
    {},
    { MAINNET_RPC_URLS: JSON.stringify({ 137: tatumUrl }), TATUM_API_KEY: '   ' },
    chain,
  );
  assert.equal(blank.tatumApiKey, null);
  assert.ok(blank.blockers.some((line) => line.includes('TATUM_API_KEY')));

  const keyed = resolveRpc(
    {},
    { MAINNET_RPC_URLS: JSON.stringify({ 137: tatumUrl }), TATUM_API_KEY: '  test-gateway-key  ' },
    chain,
  );
  assert.deepEqual(keyed.blockers, []);
  assert.equal(keyed.tatumApiKey, 'test-gateway-key');

  const direct = resolveRpc(
    {},
    { POLYGON_RPC_URL: `${tatumUrl}/`, TATUM_API_KEY: 'test-gateway-key' },
    chain,
  );
  assert.deepEqual(direct.blockers, []);
  assert.equal(direct.tatumApiKey, 'test-gateway-key');

  const flag = resolveRpc({ rpcUrl: tatumUrl }, {}, chain);
  assert.equal(flag.tatumApiKey, null);
  assert.ok(flag.blockers.some((line) => line.includes('chain 137') && line.includes('TATUM_API_KEY')));

  const custom = resolveRpc(
    {},
    { POLYGON_RPC_URL: RPC_URL, TATUM_API_KEY: 'unused-key' },
    chain,
  );
  assert.deepEqual(custom.blockers, []);
  assert.equal(custom.tatumApiKey, null);

  const base = resolveRpc(
    {},
    { BASE_RPC_URL: baseTatumUrl, TATUM_API_KEY: 'test-gateway-key' },
    QUICKSWAP_V2[8453],
  );
  assert.deepEqual(base.blockers, []);
  assert.equal(base.tatumApiKey, 'test-gateway-key');
  assert.equal(isTatumRpcUrl(tatumUrl), true);
  assert.equal(isTatumRpcUrl(RPC_URL), false);
  assert.equal(isTatumRpcUrl('https://notgateway.tatum.io'), false);
});

test('QuickSwap manifest blocks a keyless Tatum RPC URL and never leaks the key', () => {
  const chain = QUICKSWAP_V2[137];
  const tatumUrl = 'https://polygon-mainnet.gateway.tatum.io';
  const tatumEnv = {
    ...FULL_ENV,
    MAINNET_RPC_URLS: JSON.stringify({ 137: tatumUrl, 8453: 'https://base.example.test' }),
  };

  const blocked = buildManifest({ chain, config: {}, env: tatumEnv, build });
  assert.equal(blocked.readyToBroadcast, false);
  assert.ok(
    blocked.blockers.some(
      (line) => line.includes('chain 137') && line.includes('TATUM_API_KEY') && line.includes('HTTP 402'),
    ),
    blocked.blockers.join('; '),
  );
  assert.ok(blocked.requiredSecrets.includes('TATUM_API_KEY'));
  assert.equal(JSON.stringify(blocked).includes('gateway.tatum.io'), false);

  const ready = buildManifest({
    chain,
    config: {},
    env: { ...tatumEnv, TATUM_API_KEY: 'test-gateway-key' },
    build,
  });
  assert.equal(ready.readyToBroadcast, true, ready.blockers.join('; '));
  assert.deepEqual(ready.blockers, []);
  const serialized = JSON.stringify(ready);
  assert.equal(serialized.includes('test-gateway-key'), false);
  assert.equal(serialized.includes('gateway.tatum.io'), false);
});

test('makeProvider sends TATUM_API_KEY as x-api-key for a Tatum RPC URL', async () => {
  const seen = [];
  const server = http.createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => {
      body += chunk;
    });
    request.on('end', () => {
      seen.push(request.headers);
      const parsed = JSON.parse(body);
      const reply = (item) => ({ jsonrpc: '2.0', id: item.id, result: '0x89' });
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify(Array.isArray(parsed) ? parsed.map(reply) : reply(parsed)));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const localUrl = `http://127.0.0.1:${address.port}`;
  const tatumUrl = 'https://polygon-mainnet.gateway.tatum.io';
  const originalGetUrl = FetchRequest.createGetUrlFunc();

  try {
    FetchRequest.registerGetUrl((request, signal) => {
      if (request.url.startsWith(tatumUrl)) {
        const rewritten = new FetchRequest(localUrl);
        if (request.body !== null) rewritten.body = request.body;
        rewritten.method = request.method;
        for (const [key, value] of request) rewritten.setHeader(key, value);
        return originalGetUrl(rewritten, signal);
      }
      return originalGetUrl(request, signal);
    });

    const provider = makeProvider(tatumUrl, '  test-gateway-key  ');
    try {
      const network = await provider.getNetwork();
      assert.equal(network.chainId, 137n);
    } finally {
      provider.destroy();
    }
    assert.ok(seen.length > 0, 'the provider must send an RPC request');
    assert.ok(seen.every((headers) => headers['x-api-key'] === 'test-gateway-key'));
  } finally {
    FetchRequest.registerGetUrl(originalGetUrl);
    await new Promise((resolve) => server.close(() => resolve()));
  }
});

test('parseConfig accepts guarded launch options and rejects unsafe input', () => {
  const dry = parseConfig([], {});
  assert.equal(dry.mode, 'dry-run');
  assert.equal(dry.chainId, 137);
  assert.equal(dry.slippageBps, 500);

  const broadcast = parseConfig(
    [
      '--broadcast',
      '--record',
      'launch.json',
      '--chain-id',
      '8453',
      '--token',
      TOKEN,
      '--token-amount',
      '100',
      '--quote-amount',
      '25',
      '--lp-recipient',
      OTHER,
      '--slippage-bps',
      '250',
      '--confirmations',
      '2',
    ],
    {},
  );
  assert.equal(broadcast.mode, 'broadcast');
  assert.equal(broadcast.chainId, 8453);
  assert.equal(broadcast.token, getAddress(TOKEN));
  assert.equal(broadcast.lpRecipient, getAddress(OTHER));
  assert.equal(broadcast.slippageBps, 250);
  assert.equal(broadcast.confirmations, 2);

  assert.throws(() => parseConfig(['--private-key', PRIVATE_KEY], {}), /Unknown option/);
  assert.throws(() => parseConfig(['--dry-run', '--broadcast'], {}), /not both/);
  assert.throws(() => parseConfig(['--record', 'launch.json'], {}), /only allowed with --broadcast/);
  assert.throws(() => parseConfig(['--broadcast'], {}), /Missing --record/);
  assert.throws(() => parseConfig(['--chain-id', '1'], {}), /137 \(Polygon\) or 8453 \(Base\)/);
  assert.throws(() => parseConfig(['--token', TOKEN, '--asset-record', 'r.json'], {}), /not both/);
  assert.throws(() => parseConfig(['--slippage-bps', '6000'], {}), /0 to 5000/);
  assert.throws(() => parseConfig(['--confirmations', '0'], {}), /at least 1/);
  assert.throws(() => parseConfig(['--rpc-url', 'ftp://rpc.test'], {}), /http\(s\) URL/);
});

test('CLI dry-run writes the launch manifest and never sends a transaction', async (t) => {
  const dir = tempDir(t);
  const outPath = path.join(dir, 'manifest.json');
  const logs = [];
  const originalLog = console.log;
  console.log = (...parts) => logs.push(parts.join(' '));
  try {
    const manifest = await main(['--out', outPath], {}, { build });
    assert.equal(manifest.broadcasted, false);
    assert.equal(manifest.readyToBroadcast, false);
    assert.match(logs.join('\n'), /dry run; no transaction sent/);
    const written = JSON.parse(fs.readFileSync(outPath, 'utf8'));
    assert.deepEqual(written, manifest);
    assert.equal(written.token.symbol, 'NIGHTOWL');
  } finally {
    console.log = originalLog;
  }
});

test('runLaunch deploys NIGHTOWL, adds QuickSwap liquidity and verifies the pair on a local chain', async (t) => {
  const dir = tempDir(t);
  const server = ganache.server({
    chain: { chainId: 137 },
    wallet: {
      accounts: [{ secretKey: PRIVATE_KEY, balance: '0x56BC75E2D63100000' }],
    },
    logging: { quiet: true },
  });
  await server.listen(0, '127.0.0.1');
  const url = `http://127.0.0.1:${server.address().port}`;
  const provider = new JsonRpcProvider(url, undefined, { cacheTimeout: -1 });
  const wallet = new Wallet(PRIVATE_KEY, provider);
  try {
    const mocks = compileMocks();
    const mockFactory = await new ContractFactory(
      mocks.factory.abi,
      `0x${mocks.factory.evm.bytecode.object}`,
      wallet,
    ).deploy();
    await mockFactory.waitForDeployment();
    const mockRouter = await new ContractFactory(
      mocks.router.abi,
      `0x${mocks.router.evm.bytecode.object}`,
      wallet,
    ).deploy(await mockFactory.getAddress());
    await mockRouter.waitForDeployment();

    const tokenFactory = new ContractFactory(build.compiled.abi, `0x${build.creation}`, wallet);
    const quoteToken = await tokenFactory.deploy(
      'USD Coin',
      'USDC',
      6,
      1_000_000_000n,
      DEPLOYER,
      FEE_WALLET,
    );
    await quoteToken.waitForDeployment();
    const quoteAddress = await quoteToken.getAddress();

    const chain = {
      chainId: 137n,
      name: 'Polygon',
      factory: await mockFactory.getAddress(),
      router: await mockRouter.getAddress(),
      quoteToken: quoteAddress,
      quoteSymbol: 'USDC',
      quoteDecimals: 6,
      rpcEnv: 'POLYGON_RPC_URL',
    };
    const env = {
      CONFIRM_MAINNET: '1',
      DEPLOYER_PRIVATE_KEY: PRIVATE_KEY,
      ASSET_TOKEN_OWNER: DEPLOYER,
      ASSET_TOKEN_FEE_WALLET: FEE_WALLET,
    };
    const config = {
      tokenAmount: '100000',
      quoteAmount: '5000',
      slippageBps: 500,
      lpRecipient: DEPLOYER,
      rpcUrl: url,
    };
    const manifest = buildManifest({ chain, config, env, build });
    assert.equal(manifest.readyToBroadcast, true, manifest.blockers.join('; '));

    const recordPath = path.join(dir, 'launch-record.json');
    const before = await provider.getTransactionCount(DEPLOYER);
    const record = await runLaunch({
      chain,
      config,
      manifest,
      build,
      provider,
      wallet,
      env,
      confirmations: 1,
      recordPath,
    });

    assert.equal(record.broadcasted, true);
    assert.equal(record.chain.chainId, '137');
    assert.equal(record.token.address, await record.token.address);
    assert.match(record.token.owner, /^0x[0-9a-fA-F]{40}$/);
    assert.match(record.token.deployTxHash, /^0x[0-9a-f]{64}$/);
    assert.equal(record.approvals.length, 2);
    assert.deepEqual(
      record.approvals.map((item) => item.token),
      ['NIGHTOWL', 'USDC'],
    );
    assert.match(record.liquidity.txHash, /^0x[0-9a-f]{64}$/);
    assert.match(record.pair.address, /^0x[0-9a-fA-F]{40}$/);
    assert.equal(record.pair.reserveNIGHTOWL, (100000n * 10n ** 18n).toString());
    assert.equal(record.pair.reserveQuote, '5000000000');
    assert.ok(BigInt(record.liquidity.lpBalance) > 0n);
    assert.equal(await provider.getTransactionCount(DEPLOYER), before + 4);

    const written = JSON.parse(fs.readFileSync(recordPath, 'utf8'));
    assert.deepEqual(written, record);
    const serialized = JSON.stringify(written);
    assert.equal(serialized.includes(PRIVATE_KEY.slice(2)), false);
    assert.equal(serialized.includes(url), false);
  } finally {
    provider.destroy();
    await server.close();
  }
});

test('parseConfig accepts a liquidity wallet directory and rejects an empty value', () => {
  const fromFlag = parseConfig(
    ['--dry-run', '--liquidity-wallet-dir', 'chain/keys/generated/arbitrum-liquidity'],
    {},
  );
  assert.equal(fromFlag.liquidityWalletDir, path.resolve('chain/keys/generated/arbitrum-liquidity'));

  const fromEnv = parseConfig([], {
    QUICKSWAP_LIQUIDITY_WALLET_DIR: 'wallet-dir',
  });
  assert.equal(fromEnv.liquidityWalletDir, path.resolve('wallet-dir'));
  assert.equal(parseConfig([], {}).liquidityWalletDir, null);

  assert.throws(() => parseConfig(['--liquidity-wallet-dir', ''], {}), /must not be empty/);
});

test('liquidity wallet directory loader returns public labels and blocks loose key files', (t) => {
  const { dir, wallets } = makeLiquidityWallets(t, 3);
  const loaded = readLiquidityWalletDir(dir);
  assert.deepEqual(loaded.blockers, []);
  assert.deepEqual(
    loaded.wallets.map((entry) => ({ label: entry.label, address: entry.address })),
    wallets.map((entry) => ({ label: entry.label, address: entry.address })),
  );
  assert.ok(loaded.wallets.every((entry) => entry.wallet.address === entry.address));

  const looseDir = tempDir(t);
  const looseFile = path.join(looseDir, 'liquidity-01.json');
  fs.writeFileSync(
    looseFile,
    JSON.stringify({ label: 'liquidity-01', privateKey: wallets[0].privateKey }),
  );
  fs.chmodSync(looseFile, 0o644);
  const loose = readLiquidityWalletDir(looseDir);
  assert.equal(loose.wallets.length, 0);
  assert.ok(loose.blockers.some((item) => item.includes('chmod 600')));

  const missing = readLiquidityWalletDir(path.join(dir, 'missing'));
  assert.equal(missing.wallets.length, 0);
  assert.deepEqual(missing.blockers, ['liquidity wallet directory is not readable']);
});

test('multi-wallet manifest splits amounts, defaults owner to wallet 1 and keeps keys out', (t) => {
  const { dir, wallets } = makeLiquidityWallets(t, 3);
  const loaded = readLiquidityWalletDir(dir);
  const config = {
    tokenAmount: '30',
    quoteAmount: '15',
    rpcUrl: RPC_URL,
    liquidityWalletDir: dir,
  };
  const env = { CONFIRM_MAINNET: '1' };
  const manifest = buildManifest({
    chain: QUICKSWAP_V2[137],
    config,
    env,
    build,
    liquidityWallets: loaded.wallets,
    walletMode: true,
    walletBlockers: loaded.blockers,
  });

  assert.equal(manifest.readyToBroadcast, true, manifest.blockers.join('; '));
  assert.deepEqual(manifest.blockers, []);
  assert.equal(manifest.deployer, wallets[0].address);
  assert.equal(manifest.token.owner, wallets[0].address);
  assert.equal(manifest.token.feeWallet, wallets[0].address);
  assert.equal(manifest.liquidityWallets, 3);
  assert.equal(manifest.liquidity.tokenAmount, (30n * 10n ** 18n).toString());
  assert.equal(manifest.liquidity.quoteAmount, '15000000');
  assert.equal(manifest.liquidity.wallets.length, 3);
  for (const [index, allocation] of manifest.liquidity.wallets.entries()) {
    assert.equal(allocation.address, wallets[index].address);
    assert.equal(allocation.tokenAmount, (10n * 10n ** 18n).toString());
    assert.equal(allocation.quoteAmount, '5000000');
    assert.equal(allocation.tokenAmountMin, (10n * 10n ** 18n * 9500n / 10000n).toString());
    assert.equal(allocation.quoteAmountMin, '4750000');
    assert.equal(allocation.lpRecipient, wallets[index].address);
  }
  assert.equal(manifest.liquidity.priceImpact.priceChangeBps, priceChangeBpsForOneToken(30n * 10n ** 18n));
  assert.ok(manifest.liquidity.priceImpact.priceChangeBps > 500);
  assert.equal(manifest.steps.length, 5);
  assert.ok(manifest.steps.every((step) => step.status === 'ready'));
  assert.equal(manifest.summary.ready, 5);

  const serialized = JSON.stringify(manifest);
  for (const entry of wallets) {
    assert.equal(serialized.includes(entry.privateKey.slice(2)), false);
  }
  assert.equal(serialized.includes(RPC_URL), false);
});

test('smaller NIGHTOWL liquidity gives a larger one-token price move', () => {
  const small = priceChangeBpsForOneToken(10n * 10n ** 18n);
  const large = priceChangeBpsForOneToken(1000n * 10n ** 18n);
  assert.ok(small > large);
  assert.ok(small > 1000n);
  assert.ok(large < 300n);
  assert.equal(priceChangeBpsForOneToken(null), null);
});

test('runLiquidityWalletsLaunch uses every liquidity wallet to deploy and seed the pool', async (t) => {
  const dir = tempDir(t);
  const { dir: walletDir, wallets } = makeLiquidityWallets(t, 3);
  const server = ganache.server({
    chain: { chainId: 137 },
    wallet: {
      accounts: wallets.map((entry) => ({
        secretKey: entry.privateKey,
        balance: '0x56BC75E2D63100000',
      })),
    },
    logging: { quiet: true },
  });
  await server.listen(0, '127.0.0.1');
  const url = `http://127.0.0.1:${server.address().port}`;
  const provider = new JsonRpcProvider(url, undefined, { cacheTimeout: -1 });
  const connected = wallets.map((entry) => new Wallet(entry.privateKey, provider));
  try {
    const mocks = compileMocks();
    const mockFactory = await new ContractFactory(
      mocks.factory.abi,
      `0x${mocks.factory.evm.bytecode.object}`,
      connected[0],
    ).deploy();
    await mockFactory.waitForDeployment();
    const mockRouter = await new ContractFactory(
      mocks.router.abi,
      `0x${mocks.router.evm.bytecode.object}`,
      connected[0],
    ).deploy(await mockFactory.getAddress());
    await mockRouter.waitForDeployment();

    const tokenFactory = new ContractFactory(build.compiled.abi, `0x${build.creation}`, connected[0]);
    const quoteToken = await tokenFactory.deploy(
      'USD Coin',
      'USDC',
      6,
      1_000_000_000n,
      connected[0].address,
      FEE_WALLET,
    );
    await quoteToken.waitForDeployment();
    const quoteAddress = await quoteToken.getAddress();
    for (const entry of connected.slice(1)) {
      await (await quoteToken.transfer(entry.address, 5_000_000n)).wait();
    }

    const chain = {
      chainId: 137n,
      name: 'Polygon',
      factory: await mockFactory.getAddress(),
      router: await mockRouter.getAddress(),
      quoteToken: quoteAddress,
      quoteSymbol: 'USDC',
      quoteDecimals: 6,
      rpcEnv: 'POLYGON_RPC_URL',
    };
    const config = {
      tokenAmount: '30',
      quoteAmount: '15',
      slippageBps: 500,
      rpcUrl: url,
      liquidityWalletDir: walletDir,
    };
    const env = { CONFIRM_MAINNET: '1' };
    const loaded = readLiquidityWalletDir(walletDir);
    const manifest = buildManifest({
      chain,
      config,
      env,
      build,
      liquidityWallets: loaded.wallets,
      walletMode: true,
      walletBlockers: loaded.blockers,
    });
    assert.equal(manifest.readyToBroadcast, true, manifest.blockers.join('; '));

    const recordPath = path.join(dir, 'multi-wallet-record.json');
    const before = await Promise.all(connected.map((entry) => provider.getTransactionCount(entry.address)));
    const record = await runLiquidityWalletsLaunch({
      chain,
      config,
      manifest,
      build,
      provider,
      wallets: loaded.wallets.map((entry, index) => ({
        ...entry,
        wallet: connected[index],
      })),
      env,
      confirmations: 1,
      recordPath,
    });

    assert.equal(record.broadcasted, true);
    assert.equal(record.mode, 'liquidity-wallets');
    assert.equal(record.deployer, wallets[0].address);
    assert.equal(record.liquidityWallets.length, 3);
    assert.equal(record.token.owner, wallets[0].address);
    assert.match(record.token.deployTxHash, /^0x[0-9a-f]{64}$/);
    assert.equal(record.transfers.length, 2);
    assert.match(record.transfers[0].txHash, /^0x[0-9a-f]{64}$/);
    assert.equal(record.approvals.length, 6);
    assert.equal(record.liquidity.wallets.length, 3);
    for (const walletRecord of record.liquidity.wallets) {
      assert.equal(walletRecord.tokenAmount, (10n * 10n ** 18n).toString());
      assert.equal(walletRecord.quoteAmount, '5000000');
      assert.match(walletRecord.addLiquidityTxHash, /^0x[0-9a-f]{64}$/);
      assert.ok(BigInt(walletRecord.lpBalance) > 0n);
    }
    assert.match(record.pair.address, /^0x[0-9a-fA-F]{40}$/);
    assert.equal(record.pair.reserveNIGHTOWL, (30n * 10n ** 18n).toString());
    assert.equal(record.pair.reserveQuote, '15000000');
    const after = await Promise.all(connected.map((entry) => provider.getTransactionCount(entry.address)));
    assert.equal(after[0], before[0] + 6, 'wallet 1 deploys, sends two shares, approves twice and adds liquidity');
    assert.equal(after[1], before[1] + 3, 'wallet 2 approves twice and adds liquidity');
    assert.equal(after[2], before[2] + 3, 'wallet 3 approves twice and adds liquidity');

    const written = JSON.parse(fs.readFileSync(recordPath, 'utf8'));
    assert.deepEqual(written, record);
    const serialized = JSON.stringify(written);
    for (const entry of wallets) {
      assert.equal(serialized.includes(entry.privateKey.slice(2)), false);
    }
    assert.equal(serialized.includes(url), false);
  } finally {
    provider.destroy();
    await server.close();
  }
});
