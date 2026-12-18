import test from "node:test";
import assert from "node:assert/strict";
import { getAddress, Wallet } from "ethers";
import {
  BridgeService,
  MemoryBridgeStore,
  bridgeDepositMemo,
  parseBridgeDepositMemo,
  releaseDigest,
  signDigest,
  signMint,
  signRelease,
  verifyMintSignatures,
  verifyReleaseSignatures,
} from "../src/bridge.ts";

const LOVERIVER_DEPOSIT = "flVJQT4j2KRW64QheBs3EqBcvARE6YCnJESo";
const LOVERIVER_RECIPIENT = "flVF4Uyud5CAudsoi6R5j14QTkshqFrn8BBt";
const LOVERIVER_CHAIN = "loveriver-entangle-1";

function wallets(count: number) {
  return Array.from({ length: count }, () => Wallet.createRandom());
}

test("bridge memos round-trip and reject bad input", () => {
  const recipient = Wallet.createRandom().address;
  const memo = bridgeDepositMemo(8453n, recipient);
  assert.equal(memo, `bridge:8453:${getAddress(recipient)}`);

  const parsed = parseBridgeDepositMemo(memo);
  assert.equal(parsed.chainId, 8453n);
  assert.equal(parsed.recipient, getAddress(recipient));

  assert.throws(() => parseBridgeDepositMemo("hello"), /not a bridge/);
  assert.throws(() => parseBridgeDepositMemo("bridge:0:0x0000000000000000000000000000000000000000"), /positive/);
  assert.throws(() => bridgeDepositMemo(0n, recipient), /positive/);
  assert.throws(() => bridgeDepositMemo(1n, "0x123"), /EVM address/);
  assert.throws(
    () => bridgeDepositMemo(1n, "0x0000000000000000000000000000000000000000"),
    /non-zero/,
  );
});

test("mint signatures need the threshold, sorted unique validators", async () => {
  const signers = wallets(3);
  const validators = signers.map((signer) => signer.address);
  const auth = {
    chainId: 8453n,
    bridge: Wallet.createRandom().address,
    recipient: Wallet.createRandom().address,
    amount8: 1_500_000_000n,
    nonce: 42n,
    deadline: BigInt(Math.floor(Date.now() / 1000)) + 3600n,
  };
  const signatures = await signMint(auth, signers.slice(0, 2));
  verifyMintSignatures(auth, signatures, validators, 2);

  assert.throws(
    () => verifyMintSignatures(auth, [...signatures].reverse(), validators, 2),
    /not sorted/,
  );
  assert.throws(
    () => verifyMintSignatures(auth, [signatures[0]!, signatures[0]!], validators, 2),
    /not sorted/,
  );
  assert.throws(
    () => verifyMintSignatures({ ...auth, amount8: auth.amount8 + 1n }, signatures, validators, 2),
    /not a validator/,
  );
  assert.throws(
    () => verifyMintSignatures({ ...auth, chainId: 1n }, signatures, validators, 2),
    /not a validator/,
  );
  assert.throws(
    () => verifyMintSignatures({ ...auth, deadline: auth.deadline + 1n }, signatures, validators, 2),
    /not a validator/,
  );
  const expiredAuth = { ...auth, deadline: 1n };
  const expiredSignatures = await signMint(expiredAuth, signers.slice(0, 2));
  assert.throws(
    () => verifyMintSignatures(expiredAuth, expiredSignatures, validators, 2),
    /expired/,
  );
  assert.throws(
    () => verifyMintSignatures(auth, [signatures[0]!], validators, 3),
    /not enough/,
  );

  const outsider = Wallet.createRandom();
  const outsiderSignatures = await signMint(auth, [signers[0]!, outsider]);
  assert.throws(
    () => verifyMintSignatures(auth, outsiderSignatures, validators, 2),
    /not a validator/,
  );
});

test("release signatures cover the burn and the Loveriver recipient", async () => {
  const signers = wallets(3);
  const validators = signers.map((signer) => signer.address);
  const auth = {
    chainId: 8453n,
    bridge: Wallet.createRandom().address,
    loveriverChainId: LOVERIVER_CHAIN,
    depositAddress: LOVERIVER_DEPOSIT,
    recipient: LOVERIVER_RECIPIENT,
    amount8: 500n,
    burnTxHash: `0x${"ab".repeat(32)}`,
    logIndex: 0,
  };
  const signatures = await signRelease(auth, signers.slice(0, 2));
  verifyReleaseSignatures(auth, signatures, validators, 2);

  assert.throws(
    () =>
      verifyReleaseSignatures(
        { ...auth, recipient: "not-a-loveriver-address" },
        signatures,
        validators,
        2,
      ),
    /Loveriver address/,
  );
  assert.throws(
    () => verifyReleaseSignatures({ ...auth, chainId: 1n }, signatures, validators, 2),
    /not a validator/,
  );
});

test("the service mints and releases once per chain transaction", async () => {
  const signers = wallets(3);
  const validators = signers.map((signer) => signer.address);
  const bridge = Wallet.createRandom().address;
  const recipient = Wallet.createRandom().address;
  const mints: unknown[] = [];
  const releases: unknown[] = [];
  const service = new BridgeService({
    loveriverChainId: LOVERIVER_CHAIN,
    depositAddress: LOVERIVER_DEPOSIT,
    chains: { "8453": { bridge } },
    validators,
    threshold: 2,
    mintTtlSeconds: 120,
    signer: {
      async sign(digest) {
        return signDigest(digest, signers.slice(0, 2));
      },
    },
    store: new MemoryBridgeStore(),
    evm: {
      async mint(auth, signatures) {
        mints.push({ auth, signatures });
        return `0x${"cd".repeat(32)}`;
      },
    },
    loveriver: {
      async release(auth, signatures) {
        releases.push({ auth, signatures });
        return `0x${"ef".repeat(32)}`;
      },
    },
  });

  const deposit = {
    txHash: `0x${"11".repeat(32)}`,
    to: LOVERIVER_DEPOSIT,
    amount8: 1_000n,
    memo: bridgeDepositMemo(8453n, recipient),
  };
  const timeBefore = BigInt(Math.floor(Date.now() / 1000));
  const first = await service.handleDeposit(deposit);
  const timeAfter = BigInt(Math.floor(Date.now() / 1000));
  assert.equal(first, `0x${"cd".repeat(32)}`);
  assert.equal(mints.length, 1);
  const minted = mints[0] as { auth: { deadline: bigint } };
  assert.ok(minted.auth.deadline >= timeBefore + 120n);
  assert.ok(minted.auth.deadline <= timeAfter + 120n);
  assert.equal(await service.handleDeposit(deposit), null);
  assert.equal(mints.length, 1);

  await assert.rejects(
    () => service.handleDeposit({ ...deposit, to: LOVERIVER_RECIPIENT }),
    /bridge address/,
  );
  await assert.rejects(
    () =>
      service.handleDeposit({
        ...deposit,
        txHash: `0x${"22".repeat(32)}`,
        memo: bridgeDepositMemo(1n, recipient),
      }),
    /not configured/,
  );

  const burn = {
    chainId: 8453n,
    bridge,
    txHash: `0x${"33".repeat(32)}`,
    amount8: 1_000n,
    recipient: LOVERIVER_RECIPIENT,
    logIndex: 0,
  };
  const released = await service.handleBurn(burn);
  assert.equal(released, `0x${"ef".repeat(32)}`);
  assert.equal(releases.length, 1);
  assert.equal(await service.handleBurn(burn), null);
  assert.equal(releases.length, 1);

  // A transaction can contain more than one Burn log.
  assert.equal(await service.handleBurn({ ...burn, logIndex: 1 }), `0x${"ef".repeat(32)}`);
  assert.equal(releases.length, 2);
  assert.equal(await service.handleBurn({ ...burn, logIndex: 1 }), null);

  await assert.rejects(
    () => service.handleBurn({ ...burn, txHash: `0x${"44".repeat(32)}`, recipient: "bad" }),
    /Loveriver address/,
  );
  await assert.rejects(
    () =>
      service.handleBurn({
        ...burn,
        bridge: Wallet.createRandom().address,
        txHash: `0x${"55".repeat(32)}`,
      }),
    /configured bridge/,
  );
});

test("the service rejects a validator or threshold mismatch before reserving or minting", async () => {
  const signers = wallets(3);
  const validators = signers
    .map((signer) => signer.address)
    .sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : 1));
  const bridge = Wallet.createRandom().address;
  const recipient = Wallet.createRandom().address;
  const deposit = {
    txHash: `0x${"11".repeat(32)}`,
    to: LOVERIVER_DEPOSIT,
    amount8: 1_000n,
    memo: bridgeDepositMemo(8453n, recipient),
  };
  let onChainConfig: { validators: string[]; threshold: bigint } = {
    validators,
    threshold: 2n,
  };
  let readError: Error | null = null;
  let reservations = 0;
  let signatures = 0;
  let mints = 0;
  const service = new BridgeService({
    loveriverChainId: LOVERIVER_CHAIN,
    depositAddress: LOVERIVER_DEPOSIT,
    chains: { "8453": { bridge } },
    validators,
    threshold: 2,
    signer: {
      async sign(digest) {
        signatures += 1;
        return signDigest(digest, signers.slice(0, 2));
      },
    },
    store: {
      reserve() {
        reservations += 1;
        return true;
      },
    },
    evm: {
      async mint() {
        mints += 1;
        return `0x${"cd".repeat(32)}`;
      },
      async readConfig(chainId, contract) {
        assert.equal(chainId, 8453n);
        assert.equal(contract.toLowerCase(), bridge.toLowerCase());
        if (readError) throw readError;
        return onChainConfig;
      },
    },
    loveriver: {
      async release() {
        throw new Error("unexpected release");
      },
    },
  });

  onChainConfig = {
    validators: [validators[0]!, Wallet.createRandom().address, validators[2]!],
    threshold: 2n,
  };
  await assert.rejects(
    () => service.handleDeposit(deposit),
    /validators .* do not match the deployed contract/,
  );
  assert.equal(reservations, 0);
  assert.equal(signatures, 0);
  assert.equal(mints, 0);

  onChainConfig = { validators, threshold: 3n };
  await assert.rejects(
    () => service.handleDeposit(deposit),
    /threshold 2 does not match deployed contract threshold 3/,
  );
  assert.equal(reservations, 0);
  assert.equal(signatures, 0);
  assert.equal(mints, 0);

  onChainConfig = { validators, threshold: 2n };
  readError = new Error("RPC down");
  await assert.rejects(
    () => service.handleDeposit(deposit),
    /cannot read deployed bridge config for chain 8453: RPC down/,
  );
  assert.equal(reservations, 0);
  assert.equal(signatures, 0);
  assert.equal(mints, 0);

  readError = null;
  assert.equal(await service.handleDeposit(deposit), `0x${"cd".repeat(32)}`);
  assert.equal(reservations, 1);
  assert.equal(signatures, 1);
  assert.equal(mints, 1);
});
