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
    const signer2 = await rpc.getSigner(2);
    const { abi, bytecode } = compile();
    const contract = await new ethers.ContractFactory(abi, bytecode, signer0).deploy();
    await contract.waitForDeployment();

    const address0 = await signer0.getAddress();
    const address1 = await signer1.getAddress();
    const address2 = await signer2.getAddress();
    assert.equal(await contract.totalMined(), 0n, 'totalMined must start at 0');
    assert.equal(await contract.mined(address0), 0n, 'miner 0 must start at 0');
    assert.equal(await contract.mined(address1), 0n, 'miner 1 must start at 0');
    assert.equal(await contract.mined(ethers.ZeroAddress), 0n, 'zero address must start at 0');

    async function mineAndReadEvent(signer) {
      const receipt = await (await contract.connect(signer).mine()).wait();
      const events = receipt.logs
        .map((log) => contract.interface.parseLog(log))
        .filter((event) => event && event.name === 'Mined');
      assert.equal(events.length, 1, 'mine() must emit one Mined event');
      return events[0].args;
    }

    const event0 = await mineAndReadEvent(signer0);
    assert.equal(event0.miner, address0, 'Mined.miner must be the caller');
    assert.equal(event0.amount, 1n, 'Mined.amount must be 1');
    assert.equal(event0.total, 1n, 'Mined.total must be the new total');

    const event1 = await mineAndReadEvent(signer0);
    assert.equal(event1.miner, address0, 'Mined.miner must be the caller');
    assert.equal(event1.amount, 1n, 'Mined.amount must be 1');
    assert.equal(event1.total, 2n, 'Mined.total must be the new total');

    const event2 = await mineAndReadEvent(signer1);
    assert.equal(event2.miner, address1, 'Mined.miner must be the caller');
    assert.equal(event2.amount, 1n, 'Mined.amount must be 1');
    assert.equal(event2.total, 3n, 'Mined.total must be the new total');

    assert.equal(await contract.mined(address0), 2n, 'miner 0 must have mined twice');
    assert.equal(await contract.mined(address1), 1n, 'miner 1 must have mined once');
    assert.equal(await contract.mined(address2), 0n, 'address that never mined must stay at 0');
    assert.equal(await contract.totalMined(), 3n, 'totalMined must count every mine');

    assert.equal(await contract.INFLATION_BPS_PER_DAY(), 500n);
    assert.equal(await contract.INFLATION_DAYS(), 1n);
    assert.equal(await contract.INFLATION_NUMERATOR(), 10_500n);
    assert.equal(await contract.inflatedAfterOneDay(0), 0n);
    assert.equal(await contract.inflatedAfterOneDay(1), 1n);
    assert.equal(await contract.inflatedAfterOneDay(100), 105n);
    assert.equal(await contract.inflatedAfterOneDay(10n ** 18n), 1_050_000_000_000_000_000n);

    const maxAmount = (2n ** 256n - 1n) / 10_500n;
    assert.equal(
      await contract.inflatedAfterOneDay(maxAmount),
      (maxAmount * 10_500n) / 10_000n,
    );
    await assert.rejects(
      () => contract.inflatedAfterOneDay(maxAmount + 1n),
      /reverted/,
      'amount above floor((2^256 - 1) / 10,500) must revert',
    );

    console.log('ok 1 - contract starts with zero mined counts');
    console.log('ok 2 - mine() emits Mined with miner, amount and running total');
    console.log('ok 3 - mine() updates per-address and total counts');
    console.log('ok 4 - inflatedAfterOneDay() returns 1.05x for simple 5% daily inflation over 1 day');
    console.log('ok 5 - inflatedAfterOneDay() works up to floor((2^256 - 1) / 10,500) and reverts above');
    console.log('\n5 passed');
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
