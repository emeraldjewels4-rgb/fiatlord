/**
 * Miner.
 *
 * Builds a candidate block from the mempool, computes the state root it would
 * produce, then searches nonces for a hash under the target. The search yields
 * to the event loop every few thousand hashes so the node keeps serving RPC and
 * P2P while it mines.
 */

import {
  blockHash,
  blockRewardAt,
  computeMerkleRoot,
  difficultyTargetHex,
  headerHasher,
} from "./block.ts";
import { blockVersionForProfile } from "./fee-policy.ts";
import type { Chain } from "./chain.ts";
import type { EvmPendingEntry, Mempool } from "./mempool.ts";
import { errorMessage } from "./errors.ts";
import type { Logger } from "./log.ts";
import { loggerFor } from "./log.ts";
import type { FeePolicy, State } from "./state.ts";
import type { Block, BlockHeader, SignedTx } from "./types.ts";
import { ZERO_HASH } from "./crypto.ts";

const NONCE_LIMIT = 0xffffffff;
const YIELD_EVERY = 4096;

export interface MinerOptions {
  log?: Logger;
  /** called once a block has been accepted by the chain */
  onBlock?: (block: Block) => void;
  /** delay between attempts when the previous attempt was interrupted */
  idleMs?: number;
  /** when true, skip mining empty blocks when the mempool is empty */
  smart?: boolean;
}

export class Miner {
  private readonly chain: Chain;
  private readonly mempool: Mempool;
  private readonly address: string;
  private readonly log: Logger;
  private readonly onBlock: ((block: Block) => void) | undefined;
  private readonly idleMs: number;
  private readonly smart: boolean;

  private running = false;
  private stopped = false;
  private loopPromise: Promise<void> | null = null;

  constructor(chain: Chain, mempool: Mempool, address: string, options: MinerOptions = {}) {
    this.chain = chain;
    this.mempool = mempool;
    this.address = address;
    this.log = options.log ?? loggerFor("miner");
    this.onBlock = options.onBlock;
    this.idleMs = options.idleMs ?? 250;
    this.smart = options.smart ?? false;
  }

  get mining(): boolean {
    return this.running;
  }

  get minerAddress(): string {
    return this.address;
  }

  /** Mines exactly one block and submits it. Returns null if pre-empted. */
  async mineOnce(): Promise<Block | null> {
    const height = this.chain.height + 1;
    const parent = this.chain.tip;
    const difficulty = this.chain.expectedDifficulty();
    const reward = blockRewardAt(this.chain.config, height, this.chain.stateView.totalSupply());

    const feePolicy = this.chain.feePolicyAt(height);
    const limit = this.chain.config.mempool.maxBlockTransactions;
    const transactions = this.mempool.selectForBlock(
      this.chain.stateView,
      limit,
      feePolicy,
    );
    // EVM transfers run after the native transactions. A sender that already
    // has a native transaction in this block waits for the next one, so every
    // sender's nonces stay in one order.
    const evmTransactions = this.mempool.selectEvmForBlock(
      this.chain.stateView,
      limit - transactions.length,
      new Set(transactions.map((tx) => tx.from)),
    );
    const feePolicyHash = this.chain.feePolicyHashAt(height);

    const timestamp = Math.max(Date.now(), parent.header.timestamp + 1);
    const header: BlockHeader = {
      version: blockVersionForProfile(this.chain.profile, height),
      chainId: this.chain.config.chainId,
      height,
      prevHash: blockHash(parent.header),
      merkleRoot: computeMerkleRoot(transactions, evmTransactions.map((entry) => entry.hash.slice(2))),
      stateRoot: ZERO_HASH,
      timestamp,
      difficulty,
      nonce: 0,
      miner: this.address,
      ...(feePolicyHash === null ? {} : { feePolicyHash }),
    };

    let included: SignedTx[] = transactions;
    let includedEvm: EvmPendingEntry[] = evmTransactions;
    let stateRoot = ZERO_HASH;
    try {
      stateRoot = this.applyToState(header, included, includedEvm, reward, feePolicy).root();
    } catch (error) {
      // A transaction became invalid between selection and here; mine an empty block.
      this.log.warn("dropping block transactions", { reason: errorMessage(error) });
      included = [];
      includedEvm = [];
      header.merkleRoot = computeMerkleRoot([]);
      stateRoot = this.applyToState(header, included, includedEvm, reward, feePolicy).root();
    }
    header.stateRoot = stateRoot;

    const targetHex = difficultyTargetHex(difficulty);
    const hash = headerHasher(header);
    for (let nonce = 0; nonce <= NONCE_LIMIT; nonce += 1) {
      if (hash(nonce) < targetHex) {
        header.nonce = nonce;
        const block: Block = {
          header,
          transactions: included,
          ...(includedEvm.length === 0
            ? {}
            : { evmTransactions: includedEvm.map((entry) => entry.raw) }),
        };
        const result = await this.chain.addBlock(block);
        if (!result.accepted) {
          this.log.warn("mined block rejected", { height, reason: result.reason });
          return null;
        }
        this.mempool.removeIncluded(included);
        this.mempool.purgeEvm(this.chain.stateView);
        this.log.info("block mined", {
          height,
          hash: blockHash(header),
          transactions: included.length + includedEvm.length,
          evmTransactions: includedEvm.length,
          difficulty,
        });
        this.onBlock?.(block);
        return block;
      }

      if ((nonce & (YIELD_EVERY - 1)) === 0) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        if (this.stopped) return null;
        if (this.chain.height !== height - 1) {
          this.log.debug("restarting block template", { height });
          return null;
        }
      }
    }

    this.log.warn("nonce space exhausted", { height });
    return null;
  }

  private applyToState(
    header: BlockHeader,
    transactions: readonly SignedTx[],
    evmTransactions: readonly EvmPendingEntry[],
    reward: bigint,
    feePolicy: FeePolicy | null,
  ): State {
    const block: Block = {
      header,
      transactions: [...transactions],
      ...(evmTransactions.length === 0
        ? {}
        : { evmTransactions: evmTransactions.map((entry) => entry.raw) }),
    };
    return this.chain.stateView.applyBlock(block, reward, feePolicy, evmTransactions).state;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.stopped = false;
    this.log.info("mining started", { address: this.address });

    this.loopPromise = (async () => {
      while (!this.stopped) {
        if (this.smart && this.mempool.size === 0) {
          await sleep(this.idleMs);
          continue;
        }
        try {
          await this.mineOnce();
        } catch (error) {
          this.log.error("mining error", { reason: errorMessage(error) });
          await sleep(Math.max(1000, this.idleMs));
        }
      }
      this.running = false;
      this.log.info("mining stopped");
    })();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    await this.loopPromise?.catch(() => undefined);
    this.loopPromise = null;
    this.running = false;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
