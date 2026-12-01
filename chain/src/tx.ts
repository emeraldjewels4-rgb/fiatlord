/**
 * Transactions.
 *
 * A transaction names its sender explicitly, so the signature is checked
 * against a public key that must hash to that address. Signatures cover the
 * canonical unsigned form, which is also what the id hashes, so a valid id can
 * never describe two different payments.
 */

import {
  addressFromPublicKey,
  isValidAddress,
  PUBLIC_KEY_PATTERN,
  publicKeyFromPrivate,
  sha256Hex,
  sign,
  verify,
} from "./crypto.ts";
import { canonicalJson, compactObject, isJsonObject } from "./encoding.ts";
import { ChainError } from "./errors.ts";
import type { State } from "./state.ts";
import type { SignedTx, Tx } from "./types.ts";
import { isUnitString, parseUnits } from "./units.ts";

export const TX_VERSION = 1;
export const MAX_MEMO_BYTES = 256;
const MAX_NONCE = 2 ** 32 - 1;

/** The signed part of a transaction, with absent optional fields removed. */
export function unsignedTx(tx: Tx | SignedTx): Record<string, unknown> {
  const memo = tx.memo && tx.memo.length > 0 ? tx.memo : undefined;
  return {
    version: tx.version,
    from: tx.from,
    to: tx.to,
    amount: tx.amount,
    fee: tx.fee,
    nonce: tx.nonce,
    timestamp: tx.timestamp,
    ...(memo === undefined ? {} : { memo }),
  };
}

export function txSigningPayload(tx: Tx | SignedTx): string {
  return canonicalJson(compactObject(unsignedTx(tx)));
}

export function txHash(tx: Tx | SignedTx): string {
  return sha256Hex(txSigningPayload(tx));
}

export interface TransferInput {
  to: string;
  amount: bigint;
  fee: bigint;
  nonce: number;
  timestamp?: number;
  memo?: string;
}

/** Build and sign a transfer for the key's own address. */
export function createTransaction(input: TransferInput, privateKey: string): SignedTx {
  const publicKey = publicKeyFromPrivate(privateKey);
  const from = addressFromPublicKey(publicKey);

  if (!isValidAddress(input.to)) throw new ChainError(`invalid recipient ${input.to}`, "bad_address");
  if (input.amount <= 0n) throw new ChainError("amount must be positive", "bad_amount");
  if (input.fee < 0n) throw new ChainError("fee cannot be negative", "bad_amount");

  const tx: Tx = {
    version: TX_VERSION,
    from,
    to: input.to,
    amount: input.amount.toString(),
    fee: input.fee.toString(),
    nonce: input.nonce,
    timestamp: input.timestamp ?? Date.now(),
  };
  if (input.memo) tx.memo = input.memo;

  return signTransaction(tx, privateKey);
}

export function signTransaction(tx: Tx, privateKey: string): SignedTx {
  const publicKey = publicKeyFromPrivate(privateKey);
  const from = addressFromPublicKey(publicKey);
  if (tx.from !== from) {
    throw new ChainError(
      `transaction is from ${tx.from} but the key controls ${from}`,
      "wrong_signer",
    );
  }
  const signature = sign(txSigningPayload(tx), privateKey);
  return { ...unsignedTx(tx), publicKey, signature } as SignedTx;
}

export function verifyTransaction(tx: SignedTx): boolean {
  if (!PUBLIC_KEY_PATTERN.test(tx.publicKey)) return false;
  if (addressFromPublicKey(tx.publicKey) !== tx.from) return false;
  return verify(tx.publicKey, txSigningPayload(tx), tx.signature);
}

/** Structural validation of untrusted JSON; throws ChainError on any problem. */
export function parseSignedTx(input: unknown): SignedTx {
  if (!isJsonObject(input)) throw new ChainError("transaction must be an object", "bad_tx");

  const version = input.version;
  if (version !== TX_VERSION) {
    throw new ChainError(`unsupported transaction version ${JSON.stringify(version)}`, "bad_tx_version");
  }

  const from = input.from;
  const to = input.to;
  if (!isValidAddress(from)) throw new ChainError("transaction.from is not a valid address", "bad_address");
  if (!isValidAddress(to)) throw new ChainError("transaction.to is not a valid address", "bad_address");

  if (!isUnitString(input.amount)) throw new ChainError("transaction.amount must be an integer unit string", "bad_amount");
  if (!isUnitString(input.fee)) throw new ChainError("transaction.fee must be an integer unit string", "bad_amount");

  const nonce = input.nonce;
  if (!Number.isInteger(nonce) || (nonce as number) < 0 || (nonce as number) > MAX_NONCE) {
    throw new ChainError("transaction.nonce must be a non-negative integer", "bad_nonce");
  }

  const timestamp = input.timestamp;
  if (!Number.isInteger(timestamp) || (timestamp as number) <= 0) {
    throw new ChainError("transaction.timestamp must be a positive integer", "bad_timestamp");
  }

  let memo: string | undefined;
  if (input.memo !== undefined) {
    if (typeof input.memo !== "string") throw new ChainError("transaction.memo must be a string", "bad_memo");
    if (Buffer.byteLength(input.memo, "utf8") > MAX_MEMO_BYTES) {
      throw new ChainError(`transaction.memo exceeds ${MAX_MEMO_BYTES} bytes`, "bad_memo");
    }
    memo = input.memo;
  }

  const publicKey = input.publicKey;
  const signature = input.signature;
  if (typeof publicKey !== "string" || !PUBLIC_KEY_PATTERN.test(publicKey)) {
    throw new ChainError("transaction.publicKey must be 32 bytes of hex", "bad_key");
  }
  if (typeof signature !== "string" || !/^[0-9a-f]{128}$/.test(signature)) {
    throw new ChainError("transaction.signature must be 64 bytes of hex", "bad_signature");
  }

  const tx: SignedTx = {
    version: TX_VERSION,
    from,
    to,
    amount: input.amount,
    fee: input.fee,
    nonce: nonce as number,
    timestamp: timestamp as number,
    publicKey,
    signature,
  };
  if (memo !== undefined) tx.memo = memo;
  return tx;
}

export interface TxValidationOptions {
  /** the mempool accepts a sender's later nonces before the gap is filled */
  allowFutureNonce?: boolean;
}

/** Checks a parsed transaction against the state it would execute on. */
export function validateTransaction(tx: SignedTx, state: State, options: TxValidationOptions = {}): void {
  if (!verifyTransaction(tx)) {
    throw new ChainError(`transaction ${txHash(tx)} has an invalid signature`, "bad_signature");
  }

  const amount = parseUnits(tx.amount);
  const fee = parseUnits(tx.fee);
  if (amount <= 0n) throw new ChainError("transaction amount must be positive", "bad_amount");

  const expectedNonce = state.nonceOf(tx.from);
  if (options.allowFutureNonce) {
    if (tx.nonce < expectedNonce) {
      throw new ChainError(
        `transaction nonce ${tx.nonce} is already used (account nonce ${expectedNonce})`,
        "stale_nonce",
      );
    }
  } else if (tx.nonce !== expectedNonce) {
    throw new ChainError(
      `transaction nonce ${tx.nonce} does not match account nonce ${expectedNonce}`,
      "bad_nonce",
    );
  }

  const balance = state.balanceOf(tx.from);
  if (balance < amount + fee) {
    throw new ChainError(
      `insufficient funds: balance ${balance} < ${amount + fee}`,
      "insufficient_funds",
    );
  }
}
