/** Wire and storage types. Everything here is JSON-safe so it can be hashed or sent over P2P. */

/** The original chain's native coin symbol, kept for old tests and imports. */
export const NATIVE_SYMBOL = "NIGHTOWL";

/** Native coin metadata. `Tx.coin` stays absent when this coin moves. */
export interface NativeCoinConfig {
  name: string;
  /** Upper-case symbol, for example "NIGHTOWL" or "EMBR". */
  symbol: string;
  decimals: number;
}

export const DEFAULT_NATIVE_COIN: NativeCoinConfig = {
  name: "NightOwl",
  symbol: NATIVE_SYMBOL,
  decimals: 8,
};

/** A genesis coin and the accounts that receive its genesis allocation. */
export interface GenesisCoinAccounts {
  symbol: string;
  /** Display decimals; used to derive this coin's minimum fee. */
  decimals?: number;
  allocations: readonly { address: string }[];
}

/** Coin symbols are upper-case letters and digits, 2 to 12 characters. */
export const COIN_SYMBOL_PATTERN = /^[A-Z0-9]{2,12}$/;

export interface Tx {
  version: number;
  from: string;
  to: string;
  /** integer units, decimal string */
  amount: string;
  /** integer units, decimal string; always paid in NIGHTOWL */
  fee: string;
  nonce: number;
  /** ms since epoch */
  timestamp: number;
  memo?: string;
  /** Genesis coin symbol, e.g. "ZPC". Absent means the native NIGHTOWL coin. */
  coin?: string;
  /**
   * Signature scheme. Absent means ed25519 (unchanged from earlier versions).
   * "secp256k1" lets an EVM-style owner sign with its 0x key (personal_sign).
   */
  scheme?: "secp256k1";
}

export interface SignedTx extends Tx {
  /**
   * Public key hex: 32-byte ed25519 key by default, or 64-byte uncompressed
   * secp256k1 point (without the 0x04 prefix) when scheme is "secp256k1".
   */
  publicKey: string;
  /** Signature over the canonical unsigned transaction, hex. */
  signature: string;
}

export interface BlockHeader {
  version: number;
  chainId: string;
  height: number;
  prevHash: string;
  merkleRoot: string;
  stateRoot: string;
  timestamp: number;
  /** integer work factor; the hash must be below 2^256 / difficulty */
  difficulty: number;
  nonce: number;
  /** address credited with the block reward and fees */
  miner: string;
  /** Version-2 blocks commit to the compiled NIGHTOWL fee policy. */
  feePolicyHash?: string;
}

export interface Block {
  header: BlockHeader;
  transactions: SignedTx[];
  /**
   * Raw signed EVM transfers, hex. Version-3 blocks only. They execute after
   * `transactions`, in the order written here.
   */
  evmTransactions?: string[];
}

export interface Account {
  balance: bigint;
  nonce: number;
}

export interface TxLocation {
  hash: string;
  blockHash: string;
  height: number;
  index: number;
}

export interface PeerInfo {
  id: string;
  host: string;
  port: number;
  height: number;
  work: string;
  direction: "in" | "out";
  connectedAt: number;
}
