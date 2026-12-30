/**
 * The chain.
 *
 * Blocks are accepted only when they extend the tip or belong to a candidate
 * branch with strictly more cumulative work than ours; the heavier branch wins
 * and the state is replayed from the fork point. Proof of work makes that rule
 * expensive to abuse: rewriting history costs the same energy as mining it.
 *
 * The whole chain is kept in memory and on disk. Startup replays every block
 * through the state machine, so a corrupted file or a config mismatch stops the
 * node instead of serving a chain nobody else has.
 */

import {
  blockHash,
  blockRewardAt,
  createGenesisBlock,
  hashMeetsTarget,
  headerWork,
  MEDIAN_TIME_BLOCKS,
  nextDifficulty,
  validateBlock,
} from "./block.ts";
import type { ChainConfig } from "./config.ts";
import { EMPTY_MERKLE_ROOT, ZERO_HASH } from "./crypto.ts";
import { ChainError, errorMessage } from "./errors.ts";
import { evmRawHash, validateEvmTransfer } from "./evm-tx.ts";
import type { EvmTransfer } from "./evm-tx.ts";
import { loggerFor } from "./log.ts";
import type { Logger } from "./log.ts";
import { State } from "./state.ts";
import type { FeePolicy } from "./state.ts";
import { burnAddressFor, configuredFeeWalletFor, feeUnits } from "./fees.ts";
import { resolveChainProfile } from "./chain-profiles.ts";
import type { ChainProfile } from "./chain-profiles.ts";
import { feePolicyForProfile, minimumFeeForProfile, splitStartHeight } from "./fee-policy.ts";
import { BlockStore } from "./store.ts";
import { txHash } from "./tx.ts";
import type { Block, SignedTx, TxLocation } from "./types.ts";

export interface AddBlockResult {
  accepted: boolean;
  height?: number;
  reason?: string;
  /** the parent is unknown, so the block may belong to a branch we have not seen */
  orphan?: boolean;
}

export interface AdoptResult {
  adopted: boolean;
  height: number;
  added: number;
  removed: number;
  reason?: string;
}

export interface BlockSummary {
  height: number;
  hash: string;
  prevHash: string;
  timestamp: number;
  difficulty: number;
  nonce: number;
  miner: string;
  transactions: number;
  stateRoot: string;
  reward: string;
}

/**
 * Drops a tail of duplicated block heights. A concurrent append can repeat a
 * contiguous run of blocks at the end of the file; the valid prefix before the
 * first repeated height is kept and the follower re-syncs the tail from peers.
 * Any other height gap is left for loadBlocks to reject.
 */
function trimDuplicateHeightTail(blocks: Block[]): { blocks: Block[]; dropped: number } {
  for (let height = 1; height < blocks.length; height += 1) {
    const found = blocks[height]!.header.height;
    if (found === height) continue;
    if (!Number.isInteger(found) || found < 0 || found >= height) break;
    let duplicateTail = true;
    for (let index = height; index < blocks.length; index += 1) {
      const tailHeight = blocks[index]!.header.height;
      if (!Number.isInteger(tailHeight) || tailHeight < 0 || tailHeight >= index) {
        duplicateTail = false;
        break;
      }
    }
    if (duplicateTail) return { blocks: blocks.slice(0, height), dropped: blocks.length - height };
    break;
  }
  return { blocks, dropped: 0 };
}

export class Chain {
  readonly config: ChainConfig;
  readonly profile: ChainProfile;
  private readonly store: BlockStore;
  private readonly log: Logger;
  private readonly historySize: number;

  private blocks: Block[] = [];
  private cumulativeWork: bigint[] = [];
  private blockIndex = new Map<string, number>();
  private txLocations = new Map<string, TxLocation>();
  private evmTxLocations = new Map<string, TxLocation>();
  private state: State = new State();
  private genesisHashValue = ZERO_HASH;
  private closed = false;
  /** Serializes chain mutations so a tip write and a sync batch cannot both append. */
  private writeQueue: Promise<void> = Promise.resolve();

  private constructor(config: ChainConfig, store: BlockStore, log: Logger) {
    this.config = config;
    this.profile = resolveChainProfile(config);
    this.store = store;
    this.log = log;
    this.historySize = Math.max(32, config.genesis.retargetInterval + 2, MEDIAN_TIME_BLOCKS + 1);
  }

  /** Loads the chain from disk, or mines and stores the genesis block on first start. */
  static async open(
    config: ChainConfig,
    options: { store?: BlockStore; log?: Logger } = {},
  ): Promise<Chain> {
    const log = options.log ?? loggerFor("chain");
    const store =
      options.store ??
      new BlockStore(config.dataDir, (repair) =>
        log.warn("repaired the block store", {
          bytes: repair.bytes,
          duplicateBlocks: repair.duplicateBlocks,
          tornFinalLine: repair.tornFinalLine,
        }),
      );
    const chain = new Chain(config, store, log);
    await store.init();

    const loaded = await store.load();
    if (loaded.length === 0) {
      await chain.bootstrapGenesis();
      return chain;
    }
    const recovered = trimDuplicateHeightTail(loaded);
    chain.loadBlocks(recovered.blocks);
    if (recovered.dropped > 0) {
      await store.rewrite(recovered.blocks);
      log.warn("repaired duplicate-height block tail", { dropped: recovered.dropped, height: chain.height });
    }
    chain.log.info("chain loaded", {
      height: chain.height,
      hash: chain.bestHash,
      work: chain.totalWork.toString(),
    });
    return chain;
  }

  // -------------------------------------------------------------------------
  // bootstrapping

  private async bootstrapGenesis(): Promise<void> {
    const state = State.fromAllocations(this.config.genesis.allocations, this.config.genesis.coins ?? [], this.config.genesis.bridgeAuthority ?? null);
    const genesis = createGenesisBlock(this.config, state);

    this.blocks = [genesis];
    this.cumulativeWork = [headerWork(genesis.header.difficulty)];
    this.state = state;
    this.genesisHashValue = blockHash(genesis.header);

    await this.store.rewrite(this.blocks);
    this.rebuildIndex();
    this.log.info("genesis block created", {
      hash: this.genesisHashValue,
      difficulty: genesis.header.difficulty,
      allocations: this.config.genesis.allocations.length,
      coins: (this.config.genesis.coins ?? []).map((coin) => coin.symbol),
    });
  }

  private loadBlocks(blocks: Block[]): void {
    const genesis = blocks[0]!;
    if (genesis.header.height !== 0 || genesis.header.prevHash !== ZERO_HASH) {
      throw new ChainError("block store: first block is not a genesis block", "corrupt_store");
    }
    if (genesis.header.chainId !== this.config.chainId) {
      throw new ChainError(
        `data directory holds chain ${genesis.header.chainId}, config says ${this.config.chainId}`,
        "wrong_chain",
      );
    }

    const expectedRoot = State.fromAllocations(this.config.genesis.allocations, this.config.genesis.coins ?? [], this.config.genesis.bridgeAuthority ?? null).root();
    const expectedHeader =
      genesis.header.timestamp === this.config.genesis.timestamp &&
      genesis.header.difficulty === this.config.genesis.difficulty &&
      genesis.header.merkleRoot === EMPTY_MERKLE_ROOT &&
      genesis.header.stateRoot === expectedRoot;

    if (!expectedHeader) {
      throw new ChainError(
        "genesis block does not match this config: every node on a chain must share its genesis parameters",
        "genesis_mismatch",
      );
    }
    if (!hashMeetsTarget(blockHash(genesis.header), genesis.header.difficulty)) {
      throw new ChainError("block store: genesis block fails its own proof of work", "corrupt_store");
    }

    let state = State.fromAllocations(this.config.genesis.allocations, this.config.genesis.coins ?? [], this.config.genesis.bridgeAuthority ?? null);
    const history: Block[] = [];
    let work = 0n;

    this.blocks = [];
    this.cumulativeWork = [];

    for (let height = 0; height < blocks.length; height += 1) {
      const block = blocks[height]!;
      if (block.header.height !== height) {
        throw new ChainError(`block store: expected height ${height}, found ${block.header.height}`, "corrupt_store");
      }

      if (height > 0) {
        this.assertTransactionCap(block);
        validateBlock(block, history, this.config);
        const applied = state.applyBlock(
          block,
          blockRewardAt(this.config, height, state.totalSupply()),
          this.feePolicyAt(height),
          this.evmTransfersOf(block),
          { inPlace: true },
        );
        if (applied.state.root() !== block.header.stateRoot) {
          throw new ChainError(`block store: state root mismatch at height ${height}`, "corrupt_store");
        }
        this.assertSupplyCap(block, applied.state);
        state = applied.state;
      }

      this.blocks.push(block);
      work += headerWork(block.header.difficulty);
      this.cumulativeWork.push(work);

      history.push(block);
      if (history.length > this.historySize) history.shift();
    }

    this.state = state;
    this.genesisHashValue = blockHash(genesis.header);
    this.rebuildIndex();
  }

  // -------------------------------------------------------------------------
  // reads

  get height(): number {
    return this.blocks.length - 1;
  }

  get tip(): Block {
    return this.blocks[this.blocks.length - 1]!;
  }

  get bestHash(): string {
    return blockHash(this.tip.header);
  }

  get genesisHash(): string {
    return this.genesisHashValue;
  }

  get totalWork(): bigint {
    return this.cumulativeWork[this.cumulativeWork.length - 1] ?? 0n;
  }

  get stateView(): State {
    return this.state;
  }

  /**
   * The fee policy in force at `height`.
   *
   * At and after the fork the compiled split policy wins regardless of the
   * legacy fee switch, and its treasury is committed by the v2 header. Before
   * the fork the old surcharge remains configurable only because historical
   * blocks already commit to it through their state roots.
   */
  feePolicyAt(height: number): FeePolicy | null {
    const fees = this.config.fees;
    const profile = this.profile;
    const nativeSymbol = profile.nativeCoin.symbol;
    if (height >= splitStartHeight(profile)) {
      const treasury = configuredFeeWalletFor(fees, nativeSymbol);
      if (!treasury) {
        throw new ChainError(
          `block ${height} is at or after the ${nativeSymbol} fee start, but fees.wallets.${nativeSymbol.toLowerCase()} is not configured`,
          "missing_fee_treasury",
        );
      }
      return feePolicyForProfile(profile, treasury, this.config.genesis.coins ?? [], fees.wallets);
    }
    // Only the live Entangle profile has a legacy phase before its split fork.
    if (profile.key !== "entangle") return null;
    if (!fees.enabled || height < fees.activationHeight) return null;
    const wallet = configuredFeeWalletFor(fees, nativeSymbol);
    if (!wallet) return null;
    return {
      wallet,
      surcharge: feeUnits(profile.nativeCoin.decimals),
      activationHeight: fees.activationHeight,
      burnAddress: burnAddressFor(fees, nativeSymbol) ?? undefined,
    };
  }

  /** The v2 policy hash for a block height, or null before the fork. */
  feePolicyHashAt(height: number): string | null {
    const policy = this.feePolicyAt(height);
    return policy?.mode === "split" ? policy.policyHash : null;
  }

  get chainId(): string {
    return this.config.chainId;
  }

  blockAt(height: number): Block | undefined {
    if (!Number.isInteger(height) || height < 0) return undefined;
    return this.blocks[height];
  }

  blockByHash(hash: string): Block | undefined {
    const height = this.blockIndex.get(hash);
    return height === undefined ? undefined : this.blocks[height];
  }

  heightOf(hash: string): number | undefined {
    return this.blockIndex.get(hash);
  }

  /** A confirmed EVM transfer by its keccak hash, as raw bytes in its block. */
  evmTransaction(hash: string): { raw: string; block: Block; location: TxLocation } | undefined {
    const location = this.evmTxLocations.get(hash);
    if (!location) return undefined;
    const block = this.blocks[location.height];
    const raw = block?.evmTransactions?.[location.index];
    if (!block || raw === undefined) return undefined;
    return { raw, block, location };
  }

  transaction(hash: string): { tx: SignedTx; block: Block; location: TxLocation } | undefined {
    const location = this.txLocations.get(hash);
    if (!location) return undefined;
    const block = this.blocks[location.height];
    const tx = block?.transactions[location.index];
    if (!block || !tx) return undefined;
    return { tx, block, location };
  }

  account(address: string): { address: string; balance: string; nonce: number } {
    const account = this.state.get(address);
    return { address, balance: account.balance.toString(), nonce: account.nonce };
  }

  expectedDifficulty(): number {
    return nextDifficulty(this.historyWindow(), this.config);
  }

  summary(block: Block): BlockSummary {
    return {
      height: block.header.height,
      hash: blockHash(block.header),
      prevHash: block.header.prevHash,
      timestamp: block.header.timestamp,
      difficulty: block.header.difficulty,
      nonce: block.header.nonce,
      miner: block.header.miner,
      transactions: block.transactions.length,
      stateRoot: block.header.stateRoot,
      reward: blockRewardAt(this.config, block.header.height).toString(),
    };
  }

  recentBlocks(limit: number): BlockSummary[] {
    const out: BlockSummary[] = [];
    for (let height = this.height; height >= 0 && out.length < limit; height -= 1) {
      out.push(this.summary(this.blocks[height]!));
    }
    return out;
  }

  recentTransactions(limit: number): { hash: string; height: number; blockHash: string; tx: SignedTx }[] {
    const out: { hash: string; height: number; blockHash: string; tx: SignedTx }[] = [];
    for (let height = this.height; height >= 1 && out.length < limit; height -= 1) {
      const block = this.blocks[height]!;
      for (let index = block.transactions.length - 1; index >= 0 && out.length < limit; index -= 1) {
        const tx = block.transactions[index]!;
        out.push({ hash: txHash(tx), height, blockHash: blockHash(block.header), tx });
      }
    }
    return out;
  }

  /** Hashes from the tip backwards at exponentially growing steps, ending at genesis. */
  locators(limit = 24): string[] {
    const hashes: string[] = [];
    let height = this.height;
    let step = 1;
    while (height > 0 && hashes.length < limit) {
      hashes.push(blockHash(this.blocks[height]!.header));
      height -= step;
      step *= 2;
    }
    hashes.push(this.genesisHashValue);
    return hashes;
  }

  /** Highest height this chain shares with the given locators. */
  commonHeight(locators: readonly string[]): number | undefined {
    for (const locator of locators) {
      const height = this.blockIndex.get(locator);
      if (height !== undefined) return height;
    }
    return undefined;
  }

  blocksAfter(height: number, limit: number): Block[] {
    const start = Math.max(0, height + 1);
    return this.blocks.slice(start, start + Math.max(0, limit));
  }

  stateAt(height: number): State {
    if (height < 0 || height > this.height) {
      throw new ChainError(`no state at height ${height}`, "bad_height");
    }
    let state = State.fromAllocations(this.config.genesis.allocations, this.config.genesis.coins ?? [], this.config.genesis.bridgeAuthority ?? null);
    for (let index = 1; index <= height; index += 1) {
      const block = this.blocks[index]!;
      state = state.applyBlock(
        block,
        blockRewardAt(this.config, index, state.totalSupply()),
        this.feePolicyAt(index),
        this.evmTransfersOf(block),
      ).state;
    }
    return state;
  }

  status(): Record<string, unknown> {
    const tip = this.tip;
    return {
      chainId: this.config.chainId,
      nativeCoin: this.profile.nativeCoin,
      height: this.height,
      bestHash: this.bestHash,
      genesisHash: this.genesisHashValue,
      totalWork: this.totalWork.toString(),
      difficulty: tip.header.difficulty,
      blockTimeMs: this.config.genesis.blockTimeMs,
      timestamp: tip.header.timestamp,
      supply: this.state.totalSupply().toString(),
      accounts: this.state.entries().length,
      coins: (this.config.genesis.coins ?? []).map((coin) => ({
        symbol: coin.symbol,
        name: coin.name,
        decimals: coin.decimals,
        supply: this.state.coinSupply(coin.symbol).toString(),
        ...(coin.maxSupply == null ? {} : { maxSupply: coin.maxSupply }),
      })),
      pendingReward: blockRewardAt(this.config, this.height + 1, this.state.totalSupply()).toString(),
    };
  }

  // -------------------------------------------------------------------------
  // writes

  private withWriteLock<T>(task: () => Promise<T>): Promise<T> {
    const result = this.writeQueue.then(task, task);
    this.writeQueue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  /** Accepts a block from the network or the local miner. */
  async addBlock(block: Block): Promise<AddBlockResult> {
    return this.withWriteLock(() => this.addBlockLocked(block));
  }

  private async addBlockLocked(block: Block): Promise<AddBlockResult> {
    if (this.closed) throw new ChainError("chain is closed", "closed");

    const hash = blockHash(block.header);
    if (this.blockIndex.has(hash)) return { accepted: false, reason: "block already known" };

    const parentHeight = this.blockIndex.get(block.header.prevHash);
    if (parentHeight === undefined) {
      return { accepted: false, orphan: true, reason: "unknown parent" };
    }

    if (parentHeight === this.height) return this.appendTip(block);

    try {
      const result = await this.adoptCandidateLocked(block.header.prevHash, [block]);
      return { accepted: result.adopted, height: result.height, reason: result.reason };
    } catch (error) {
      return { accepted: false, reason: errorMessage(error) };
    }
  }

  /**
   * Replaces the chain above `prevHash` with `candidate`. Validated in full
   * before anything is written, so a bad branch leaves the node untouched.
   */
  async adoptCandidate(prevHash: string, candidate: readonly Block[]): Promise<AdoptResult> {
    return this.withWriteLock(() => this.adoptCandidateLocked(prevHash, candidate));
  }

  private async adoptCandidateLocked(prevHash: string, candidate: readonly Block[]): Promise<AdoptResult> {
    if (this.closed) throw new ChainError("chain is closed", "closed");
    if (candidate.length === 0) {
      return { adopted: false, height: this.height, added: 0, removed: 0, reason: "empty candidate" };
    }

    const forkHeight = this.blockIndex.get(prevHash);
    if (forkHeight === undefined) {
      throw new ChainError("candidate branch starts at an unknown block", "unknown_parent");
    }

    let expectedPrev = prevHash;
    for (const block of candidate) {
      if (block.header.prevHash !== expectedPrev) {
        throw new ChainError("candidate branch is not contiguous", "bad_candidate");
      }
      expectedPrev = blockHash(block.header);
    }

    let candidateWork = this.cumulativeWork[forkHeight]!;
    for (const block of candidate) candidateWork += headerWork(block.header.difficulty);

    if (candidateWork <= this.totalWork) {
      return {
        adopted: false,
        height: this.height,
        added: 0,
        removed: 0,
        reason: `candidate work ${candidateWork} does not exceed ${this.totalWork}`,
      };
    }

    const history = this.blocks.slice(Math.max(0, forkHeight + 1 - this.historySize), forkHeight + 1);
    const extendsTip = forkHeight === this.height;
    let state = extendsTip ? this.state.clone() : this.stateAt(forkHeight);

    for (const block of candidate) {
      this.assertTransactionCap(block);
      validateBlock(block, history, this.config);
      const applied = state.applyBlock(
        block,
        blockRewardAt(this.config, block.header.height, state.totalSupply()),
        this.feePolicyAt(block.header.height),
        this.evmTransfersOf(block),
        { inPlace: true },
      );
      if (applied.state.root() !== block.header.stateRoot) {
        throw new ChainError(`block ${block.header.height} has a state root that does not match its transactions`, "bad_state_root");
      }
      this.assertSupplyCap(block, applied.state);
      state = applied.state;
      history.push(block);
      if (history.length > this.historySize) history.shift();
    }

    if (extendsTip) {
      await this.store.appendMany(candidate);
      let work = this.totalWork;
      for (const block of candidate) {
        this.blocks.push(block);
        work += headerWork(block.header.difficulty);
        this.cumulativeWork.push(work);
        this.indexBlock(block, this.blocks.length - 1);
      }
      this.state = state;
      return { adopted: true, height: this.height, added: candidate.length, removed: 0 };
    }

    const removed = this.blocks.length - (forkHeight + 1);
    const combined = [...this.blocks.slice(0, forkHeight + 1), ...candidate];

    await this.store.rewrite(combined);

    this.blocks = combined;
    this.state = state;
    this.recomputeWork();
    this.rebuildIndex();

    if (removed > 0) {
      this.log.warn("reorg", {
        forkHeight,
        removed,
        added: candidate.length,
        height: this.height,
        hash: this.bestHash,
      });
    }
    return { adopted: true, height: this.height, added: candidate.length, removed };
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.writeQueue;
  }

  // -------------------------------------------------------------------------
  // internals

  private async appendTip(block: Block): Promise<AddBlockResult> {
    try {
      this.assertTransactionCap(block);
      validateBlock(block, this.historyWindow(), this.config);
      const applied = this.state.applyBlock(
        block,
        blockRewardAt(this.config, block.header.height, this.state.totalSupply()),
        this.feePolicyAt(block.header.height),
        this.evmTransfersOf(block),
      );
      if (applied.state.root() !== block.header.stateRoot) {
        throw new ChainError("block state root does not match the state it produces", "bad_state_root");
      }
      this.assertSupplyCap(block, applied.state);

      await this.store.append(block);
      this.commit(block, applied.state);
      return { accepted: true, height: block.header.height };
    } catch (error) {
      return { accepted: false, reason: errorMessage(error) };
    }
  }

  /** Reject a block whose reward or transfers would take any supply past its cap. */
  private assertSupplyCap(block: Block, state: State): void {
    const maxSupply = this.config.genesis.maxSupply;
    if (maxSupply !== undefined && state.totalSupply() > BigInt(maxSupply)) {
      throw new ChainError(
        `block ${block.header.height} would take supply past genesis.maxSupply`,
        "supply_cap",
      );
    }
    for (const coin of this.config.genesis.coins ?? []) {
      if (coin.maxSupply === undefined || coin.maxSupply === null) continue;
      if (state.coinSupply(coin.symbol) > BigInt(coin.maxSupply)) {
        throw new ChainError(
          `block ${block.header.height} would take ${coin.symbol} supply past its maxSupply`,
          "supply_cap",
        );
      }
    }
  }

  private commit(block: Block, state: State): void {
    const height = this.blocks.length;
    this.blocks.push(block);
    this.cumulativeWork.push(this.totalWork + headerWork(block.header.difficulty));
    this.state = state;
    this.indexBlock(block, height);
  }

  /** Rejects a block whose transaction count exceeds the configured cap. */
  private assertTransactionCap(block: Block): void {
    const evmRaws = block.evmTransactions ?? [];
    if (block.transactions.length + evmRaws.length > this.config.mempool.maxBlockTransactions) {
      throw new ChainError(
        `block has ${block.transactions.length + evmRaws.length} transactions, limit is ${this.config.mempool.maxBlockTransactions}`,
        "too_many_transactions",
      );
    }
  }

  private historyWindow(): Block[] {
    return this.blocks.slice(-this.historySize);
  }

  private recomputeWork(): void {
    let work = 0n;
    this.cumulativeWork = this.blocks.map((block) => {
      work += headerWork(block.header.difficulty);
      return work;
    });
  }

  private rebuildIndex(): void {
    this.blockIndex.clear();
    this.txLocations.clear();
    this.blocks.forEach((block, height) => this.indexBlock(block, height));
  }

  private indexBlock(block: Block, height: number): void {
    const hash = blockHash(block.header);
    this.blockIndex.set(hash, height);
    block.transactions.forEach((tx, index) => {
      const hash = txHash(tx);
      this.txLocations.set(hash, { hash, blockHash: blockHash(block.header), height, index });
    });
    block.evmTransactions?.forEach((raw, index) => {
      // Stored without 0x, like the native transaction index.
      const hash = evmRawHash(raw).slice(2);
      this.evmTxLocations.set(hash, { hash, blockHash: blockHash(block.header), height, index });
    });
  }

  /** Decodes the EVM transfers of a block; their order is their execution order. */
  private evmTransfersOf(block: Block): EvmTransfer[] {
    return (block.evmTransactions ?? []).map((raw) =>
      validateEvmTransfer(raw, {
        chainId: BigInt(this.config.evm.chainId),
        nextHeight: block.header.height,
        nativeSymbol: this.profile.nativeCoin.symbol,
        minimumFee: minimumFeeForProfile(this.profile),
      }),
    );
  }
}
