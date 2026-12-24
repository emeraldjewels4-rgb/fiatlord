/**
 * Read-only EVM JSON-RPC API.
 *
 * This is the surface a wallet such as MetaMask speaks: numeric chain id,
 * 0x addresses, 18-decimal balances, blocks and receipts. From the version-3
 * fork height it also accepts a raw transfer into the mempool, and a mined
 * version-3 block can confirm it. It cannot sign or create an EVM key.
 *
 * Amounts: the chain holds 8-decimal units; every value here is multiplied by
 * 10^10 to the 18-decimal wei a wallet expects. Reads only, so nothing rounds.
 */

import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { blockHash } from "./block.ts";
import type { Chain } from "./chain.ts";
import type { ChainConfig } from "./config.ts";
import {
  chainAddressOfEthAddress,
  ethAddressOfChainAddress,
  isEthAddress,
  unitsToWei,
} from "./evm-address.ts";
import {
  TRANSFER_GAS,
  decodeEvmTransaction,
  evmRawHash,
  validateEvmTransfer,
} from "./evm-tx.ts";
import type { DecodedEvmTransaction, EvmTransfer } from "./evm-tx.ts";
import { errorMessage } from "./errors.ts";
import { loggerFor } from "./log.ts";
import type { Logger } from "./log.ts";
import type { EvmPendingEntry, Mempool } from "./mempool.ts";
import { txHash } from "./tx.ts";
import type { Block, SignedTx } from "./types.ts";

const MAX_BODY_BYTES = 256 * 1024;
const RATE_WINDOW_MS = 60_000;
const DEFAULT_READ_RATE_LIMIT = 300;
const DEFAULT_SEND_RATE_LIMIT = 20;
const STALE_PRUNE_THRESHOLD = 512;
const ZERO_HASH = `0x${"0".repeat(64)}`;
const EMPTY_BLOOM = `0x${"0".repeat(512)}`;

/** Methods that would need a signing path, a fee wallet or a filter store. */
const UNSUPPORTED_WRITE_METHODS = new Set([
  "eth_sendTransaction",
  "eth_sign",
  "eth_signTransaction",
  "personal_sendTransaction",
  "personal_sign",
  "eth_submitWork",
  "eth_submitHashrate",
  "eth_newFilter",
  "eth_newBlockFilter",
  "eth_newPendingTransactionFilter",
  "eth_uninstallFilter",
  "eth_getFilterChanges",
  "eth_getFilterLogs",
  "eth_subscribe",
  "eth_unsubscribe",
]);

export interface EvmRpcDeps {
  log?: Logger;
  version?: string;
  peerCount?: () => number;
  /** Called with the raw bytes after a transfer enters the mempool, so peers can see it. */
  onEvmTransaction?: (raw: string) => void;
}

class JsonRpcError extends Error {
  code: number;

  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

export class EvmRpcServer {
  private readonly chain: Chain;
  private readonly mempool: Mempool;
  private readonly config: ChainConfig;
  private readonly deps: EvmRpcDeps;
  private readonly log: Logger;
  private readonly version: string;

  private server: Server | null = null;
  private listeningPort = 0;
  // Per-IP sliding windows for rate limiting. Keys are socket remote addresses.
  private readonly readWindows = new Map<string, number[]>();
  private readonly sendWindows = new Map<string, number[]>();
  private readonly readLimitPerMinute: number;
  private readonly sendLimitPerMinute: number;

  constructor(chain: Chain, mempool: Mempool, config: ChainConfig, deps: EvmRpcDeps = {}) {
    this.chain = chain;
    this.mempool = mempool;
    this.config = config;
    this.deps = deps;
    this.log = deps.log ?? loggerFor("evm-rpc");
    this.version = deps.version ?? "0.1.0";
    this.readLimitPerMinute = positiveIntFromEnv(
      "CHAIN_EVM_RPC_RATE_LIMIT",
      DEFAULT_READ_RATE_LIMIT,
    );
    this.sendLimitPerMinute = positiveIntFromEnv(
      "CHAIN_EVM_RPC_SEND_RATE_LIMIT",
      DEFAULT_SEND_RATE_LIMIT,
    );
  }

  get port(): number {
    return this.listeningPort;
  }

  async start(): Promise<number> {
    if (this.server) return this.listeningPort;

    const server = createServer((request, response) => {
      void this.handle(request, response).catch((error: unknown) => {
        this.log.error("unhandled EVM RPC error", { reason: errorMessage(error) });
        if (!response.headersSent) {
          this.sendJson(response, 500, {
            jsonrpc: "2.0",
            id: null,
            error: { code: -32603, message: "internal error" },
          });
        } else {
          response.destroy();
        }
      });
    });
    this.server = server;

    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => {
        server.off("listening", onListening);
        reject(error);
      };
      const onListening = (): void => {
        server.off("error", onError);
        resolve();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(this.config.evm.port, this.config.evm.host);
    });

    const address = server.address();
    this.listeningPort =
      typeof address === "object" && address ? address.port : this.config.evm.port;
    this.log.info("EVM JSON-RPC listening", {
      host: this.config.evm.host,
      port: this.listeningPort,
      chainId: this.config.evm.chainId,
    });
    return this.listeningPort;
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    const server = this.server;
    this.server = null;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  // -------------------------------------------------------------------------
  // transport

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (request.method === "OPTIONS") {
      response.writeHead(204, corsHeaders());
      response.end();
      return;
    }
    if (request.method !== "POST") {
      this.sendJson(response, 405, {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "POST is the only valid method for JSON-RPC" },
      });
      return;
    }

    let payload: unknown;
    try {
      payload = await readJson(request);
    } catch (error) {
      this.sendJson(response, 400, {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: errorMessage(error) },
      });
      return;
    }

    if (!this.admit(request, response, payload)) return;

    if (Array.isArray(payload)) {
      if (payload.length === 0) {
        this.sendJson(response, 200, {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32600, message: "empty batch" },
        });
        return;
      }
      const answered = await Promise.all(payload.map((entry) => this.respond(entry)));
      const kept = answered.filter((entry) => entry !== null);
      if (kept.length === 0) {
        response.writeHead(204, corsHeaders());
        response.end();
        return;
      }
      this.sendJson(response, 200, kept);
      return;
    }

    const answer = await this.respond(payload);
    if (answer === null) {
      response.writeHead(204, corsHeaders());
      response.end();
      return;
    }
    this.sendJson(response, 200, answer);
  }

  /**
   * Per-IP sliding-window rate limit. Reads are generous, raw transaction
   * submissions are tight. A denied request gets HTTP 429 with Retry-After and
   * a JSON-RPC error code -32005. Batch entries are counted one by one.
   */
  private admit(request: IncomingMessage, response: ServerResponse, payload: unknown): boolean {
    const now = Date.now();
    const entries: unknown[] = Array.isArray(payload) ? payload : [payload];
    let sends = 0;
    let reads = 0;
    for (const entry of entries) {
      const method =
        typeof entry === "object" && entry !== null && !Array.isArray(entry)
          ? (entry as Record<string, unknown>).method
          : undefined;
      if (method === "eth_sendRawTransaction") sends += 1;
      else reads += 1;
    }

    const ip = clientIp(request);
    const readCheck = checkWindow(
      this.readWindows,
      ip,
      reads,
      this.readLimitPerMinute,
      now,
    );
    const sendCheck =
      sends > 0
        ? checkWindow(this.sendWindows, ip, sends, this.sendLimitPerMinute, now)
        : { ok: true, retryAfter: 0 };

    if (!readCheck.ok || !sendCheck.ok) {
      const retryAfter = Math.max(
        1,
        readCheck.ok ? 0 : readCheck.retryAfter,
        sendCheck.ok ? 0 : sendCheck.retryAfter,
      );
      const message = !sendCheck.ok
        ? "rate limit exceeded: too many eth_sendRawTransaction requests from this IP; retry later"
        : "rate limit exceeded: too many EVM RPC requests from this IP; retry later";
      const body = Array.isArray(payload)
        ? entries.map((entry) => rpcError(rpcId(entry), -32005, message))
        : rpcError(rpcId(payload), -32005, message);
      this.log.warn("EVM RPC rate limit exceeded", {
        ip,
        sends,
        reads,
        retryAfter,
      });
      this.sendJson(response, 429, body, { "retry-after": String(retryAfter) });
      return false;
    }

    if (reads > 0) recordWindow(this.readWindows, ip, reads, now);
    if (sends > 0) recordWindow(this.sendWindows, ip, sends, now);
    return true;
  }

  private async respond(entry: unknown): Promise<Record<string, unknown> | null> {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      return rpcError(null, -32600, "invalid request");
    }
    const request = entry as Record<string, unknown>;
    const notification = !Object.prototype.hasOwnProperty.call(request, "id");
    const id = (request.id ?? null) as string | number | null;

    if (typeof request.method !== "string") {
      return notification ? null : rpcError(id, -32600, "method must be a string");
    }
    const params = request.params ?? [];
    if (!Array.isArray(params)) {
      return notification ? null : rpcError(id, -32602, "params must be an array");
    }

    try {
      const result = await this.call(request.method, params);
      return notification ? null : { jsonrpc: "2.0", id, result };
    } catch (error) {
      if (notification) return null;
      if (error instanceof JsonRpcError) return rpcError(id, error.code, error.message);
      this.log.error("EVM RPC method failed", {
        method: request.method,
        reason: errorMessage(error),
      });
      return rpcError(id, -32603, errorMessage(error));
    }
  }

  // -------------------------------------------------------------------------
  // methods

  private async call(method: string, params: unknown[]): Promise<unknown> {
    if (UNSUPPORTED_WRITE_METHODS.has(method)) {
      throw new JsonRpcError(
        -32601,
        `${method} is not available: this node is a read-only EVM endpoint and cannot send transactions`,
      );
    }

    switch (method) {
      case "web3_clientVersion":
        return `the.loveweb.connection/v${this.version}/node-${process.version}`;
      case "rpc_modules":
        return { eth: "1.0", net: "1.0", web3: "1.0" };
      case "net_version":
        return String(this.config.evm.chainId);
      case "net_listening":
        return true;
      case "net_peerCount":
        return hexQuantity(BigInt(this.deps.peerCount?.() ?? 0));
      case "eth_chainId":
        return hexQuantity(BigInt(this.config.evm.chainId));
      case "eth_syncing":
        return false;
      case "eth_mining":
        return false;
      case "eth_hashrate":
        return "0x0";
      case "eth_accounts":
        return [];
      case "eth_blockNumber":
        return hexQuantity(BigInt(this.chain.height));
      case "eth_gasPrice":
        return this.gasPriceHex();
      case "eth_maxPriorityFeePerGas":
        return "0x0";
      case "eth_feeHistory":
        return this.feeHistory(params);
      case "eth_estimateGas":
        return this.estimateGas(params);
      case "eth_sendRawTransaction":
        return this.sendRawTransaction(params);
      case "eth_getBalance":
        return this.getBalance(params);
      case "eth_getTransactionCount":
        return this.getTransactionCount(params);
      case "eth_getCode":
        requireChainAddress(param(params, 0));
        return "0x";
      case "eth_getStorageAt":
        requireChainAddress(param(params, 0));
        return ZERO_HASH;
      case "eth_call":
        throw new JsonRpcError(
          -32000,
          "eth_call is not supported: this chain has no EVM contracts or token state",
        );
      case "eth_getLogs":
        return [];
      case "eth_getProof":
        throw new JsonRpcError(-32000, "eth_getProof is not supported: there is no EVM trie");
      case "eth_getBlockByNumber":
        return this.getBlockByNumber(params);
      case "eth_getBlockByHash":
        return this.getBlockByHash(params);
      case "eth_getBlockTransactionCountByNumber":
        return this.getBlockTransactionCount(params, false);
      case "eth_getBlockTransactionCountByHash":
        return this.getBlockTransactionCount(params, true);
      case "eth_getUncleCountByBlockNumber":
      case "eth_getUncleCountByBlockHash":
        return "0x0";
      case "eth_getBlockReceipts":
        return [];
      case "eth_getTransactionByHash":
        return this.getTransactionByHash(params);
      case "eth_getTransactionReceipt":
        return this.getTransactionReceipt(params);
      case "eth_getTransactionByBlockNumberAndIndex":
        return this.getTransactionByBlockAndIndex(params, false);
      case "eth_getTransactionByBlockHashAndIndex":
        return this.getTransactionByBlockAndIndex(params, true);
      default:
        throw new JsonRpcError(-32601, `method ${JSON.stringify(method)} is not supported`);
    }
  }

  private getBalance(params: unknown[]): string {
    const address = requireChainAddress(param(params, 0));
    const state =
      blockTag(param(params, 1)) === "earliest" ? this.chain.stateAt(0) : this.chain.stateView;
    return hexQuantity(unitsToWei(state.balance(address)));
  }

  private getTransactionCount(params: unknown[]): string {
    const address = requireChainAddress(param(params, 0));
    const tag = blockTag(param(params, 1));
    const state = tag === "earliest" ? this.chain.stateAt(0) : this.chain.stateView;
    const confirmed = state.nonce(address);
    if (tag !== "pending") return hexQuantity(BigInt(confirmed));

    let next = confirmed;
    for (const entry of this.mempool.all()) {
      if (entry.tx.from === address && entry.tx.nonce + 1 > next) next = entry.tx.nonce + 1;
    }
    for (const entry of this.mempool.evmAll()) {
      if (entry.from === address && entry.nonce + 1 > next) next = entry.nonce + 1;
    }
    return hexQuantity(BigInt(next));
  }

  /**
   * Accepts one raw EVM transfer for the mempool and hands it to the peer
   * network. The version-3 height, the chain id and the fee floor are checked
   * by `validateEvmTransfer`. The miner includes it in the next version-3
   * block, so the returned hash can confirm.
   */
  private sendRawTransaction(params: unknown[]): string {
    const raw = param(params, 0);
    if (typeof raw !== "string") {
      throw new JsonRpcError(-32602, "raw transaction must be a hex string");
    }

    let transfer: EvmTransfer;
    try {
      transfer = validateEvmTransfer(raw, {
        chainId: BigInt(this.config.evm.chainId),
        nextHeight: this.chain.height + 1,
      });
    } catch (error) {
      throw new JsonRpcError(-32000, errorMessage(error));
    }

    let hash: string;
    try {
      hash = this.mempool.addEvm(transfer, this.chain.stateView).hash;
    } catch (error) {
      throw new JsonRpcError(-32000, errorMessage(error));
    }

    try {
      this.deps.onEvmTransaction?.(raw);
    } catch (error) {
      this.log.warn("could not broadcast the EVM transfer to peers", {
        hash,
        reason: errorMessage(error),
      });
    }
    this.log.info("EVM transfer accepted", { hash });
    return hash;
  }

  private feeHistory(params: unknown[]): Record<string, unknown> {
    const requested = param(params, 0);
    const count = typeof requested === "number" || typeof requested === "string"
      ? Number(requested)
      : 1;
    if (!Number.isInteger(count) || count < 1) {
      throw new JsonRpcError(-32602, "blockCount must be a positive integer");
    }
    const block = resolveBlock(this.chain, param(params, 1) ?? "latest");
    if (!block) throw new JsonRpcError(-32602, "newestBlock is not known");
    const length = Math.min(count, 1024, block.header.height + 1);
    const oldest = block.header.height - length + 1;

    const percentiles = param(params, 2);
    let reward: string[][] = [];
    if (percentiles !== undefined) {
      if (!Array.isArray(percentiles) || percentiles.some((value) => typeof value !== "number")) {
        throw new JsonRpcError(-32602, "rewardPercentiles must be an array of numbers");
      }
      reward = Array.from({ length }, () => percentiles.map(() => "0x0"));
    }

    return {
      oldestBlock: hexQuantity(BigInt(oldest)),
      baseFeePerGas: Array.from({ length: length + 1 }, () => this.gasPriceHex()),
      gasUsedRatio: Array.from({ length }, () => 0),
      reward,
    };
  }

  private estimateGas(params: unknown[]): string {
    const input = param(params, 0);
    if (typeof input !== "object" || input === null || Array.isArray(input)) {
      throw new JsonRpcError(-32602, "eth_estimateGas needs a transaction object");
    }
    const tx = input as Record<string, unknown>;
    if (tx.from !== undefined) requireChainAddress(tx.from);
    if (tx.to !== undefined) requireChainAddress(tx.to);
    if (tx.data !== undefined && tx.data !== "0x" && tx.data !== "") {
      throw new JsonRpcError(
        -32000,
        "contract calls are not supported: this chain only moves NIGHTOWL",
      );
    }
    return hexQuantity(TRANSFER_GAS);
  }

  private getBlockByNumber(params: unknown[]): Record<string, unknown> | null {
    const block = resolveBlock(this.chain, param(params, 0));
    return block ? this.blockJson(block, Boolean(param(params, 1))) : null;
  }

  private getBlockByHash(params: unknown[]): Record<string, unknown> | null {
    const hash = normaliseHash(param(params, 0));
    if (hash === null) return null;
    const block = this.chain.blockByHash(hash);
    return block ? this.blockJson(block, Boolean(param(params, 1))) : null;
  }

  private getBlockTransactionCount(params: unknown[], byHash: boolean): string | null {
    const block = byHash
      ? (() => {
          const hash = normaliseHash(param(params, 0));
          return hash === null ? undefined : this.chain.blockByHash(hash);
        })()
      : resolveBlock(this.chain, param(params, 0));
    return block
      ? hexQuantity(BigInt(block.transactions.length + (block.evmTransactions?.length ?? 0)))
      : null;
  }

  private getTransactionByHash(params: unknown[]): Record<string, unknown> | null {
    const hash = normaliseHash(param(params, 0));
    if (hash === null) return null;
    const found = this.chain.transaction(hash);
    if (found) return this.txJson(found.tx, found.block, found.location.index);

    const confirmedEvm = this.chain.evmTransaction(hash);
    if (confirmedEvm) {
      return this.evmTxJson(
        this.decodeForDisplay(confirmedEvm.raw),
        confirmedEvm.block,
        confirmedEvm.location.index,
      );
    }

    const pending = this.mempool.get(hash);
    if (pending) return this.txJson(pending.tx, undefined, 0);

    const pendingEvm = this.mempool.getEvm(`0x${hash}`);
    return pendingEvm ? this.evmPendingJson(pendingEvm) : null;
  }

  private getTransactionReceipt(params: unknown[]): Record<string, unknown> | null {
    const hash = normaliseHash(param(params, 0));
    if (hash === null) return null;
    const found = this.chain.transaction(hash);
    if (found) return this.receiptJson(found.tx, found.block, found.location.index);

    const confirmedEvm = this.chain.evmTransaction(hash);
    if (!confirmedEvm) return null;
    return this.evmReceiptJson(
      this.decodeForDisplay(confirmedEvm.raw),
      confirmedEvm.block,
      confirmedEvm.location.index,
    );
  }

  private getTransactionByBlockAndIndex(
    params: unknown[],
    byHash: boolean,
  ): Record<string, unknown> | null {
    const block = byHash
      ? (() => {
          const hash = normaliseHash(param(params, 0));
          return hash === null ? undefined : this.chain.blockByHash(hash);
        })()
      : resolveBlock(this.chain, param(params, 0));
    if (!block) return null;
    const index = parseQuantity(param(params, 1));
    if (index === null) return null;
    const tx = block.transactions[index];
    if (tx) return this.txJson(tx, block, index);

    const nativeCount = block.transactions.length;
    const raw = block.evmTransactions?.[index - nativeCount];
    return raw === undefined
      ? null
      : this.evmTxJson(this.decodeForDisplay(raw), block, index - nativeCount);
  }

  // -------------------------------------------------------------------------
  // payloads

  private gasPriceHex(): string {
    return hexQuantity(BigInt(this.config.evm.gasPrice));
  }

  private blockJson(block: Block, full: boolean): Record<string, unknown> {
    const hash = blockHash(block.header);
    const gasLimit = BigInt(this.config.mempool.maxBlockTransactions) * TRANSFER_GAS;
    const evmRaws = block.evmTransactions ?? [];
    const nativeCount = block.transactions.length;
    return {
      number: hexQuantity(BigInt(block.header.height)),
      hash: `0x${hash}`,
      parentHash: `0x${block.header.prevHash}`,
      nonce: "0x0000000000000000",
      mixHash: ZERO_HASH,
      sha3Uncles: ZERO_HASH,
      logsBloom: EMPTY_BLOOM,
      transactionsRoot: `0x${block.header.merkleRoot}`,
      stateRoot: `0x${block.header.stateRoot}`,
      receiptsRoot: ZERO_HASH,
      miner: ethAddressOfChainAddress(block.header.miner),
      difficulty: hexQuantity(BigInt(block.header.difficulty)),
      totalDifficulty: hexQuantity(BigInt(block.header.difficulty)),
      extraData: "0x",
      size: hexQuantity(BigInt(Buffer.byteLength(JSON.stringify(block)))),
      gasLimit: hexQuantity(gasLimit),
      gasUsed: hexQuantity(BigInt(nativeCount + evmRaws.length) * TRANSFER_GAS),
      timestamp: hexQuantity(BigInt(Math.floor(block.header.timestamp / 1000))),
      transactions: full
        ? [
            ...block.transactions.map((tx, index) => this.txJson(tx, block, index)),
            ...evmRaws.map((raw, index) =>
              this.evmTxJson(this.decodeForDisplay(raw), block, index),
            ),
          ]
        : [
            ...block.transactions.map((tx) => `0x${txHash(tx)}`),
            ...evmRaws.map((raw) => evmRawHash(raw)),
          ],
      uncles: [],
      baseFeePerGas: this.gasPriceHex(),
    };
  }

  private txJson(
    tx: SignedTx,
    block: Block | undefined,
    index: number,
  ): Record<string, unknown> {
    return {
      hash: `0x${txHash(tx)}`,
      blockHash: block ? `0x${blockHash(block.header)}` : null,
      blockNumber: block ? hexQuantity(BigInt(block.header.height)) : null,
      transactionIndex: block ? hexQuantity(BigInt(index)) : null,
      from: ethAddressOfChainAddress(tx.from),
      to: ethAddressOfChainAddress(tx.to),
      value: hexQuantity(unitsToWei(BigInt(tx.amount))),
      gas: hexQuantity(TRANSFER_GAS),
      gasPrice: this.gasPriceHex(),
      nonce: hexQuantity(BigInt(tx.nonce)),
      input: "0x",
      type: "0x0",
      chainId: hexQuantity(BigInt(this.config.evm.chainId)),
      v: "0x0",
      r: ZERO_HASH,
      s: ZERO_HASH,
    };
  }

  private receiptJson(
    tx: SignedTx,
    block: Block,
    index: number,
  ): Record<string, unknown> {
    return {
      transactionHash: `0x${txHash(tx)}`,
      transactionIndex: hexQuantity(BigInt(index)),
      blockHash: `0x${blockHash(block.header)}`,
      blockNumber: hexQuantity(BigInt(block.header.height)),
      from: ethAddressOfChainAddress(tx.from),
      to: ethAddressOfChainAddress(tx.to),
      cumulativeGasUsed: hexQuantity(TRANSFER_GAS * BigInt(index + 1)),
      gasUsed: hexQuantity(TRANSFER_GAS),
      effectiveGasPrice: this.gasPriceHex(),
      contractAddress: null,
      logs: [],
      logsBloom: EMPTY_BLOOM,
      status: "0x1",
      type: "0x0",
    };
  }

  /** Decodes stored EVM bytes for a reply; the block already validated them. */
  private decodeForDisplay(raw: string): DecodedEvmTransaction {
    return decodeEvmTransaction(raw, BigInt(this.config.evm.chainId));
  }

  private evmTxJson(
    tx: DecodedEvmTransaction,
    block: Block | undefined,
    index: number,
  ): Record<string, unknown> {
    const txIndex = block ? block.transactions.length + index : null;
    return {
      hash: tx.hash,
      blockHash: block ? `0x${blockHash(block.header)}` : null,
      blockNumber: block ? hexQuantity(BigInt(block.header.height)) : null,
      transactionIndex: txIndex === null ? null : hexQuantity(BigInt(txIndex)),
      from: tx.from,
      to: tx.to,
      value: hexQuantity(tx.value),
      gas: hexQuantity(TRANSFER_GAS),
      gasPrice: hexQuantity(tx.gasPrice),
      nonce: hexQuantity(tx.nonce),
      input: "0x",
      type: tx.type === "eip1559" ? "0x2" : "0x0",
      chainId: hexQuantity(BigInt(this.config.evm.chainId)),
      ...(tx.type === "eip1559"
        ? {
            maxFeePerGas: hexQuantity(tx.gasPrice),
            maxPriorityFeePerGas: hexQuantity(tx.maxPriorityFeePerGas),
          }
        : {}),
      v: hexQuantity(BigInt(tx.signature.yParity)),
      r: `0x${tx.signature.r.toString(16).padStart(64, "0")}`,
      s: `0x${tx.signature.s.toString(16).padStart(64, "0")}`,
    };
  }

  private evmPendingJson(entry: EvmPendingEntry): Record<string, unknown> {
    return {
      hash: entry.hash,
      blockHash: null,
      blockNumber: null,
      transactionIndex: null,
      from: ethAddressOfChainAddress(entry.from),
      to: ethAddressOfChainAddress(entry.to),
      value: hexQuantity(unitsToWei(entry.amount)),
      gas: hexQuantity(TRANSFER_GAS),
      gasPrice: hexQuantity(unitsToWei(entry.fee) / TRANSFER_GAS),
      nonce: hexQuantity(BigInt(entry.nonce)),
      input: "0x",
      type: "0x0",
      chainId: hexQuantity(BigInt(this.config.evm.chainId)),
      v: "0x0",
      r: ZERO_HASH,
      s: ZERO_HASH,
    };
  }

  private evmReceiptJson(
    tx: DecodedEvmTransaction,
    block: Block,
    index: number,
  ): Record<string, unknown> {
    const txIndex = block.transactions.length + index;
    return {
      transactionHash: tx.hash,
      transactionIndex: hexQuantity(BigInt(txIndex)),
      blockHash: `0x${blockHash(block.header)}`,
      blockNumber: hexQuantity(BigInt(block.header.height)),
      from: tx.from,
      to: tx.to,
      cumulativeGasUsed: hexQuantity(TRANSFER_GAS * BigInt(txIndex + 1)),
      gasUsed: hexQuantity(TRANSFER_GAS),
      effectiveGasPrice: hexQuantity(tx.gasPrice),
      contractAddress: null,
      logs: [],
      logsBloom: EMPTY_BLOOM,
      status: "0x1",
      type: tx.type === "eip1559" ? "0x2" : "0x0",
    };
  }

  // -------------------------------------------------------------------------
  // responses

  private sendJson(
    response: ServerResponse,
    status: number,
    payload: unknown,
    extraHeaders: Record<string, string> = {},
  ): void {
    const body = Buffer.from(`${JSON.stringify(payload)}\n`, "utf8");
    response.writeHead(status, {
      ...corsHeaders(),
      "content-type": "application/json; charset=utf-8",
      "content-length": String(body.length),
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      ...extraHeaders,
    });
    response.end(body);
  }
}

// ---------------------------------------------------------------------------
// helpers

/**
 * Client IP for rate limiting. When the request arrives from a local reverse
 * proxy (nginx), use the last X-Forwarded-For entry: nginx appends the real
 * client address there, so an attacker-supplied prefix cannot spoof a bucket.
 */
function clientIp(request: IncomingMessage): string {
  const remote = request.socket.remoteAddress ?? "unknown";
  const loopback = remote === "127.0.0.1" || remote === "::1" || remote === "::ffff:127.0.0.1";
  if (loopback) {
    const header = request.headers["x-forwarded-for"];
    const raw = Array.isArray(header) ? header.join(",") : header;
    if (raw) {
      const parts = raw.split(",").map((part) => part.trim()).filter(Boolean);
      const last = parts[parts.length - 1];
      if (last) return last;
    }
  }
  return remote;
}

function positiveIntFromEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

/** Drops empty windows and, occasionally, every stale entry so memory stays bounded. */
function pruneWindow(map: Map<string, number[]>, now: number): void {
  for (const [key, stamps] of map) {
    const kept = stamps.filter((at) => now - at < RATE_WINDOW_MS);
    if (kept.length === 0) map.delete(key);
    else if (kept.length !== stamps.length) map.set(key, kept);
  }
}

function checkWindow(
  map: Map<string, number[]>,
  ip: string,
  count: number,
  max: number,
  now: number,
): { ok: boolean; retryAfter: number } {
  if (map.size > STALE_PRUNE_THRESHOLD) pruneWindow(map, now);
  const kept = (map.get(ip) ?? []).filter((at) => now - at < RATE_WINDOW_MS);
  if (kept.length === 0) map.delete(ip);
  else map.set(ip, kept);

  if (kept.length + count > max) {
    const need = kept.length + count - max;
    const pivot = kept[Math.min(need - 1, kept.length - 1)];
    const retryAfter =
      pivot === undefined
        ? Math.ceil(RATE_WINDOW_MS / 1000)
        : Math.max(1, Math.ceil((pivot + RATE_WINDOW_MS - now) / 1000));
    return { ok: false, retryAfter };
  }
  return { ok: true, retryAfter: 0 };
}

function recordWindow(map: Map<string, number[]>, ip: string, count: number, now: number): void {
  const stamps = map.get(ip) ?? [];
  for (let i = 0; i < count; i += 1) stamps.push(now);
  map.set(ip, stamps);
}

function rpcId(entry: unknown): string | number | null {
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return null;
  const id = (entry as Record<string, unknown>).id;
  return typeof id === "string" || typeof id === "number" ? id : null;
}

function corsHeaders(): Record<string, string> {
  return {
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "POST, OPTIONS",
    "access-control-allow-headers": "content-type",
  };
}

function rpcError(
  id: string | number | null,
  code: number,
  message: string,
): Record<string, unknown> {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

function hexQuantity(value: bigint): string {
  return `0x${value.toString(16)}`;
}

function param(params: unknown[], index: number): unknown {
  return params[index];
}

function requireChainAddress(value: unknown): string {
  if (!isEthAddress(value)) {
    throw new JsonRpcError(-32602, "address must be a 0x-prefixed 20-byte value");
  }
  return chainAddressOfEthAddress(value);
}

/** Only the live state is served; replaying history is too costly for a public port. */
function blockTag(value: unknown): "latest" | "pending" | "earliest" {
  if (value === undefined || value === "latest" || value === "safe" || value === "finalized") {
    return "latest";
  }
  if (value === "pending") return "pending";
  if (value === "earliest") return "earliest";
  throw new JsonRpcError(
    -32602,
    "historical state is not available on this endpoint; use latest, pending or earliest",
  );
}

function resolveBlock(chain: Chain, tag: unknown): Block | undefined {
  if (tag === undefined || tag === "latest" || tag === "pending" || tag === "safe" || tag === "finalized") {
    return chain.tip;
  }
  if (tag === "earliest") return chain.blockAt(0);
  if (typeof tag === "string" && /^0x[0-9a-fA-F]+$/.test(tag)) {
    const height = Number.parseInt(tag.slice(2), 16);
    return Number.isSafeInteger(height) ? chain.blockAt(height) : undefined;
  }
  throw new JsonRpcError(-32602, `unsupported block tag ${JSON.stringify(tag)}`);
}

function normaliseHash(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const hash = value.startsWith("0x") ? value.slice(2) : value;
  return /^[0-9a-fA-F]{64}$/.test(hash) ? hash.toLowerCase() : null;
}

function parseQuantity(value: unknown): number | null {
  if (typeof value !== "string" || !/^0x[0-9a-fA-F]+$/.test(value)) return null;
  const parsed = Number.parseInt(value.slice(2), 16);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

async function readJson(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;

  for await (const chunk of request) {
    const buffer = chunk as Buffer;
    total += buffer.length;
    if (total > MAX_BODY_BYTES) {
      throw new JsonRpcError(-32600, "request body is too large");
    }
    chunks.push(buffer);
  }

  if (total === 0) throw new JsonRpcError(-32700, "request body is required");
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  } catch {
    throw new JsonRpcError(-32700, "request body is not valid JSON");
  }
}
