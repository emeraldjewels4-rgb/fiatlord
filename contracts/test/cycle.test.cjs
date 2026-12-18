// Cycle-rule tests for contracts/MetaKakoon.sol.
//
// Run from this directory, after `npm ci`:
//   cd contracts && npm test
//
// The chain is started at a fixed time (2027-03-01T00:00:00Z) against a
// 2026-01-01 anchor, so the open slot is deterministic: (2027, 1).
//
// Reverting paths are exercised with eth_call (staticCall) so they cost no
// nonce; only the paths that must actually settle send transactions.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ganache = require('ganache');
const { ethers } = require('ethers');
const solc = require('solc');

const CYCLE_SECONDS = 3_504_000;
const EPOCH = Date.parse('2026-01-01T00:00:00Z') / 1000; // anchor the constructor accepts
const START_OF_2027 = Date.parse('2027-01-01T00:00:00Z') / 1000;
const NOW = Date.parse('2027-03-01T00:00:00Z') / 1000;

const YEAR = 2027;
const OPEN_CYCLE = Math.floor((NOW - START_OF_2027) / CYCLE_SECONDS); // expected 1

function compile() {
  const source = fs.readFileSync(path.resolve(__dirname, '../MetaKakoon.sol'), 'utf8');
  const input = {
    language: 'Solidity',
    sources: { 'MetaKakoon.sol': { content: source } },
    settings: {
      optimizer: { enabled: false, runs: 200 },
      outputSelection: { '*': { '*': ['abi', 'evm.bytecode.object'] } }
    }
  };
  const out = JSON.parse(solc.compile(JSON.stringify(input)));
  const errors = (out.errors || []).filter((e) => e.severity === 'error');
  if (errors.length) throw new Error(errors.map((e) => e.formattedMessage).join('\n'));
  const c = out.contracts['MetaKakoon.sol'].MetaKakoon;
  return { abi: c.abi, bytecode: '0x' + c.evm.bytecode.object };
}

async function expectRevert(thunk, name) {
  try {
    await thunk();
  } catch (err) {
    const actual = err && err.revert && err.revert.name;
    assert.equal(actual, name, `expected revert ${name}, got ${actual || err.shortMessage || err.message}`);
    return err;
  }
  assert.fail(`expected revert ${name}, but the call succeeded`);
}

// A fresh chain makes this observation independent of test 7's real rotation.
// eth_call discards all simulated writes: four calls are not four stored votes.
// Earlier harness runs reported ethers CALL_EXCEPTION / "missing revert data"
// on the transaction path. That means the RPC/estimation path supplied no
// decodable revert payload; it does not establish a Solidity Panic or its cause.
// Transaction-based rotation has since passed (including test 7), so the earlier
// failure is not reproduced here. This test deliberately uses staticCall only
// for approveReplacement and checks non-persistence, not fifth-vote completion.
async function testAdministrativeRotationUnderFive() {
  const provider = ganache.provider({
    logging: { quiet: true },
    chain: { time: new Date(NOW * 1000) },
    wallet: { deterministic: true }
  });
  const rpc = new ethers.BrowserProvider(provider);
  try {
    const signers = await Promise.all(Array.from({ length: 10 }, (_, i) => rpc.getSigner(i)));
    const addresses = await Promise.all(signers.map((signer) => signer.getAddress()));
    const { abi, bytecode } = compile();
    const token = await new ethers.ContractFactory(abi, bytecode, signers[0]).deploy(
      'MetaKakoon', 'MKK', addresses[9], addresses[9], addresses[9], addresses.slice(0, 9), EPOCH
    );
    await token.waitForDeployment();
    const seats = await Promise.all(Array.from({ length: 9 }, (_, i) => token.admins(i)));
    const signerByAddress = new Map(addresses.map((address, i) => [address.toLowerCase(), signers[i]]));
    const approvers = seats.slice(0, 4).map((seat) => {
      const signer = signerByAddress.get(seat.toLowerCase());
      assert.ok(signer, `no local signer for deployed admin ${seat}`);
      return signer;
    });
    const outgoing = seats[2];
    // Deterministic address with no key generation or signer attached.
    const incoming = '0x0000000000000000000000000000000000001234';
    const id = await token.rotationId(outgoing, incoming);
    assert.equal(await token.APPROVALS_REQUIRED(), 5n);
    const blockBefore = await provider.request({ method: 'eth_blockNumber', params: [] });
    const assertUnchanged = async () => {
      assert.equal(await token.rotationCount(id), 0n, 'static calls must not store approval counts');
      assert.equal(await token.rotated(id), false, 'static calls must not complete a rotation');
      assert.equal(await token.isAdmin(outgoing), true, 'outgoing admin stays seated');
      assert.equal(await token.isAdmin(incoming), false, 'incoming address stays unseated');
      for (let i = 0; i < seats.length; i++) {
        assert.equal(await token.admins(i), seats[i], 'all seats remain unchanged');
        assert.equal(await token.rotationApprovals(id, seats[i]), false, 'no approval is persisted');
      }
    };
    await assertUnchanged();
    for (const signer of approvers) {
      await token.connect(signer).approveReplacement.staticCall(outgoing, incoming);
      await assertUnchanged();
    }
    // Repeating a caller still cannot accumulate a vote through eth_call.
    await token.connect(approvers[0]).approveReplacement.staticCall(outgoing, incoming);
    await assertUnchanged();
    assert.equal(await provider.request({ method: 'eth_blockNumber', params: [] }), blockBefore,
      'rotation observations must not send transactions or mine blocks');
    console.log('ok 14 - rotation under five approvals: staticCall-only observations leave state unchanged');
  } finally {
    rpc.destroy();
    await provider.disconnect();
  }
}

async function main() {
  const provider = ganache.provider({
    logging: { quiet: true },
    chain: { time: new Date(NOW * 1000) },
    wallet: { deterministic: true }
  });

  const initial = provider.getInitialAccounts();
  const keys = Object.keys(initial);
  const rpc = new ethers.BrowserProvider(provider);
  const signers = keys.map((k) => new ethers.NonceManager(new ethers.Wallet(initial[k].secretKey, rpc)));
  const addresses = await Promise.all(signers.map((s) => s.getAddress()));

  const admins = addresses.slice(0, 9);
  // The treasury is a signer so its exemption can be exercised; the fee wallet
  // only ever receives, so an ordinary address is enough.
  const treasurySigner = signers[9];
  const treasury = addresses[9];
  const feeWallet = ethers.Wallet.createRandom().address;
  const liquidity = ethers.Wallet.createRandom().address;
  const recipient = ethers.Wallet.createRandom().address;

  const { abi, bytecode } = compile();
  const factory = new ethers.ContractFactory(abi, bytecode, signers[0]);
  const token = await factory.deploy('MetaKakoon', 'MKK', feeWallet, treasury, liquidity, admins, EPOCH);
  await token.waitForDeployment();

  const asAdmin = (i) => token.connect(signers[i]);
  const idFor = (year, cycle) => token.liquidationId(year, cycle);
  const settles = async (i, year, cycle) => (await asAdmin(i).approveLiquidation(year, cycle)).wait();
  const refuses = (i, year, cycle, name) =>
    expectRevert(() => asAdmin(i).approveLiquidation.staticCall(year, cycle), name);
  const advance = async (seconds) => {
    await provider.request({ method: 'evm_increaseTime', params: [seconds] });
    await provider.request({ method: 'evm_mine', params: [] });
  };

  const [openYear, openCycle] = await token.openCycle();
  assert.equal(Number(openYear), YEAR, 'anchor should place the test in 2027');
  assert.equal(Number(openCycle), OPEN_CYCLE, 'unexpected open slot');

  // ---- 1. A settlement in its own slot succeeds at the fifth approval.
  await (await token.connect(signers[0]).transfer(recipient, 10_000n)).wait();
  assert.equal(
    await token.INFLATION_BPS_PER_SETTLEMENT(),
    500n,
    'settlement inflation must be 5% of the burn'
  );
  const fees = await token.balanceOf(feeWallet);
  assert.equal(fees, 500n, 'transfer should have moved 5% into the fee wallet');
  const supplyBefore = await token.totalSupply();
  const id = await idFor(YEAR, OPEN_CYCLE);

  for (let i = 0; i < 4; i++) await settles(i, YEAR, OPEN_CYCLE);
  assert.equal(await token.settled(id), false, 'four approvals must not settle');
  await settles(4, YEAR, OPEN_CYCLE);
  assert.equal(await token.settled(id), true, 'fifth approval must settle');
  assert.equal(await token.balanceOf(feeWallet), 0n, 'settlement must burn the fee balance');
  assert.equal(
    await token.totalSupply(),
    supplyBefore - fees + (fees * 500n) / 10_000n,
    'supply must fall by the burn and rise by 5% of it per settlement'
  );
  console.log('ok 1 - settlement in its own slot');

  // ---- 2. A future slot is refused.
  const futureRevert = await refuses(0, YEAR, OPEN_CYCLE + 1, 'SlotNotOpen');
  assert.equal(Number(futureRevert.revert.args[1]), OPEN_CYCLE + 1);
  assert.equal(await token.settled(idFor(YEAR, OPEN_CYCLE + 1)), false);
  console.log('ok 2 - future slot rejected (SlotNotOpen)');

  // ---- 3. A past slot is refused, even within the same year.
  const pastRevert = await refuses(0, YEAR, OPEN_CYCLE - 1, 'SlotPassed');
  assert.equal(Number(pastRevert.revert.args[1]), OPEN_CYCLE - 1);
  assert.equal(await token.settled(idFor(YEAR, OPEN_CYCLE - 1)), false);
  console.log('ok 3 - past slot rejected (SlotPassed)');

  // ---- 4. A second settlement in the same slot is refused.
  await refuses(5, YEAR, OPEN_CYCLE, 'AlreadySettled');
  for (let i = 0; i < 5; i++) await refuses(i, YEAR, OPEN_CYCLE, 'AlreadySettled');
  console.log('ok 4 - second settlement in the same slot rejected (AlreadySettled)');

  // ---- 5. An empty fee wallet refuses the settlement without consuming the slot.
  await advance(CYCLE_SECONDS);
  const [nextYear, nextCycle] = await token.openCycle();
  assert.equal(Number(nextYear), YEAR);
  assert.equal(Number(nextCycle), OPEN_CYCLE + 1, 'time should have moved one slot on');
  const nextId = await idFor(YEAR, OPEN_CYCLE + 1);
  assert.equal(await token.balanceOf(feeWallet), 0n, 'fee wallet should be empty here');

  await refuses(0, YEAR, OPEN_CYCLE + 1, 'NothingToBurn');
  assert.equal(await token.settled(nextId), false, 'a refused settlement must not consume the slot');
  assert.equal(await token.approvalCount(nextId), 0n, 'the refused approval must not be recorded');

  // Same slot, now with something to burn: it settles.
  await (await token.connect(signers[0]).transfer(recipient, 10_000n)).wait();
  for (let i = 0; i < 4; i++) await settles(i, YEAR, OPEN_CYCLE + 1);
  assert.equal(await token.settled(nextId), false);
  await settles(4, YEAR, OPEN_CYCLE + 1);
  assert.equal(await token.settled(nextId), true, 'slot must still be settleable after the refusal');
  assert.equal(await token.balanceOf(feeWallet), 0n);
  console.log('ok 5 - empty fee wallet reverts and the slot survives');

  // ---- 6. The treasury pays no fee when it distributes.
  const beforeFee = await token.balanceOf(feeWallet);
  const beforeRecipient = await token.balanceOf(recipient);
  await (await token.connect(treasurySigner).transfer(recipient, 1_000n)).wait();
  assert.equal(await token.balanceOf(feeWallet), beforeFee, 'treasury distribution must not accrue a fee');
  assert.equal(
    await token.balanceOf(recipient),
    beforeRecipient + 1_000n,
    'treasury distribution must arrive in full'
  );
  // A transfer *to* the treasury still pays, like any other recipient.
  await (await token.connect(signers[0]).transfer(treasury, 1_000n)).wait();
  assert.equal(await token.balanceOf(feeWallet), beforeFee + 50n, 'a transfer to the treasury still pays 5%');
  console.log('ok 6 - treasury distributions are fee-free, receipts are not');

  // ---- 7. An admin seat rotates on five approvals, so a lost key cannot
  //         freeze settlement permanently.
  const replacement = ethers.Wallet.createRandom().address;
  const rotationId = await token.rotationId(admins[0], replacement);
  for (let i = 1; i <= 4; i++) await (await asAdmin(i).approveReplacement(admins[0], replacement)).wait();
  assert.equal(await token.rotated(rotationId), false, 'four approvals must not rotate');
  assert.equal(await token.isAdmin(admins[0]), true, 'admin must survive four approvals');
  await (await asAdmin(5).approveReplacement(admins[0], replacement)).wait();
  assert.equal(await token.rotated(rotationId), true, 'fifth approval must rotate');
  assert.equal(await token.isAdmin(admins[0]), false, 'outgoing admin must lose the seat');
  assert.equal(await token.isAdmin(replacement), true, 'incoming admin must gain the seat');
  assert.equal(await token.admins(0), replacement, 'the fixed-size seat array must be updated');

  // Guard rails: a duplicate seat, the same address and the zero address are all
  // refused, and the outgoing admin can no longer sign.
  await expectRevert(
    () => asAdmin(1).approveReplacement.staticCall(admins[0], replacement),
    'BadReplacement'
  );
  await expectRevert(
    () => asAdmin(0).approveReplacement.staticCall(admins[1], ethers.Wallet.createRandom().address),
    'NotAdmin'
  );
  await expectRevert(
    () => asAdmin(1).approveReplacement.staticCall(admins[1], admins[2]),
    'BadReplacement'
  );
  console.log('ok 7 - admin rotation needs five approvals and updates the seat');

  // Events from this contract only, decoded through its own ABI.
  const eventsOf = (receipt) =>
    receipt.logs
      .filter((log) => log.address === token.target)
      .map((log) => {
        try {
          return token.interface.parseLog(log);
        } catch {
          return null;
        }
      })
      .filter(Boolean);

  // ---- 8. A transfer debits `value` and the two Transfer events sum to it.
  const payer = signers[1];
  const payerAddress = admins[1];
  const feeRecipient = ethers.Wallet.createRandom().address;
  const VALUE = 10_000n;
  const FEE = (VALUE * 500n) / 10_000n;
  const NET = VALUE - FEE;

  const payerBefore = await token.balanceOf(payerAddress);
  const recipientBefore = await token.balanceOf(feeRecipient);
  const feeBefore = await token.balanceOf(feeWallet);
  const receipt = await (await token.connect(payer).transfer(feeRecipient, VALUE)).wait();

  assert.equal(await token.balanceOf(payerAddress), payerBefore - VALUE, 'sender must be debited the full value');
  assert.equal(await token.balanceOf(feeRecipient), recipientBefore + NET, 'recipient must receive value minus fee');
  assert.equal(await token.balanceOf(feeWallet), feeBefore + FEE, 'fee wallet must receive the fee');

  const transfers = eventsOf(receipt).filter((e) => e.name === 'Transfer');
  assert.equal(transfers.length, 2, 'a fee-paying transfer must emit two Transfer events');
  const total = transfers.reduce((sum, e) => sum + e.args.value, 0n);
  assert.equal(total, VALUE, 'the two Transfer events must sum to the debited value');
  assert.equal(total, payerBefore - (await token.balanceOf(payerAddress)), 'events must equal the debit');
  const toRecipient = transfers.find((e) => e.args.to === feeRecipient);
  const toFeeWallet = transfers.find((e) => e.args.to === feeWallet);
  assert.equal(toRecipient.args.value, NET, 'recipient Transfer must carry the net amount');
  assert.equal(toFeeWallet.args.value, FEE, 'fee Transfer must carry the fee');
  assert.equal(toRecipient.args.from, payerAddress, 'both transfers originate from the payer');
  assert.equal(toFeeWallet.args.from, payerAddress, 'both transfers originate from the payer');
  assert.equal(
    eventsOf(receipt).filter((e) => e.name === 'Fee').length,
    1,
    'the Fee event accompanies the fee transfer'
  );
  console.log('ok 8 - transfer debits value and both Transfer events sum to it');

  // ---- 9. A zero-value transfer succeeds and moves nothing.
  const zeroRecipient = ethers.Wallet.createRandom().address;
  const zeroBefore = await token.balanceOf(zeroRecipient);
  const zeroReceipt = await (await token.connect(payer).transfer(zeroRecipient, 0n)).wait();
  assert.equal(zeroReceipt.status, 1, 'a zero-value transfer must not revert');
  assert.equal(await token.balanceOf(zeroRecipient), zeroBefore, 'a zero-value transfer moves nothing');
  const zeroEvents = eventsOf(zeroReceipt);
  assert.equal(zeroEvents.filter((e) => e.name === 'Transfer').length, 1, 'one Transfer event is still emitted');
  assert.equal(zeroEvents.find((e) => e.name === 'Transfer').args.value, 0n, 'it carries zero');
  assert.equal(zeroEvents.filter((e) => e.name === 'Fee').length, 0, 'no fee is charged on zero');
  console.log('ok 9 - zero-value transfer succeeds and moves nothing');

  // ---- 10. Finite allowances spend the full debit, including its fee.
  const spender = signers[2];
  await (await token.connect(payer).approve(addresses[2], VALUE)).wait();
  const allowanceRecipientBefore = await token.balanceOf(feeRecipient);
  await (await token.connect(spender).transferFrom(payerAddress, feeRecipient, VALUE)).wait();
  assert.equal(await token.allowance(payerAddress, addresses[2]), 0n);
  assert.equal(await token.balanceOf(feeRecipient), allowanceRecipientBefore + NET);
  console.log('ok 10 - finite allowance decreases by the full transfer value');

  // ---- 11. Solidity's uint256 maximum allowance is never decremented.
  await (await token.connect(payer).approve(addresses[2], ethers.MaxUint256)).wait();
  await (await token.connect(spender).transferFrom(payerAddress, feeRecipient, VALUE)).wait();
  assert.equal(await token.allowance(payerAddress, addresses[2]), ethers.MaxUint256);
  console.log('ok 11 - maximum uint256 allowance is preserved');

  // ---- 12. Insufficient allowance refuses the transfer without moving funds.
  await (await token.connect(payer).approve(addresses[2], 1n)).wait();
  const protectedBalance = await token.balanceOf(payerAddress);
  await expectRevert(
    () => token.connect(spender).transferFrom.staticCall(payerAddress, feeRecipient, VALUE),
    'InsufficientAllowance'
  );
  assert.equal(await token.balanceOf(payerAddress), protectedBalance);
  assert.equal(await token.allowance(payerAddress, addresses[2]), 1n);
  console.log('ok 12 - insufficient allowance rejects without changing balances');

  // ---- 13. Direct deposits to the collector incur no second fee.
  const collectorBefore = await token.balanceOf(feeWallet);
  const directReceipt = await (await token.connect(payer).transfer(feeWallet, VALUE)).wait();
  assert.equal(await token.balanceOf(feeWallet), collectorBefore + VALUE);
  assert.equal(eventsOf(directReceipt).filter((event) => event.name === 'Transfer').length, 1);
  assert.equal(eventsOf(directReceipt).filter((event) => event.name === 'Fee').length, 0);
  console.log('ok 13 - direct fee-wallet deposits are fee-free');

  await testAdministrativeRotationUnderFive();
  console.log('\n14 passed');
  rpc.destroy();
  await provider.disconnect();
}

main().then(
  () => process.exit(0),
  (err) => {
    console.error(err);
    process.exit(1);
  }
);
