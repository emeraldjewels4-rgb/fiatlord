/**
 * NIGHTOWL bridge core.
 *
 * This is a testnet prototype, not audited. NIGHTOWL is the 8-decimal native
 * coin of Loveriver. A deposit goes to a custody address with a memo:
 *
 *   bridge:<evm-chain-id>:<0x-recipient>
 *
 * The validators sign a mint for the wrapped ERC-20 on the EVM chain. A burn on
 * that contract emits a release request; the validators sign it and the
 * custody service sends NIGHTOWL back on Loveriver.
 *
 * The Loveriver EVM path is transfer-only, so the lock side cannot be a
 * contract. The custody address and the release service are trust boundaries.
 * Read docs/bridge.md before using this with value.
 */

import {
  AbiCoder,
  getAddress,
  getBytes,
  isAddress,
  keccak256,
  verifyMessage,
} from "ethers";
import { isValidAddress } from "./crypto.ts";
import { ChainError, errorMessage } from "./errors.ts";

export const BRIDGE_MEMO_PREFIX = "bridge";
export const DEFAULT_MINT_TTL_SECONDS = 300;
const TX_HASH = /^0x[0-9a-f]{64}$/i;
const DEPOSIT_MEMO = /^bridge:(\d+):(0x[0-9a-f]{40})$/i;

export interface BridgeDeposit {
  txHash: string;
  to: string;
  amount8: bigint;
  memo: string;
}

export interface MintAuthorization {
  chainId: bigint;
  bridge: string;
  recipient: string;
  amount8: bigint;
  nonce: bigint;
  /** Last block timestamp, in seconds, when the mint is valid. */
  deadline: bigint;
}

export interface ReleaseAuthorization {
  /** The EVM chain where the wrapped coin was burned. */
  chainId: bigint;
  /** The bridge contract that emitted the burn. */
  bridge: string;
  loveriverChainId: string;
  depositAddress: string;
  recipient: string;
  amount8: bigint;
  burnTxHash: string;
  /** Index of the Burn log in the transaction. */
  logIndex: number;
}

export interface BridgeChain {
  /** The wrapped-token bridge contract on that EVM chain. */
  bridge: string;
}

export interface BridgeSigner {
  readonly address: string;
  signMessage(message: string | Uint8Array): Promise<string>;
}

/** A threshold signer service. It must not expose every validator key to one process. */
export interface BridgeSigningService {
  sign(digest: string): Promise<string[]>;
}

export interface BridgeContractConfig {
  validators: string[];
  threshold: bigint | number;
}

export interface BridgeContractConfigReader {
  readConfig(chainId: bigint, bridge: string): Promise<BridgeContractConfig>;
}

export interface EvmMinter {
  mint(auth: MintAuthorization, signatures: string[]): Promise<string>;
  /** Optional contract state reader used before a mint is signed or sent. */
  readConfig?(chainId: bigint, bridge: string): Promise<BridgeContractConfig>;
}

export interface LoveriverReleaser {
  release(auth: ReleaseAuthorization, signatures: string[]): Promise<string>;
}

export interface BridgeStore {
  /** Atomically claim a key. Return false when it was already claimed. */
  reserve(key: string): boolean;
}

export class MemoryBridgeStore implements BridgeStore {
  private readonly keys = new Set<string>();

  reserve(key: string): boolean {
    if (this.keys.has(key)) return false;
    this.keys.add(key);
    return true;
  }
}

/** Build the memo a depositor puts on a Loveriver transaction. */
export function bridgeDepositMemo(chainId: bigint | number, recipient: string): string {
  const id = BigInt(chainId);
  if (id <= 0n) throw new ChainError("bridge chain id must be positive", "bridge_config");
  if (!isAddress(recipient) || BigInt(recipient) === 0n) {
    throw new ChainError("bridge recipient must be a non-zero EVM address", "bridge_recipient");
  }
  return `${BRIDGE_MEMO_PREFIX}:${id.toString()}:${getAddress(recipient)}`;
}

/** Read a bridge deposit memo. A malformed memo is not a bridge deposit. */
export function parseBridgeDepositMemo(memo: string): {
  chainId: bigint;
  recipient: string;
} {
  const match = DEPOSIT_MEMO.exec(memo.trim());
  if (!match) throw new ChainError("not a bridge deposit memo", "bridge_memo");
  const chainId = BigInt(match[1]!);
  if (chainId <= 0n) throw new ChainError("bridge chain id must be positive", "bridge_memo");
  const recipient = match[2]!;
  if (!isAddress(recipient) || BigInt(recipient) === 0n) {
    throw new ChainError("bridge recipient must be a non-zero EVM address", "bridge_memo");
  }
  return { chainId, recipient: getAddress(recipient) };
}

function assertTxHash(txHash: string, field: string): string {
  if (!TX_HASH.test(txHash)) {
    throw new ChainError(`${field} must be a 32-byte hex transaction hash`, "bridge_tx");
  }
  return txHash.toLowerCase();
}

/** Loveriver hashes are bare SHA-256 hex; EVM hashes have the 0x prefix. */
function assertDepositTxHash(txHash: string): string {
  const hash = txHash.toLowerCase();
  if (!/^(0x)?[0-9a-f]{64}$/.test(hash)) {
    throw new ChainError("deposit txHash must be a 32-byte hex transaction hash", "bridge_tx");
  }
  return hash.startsWith("0x") ? hash : `0x${hash}`;
}

function assertAmount(amount8: bigint): void {
  if (amount8 <= 0n) {
    throw new ChainError("bridge amount must be positive", "bridge_amount");
  }
}

function assertLogIndex(logIndex: number): number {
  if (!Number.isSafeInteger(logIndex) || logIndex < 0) {
    throw new ChainError("burn log index must be a non-negative integer", "bridge_burn");
  }
  return logIndex;
}

/** The digest the EVM contract verifies for a mint. */
export function mintDigest(auth: MintAuthorization): string {
  if (auth.chainId <= 0n) throw new ChainError("bridge chain id must be positive", "bridge_config");
  assertAmount(auth.amount8);
  if (auth.nonce < 0n) throw new ChainError("bridge nonce cannot be negative", "bridge_nonce");
  if (auth.deadline <= 0n) {
    throw new ChainError("bridge mint deadline must be positive", "bridge_deadline");
  }
  if (
    !isAddress(auth.bridge) ||
    !isAddress(auth.recipient) ||
    BigInt(auth.bridge) === 0n ||
    BigInt(auth.recipient) === 0n
  ) {
    throw new ChainError("bridge and recipient must be non-zero EVM addresses", "bridge_config");
  }
  return keccak256(
    AbiCoder.defaultAbiCoder().encode(
      ["uint256", "address", "address", "uint256", "uint256", "uint256", "string"],
      [
        auth.chainId,
        getAddress(auth.bridge),
        getAddress(auth.recipient),
        auth.amount8,
        auth.nonce,
        auth.deadline,
        "mint",
      ],
    ),
  );
}

/** The digest the release service verifies for a Loveriver payout. */
export function releaseDigest(auth: ReleaseAuthorization): string {
  if (auth.chainId <= 0n) throw new ChainError("bridge chain id must be positive", "bridge_config");
  if (!auth.loveriverChainId) {
    throw new ChainError("Loveriver chain id is required", "bridge_config");
  }
  if (!isAddress(auth.bridge) || BigInt(auth.bridge) === 0n) {
    throw new ChainError("bridge contract must be a non-zero EVM address", "bridge_config");
  }
  if (!isValidAddress(auth.depositAddress) || !isValidAddress(auth.recipient)) {
    throw new ChainError("deposit and recipient must be Loveriver addresses", "bridge_recipient");
  }
  assertAmount(auth.amount8);
  const logIndex = assertLogIndex(auth.logIndex);
  return keccak256(
    AbiCoder.defaultAbiCoder().encode(
      ["uint256", "address", "string", "string", "string", "uint256", "bytes32", "uint256", "string"],
      [
        auth.chainId,
        getAddress(auth.bridge),
        auth.loveriverChainId,
        auth.depositAddress,
        auth.recipient,
        auth.amount8,
        assertTxHash(auth.burnTxHash, "burnTxHash"),
        logIndex,
        "release",
      ],
    ),
  );
}

function sortedWallets(wallets: readonly BridgeSigner[]): BridgeSigner[] {
  const seen = new Set<string>();
  for (const wallet of wallets) {
    if (seen.has(wallet.address)) {
      throw new ChainError("duplicate bridge signer", "bridge_config");
    }
    seen.add(wallet.address);
  }
  return [...wallets].sort((a, b) => (BigInt(a.address) < BigInt(b.address) ? -1 : 1));
}

/** Sign a digest with the given wallets, in the order the contract requires. */
export async function signDigest(
  digest: string,
  wallets: readonly BridgeSigner[],
): Promise<string[]> {
  const signatures: string[] = [];
  for (const wallet of sortedWallets(wallets)) {
    signatures.push(await wallet.signMessage(getBytes(digest)));
  }
  return signatures;
}

export async function signMint(
  auth: MintAuthorization,
  wallets: readonly BridgeSigner[],
): Promise<string[]> {
  return signDigest(mintDigest(auth), wallets);
}

export async function signRelease(
  auth: ReleaseAuthorization,
  wallets: readonly BridgeSigner[],
): Promise<string[]> {
  return signDigest(releaseDigest(auth), wallets);
}

function normalizedValidators(validators: readonly string[]): string[] {
  const seen = new Set<string>();
  const normalized = validators.map((validator) => {
    if (!isAddress(validator)) {
      throw new ChainError("bridge validator must be an EVM address", "bridge_config");
    }
    const address = getAddress(validator);
    if (seen.has(address)) {
      throw new ChainError("duplicate bridge validator", "bridge_config");
    }
    seen.add(address);
    return address;
  });
  return normalized.sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : 1));
}

/**
 * Check signatures against a validator set. The contract also checks this;
 * the service checks before it sends, so a bad build is refused locally.
 */
export function verifySignatures(
  digest: string,
  signatures: readonly string[],
  validators: readonly string[],
  threshold: number,
): void {
  if (!Number.isInteger(threshold) || threshold < 1 || threshold > validators.length) {
    throw new ChainError("bridge threshold is out of range", "bridge_config");
  }
  if (signatures.length < threshold) {
    throw new ChainError("not enough bridge signatures", "bridge_signature");
  }

  const allowed = new Set(normalizedValidators(validators));
  let previous = 0n;
  let accepted = 0;
  for (const signature of signatures) {
    const signer = getAddress(verifyMessage(getBytes(digest), signature));
    if (!allowed.has(signer)) {
      throw new ChainError(`bridge signer ${signer} is not a validator`, "bridge_signature");
    }
    const numeric = BigInt(signer);
    if (numeric <= previous) {
      throw new ChainError("bridge signatures are not sorted", "bridge_signature");
    }
    previous = numeric;
    accepted += 1;
  }
  if (accepted < threshold) {
    throw new ChainError("not enough bridge signatures", "bridge_signature");
  }
}

export function verifyMintSignatures(
  auth: MintAuthorization,
  signatures: readonly string[],
  validators: readonly string[],
  threshold: number,
): void {
  if (auth.deadline < BigInt(Math.floor(Date.now() / 1000))) {
    throw new ChainError("bridge mint authorization has expired", "bridge_mint_expired");
  }
  verifySignatures(mintDigest(auth), signatures, validators, threshold);
}

export function verifyReleaseSignatures(
  auth: ReleaseAuthorization,
  signatures: readonly string[],
  validators: readonly string[],
  threshold: number,
): void {
  verifySignatures(releaseDigest(auth), signatures, validators, threshold);
}

export interface BridgeServiceOptions {
  loveriverChainId: string;
  depositAddress: string;
  /** Keyed by decimal EVM chain id. */
  chains: Record<string, BridgeChain>;
  validators: string[];
  threshold: number;
  /** Seconds until a signed mint expires. Default: 300. */
  mintTtlSeconds?: number;
  /** A threshold signer service, not a collection of all validator keys. */
  signer: BridgeSigningService;
  store: BridgeStore;
  evm: EvmMinter;
  /** Reads the deployed validator list and threshold. Defaults to evm.readConfig. */
  contractConfig?: BridgeContractConfigReader;
  loveriver: LoveriverReleaser;
}

/**
 * Process deposits and burns. A watcher feeds it chain events. The store is
 * marked before an external send; a failed send must be reconciled by hand,
 * never replayed automatically.
 */
export class BridgeService {
  private readonly loveriverChainId: string;
  private readonly depositAddress: string;
  private readonly chains: Record<string, BridgeChain>;
  private readonly validators: string[];
  private readonly threshold: number;
  private readonly mintTtlSeconds: number;
  private readonly signer: BridgeSigningService;
  private readonly store: BridgeStore;
  private readonly evm: EvmMinter;
  private readonly contractConfig: BridgeContractConfigReader | null;
  private readonly loveriver: LoveriverReleaser;

  constructor(options: BridgeServiceOptions) {
    if (!options.loveriverChainId) {
      throw new ChainError("Loveriver chain id is required", "bridge_config");
    }
    if (!isValidAddress(options.depositAddress)) {
      throw new ChainError("bridge deposit address is not a Loveriver address", "bridge_config");
    }
    if (!Number.isInteger(options.threshold) || options.threshold < 1) {
      throw new ChainError("bridge threshold must be a positive integer", "bridge_config");
    }
    const validators = normalizedValidators(options.validators);
    if (options.threshold > validators.length) {
      throw new ChainError("bridge threshold is larger than the validator set", "bridge_config");
    }
    const mintTtlSeconds = options.mintTtlSeconds ?? DEFAULT_MINT_TTL_SECONDS;
    if (!Number.isInteger(mintTtlSeconds) || mintTtlSeconds < 1) {
      throw new ChainError("bridge mint TTL must be a positive integer", "bridge_config");
    }
    if (Object.keys(options.chains).length === 0) {
      throw new ChainError("at least one bridge chain is required", "bridge_config");
    }
    for (const [id, chain] of Object.entries(options.chains)) {
      if (!/^\d+$/.test(id) || BigInt(id) <= 0n) {
        throw new ChainError(`bridge chain key ${id} is not a positive integer`, "bridge_config");
      }
      if (!isAddress(chain.bridge) || BigInt(chain.bridge) === 0n) {
        throw new ChainError(`bridge contract for chain ${id} is not a non-zero EVM address`, "bridge_config");
      }
    }
    this.loveriverChainId = options.loveriverChainId;
    this.depositAddress = options.depositAddress;
    this.chains = options.chains;
    this.validators = validators;
    this.threshold = options.threshold;
    this.mintTtlSeconds = mintTtlSeconds;
    this.signer = options.signer;
    this.store = options.store;
    this.evm = options.evm;
    this.contractConfig =
      options.contractConfig ??
      (typeof options.evm.readConfig === "function"
        ? { readConfig: options.evm.readConfig.bind(options.evm) }
        : null);
    this.loveriver = options.loveriver;
  }

  /**
   * Compare the service validator set and threshold with the deployed bridge.
   * A mismatch fails before a mint reserves a replay key, signs or sends.
   */
  async checkContractConfig(chainId: bigint | number): Promise<void> {
    const id = BigInt(chainId);
    const chain = this.chains[id.toString()];
    if (!chain) {
      throw new ChainError(`bridge chain ${id} is not configured`, "bridge_chain");
    }
    if (!this.contractConfig) return;

    let onChain: BridgeContractConfig;
    try {
      onChain = await this.contractConfig.readConfig(id, chain.bridge);
    } catch (error) {
      throw new ChainError(
        `cannot read deployed bridge config for chain ${id}: ${errorMessage(error)}`,
        "bridge_config",
      );
    }

    let onChainValidators: string[];
    try {
      if (!Array.isArray(onChain.validators)) {
        throw new Error("validators is not an array");
      }
      onChainValidators = onChain.validators.map((validator) => {
        if (!isAddress(validator)) throw new Error(`invalid validator ${String(validator)}`);
        return getAddress(validator);
      });
    } catch (error) {
      throw new ChainError(
        `deployed bridge config for chain ${id} has an invalid validator list: ${errorMessage(error)}`,
        "bridge_config",
      );
    }
    if (
      onChainValidators.length !== this.validators.length ||
      onChainValidators.some((validator, index) => validator !== this.validators[index])
    ) {
      throw new ChainError(
        `bridge validators for chain ${id} do not match the deployed contract: ` +
          `service [${this.validators.join(",")}], contract [${onChainValidators.join(",")}]`,
        "bridge_config",
      );
    }

    let onChainThreshold: bigint;
    try {
      onChainThreshold = BigInt(onChain.threshold);
    } catch (error) {
      throw new ChainError(
        `deployed bridge config for chain ${id} has an invalid threshold: ${errorMessage(error)}`,
        "bridge_config",
      );
    }
    if (onChainThreshold !== BigInt(this.threshold)) {
      throw new ChainError(
        `bridge threshold ${this.threshold} does not match deployed contract threshold ${onChainThreshold} on chain ${id}`,
        "bridge_config",
      );
    }
  }

  /** Return null when this deposit was already processed. */
  async handleDeposit(deposit: BridgeDeposit): Promise<string | null> {
    if (deposit.to !== this.depositAddress) {
      throw new ChainError("deposit did not go to the bridge address", "bridge_deposit");
    }
    const txHash = assertDepositTxHash(deposit.txHash);
    assertAmount(deposit.amount8);
    const { chainId, recipient } = parseBridgeDepositMemo(deposit.memo);
    const chain = this.chains[chainId.toString()];
    if (!chain) {
      throw new ChainError(`bridge chain ${chainId} is not configured`, "bridge_chain");
    }

    await this.checkContractConfig(chainId);

    const key = `mint:${chainId.toString()}:${txHash}`;
    if (!this.store.reserve(key)) return null;

    const auth: MintAuthorization = {
      chainId,
      bridge: chain.bridge,
      recipient,
      amount8: deposit.amount8,
      nonce: BigInt(txHash),
      deadline: BigInt(Math.floor(Date.now() / 1000)) + BigInt(this.mintTtlSeconds),
    };
    const signatures = await this.signer.sign(mintDigest(auth));
    verifyMintSignatures(auth, signatures, this.validators, this.threshold);
    return this.evm.mint(auth, signatures);
  }

  /** Return null when this burn was already released. */
  async handleBurn(burn: {
    chainId: bigint;
    bridge: string;
    txHash: string;
    amount8: bigint;
    recipient: string;
    logIndex: number;
  }): Promise<string | null> {
    const chain = this.chains[burn.chainId.toString()];
    if (!chain) {
      throw new ChainError(`bridge chain ${burn.chainId} is not configured`, "bridge_chain");
    }
    if (!isAddress(burn.bridge) || getAddress(burn.bridge) !== getAddress(chain.bridge)) {
      throw new ChainError("burn did not come from the configured bridge", "bridge_burn");
    }
    const txHash = assertTxHash(burn.txHash, "burn txHash");
    assertAmount(burn.amount8);
    if (!isValidAddress(burn.recipient)) {
      throw new ChainError("release recipient is not a Loveriver address", "bridge_recipient");
    }

    const logIndex = assertLogIndex(burn.logIndex);
    const key = `release:${burn.chainId.toString()}:${txHash}:${logIndex}`;
    if (!this.store.reserve(key)) return null;

    const auth: ReleaseAuthorization = {
      chainId: burn.chainId,
      bridge: chain.bridge,
      loveriverChainId: this.loveriverChainId,
      depositAddress: this.depositAddress,
      recipient: burn.recipient,
      amount8: burn.amount8,
      burnTxHash: txHash,
      logIndex,
    };
    const signatures = await this.signer.sign(releaseDigest(auth));
    verifyReleaseSignatures(auth, signatures, this.validators, this.threshold);
    return this.loveriver.release(auth, signatures);
  }
}
