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
import {
  addressFromSecp256k1PublicKey,
  SECP256K1_PUBLIC_KEY_PATTERN,
  SECP256K1_SIGNATURE_PATTERN,
  secp256k1PublicKeyFromPrivate,
  signSecp256k1Message,
  verifySecp256k1Message,
} from "./secp256k1.ts";
import { COIN_SYMBOL_PATTERN, NATIVE_SYMBOL } from "./types.ts";
import { isUnitString, parseUnits } from "./units.ts";

import type { State } from "./state.ts";
import type { SignedTx, Tx } from "./types.ts";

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
    ...(tx.coin === undefined ? {} : { coin: tx.coin }),
    ...(tx.bridge === undefined ? {} : { bridge: tx.bridge }),
    ...(tx.scheme === undefined ? {} : { scheme: tx.scheme }),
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
  /**
   * Genesis coin symbol to move; absent means NIGHTOWL. Before the fee fork the
   * network fee is NIGHTOWL; from the fork the fee is paid in this same coin.
   */
  coin?: string;
  /** Bridge operation: "mint" (bridge authority only) or "burn". */
  bridge?: "mint" | "burn";
}

/** Build and sign a transfer for the key's own address. */
export function createTransaction(
  input: TransferInput,
  privateKey: string,
  nativeSymbol: string = NATIVE_SYMBOL,
): SignedTx {
  const publicKey = publicKeyFromPrivate(privateKey);
  const from = addressFromPublicKey(publicKey);

  if (!isValidAddress(input.to)) throw new ChainError(`invalid recipient ${input.to}`, "bad_address");
  if (input.amount <= 0n) throw new ChainError("amount must be positive", "bad_amount");
  if (input.fee < 0n) throw new ChainError("fee cannot be negative", "bad_amount");
  if (input.coin !== undefined && (!COIN_SYMBOL_PATTERN.test(input.coin) || input.coin === nativeSymbol)) {
    throw new ChainError(`invalid coin ${JSON.stringify(input.coin)}`, "bad_coin");
  }
  if (input.bridge !== undefined && input.bridge !== "mint" && input.bridge !== "burn") {
    throw new ChainError(`invalid bridge ${JSON.stringify(input.bridge)}`, "bad_bridge");
  }
  if (input.bridge !== undefined && input.coin === undefined) {
    throw new ChainError("bridge operation requires a coin", "bad_bridge");
  }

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
  if (input.coin !== undefined) tx.coin = input.coin;
  if (input.bridge !== undefined) tx.bridge = input.bridge;

  return signTransaction(tx, privateKey);
}

/**
 * Build and sign a transfer with a secp256k1 (EVM-style) private key.
 * The signer's fl… address is derived from the key's 0x address body, so an
 * account imported from ZipChain stays under the owner's control.
 */
export function createSecp256k1Transaction(
  input: TransferInput,
  privateKeyHex: string,
  nativeSymbol: string = NATIVE_SYMBOL,
): SignedTx {
  const publicKey = secp256k1PublicKeyFromPrivate(privateKeyHex);
  const from = addressFromSecp256k1PublicKey(publicKey);

  if (!isValidAddress(input.to)) throw new ChainError(`invalid recipient ${input.to}`, "bad_address");
  if (input.amount <= 0n) throw new ChainError("amount must be positive", "bad_amount");
  if (input.fee < 0n) throw new ChainError("fee cannot be negative", "bad_amount");
  if (input.coin !== undefined && (!COIN_SYMBOL_PATTERN.test(input.coin) || input.coin === nativeSymbol)) {
    throw new ChainError(`invalid coin ${JSON.stringify(input.coin)}`, "bad_coin");
  }
  if (input.bridge !== undefined && input.bridge !== "mint" && input.bridge !== "burn") {
    throw new ChainError(`invalid bridge ${JSON.stringify(input.bridge)}`, "bad_bridge");
  }
  if (input.bridge !== undefined && input.coin === undefined) {
    throw new ChainError("bridge operation requires a coin", "bad_bridge");
  }

  const tx: Tx = {
    version: TX_VERSION,
    from,
    to: input.to,
    amount: input.amount.toString(),
    fee: input.fee.toString(),
    nonce: input.nonce,
    timestamp: input.timestamp ?? Date.now(),
    scheme: "secp256k1",
  };
  if (input.memo) tx.memo = input.memo;
  if (input.coin !== undefined) tx.coin = input.coin;
  if (input.bridge !== undefined) tx.bridge = input.bridge;

  const signature = signSecp256k1Message(txSigningPayload(tx), privateKeyHex);
  return { ...unsignedTx(tx), publicKey, signature } as SignedTx;
}

export function signTransaction(tx: Tx, privateKey: string): SignedTx {
  if (tx.scheme !== undefined) {
    throw new ChainError("ed25519 signing does not accept a transaction scheme", "bad_scheme");
  }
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
  if (tx.scheme === "secp256k1") {
    return verifySecp256k1Message(
      tx.from,
      tx.publicKey,
      txSigningPayload(tx),
      tx.signature,
    );
  }
  if ((tx.scheme as string | undefined) !== undefined) return false;
  if (!PUBLIC_KEY_PATTERN.test(tx.publicKey)) return false;
  if (addressFromPublicKey(tx.publicKey) !== tx.from) return false;
  return verify(tx.publicKey, txSigningPayload(tx), tx.signature);
}

/** Structural validation of untrusted JSON; throws ChainError on any problem. */
export function parseSignedTx(
  input: unknown,
  options: { nativeSymbol?: string } = {},
): SignedTx {
  const nativeSymbol = options.nativeSymbol ?? NATIVE_SYMBOL;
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

  let coin: string | undefined;
  if (input.coin !== undefined) {
    if (typeof input.coin !== "string" || !COIN_SYMBOL_PATTERN.test(input.coin) || input.coin === nativeSymbol) {
      throw new ChainError("transaction.coin is not a valid coin symbol", "bad_coin");
    }
    coin = input.coin;
  }

  let bridge: "mint" | "burn" | undefined;
  if (input.bridge !== undefined) {
    if (input.bridge !== "mint" && input.bridge !== "burn") {
      throw new ChainError("transaction.bridge must be \"mint\" or \"burn\"", "bad_bridge");
    }
    bridge = input.bridge;
    if (coin === undefined) {
      throw new ChainError("transaction.bridge requires a coin", "bad_bridge");
    }
  }

  let scheme: "secp256k1" | undefined;
  if (input.scheme !== undefined) {
    if (input.scheme !== "secp256k1") {
      throw new ChainError(
        `unsupported transaction scheme ${JSON.stringify(input.scheme)}`,
        "bad_scheme",
      );
    }
    scheme = "secp256k1";
  }

  const publicKey = input.publicKey;
  const signature = input.signature;
  if (scheme === "secp256k1") {
    if (typeof publicKey !== "string" || !SECP256K1_PUBLIC_KEY_PATTERN.test(publicKey)) {
      throw new ChainError(
        "transaction.publicKey must be 64 bytes of uncompressed secp256k1 point hex",
        "bad_key",
      );
    }
    if (typeof signature !== "string" || !SECP256K1_SIGNATURE_PATTERN.test(signature)) {
      throw new ChainError("transaction.signature must be 65 bytes of hex", "bad_signature");
    }
  } else {
    if (typeof publicKey !== "string" || !PUBLIC_KEY_PATTERN.test(publicKey)) {
      throw new ChainError("transaction.publicKey must be 32 bytes of hex", "bad_key");
    }
    if (typeof signature !== "string" || !/^[0-9a-f]{128}$/.test(signature)) {
      throw new ChainError("transaction.signature must be 64 bytes of hex", "bad_signature");
    }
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
  if (coin !== undefined) tx.coin = coin;
  if (bridge !== undefined) tx.bridge = bridge;
  if (scheme !== undefined) tx.scheme = scheme;
  return tx;
}

export interface TxValidationOptions {
  /** the mempool accepts a sender's later nonces before the gap is filled */
  allowFutureNonce?: boolean;
  /** from the fee fork a coin transfer pays its fee out of the coin balance */
  feeInCoin?: boolean;
  /** bridge authority address; required to validate bridge mint transactions */
  bridgeAuthority?: string | null;
  /** native coin symbol, so a tx coin cannot claim to be the native coin */
  nativeSymbol?: string;
}

/** Checks a parsed transaction against the state it would execute on. */
export function validateTransaction(tx: SignedTx, state: State, options: TxValidationOptions = {}): void {
  const nativeSymbol = options.nativeSymbol ?? NATIVE_SYMBOL;
  if (tx.coin !== undefined && tx.coin === nativeSymbol) {
    throw new ChainError("transaction.coin is not a valid coin symbol", "bad_coin");
  }
  if (!verifyTransaction(tx)) {
    throw new ChainError(`transaction ${txHash(tx)} has an invalid signature`, "bad_signature");
  }

  const amount = parseUnits(tx.amount);
  const fee = parseUnits(tx.fee);
  if (amount <= 0n) throw new ChainError("transaction amount must be positive", "bad_amount");

  const expectedNonce = state.nonce(tx.from);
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

  if (tx.bridge === "mint") {
    if (tx.coin === undefined) {
      throw new ChainError("bridge mint requires a coin", "bad_bridge");
    }
    if (!state.hasCoin(tx.coin)) {
      throw new ChainError(`unknown coin ${tx.coin}`, "unknown_coin");
    }
    if (options.bridgeAuthority === null || options.bridgeAuthority === undefined || tx.from !== options.bridgeAuthority) {
      throw new ChainError("only the bridge authority may mint", "bad_bridge_authority");
    }
    const nativeBalance = state.balance(tx.from);
    if (nativeBalance < fee) {
      throw new ChainError(
        `insufficient funds for the NIGHTOWL fee: balance ${nativeBalance} < ${fee}`,
        "insufficient_funds",
      );
    }
    return;
  }

  if (tx.bridge === "burn") {
    if (tx.coin === undefined) {
      throw new ChainError("bridge burn requires a coin", "bad_bridge");
    }
    if (!state.hasCoin(tx.coin)) {
      throw new ChainError(`unknown coin ${tx.coin}`, "unknown_coin");
    }
    const needed = amount;
    const coinBalance = state.coinBalance(tx.coin, tx.from);
    if (coinBalance < needed) {
      throw new ChainError(
        `insufficient ${tx.coin} funds: balance ${coinBalance} < ${needed}`,
        "insufficient_funds",
      );
    }
    const nativeBalance = state.balance(tx.from);
    if (nativeBalance < fee) {
      throw new ChainError(
        `insufficient funds for the NIGHTOWL fee: balance ${nativeBalance} < ${fee}`,
        "insufficient_funds",
      );
    }
    return;
  }

  if (tx.coin !== undefined) {
    if (!state.hasCoin(tx.coin)) {
      throw new ChainError(`unknown coin ${tx.coin}`, "unknown_coin");
    }
    const needed = options.feeInCoin ? amount + fee : amount;
    const coinBalance = state.coinBalance(tx.coin, tx.from);
    if (coinBalance < needed) {
      throw new ChainError(
        `insufficient ${tx.coin} funds: balance ${coinBalance} < ${needed}`,
        "insufficient_funds",
      );
    }
    if (!options.feeInCoin) {
      const nativeBalance = state.balance(tx.from);
      if (nativeBalance < fee) {
        throw new ChainError(
          `insufficient funds for the NIGHTOWL fee: balance ${nativeBalance} < ${fee}`,
          "insufficient_funds",
        );
      }
    }
    return;
  }

  const balance = state.balance(tx.from);
  if (balance < amount + fee) {
    throw new ChainError(
      `insufficient funds: balance ${balance} < ${amount + fee}`,
      "insufficient_funds",
    );
  }
}
