// Runtime test for contracts/RealityMine.sol.
//
// Run from this directory, after `npm ci`:
//   cd contracts && npm test
//
// The bytecode comes from compileVerified() so the test runs the same
// bytecode as the pinned build record.

const assert = require('node:assert/strict');
const ganache = require('ganache');
const { ethers } = require('ethers');
const { compileVerified } = require('../build-reality-mine.cjs');

function compile() {
  const { compiled, creation } = compileVerified();
  assert.ok(creation, 'compiler returned no creation bytecode');
  return { abi: compiled.abi, bytecode: '0x' + creation };
}

async function main() {
  const provider = ganache.provider({
    logging: { quiet: true },
    wallet: { deterministic: true }
  });
  const rpc = new ethers.BrowserProvider(provider);

  try {
    const signer0 = await rpc.getSigner(0);
    const signer1 = await rpc.getSigner(1);
    const { abi, bytecode } = compile();
    const contract = await new ethers.ContractFactory(abi, bytecode, signer0).deploy();
    await contract.waitForDeployment();

    await (await contract.mine()).wait();
    await (await contract.mine()).wait();
    await (await contract.connect(signer1).mine()).wait();

    const address0 = await signer0.getAddress();
    const address1 = await signer1.getAddress();
    assert.equal(await contract.mined(address0), 2n, 'miner 0 must have mined twice');
    assert.equal(await contract.mined(address1), 1n, 'miner 1 must have mined once');
    assert.equal(await contract.totalMined(), 3n, 'totalMined must count every mine');

    assert.equal(await contract.INFLATION_BPS_PER_YEAR(), 100n);
    assert.equal(await contract.INFLATION_YEARS(), 1000n);
    assert.equal(await contract.INFLATION_FACTOR(), 11n);
    assert.equal(await contract.inflatedAfter1000Years(0), 0n);
    assert.equal(await contract.inflatedAfter1000Years(1), 11n);
    assert.equal(await contract.inflatedAfter1000Years(100), 1100n);
    assert.equal(await contract.inflatedAfter1000Years(10n ** 18n), 11n * 10n ** 18n);

    const maxAmount = (2n ** 256n - 1n) / 11n;
    assert.equal(await contract.inflatedAfter1000Years(maxAmount), maxAmount * 11n);
    await assert.rejects(
      () => contract.inflatedAfter1000Years(maxAmount + 1n),
      /reverted/,
      'amount above floor((2^256 - 1) / 11) must revert',
    );

    console.log('ok 1 - mine() updates per-address and total counts');
    console.log('ok 2 - inflatedAfter1000Years() returns 11x for simple 1% yearly inflation');
    console.log('ok 3 - inflatedAfter1000Years() works up to floor((2^256 - 1) / 11) and reverts above');
    console.log('\n3 passed');
  } finally {
    rpc.destroy();
    await provider.disconnect();
  }
}

main().then(
  () => process.exit(0),
  (err) => {
    console.error(err);
    process.exit(1);
  }
);
