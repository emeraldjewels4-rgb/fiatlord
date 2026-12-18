/**
 * Live bridge adapters for the local testnet and a real EVM JSON-RPC node.
 *
 * The service is independent of these classes. Each adapter is deliberately
 * small: it observes a chain or sends one transaction, and it leaves replay
 * claims and signature checks to BridgeService.
 */

import { Contract, type EventLog, type Provider, type Signer } from "ethers";
import {
  parseBridgeDepositMemo,
  type BridgeContractConfig,
  type BridgeDeposit,
  type BridgeService,
  type EvmMinter,
  type LoveriverReleaser,
  type MintAuthorization,
  type ReleaseAuthorization,
} from "./bridge.ts";
import { FileDepositCursorStore, type DepositCursorStore } from "./bridge-store.ts";
import { addressFromPublicKey, publicKeyFromPrivate } from "./crypto.ts";
import { ChainError } from "./errors.ts";
import { createTransaction } from "./tx.ts";

const BRIDGE_ABI = [
  "function mint(address to, uint256 amount8, uint256 nonce, uint256 deadline, bytes[] signatures)",
  "function burn(uint256 amount8, string loveriverRecipient)",
  "function balanceOf(address owner) view returns (uint256)",
  "function threshold() view returns (uint256)",
  "function validators(uint256) view returns (address)",
  "event Burn(address indexed from, uint256 amount8, string loveriverRecipient)",
];

export interface JsonRpcEvmBridgeOptions {
  provider: Provider;
  signer: Signer;
  bridge: string;
  /** Wait for a receipt before returning the transaction hash. */
  waitForReceipt?: boolean;
}

/** Sends the contract mint and burn calls and reads its validator config. */
export class JsonRpcEvmBridge implements EvmMinter {
  private readonly contract: Contract;
  private readonly bridge: string;
  private readonly provider: Provider;

  constructor(options: JsonRpcEvmBridgeOptions) {
    this.contract = new Contract(options.bridge, BRIDGE_ABI, options.signer);
    this.bridge = options.bridge;
    this.provider = options.provider;
    this.waitForReceipt = options.waitForReceipt ?? true;
  }

  private readonly waitForReceipt: boolean;

  async readConfig(chainId: bigint, bridge: string): Promise<BridgeContractConfig> {
    if (bridge.toLowerCase() !== this.bridge.toLowerCase()) {
      throw new ChainError(
        `bridge contract ${bridge} does not match configured bridge ${this.bridge}`,
        "bridge_config",
      );
    }
    const network = await this.provider.getNetwork();
    if (network.chainId !== chainId) {
      throw new ChainError(
        `bridge contract chain ${network.chainId} does not match configured chain ${chainId}`,
        "bridge_config",
      );
    }

    let threshold: bigint;
    try {
      threshold = (await this.contract.getFunction("threshold").staticCall()) as bigint;
    } catch (error) {
      throw new ChainError(
        `cannot read deployed bridge threshold: ${error instanceof Error ? error.message : String(error)}`,
        "bridge_config",
      );
    }

    const validators: string[] = [];
    for (let index = 0; ; index += 1) {
      try {
        const validator = (await this.contract
          .getFunction("validators")
          .staticCall(index)) as string;
        validators.push(validator);
      } catch (error) {
        if (
          index > 0 &&
          typeof error === "object" &&
          error !== null &&
          "code" in error &&
          (error as { code?: unknown }).code === "CALL_EXCEPTION"
        ) {
          break;
        }
        throw new ChainError(
          `cannot read deployed bridge validator ${index}: ${error instanceof Error ? error.message : String(error)}`,
          "bridge_config",
        );
      }
    }
    return { validators, threshold };
  }

  async mint(auth: MintAuthorization, signatures: string[]): Promise<string> {
    const tx = await this.contract.getFunction("mint")(
      auth.recipient,
      auth.amount8,
      auth.nonce,
      auth.deadline,
      signatures,
    );
    if (this.waitForReceipt) await tx.wait(1);
    return tx.hash;
  }

  async burn(amount8: bigint, loveriverRecipient: string): Promise<string> {
    const tx = await this.contract.getFunction("burn")(amount8, loveriverRecipient);
    if (this.waitForReceipt) await tx.wait(1);
    return tx.hash;
  }

  async balanceOf(address: string): Promise<bigint> {
    return (await this.contract.getFunction("balanceOf").staticCall(address)) as bigint;
  }
}

export interface EvmBurnLog {
  blockNumber: number;
  transactionHash: string;
  logIndex: number;
  amount8: bigint;
  recipient: string;
}

/** The small chain surface the burn watcher needs. */
export interface EvmBurnSource {
  latestBlock(): Promise<number>;
  burnLogs(fromBlock: number): Promise<EvmBurnLog[]>;
}

export interface EvmBurnWatcherOptions {
  chainId: bigint;
  bridge: string;
  /** Used when source is omitted. */
  provider?: Provider;
  /** Test seam; production uses the provider and contract. */
  source?: EvmBurnSource;
  service: BridgeService;
  /** First block to scan. Use the deployment block in production. */
  fromBlock?: number;
  /** Number of blocks to leave unconfirmed. */
  confirmations?: number;
  intervalMs?: number;
  onError?: (error: unknown) => void;
}

interface ResolvedEvmBurnWatcherOptions {
  chainId: bigint;
  bridge: string;
  service: BridgeService;
  fromBlock: number;
  confirmations: number;
  intervalMs: number;
  onError?: (error: unknown) => void;
}

/** Polls Burn logs and gives each one to the bridge service. */
export class EvmBurnWatcher {
  private readonly source: EvmBurnSource;
  private readonly options: ResolvedEvmBurnWatcherOptions;
  private nextBlock: number;
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(options: EvmBurnWatcherOptions) {
    if (!options.source && !options.provider) {
      throw new ChainError("EVM burn watcher needs a provider or source", "bridge_config");
    }
    this.source = options.source ?? contractBurnSource(options.provider!, options.bridge);
    this.options = {
      chainId: options.chainId,
      bridge: options.bridge,
      service: options.service,
      fromBlock: options.fromBlock ?? 0,
      confirmations: options.confirmations ?? 1,
      intervalMs: options.intervalMs ?? 2_000,
      onError: options.onError,
    };
    this.nextBlock = Math.max(0, this.options.fromBlock);
  }

  async pollOnce(): Promise<number> {
    // Read the latest block directly. BrowserProvider can keep a cached
    // getBlockNumber value after a receipt arrives on a local Ganache chain.
    const latest = await this.source.latestBlock();
    const toBlock = this.options.confirmations === 0
      ? Number.MAX_SAFE_INTEGER
      : latest - this.options.confirmations;
    if (toBlock < this.nextBlock) return 0;

    // Ask for everything from the next unscanned block. Some local EVM nodes
    // return no logs for a bounded range, so apply the confirmation bound here.
    const logs = await this.source.burnLogs(this.nextBlock);
    let processed = 0;
    for (const log of logs) {
      if (log.blockNumber > toBlock) continue;
      const result = await this.options.service.handleBurn({
        chainId: this.options.chainId,
        bridge: this.options.bridge,
        txHash: log.transactionHash,
        amount8: log.amount8,
        recipient: log.recipient,
        logIndex: log.logIndex,
      });
      if (result !== null) processed += 1;
    }
    this.nextBlock = toBlock + 1;
    return processed;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    const tick = async () => {
      if (!this.running) return;
      try {
        await this.pollOnce();
      } catch (error) {
        this.options.onError?.(error);
      }
      if (this.running) {
        this.timer = setTimeout(() => void tick(), this.options.intervalMs);
        this.timer.unref?.();
      }
    };
    void tick();
  }

  stop(): void {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
}

function contractBurnSource(provider: Provider, bridge: string): EvmBurnSource {
  const contract = new Contract(bridge, BRIDGE_ABI, provider);
  return {
    async latestBlock() {
      // BrowserProvider can cache getBlockNumber after a receipt. Ask the
      // underlying JSON-RPC endpoint for the height instead, then fall back
      // for providers that do not expose send.
      const send = (provider as { send?: (method: string, params: unknown[]) => Promise<unknown> }).send;
      if (send) {
        try {
          const raw = await send.call(provider, "eth_blockNumber", []);
          const number = Number(BigInt(String(raw)));
          if (Number.isSafeInteger(number) && number >= 0) return number;
        } catch {
          // Fall through to the provider method.
        }
      }
      return provider.getBlockNumber();
    },
    async burnLogs(fromBlock) {
      const logs = await contract.queryFilter(contract.filters.Burn!, fromBlock);
      return logs.map((rawLog) => {
        const log = rawLog as EventLog;
        const args = log.args as unknown as {
          amount8: bigint;
          loveriverRecipient: string;
        };
        return {
          blockNumber: log.blockNumber,
          transactionHash: log.transactionHash,
          logIndex: log.index,
          amount8: args.amount8,
          recipient: args.loveriverRecipient,
        };
      });
    },
  };
}

interface LoveriverTransaction {
  hash: string;
  tx: {
    to: string;
    amount: string;
    memo?: string;
  };
}

interface LoveriverBlock {
  height: number;
  transactions: LoveriverTransaction[];
}

export const DEFAULT_LOVERIVER_TIMEOUT_MS = 10_000;

export interface LoveriverDepositWatcherOptions {
  baseUrl: string;
  depositAddress: string;
  service: BridgeService;
  /** First block to scan when no durable cursor exists. Default 1. */
  fromHeight?: number;
  /** File for the last scanned block. Omit for an in-memory cursor. */
  cursorPath?: string;
  confirmations?: number;
  intervalMs?: number;
  /** Timeout for each Loveriver HTTP request. Default 10 seconds. */
  timeoutMs?: number;
  fetch?: typeof fetch;
  onError?: (error: unknown) => void;
}

/** Polls the Loveriver HTTP API for native deposits to the custody address. */
export class LoveriverDepositWatcher {
  private readonly baseUrl: string;
  private readonly depositAddress: string;
  private readonly service: BridgeService;
  private readonly fromHeight: number;
  private readonly cursor: DepositCursorStore | null;
  private readonly confirmations: number;
  private readonly intervalMs: number;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly onError?: (error: unknown) => void;
  private nextHeight: number | null = null;
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(options: LoveriverDepositWatcherOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.depositAddress = options.depositAddress;
    this.service = options.service;
    this.fromHeight = options.fromHeight ?? 1;
    if (!Number.isSafeInteger(this.fromHeight) || this.fromHeight < 1) {
      throw new ChainError("deposit watcher fromHeight must be a positive integer", "bridge_config");
    }
    this.cursor = options.cursorPath ? new FileDepositCursorStore(options.cursorPath) : null;
    this.confirmations = options.confirmations ?? 1;
    this.intervalMs = options.intervalMs ?? 2_000;
    this.timeoutMs = requestTimeout(options.timeoutMs);
    this.fetchImpl = options.fetch ?? fetch;
    this.onError = options.onError;
  }

  async pollOnce(): Promise<number> {
    const status = await getJson<{ height: number }>(
      this.fetchImpl,
      `${this.baseUrl}/api/status`,
      this.timeoutMs,
    );
    const confirmedHeight = status.height - this.confirmations + 1;

    if (this.nextHeight === null) {
      const saved = this.cursor ? await this.cursor.load() : null;
      this.nextHeight = saved === null ? this.fromHeight : saved + 1;
    }

    const start = this.nextHeight;
    if (start === null) {
      throw new ChainError("deposit watcher cursor was not initialized", "bridge_config");
    }

    let processed = 0;
    let height = start;
    while (height <= confirmedHeight) {
      const block = await getJson<LoveriverBlock>(
        this.fetchImpl,
        `${this.baseUrl}/api/block/${height}`,
        this.timeoutMs,
      );
      if (block.height !== height) {
        throw new ChainError(`deposit watcher asked for block ${height}, got ${block.height}`, "bridge_rpc");
      }
      for (const entry of block.transactions) {
        if (entry.tx.to !== this.depositAddress || !entry.tx.memo) continue;
        let deposit: BridgeDeposit;
        try {
          deposit = {
            txHash: entry.hash,
            to: entry.tx.to,
            amount8: BigInt(entry.tx.amount),
            memo: entry.tx.memo,
          };
          // Let the service reject a malformed memo; a non-bridge memo is skipped.
          parseBridgeDepositMemo(deposit.memo);
        } catch {
          continue;
        }
        const result = await this.service.handleDeposit(deposit);
        if (result !== null) processed += 1;
      }
      height += 1;
      this.nextHeight = height;
      await this.cursor?.save(height - 1);
    }
    return processed;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    const tick = async () => {
      if (!this.running) return;
      try {
        await this.pollOnce();
      } catch (error) {
        this.onError?.(error);
      }
      if (this.running) {
        this.timer = setTimeout(() => void tick(), this.intervalMs);
        this.timer.unref?.();
      }
    };
    void tick();
  }

  stop(): void {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
}

export interface LoveriverRpcReleaserOptions {
  baseUrl: string;
  privateKey: string;
  depositAddress: string;
  fee8?: bigint;
  /** Timeout for each Loveriver HTTP request. Default 10 seconds. */
  timeoutMs?: number;
  fetch?: typeof fetch;
}

/** Sends the native release from the Loveriver custody wallet. */
export class LoveriverRpcReleaser implements LoveriverReleaser {
  private readonly baseUrl: string;
  private readonly privateKey: string;
  private readonly depositAddress: string;
  private readonly fee8: bigint;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: LoveriverRpcReleaserOptions) {
    const from = addressFromPublicKey(publicKeyFromPrivate(options.privateKey));
    if (from !== options.depositAddress) {
      throw new ChainError("bridge custody key does not match the deposit address", "bridge_config");
    }
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.privateKey = options.privateKey;
    this.depositAddress = options.depositAddress;
    this.fee8 = options.fee8 ?? 100_000n;
    this.timeoutMs = requestTimeout(options.timeoutMs);
    this.fetchImpl = options.fetch ?? fetch;
  }

  async release(auth: ReleaseAuthorization, signatures: string[]): Promise<string> {
    void signatures;
    const account = await getJson<{ nonce: number }>(
      this.fetchImpl,
      `${this.baseUrl}/api/account/${encodeURIComponent(this.depositAddress)}`,
      this.timeoutMs,
    );
    const tx = createTransaction(
      {
        to: auth.recipient,
        amount: auth.amount8,
        fee: this.fee8,
        nonce: account.nonce,
        memo: `release:${auth.chainId}:${auth.burnTxHash}:${auth.logIndex}`,
      },
      this.privateKey,
    );
    const signal = AbortSignal.timeout(this.timeoutMs);
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}/api/tx`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(tx),
        signal,
      });
    } catch (error) {
      if (signal.aborted) throw timeoutError(this.timeoutMs);
      throw error;
    }
    const body = await readJson<{ accepted?: boolean; hash?: string; error?: string }>(
      response,
      this.timeoutMs,
      signal,
    );
    if (!response.ok || body.accepted !== true || typeof body.hash !== "string") {
      throw new ChainError(body.error ?? "Loveriver release was rejected", "bridge_release");
    }
    return body.hash;
  }
}

function requestTimeout(value: number | undefined): number {
  const timeoutMs = value ?? DEFAULT_LOVERIVER_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
    throw new ChainError("Loveriver request timeout must be a positive integer in milliseconds", "bridge_config");
  }
  return timeoutMs;
}

function timeoutError(timeoutMs: number): ChainError {
  return new ChainError(
    `Loveriver node did not answer within ${timeoutMs} ms`,
    "bridge_timeout",
  );
}

async function getJson<T>(fetchImpl: typeof fetch, url: string, timeoutMs: number): Promise<T> {
  const signal = AbortSignal.timeout(timeoutMs);
  let response: Response;
  try {
    response = await fetchImpl(url, { signal });
  } catch (error) {
    if (signal.aborted) throw timeoutError(timeoutMs);
    throw error;
  }
  return readJson<T>(response, timeoutMs, signal);
}

async function readJson<T>(
  response: Response,
  timeoutMs?: number,
  signal?: AbortSignal,
): Promise<T> {
  let body: T & { error?: string };
  try {
    body = (await response.json()) as T & { error?: string };
  } catch (error) {
    if (signal?.aborted && timeoutMs !== undefined) throw timeoutError(timeoutMs);
    body = {} as T & { error?: string };
  }
  if (!response.ok) {
    throw new ChainError(body.error ?? `request failed with HTTP ${response.status}`, "bridge_rpc");
  }
  return body;
}
