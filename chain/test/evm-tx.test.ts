import assert from "node:assert/strict";
import { test } from "node:test";
import { Transaction, Wallet } from "ethers";
import { secp256k1 } from "@noble/curves/secp256k1";
import { generateKeyPair } from "../src/crypto.ts";
import {
  EVM_CHAIN_ID,
  EVM_FORK_HEIGHT,
  decodeEvmTransaction,
  rlpEncode,
  signEvmTransaction,
  weiToUnits,
} from "../src/evm-tx.ts";
import { blockVersionAt, NIGHTOWL_BLOCK_VERSION, NIGHTOWL_EVM_BLOCK_VERSION } from "../src/nightowl-fork.ts";
import { chainAddressOfEthAddress, ethAddressOfChainAddress } from "../src/evm-address.ts";
import { errorCode } from "../src/errors.ts";

const GAS_PRICE = 32_000_000_000_000n;
const TO = "0x1111111111111111111111111111111111111111";

test("the EVM height starts version 3 and the block before stays version 2", () => {
  assert.equal(blockVersionAt(EVM_FORK_HEIGHT), NIGHTOWL_EVM_BLOCK_VERSION);
  assert.equal(blockVersionAt(EVM_FORK_HEIGHT - 1), NIGHTOWL_BLOCK_VERSION);
});

/** A secp256k1 key from 32 bytes of an ed25519 key's private half; any 32 bytes work. */
function secpKey(): Wallet {
  return new Wallet(`0x${generateKeyPair().publicKey}`);
}

test("decodes a legacy EIP-155 transfer signed by another wallet", async () => {
  const signer = secpKey();
  const raw = await signer.signTransaction({
    type: 0,
    chainId: Number(EVM_CHAIN_ID),
    nonce: 3,
    gasPrice: GAS_PRICE,
    gasLimit: 21_000n,
    to: TO,
    value: 10n ** 18n,
  });

  const tx = decodeEvmTransaction(raw);
  assert.equal(tx.type, "legacy");
  assert.equal(tx.chainId, EVM_CHAIN_ID);
  assert.equal(tx.nonce, 3n);
  assert.equal(tx.to, TO);
  assert.equal(tx.value, 10n ** 18n);
  assert.equal(tx.gasLimit, 21_000n);
  assert.equal(tx.gasPrice, GAS_PRICE);
  assert.equal(tx.from, signer.address.toLowerCase());
  assert.equal(tx.fromChainAddress, chainAddressOfEthAddress(signer.address));
  assert.equal(ethAddressOfChainAddress(tx.fromChainAddress), signer.address.toLowerCase());
  assert.equal(tx.hash, Transaction.from(raw).hash);
});

test("decodes an EIP-1559 transfer and keeps the fee fields apart", async () => {
  const signer = secpKey();
  const raw = await signer.signTransaction({
    type: 2,
    chainId: Number(EVM_CHAIN_ID),
    nonce: 0,
    maxPriorityFeePerGas: 1_000_000_000n,
    maxFeePerGas: GAS_PRICE,
    gasLimit: 21_000n,
    to: TO,
    value: 5n * 10n ** 17n,
  });

  const tx = decodeEvmTransaction(raw);
  assert.equal(tx.type, "eip1559");
  assert.equal(tx.gasPrice, GAS_PRICE);
  assert.equal(tx.maxPriorityFeePerGas, 1_000_000_000n);
  assert.equal(tx.value, 5n * 10n ** 17n);
  assert.equal(tx.from, signer.address.toLowerCase());
  assert.equal(tx.hash, Transaction.from(raw).hash);
});

test("our signer produces a transaction that ethers reads back", async () => {
  const signer = secpKey();
  const raw = signEvmTransaction(
    {
      type: "eip1559",
      chainId: EVM_CHAIN_ID,
      nonce: 7n,
      to: TO,
      value: 21_000n * GAS_PRICE,
      gasLimit: 21_000n,
      maxFeePerGas: GAS_PRICE,
      maxPriorityFeePerGas: 0n,
    },
    signer.privateKey.slice(2),
  );

  const parsed = Transaction.from(raw);
  assert.equal(parsed.from?.toLowerCase(), signer.address.toLowerCase());
  assert.equal(parsed.chainId, EVM_CHAIN_ID);
  assert.equal(parsed.nonce, 7);

  const decoded = decodeEvmTransaction(raw);
  assert.equal(decoded.from, signer.address.toLowerCase());
  assert.equal(decoded.hash, parsed.hash);
});

test("refuses another chain, call data, contract creation and broken bytes", async () => {
  const signer = secpKey();
  const raw = await signer.signTransaction({
    type: 0,
    chainId: Number(EVM_CHAIN_ID),
    nonce: 0,
    gasPrice: GAS_PRICE,
    gasLimit: 21_000n,
    to: TO,
    value: 1n,
  });

  assert.equal(errorCode(attempt(() => decodeEvmTransaction(raw, 1n))), "wrong_chain_id");

  const withData = await signer.signTransaction({
    type: 0,
    chainId: Number(EVM_CHAIN_ID),
    nonce: 0,
    gasPrice: GAS_PRICE,
    gasLimit: 21_000n,
    to: TO,
    value: 1n,
    data: "0x1234",
  });
  assert.equal(errorCode(attempt(() => decodeEvmTransaction(withData))), "unsupported_tx_field");

  const create = await signer.signTransaction({
    type: 0,
    chainId: Number(EVM_CHAIN_ID),
    nonce: 0,
    gasPrice: GAS_PRICE,
    gasLimit: 21_000n,
    value: 1n,
  });
  assert.equal(errorCode(attempt(() => decodeEvmTransaction(create))), "bad_address");

  assert.equal(errorCode(attempt(() => decodeEvmTransaction(raw.slice(0, -4)))), "bad_rlp");
  assert.equal(errorCode(attempt(() => decodeEvmTransaction("0x01"))), "unsupported_tx_type");
});

test("refuses a malformed signature", async () => {
  const signer = secpKey();
  const raw = await signer.signTransaction({
    type: 0,
    chainId: Number(EVM_CHAIN_ID),
    nonce: 0,
    gasPrice: GAS_PRICE,
    gasLimit: 21_000n,
    to: TO,
    value: 1n,
  });

  const tx = decodeEvmTransaction(raw);
  const v = tx.chainId * 2n + 35n + BigInt(tx.signature.yParity);
  const body = (s: bigint) =>
    rlpEncode([
      toBytes(tx.nonce),
      toBytes(tx.gasPrice),
      toBytes(tx.gasLimit),
      new Uint8Array(Buffer.from(tx.to.slice(2), "hex")),
      toBytes(tx.value),
      new Uint8Array(0),
      toBytes(v),
      toBytes(tx.signature.r),
      toBytes(s),
    ]);

  // s and n - s are both valid curve values, but only the low one is allowed.
  const highS = secp256k1.CURVE.n - tx.signature.s;
  assert.equal(errorCode(attempt(() => decodeEvmTransaction(body(highS)))), "bad_signature");
  assert.equal(errorCode(attempt(() => decodeEvmTransaction(body(0n)))), "bad_signature");
});

test("wei converts to units only when the division is exact", () => {
  assert.equal(weiToUnits(67_200_000n * 10n ** 10n), 67_200_000n);
  assert.equal(errorCode(attempt(() => weiToUnits(1n))), "value_below_unit");
  assert.equal(errorCode(attempt(() => weiToUnits(-1n))), "bad_amount");
});

function attempt(fn: () => unknown): unknown {
  try {
    fn();
    return null;
  } catch (error) {
    return error;
  }
}

function toBytes(value: bigint): Uint8Array {
  if (value === 0n) return new Uint8Array(0);
  let hex = value.toString(16);
  if (hex.length % 2 !== 0) hex = `0${hex}`;
  return new Uint8Array(Buffer.from(hex, "hex"));
}
