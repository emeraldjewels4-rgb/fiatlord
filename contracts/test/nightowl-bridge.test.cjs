// Tests for contracts/NightOwlBridge.sol.
//
// Run from contracts/ after `npm ci`:
//   node test/nightowl-bridge.test.cjs
//
// This testnet prototype checks the mint signature threshold, replay
// protection, burn event and pause. It does not test a real Loveriver deposit
// or a real release; those are service-side paths.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const ganache = require('ganache');
const { ethers } = require('ethers');
const solc = require('solc');

const UNIT_SCALE = 10n ** 10n;
const LOVERIVER_RECIPIENT = 'flVJQT4j2KRW64QheBs3EqBcvARE6YCnJESo';
const LOVERIVER_BODY = '54f5bc5112ae5ab2da7c83766055959b73d5809e';
const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

function base58Encode(bytes) {
  let zeros = 0;
  while (zeros < bytes.length && bytes[zeros] === 0) zeros += 1;
  let value = 0n;
  for (const byte of bytes) value = (value << 8n) | BigInt(byte);
  let encoded = '';
  while (value > 0n) {
    encoded = BASE58_ALPHABET[Number(value % 58n)] + encoded;
    value /= 58n;
  }
  return '1'.repeat(zeros) + encoded;
}

function loveriverAddress(bodyHex, version = 0x46) {
  const body = Buffer.from(bodyHex, 'hex');
  assert.equal(body.length, 20);
  const payload = Buffer.concat([Buffer.from([version]), body]);
  const checksum = crypto.createHash('sha256').update(payload).digest().subarray(0, 4);
  return 'fl' + base58Encode(Buffer.concat([payload, checksum]));
}

function compile() {
  const source = fs.readFileSync(path.resolve(__dirname, '../NightOwlBridge.sol'), 'utf8');
  const input = {
    language: 'Solidity',
    sources: { 'NightOwlBridge.sol': { content: source } },
    settings: {
      optimizer: { enabled: false, runs: 200 },
      outputSelection: { '*': { '*': ['abi', 'evm.bytecode.object'] } },
    },
  };
  const out = JSON.parse(solc.compile(JSON.stringify(input)));
  const errors = (out.errors || []).filter((error) => error.severity === 'error');
  if (errors.length) throw new Error(errors.map((error) => error.formattedMessage).join('\n'));
  const contract = out.contracts['NightOwlBridge.sol'].NightOwlBridge;
  return { abi: contract.abi, bytecode: `0x${contract.evm.bytecode.object}` };
}

function sortedValidators(validators, addresses) {
  return validators
    .map((signer, index) => ({ signer, address: addresses[index] }))
    .sort((a, b) => (a.address.toLowerCase() < b.address.toLowerCase() ? -1 : 1));
}

function mintDigest(chainId, bridge, recipient, amount8, nonce, deadline) {
  return ethers.keccak256(
    ethers.AbiCoder.defaultAbiCoder().encode(
      ['uint256', 'address', 'address', 'uint256', 'uint256', 'uint256', 'string'],
      [chainId, bridge, recipient, amount8, nonce, deadline, 'mint'],
    ),
  );
}

async function signSorted(digest, validators) {
  const signatures = [];
  for (const validator of validators) {
    signatures.push(await validator.signer.signMessage(ethers.getBytes(digest)));
  }
  return signatures;
}

const SECP256K1_N = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141n;

// Wrong-domain digests recover unrelated addresses. Sort the signatures by
// their recovered signers so the contract reaches the validator-set check.
async function signSortedByRecovered(digest, validatorSigners) {
  const entries = [];
  for (const signer of validatorSigners) {
    const signature = await signer.signMessage(ethers.getBytes(digest));
    entries.push({
      address: ethers.verifyMessage(ethers.getBytes(digest), signature),
      signature,
    });
  }
  return entries
    .sort((a, b) => (a.address.toLowerCase() < b.address.toLowerCase() ? -1 : 1))
    .map((entry) => entry.signature);
}

function withHighS(signature) {
  const bytes = ethers.getBytes(signature);
  const s = BigInt(ethers.hexlify(bytes.slice(32, 64)));
  const highS = SECP256K1_N - s;
  if (highS <= SECP256K1_N / 2n) throw new Error('signature did not have low s');
  const v = bytes[64] === 27 ? 28 : 27;
  return ethers.concat([
    bytes.slice(0, 32),
    ethers.toBeHex(highS, 32),
    ethers.toBeHex(v, 1),
  ]);
}

function withBadV(signature) {
  const bytes = Uint8Array.from(ethers.getBytes(signature));
  bytes[64] = 2; // v=2 becomes 29 after the contract adds 27; it must be 27 or 28.
  return ethers.hexlify(bytes);
}

function withoutLastByte(signature) {
  return ethers.hexlify(ethers.getBytes(signature).slice(0, 64));
}

async function expectRevert(thunk, expected) {
  try {
    await thunk();
  } catch (error) {
    const reason =
      error?.revert?.args?.[0] ?? error?.reason ?? error?.shortMessage ?? error?.message;
    assert.match(String(reason), new RegExp(expected));
    return;
  }
  assert.fail(`expected revert containing "${expected}", but the call succeeded`);
}

async function main() {
  const provider = ganache.provider({
    logging: { quiet: true },
    wallet: { deterministic: true },
  });
  const rpc = new ethers.BrowserProvider(provider);
  const accounts = provider.getInitialAccounts();
  const entries = Object.entries(accounts);
  const signers = entries.map(
    ([, account]) => new ethers.Wallet(account.secretKey, rpc),
  );
  const addresses = entries.map(([address]) => ethers.getAddress(address));
  const senders = signers.map((signer) => new ethers.NonceManager(signer));
  const owner = senders[0];
  const deployer = senders[6];
  const nextOwner = senders[7];
  const validatorSigners = signers.slice(1, 4);
  const validators = sortedValidators(validatorSigners, addresses.slice(1, 4));
  const recipient = addresses[4];

  const { abi, bytecode } = compile();
  const factory = new ethers.ContractFactory(abi, bytecode, deployer);
  const bridge = await factory.deploy(
    addresses[0],
    validators.map((validator) => validator.address),
    2,
  );
  await bridge.waitForDeployment();
  assert.equal(await bridge.owner(), addresses[0]);

  // The deployer is not the owner when the constructor names another owner.
  await expectRevert(
    () => bridge.connect(deployer).setPaused.staticCall(true),
    'not owner',
  );
  await (await bridge.connect(owner).setPaused(true)).wait();
  assert.equal(await bridge.paused(), true);
  await (await bridge.connect(owner).setPaused(false)).wait();
  assert.equal(await bridge.paused(), false);

  const chainId = (await rpc.getNetwork()).chainId;
  const bridgeAddress = await bridge.getAddress();
  const amount8 = 1_500_000_000n; // 15 NIGHTOWL
  const latestBlock = await rpc.getBlock('latest');
  assert.ok(latestBlock, 'latest block is missing');
  const latestTimestamp = BigInt(latestBlock.timestamp);
  const deadline = latestTimestamp + 3600n;
  const expiredDeadline = latestTimestamp > 1n ? latestTimestamp - 1n : 1n;
  const nonce = 42n;
  const digest = mintDigest(
    chainId,
    bridgeAddress,
    recipient,
    amount8,
    nonce,
    deadline,
  );

  // Two sorted validator signatures mint the wrapped amount at 18 decimals.
  const signatures = await signSorted(digest, validators.slice(0, 2));

  // Paused blocks mint and burn even when their arguments are valid.
  await (await bridge.connect(owner).setPaused(true)).wait();
  await expectRevert(
    () => bridge.mint.staticCall(recipient, amount8, nonce, deadline, signatures),
    'paused',
  );
  await expectRevert(
    () => bridge.connect(senders[4]).burn.staticCall(amount8, LOVERIVER_RECIPIENT),
    'paused',
  );
  await (await bridge.connect(owner).setPaused(false)).wait();

  await (
    await bridge.connect(owner).mint(recipient, amount8, nonce, deadline, signatures)
  ).wait();
  assert.equal(await bridge.balanceOf(recipient), amount8 * UNIT_SCALE);
  assert.equal(await bridge.totalSupply(), amount8 * UNIT_SCALE);

  // A used digest cannot mint again.
  await expectRevert(
    () => bridge.mint.staticCall(recipient, amount8, nonce, deadline, signatures),
    'mint already used',
  );

  // Signatures for an expired deadline are refused.
  const expiredNonce = 46n;
  const expiredDigest = mintDigest(
    chainId,
    bridgeAddress,
    recipient,
    amount8,
    expiredNonce,
    expiredDeadline,
  );
  const expiredSignatures = await signSorted(expiredDigest, validators.slice(0, 2));
  await expectRevert(
    () =>
      bridge.mint.staticCall(
        recipient,
        amount8,
        expiredNonce,
        expiredDeadline,
        expiredSignatures,
      ),
    'mint expired',
  );

  // One signature is below the threshold.
  const belowNonce = 43n;
  await expectRevert(
    () =>
      bridge.mint.staticCall(
        recipient,
        amount8,
        belowNonce,
        deadline,
        [signatures[0]],
      ),
    'not enough signatures',
  );

  // A signer outside the validator set is refused.
  const outsiderNonce = 44n;
  const outsiderDigest = mintDigest(
    chainId,
    bridgeAddress,
    recipient,
    amount8,
    outsiderNonce,
    deadline,
  );
  const outsiderSignature = await signers[5].signMessage(ethers.getBytes(outsiderDigest));
  const validatorSignature = await validators[0].signer.signMessage(
    ethers.getBytes(outsiderDigest),
  );
  const outsiderPair = [
    { address: validators[0].address, signature: validatorSignature },
    { address: addresses[5], signature: outsiderSignature },
  ]
    .sort((a, b) => (a.address.toLowerCase() < b.address.toLowerCase() ? -1 : 1))
    .map((entry) => entry.signature);
  await expectRevert(
    () => bridge.mint.staticCall(recipient, amount8, outsiderNonce, deadline, outsiderPair),
    'not a validator',
  );

  // Reversed signatures are refused; the contract requires ascending signers.
  const reversedNonce = 45n;
  const reversedDigest = mintDigest(
    chainId,
    bridgeAddress,
    recipient,
    amount8,
    reversedNonce,
    deadline,
  );
  const reversed = await signSorted(reversedDigest, [...validators.slice(0, 2)].reverse());
  await expectRevert(
    () => bridge.mint.staticCall(recipient, amount8, reversedNonce, deadline, reversed),
    'signatures not sorted',
  );

  // Malformed and malleable signatures are refused.
  const highSNonce = 47n;
  const highSDigest = mintDigest(chainId, bridgeAddress, recipient, amount8, highSNonce, deadline);
  const highSBase = await signSorted(highSDigest, validators.slice(0, 2));
  await expectRevert(
    () =>
      bridge.mint.staticCall(recipient, amount8, highSNonce, deadline, [
        withHighS(highSBase[0]),
        highSBase[1],
      ]),
    'high signature s',
  );

  const badVNonce = 48n;
  const badVDigest = mintDigest(chainId, bridgeAddress, recipient, amount8, badVNonce, deadline);
  const badVBase = await signSorted(badVDigest, validators.slice(0, 2));
  await expectRevert(
    () =>
      bridge.mint.staticCall(recipient, amount8, badVNonce, deadline, [
        withBadV(badVBase[0]),
        badVBase[1],
      ]),
    'bad signature v',
  );

  const shortSigNonce = 49n;
  const shortSigDigest = mintDigest(chainId, bridgeAddress, recipient, amount8, shortSigNonce, deadline);
  const shortSigBase = await signSorted(shortSigDigest, validators.slice(0, 2));
  await expectRevert(
    () =>
      bridge.mint.staticCall(recipient, amount8, shortSigNonce, deadline, [
        withoutLastByte(shortSigBase[0]),
        shortSigBase[1],
      ]),
    'bad signature length',
  );

  // A 65-byte signature that recovers the zero address is invalid.
  const zeroRecoverNonce = 50n;
  const zeroRecoverDigest = mintDigest(
    chainId,
    bridgeAddress,
    recipient,
    amount8,
    zeroRecoverNonce,
    deadline,
  );
  const zeroRecoverBase = await signSorted(zeroRecoverDigest, validators.slice(0, 2));
  const zeroRecoverSignature = ethers.concat([
    '0x' + '00'.repeat(32),
    '0x' + '00'.repeat(31) + '01',
    '0x1b',
  ]);
  await expectRevert(
    () =>
      bridge.mint.staticCall(recipient, amount8, zeroRecoverNonce, deadline, [
        zeroRecoverSignature,
        zeroRecoverBase[1],
      ]),
    'bad signature',
  );

  // Signatures for another chain or another bridge address are not valid here.
  const wrongChainNonce = 51n;
  const wrongChainDigest = mintDigest(
    chainId + 1n,
    bridgeAddress,
    recipient,
    amount8,
    wrongChainNonce,
    deadline,
  );
  const wrongChainSignatures = await signSortedByRecovered(
    wrongChainDigest,
    validators.slice(0, 2).map((validator) => validator.signer),
  );
  await expectRevert(
    () =>
      bridge.mint.staticCall(
        recipient,
        amount8,
        wrongChainNonce,
        deadline,
        wrongChainSignatures,
      ),
    'not a validator',
  );

  const wrongBridgeNonce = 52n;
  const wrongBridgeDigest = mintDigest(
    chainId,
    addresses[6],
    recipient,
    amount8,
    wrongBridgeNonce,
    deadline,
  );
  const wrongBridgeSignatures = await signSortedByRecovered(
    wrongBridgeDigest,
    validators.slice(0, 2).map((validator) => validator.signer),
  );
  await expectRevert(
    () =>
      bridge.mint.staticCall(
        recipient,
        amount8,
        wrongBridgeNonce,
        deadline,
        wrongBridgeSignatures,
      ),
    'not a validator',
  );

  // Bad Loveriver recipients are refused, including a full-length address
  // with the wrong checksum, before the wrapped balance is burned.
  assert.equal(loveriverAddress(LOVERIVER_BODY), LOVERIVER_RECIPIENT);
  const badRecipients = [
    'bad',
    `${LOVERIVER_RECIPIENT.slice(0, -1)}p`, // valid base58, wrong checksum
    `${LOVERIVER_RECIPIENT.slice(0, -1)}0`, // invalid base58 character
    `fx${LOVERIVER_RECIPIENT.slice(2)}`, // wrong prefix
    loveriverAddress(LOVERIVER_BODY, 0x47), // valid checksum, wrong version
    `${LOVERIVER_RECIPIENT}1`, // wrong length
  ];
  const balanceBeforeBadBurns = await bridge.balanceOf(recipient);
  for (const badRecipient of badRecipients) {
    await expectRevert(
      () => bridge.connect(senders[4]).burn.staticCall(amount8, badRecipient),
      'bad recipient',
    );
  }
  assert.equal(await bridge.balanceOf(recipient), balanceBeforeBadBurns);

  // Burning emits the release request and clears the wrapped balance.
  const burnTx = await bridge.connect(senders[4]).burn(amount8, LOVERIVER_RECIPIENT);
  const burnReceipt = await burnTx.wait();
  const burnLog = burnReceipt.logs
    .map((log) => {
      try {
        return bridge.interface.parseLog(log);
      } catch {
        return null;
      }
    })
    .find((event) => event && event.name === 'Burn');
  assert.ok(burnLog, 'Burn event is missing');
  assert.equal(burnLog.args.from, recipient);
  assert.equal(burnLog.args.amount8, amount8);
  assert.equal(burnLog.args.loveriverRecipient, LOVERIVER_RECIPIENT);
  assert.equal(await bridge.balanceOf(recipient), 0n);
  assert.equal(await bridge.totalSupply(), 0n);

  // setValidators is owner-only and rejects bad validator sets.
  await expectRevert(
    () => bridge.connect(deployer).setValidators.staticCall([addresses[8], addresses[9]], 1),
    'not owner',
  );
  const validatorOrderBefore = await Promise.all(
    validators.map((_, index) => bridge.validators(index)),
  );
  const nextValidators = sortedValidators(signers.slice(8, 10), addresses.slice(8, 10));
  const nextValidatorAddresses = nextValidators.map((validator) => validator.address);
  const badValidatorSets = [
    { next: [], threshold: 1, reason: 'no validators' },
    { next: [nextValidatorAddresses[0]], threshold: 0, reason: 'bad threshold' },
    { next: [nextValidatorAddresses[0]], threshold: 2, reason: 'bad threshold' },
    { next: [ethers.ZeroAddress], threshold: 1, reason: 'zero validator' },
    {
      next: [nextValidatorAddresses[1], nextValidatorAddresses[0]],
      threshold: 1,
      reason: 'validators not sorted',
    },
    {
      next: [nextValidatorAddresses[0], nextValidatorAddresses[0]],
      threshold: 1,
      reason: 'validators not sorted',
    },
  ];
  for (const bad of badValidatorSets) {
    await expectRevert(
      () => bridge.connect(owner).setValidators.staticCall(bad.next, bad.threshold),
      bad.reason,
    );
  }
  assert.equal(await bridge.threshold(), 2n);
  for (let index = 0; index < validatorOrderBefore.length; index += 1) {
    assert.equal(await bridge.validators(index), validatorOrderBefore[index]);
  }

  // Rotate to new validators with threshold 1; old validators can no longer mint.
  const rotateReceipt = await (
    await bridge.connect(owner).setValidators(nextValidatorAddresses, 1)
  ).wait();
  const validatorSetLog = rotateReceipt.logs
    .map((log) => {
      try {
        return bridge.interface.parseLog(log);
      } catch {
        return null;
      }
    })
    .find((event) => event && event.name === 'ValidatorSet');
  assert.ok(validatorSetLog, 'ValidatorSet event is missing');
  assert.deepEqual(Array.from(validatorSetLog.args.validators), nextValidatorAddresses);
  assert.equal(validatorSetLog.args.threshold, 1n);
  assert.equal(await bridge.threshold(), 1n);
  for (let index = 0; index < nextValidatorAddresses.length; index += 1) {
    assert.equal(await bridge.validators(index), nextValidatorAddresses[index]);
    assert.equal(await bridge.isValidator(nextValidatorAddresses[index]), true);
  }
  for (const oldValidator of validators) {
    assert.equal(await bridge.isValidator(oldValidator.address), false);
  }

  const rotatedNonce = 100n;
  const rotatedDigest = mintDigest(
    chainId,
    bridgeAddress,
    recipient,
    amount8,
    rotatedNonce,
    deadline,
  );
  const oldValidatorSignatures = await signSorted(rotatedDigest, validators.slice(0, 2));
  await expectRevert(
    () =>
      bridge.mint.staticCall(
        recipient,
        amount8,
        rotatedNonce,
        deadline,
        oldValidatorSignatures,
      ),
    'not a validator',
  );
  const newValidatorSignatures = await signSorted(rotatedDigest, nextValidators.slice(0, 1));
  await (
    await bridge.connect(owner).mint(
      recipient,
      amount8,
      rotatedNonce,
      deadline,
      newValidatorSignatures,
    )
  ).wait();
  assert.equal(await bridge.balanceOf(recipient), amount8 * UNIT_SCALE);
  await (await bridge.connect(senders[4]).burn(amount8, LOVERIVER_RECIPIENT)).wait();
  assert.equal(await bridge.balanceOf(recipient), 0n);

  // Ownership transfer is two-step and the old owner loses control after it.
  await expectRevert(
    () => bridge.connect(deployer).transferOwnership.staticCall(addresses[7]),
    'not owner',
  );
  await expectRevert(
    () => bridge.connect(owner).transferOwnership.staticCall(ethers.ZeroAddress),
    'zero owner',
  );
  await (await bridge.connect(owner).transferOwnership(addresses[7])).wait();
  assert.equal(await bridge.owner(), addresses[0]);
  assert.equal(await bridge.pendingOwner(), addresses[7]);
  await expectRevert(
    () => bridge.connect(deployer).acceptOwnership.staticCall(),
    'not pending owner',
  );
  await (await bridge.connect(nextOwner).acceptOwnership()).wait();
  assert.equal(await bridge.owner(), addresses[7]);
  assert.equal(await bridge.pendingOwner(), ethers.ZeroAddress);
  await expectRevert(
    () => bridge.connect(owner).setPaused.staticCall(true),
    'not owner',
  );
  await (await bridge.connect(nextOwner).setPaused(true)).wait();
  assert.equal(await bridge.paused(), true);
  await (await bridge.connect(nextOwner).setPaused(false)).wait();
  assert.equal(await bridge.paused(), false);

  console.log('NightOwlBridge: all checks passed');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
