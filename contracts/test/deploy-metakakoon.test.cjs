// Dry-run tests for contracts/deploy-metakakoon.cjs.
//
// These tests never contact a network and never use a real key. The only key
// used is an ephemeral random ethers wallet made in memory, so the "ready"
// path can be checked without a secret in the repository.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Wallet } = require('ethers');

const deploy = require('../deploy-metakakoon.cjs');

const ADMINS = Array.from(
  { length: 9 },
  (_, index) => `0x100000000000000000000000000000000000000${index + 1}`,
);
const FEE_WALLET = '0x1111111111111111111111111111111111111111';
const TREASURY = '0x2222222222222222222222222222222222222222';
const LIQUIDITY = '0x3333333333333333333333333333333333333333';
const RPC_URL = 'https://arbitrum.invalid/rpc';
const EPOCH = '2026-01-01';

function goodEnv(extra = {}) {
  return {
    METAKAKOON_NAME: 'MetaKakoon',
    METAKAKOON_SYMBOL: 'MKK',
    METAKAKOON_FEE_WALLET: FEE_WALLET,
    METAKAKOON_TREASURY: TREASURY,
    METAKAKOON_LIQUIDITY: LIQUIDITY,
    METAKAKOON_ADMINS: ADMINS.join(','),
    METAKAKOON_EPOCH: EPOCH,
    ARBITRUM_ONE_RPC_URL: RPC_URL,
    ...extra,
  };
}

function manifestFor(argv, env) {
  return deploy.buildManifest({ config: deploy.parseConfig(argv, env), env });
}

async function testPinnedBuildHashes() {
  const build = deploy.verifyBuild();
  assert.equal(build.record.contract, 'MetaKakoon');
  assert.ok(build.record.creationBytecodeKeccak256.startsWith('0x'));
  assert.ok(build.record.runtimeBytecodeKeccak256.startsWith('0x'));

  // Any bytecode change must fail the pinned record check.
  const changed = deploy.compileSource();
  assert.throws(
    () => deploy.verifyBuild({ ...changed, creation: `${changed.creation}00` }),
    /does not match/,
  );

  // A changed source also must fail.
  const changedSource = { ...changed, source: `${changed.source}\n// changed\n` };
  assert.throws(() => deploy.verifyBuild(changedSource), /does not match/);
}

async function testGoodConstructorValues() {
  const result = manifestFor(['--dry-run'], goodEnv());
  assert.equal(result.blockers.length, 1, result.blockers.join('; '));
  assert.equal(result.blockers[0], 'DEPLOYER_PRIVATE_KEY is not set');
  assert.deepEqual(result.constructorArgs, [
    'MetaKakoon',
    'MKK',
    FEE_WALLET,
    TREASURY,
    LIQUIDITY,
    ADMINS,
    '1767225600',
  ]);
  assert.ok(result.encodedConstructorArgs.startsWith('0x'));
  assert.equal(result.chain.chainId, '42161');
  assert.equal(result.values.epochIso, '2026-01-01T00:00:00Z');

  // A random, throwaway key makes the inputs complete. No network is called.
  const ephemeral = Wallet.createRandom();
  const env = goodEnv({ DEPLOYER_PRIVATE_KEY: ephemeral.privateKey });
  const ready = manifestFor(['--dry-run'], env);
  assert.equal(ready.readyToBroadcast, true, ready.blockers.join('; '));
  assert.equal(ready.deployer, ephemeral.address);

  // Flags win over environment variables.
  const flagged = manifestFor(
    ['--dry-run', '--name', 'Other', '--symbol', 'OTH', '--epoch', '2025-01-01'],
    env,
  );
  assert.equal(flagged.values.name, 'Other');
  assert.equal(flagged.values.symbol, 'OTH');
  assert.equal(flagged.values.epochIso, '2025-01-01T00:00:00Z');
}

async function testBadConstructorValues() {
  const env = (overrides) => ({ ...goodEnv(), ...overrides });

  const shortAdmins = manifestFor(
    ['--dry-run'],
    env({ METAKAKOON_ADMINS: '0x4000000000000000000000000000000000000001' }),
  );
  assert.ok(shortAdmins.blockers.some((line) => line.includes('exactly 9')));

  const repeated = manifestFor(
    ['--dry-run'],
    env({ METAKAKOON_ADMINS: Array.from({ length: 9 }, () => ADMINS[0]).join(',') }),
  );
  assert.ok(repeated.blockers.some((line) => line.includes('repeats admin')));

  const badAddress = manifestFor(
    ['--dry-run'],
    env({ METAKAKOON_FEE_WALLET: 'not-an-address' }),
  );
  assert.ok(badAddress.blockers.some((line) => line.includes('not a valid EVM address')));

  const zeroTreasury = manifestFor(
    ['--dry-run'],
    env({ METAKAKOON_TREASURY: '0x0000000000000000000000000000000000000000' }),
  );
  assert.ok(zeroTreasury.blockers.some((line) => line.includes('zero address')));

  const badEpoch = manifestFor(['--dry-run'], env({ METAKAKOON_EPOCH: '2026-02-01' }));
  assert.ok(badEpoch.blockers.some((line) => line.includes('1 January')));

  const futureYear = new Date().getUTCFullYear() + 2;
  const futureEpoch = manifestFor(
    ['--dry-run'],
    env({ METAKAKOON_EPOCH: `${futureYear}-01-01` }),
  );
  assert.ok(futureEpoch.blockers.some((line) => line.includes('later than now')));

  const missing = manifestFor(['--dry-run'], {});
  for (const name of [
    'METAKAKOON_NAME',
    'METAKAKOON_SYMBOL',
    'METAKAKOON_FEE_WALLET',
    'METAKAKOON_TREASURY',
    'METAKAKOON_LIQUIDITY',
    'METAKAKOON_ADMINS',
    'METAKAKOON_EPOCH',
  ]) {
    assert.ok(
      missing.blockers.some((line) => line.includes(name)),
      `missing blocker for ${name}`,
    );
  }
  assert.equal(missing.constructorArgs, null);
  assert.equal(missing.encodedConstructorArgs, null);
  assert.equal(missing.readyToBroadcast, false);
}

async function testMissingSecrets() {
  const noSecrets = goodEnv();
  delete noSecrets.ARBITRUM_ONE_RPC_URL;
  const missing = manifestFor(['--dry-run'], noSecrets);
  assert.equal(missing.rpc.configured, true);
  assert.equal(missing.rpc.source, 'default Tatum Arbitrum gateway');
  assert.equal(missing.blockers.some((line) => line.includes('ARBITRUM_ONE_RPC_URL')), false);
  assert.ok(missing.blockers.some((line) => line.includes('DEPLOYER_PRIVATE_KEY')));

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'metakakoon-deploy-'));
  const recordPath = path.join(tmp, 'record.json');
  await assert.rejects(
    deploy.main(['--broadcast', '--record', recordPath], noSecrets),
    /cannot broadcast/,
  );
  assert.equal(fs.existsSync(recordPath), false, 'a blocked broadcast must not write a record');

  // A dry run with every value and no deployer key writes a manifest and stops.
  const outPath = path.join(tmp, 'manifest.json');
  const manifest = await deploy.main(
    ['--dry-run', '--out', outPath],
    goodEnv(),
  );
  assert.equal(manifest.readyToBroadcast, false);
  assert.equal(manifest.blockers[0], 'DEPLOYER_PRIVATE_KEY is not set');
  const written = JSON.parse(fs.readFileSync(outPath, 'utf8'));
  assert.equal(written.contract, 'MetaKakoon');
  assert.equal(written.chain.chainId, '42161');
  assert.equal(written.encodedConstructorArgs, manifest.encodedConstructorArgs);

  // With an ephemeral key the dry run is ready. The output never holds the key
  // or the RPC URL.
  const ephemeral = Wallet.createRandom();
  const readyEnv = goodEnv({ DEPLOYER_PRIVATE_KEY: ephemeral.privateKey });
  const readyOut = path.join(tmp, 'ready.json');
  const ready = await deploy.main(['--dry-run', '--out', readyOut], readyEnv);
  assert.equal(ready.readyToBroadcast, true, ready.blockers.join('; '));
  const readyText = fs.readFileSync(readyOut, 'utf8');
  assert.ok(!readyText.includes(ephemeral.privateKey), 'dry-run manifest must not contain the key');
  assert.ok(!readyText.includes(RPC_URL), 'dry-run manifest must not contain the RPC URL');
  assert.ok(!readyText.includes('arbitrum-one-mainnet.gateway.tatum.io'), 'default RPC URL stays out of the manifest');

  fs.rmSync(tmp, { recursive: true, force: true });
}

async function main() {
  await testPinnedBuildHashes();
  console.log('ok 1 - pinned build hashes are verified and a changed build fails');
  await testGoodConstructorValues();
  console.log('ok 2 - good constructor values are accepted and flags win over env');
  await testBadConstructorValues();
  console.log('ok 3 - bad constructor values are reported as blockers');
  await testMissingSecrets();
  console.log('ok 4 - missing secrets block broadcast and dry-run writes no secret');
  console.log('\n4 passed');
}

main().then(
  () => process.exit(0),
  (error) => {
    console.error(error);
    process.exit(1);
  },
);
