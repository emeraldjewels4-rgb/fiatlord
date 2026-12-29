/**
 * Lightweight transaction index for the explorer.
 *
 * The chain already stores every block; this keeps a derived, persisted view
 * of confirmed transactions keyed by address so history search does not scan
 * the whole chain on each request. Blocks are scanned in order from the last
 * indexed height. If the chain tip at that height changes (a reorg or a
 * different data set), the index is rebuilt from genesis.
 *
 * Both native transactions and EVM transfers are indexed. EVM transfers store
 * only their position in the block body; the raw bytes are read back from the
 * chain when an entry is served.
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { blockHash } from "./block.ts";
import type { Chain } from "./chain.ts";
import { chainAddressOfEthAddress, ethAddressOfChainAddress, isEthAddress } from "./evm-address.ts";
import { TRANSFER_GAS, decodeEvmTransaction, weiToUnits } from "./evm-tx.ts";
import type { DecodedEvmTransaction } from "./evm-tx.ts";
import { txHash } from "./tx.ts";
import type { Block, SignedTx } from "./types.ts";

export interface IndexedTx {
  /** Native transaction hash, or 0x… keccak hash for an EVM transfer. */
  hash: string;
  kind: "native" | "evm";
  height: number;
  blockHash: string;
  timestamp: number;
  /** chain (fl…) address */
  from: string;
  /** chain (fl…) address */
  to: string;
  /** chain units, decimal string */
  amount: string;
  /** chain units, decimal string */
  fee: string;
  /** coin symbol, or null for the chain's native coin */
  coin: string | null;
  /** native transactions only: the signed transaction */
  tx?: SignedTx;
  /** EVM transfers only: position in block.evmTransactions */
  evmIndex?: number;
}

export interface TxHistoryEntry {
  hash: string;
  kind: "native" | "evm";
  height: number;
  blockHash: string;
  timestamp: number;
  from: string;
  to: string;
  amount: string;
  fee: string;
  coin: string | null;
  direction: "in" | "out" | "self";
  tx: Record<string, unknown>;
}

interface IndexFile {
  version: 1;
  indexedHeight: number;
  indexedHash: string;
  entries: IndexedTx[];
}

const INDEX_VERSION = 1;
const SCAN_BATCH = 256;

export function normalizeChainAddress(value: string): string | null {
  const trimmed = value.trim();
  if (isEthAddress(trimmed)) {
    try {
      return chainAddressOfEthAddress(trimmed);
    } catch {
      return null;
    }
  }
  try {
    ethAddressOfChainAddress(trimmed);
    return trimmed;
  } catch {
    return null;
  }
}

export class TxIndex {
  private readonly chain: Chain;
  private readonly path: string;
  private entries: IndexedTx[] = [];
  private byAddress = new Map<string, IndexedTx[]>();
  private byHash = new Map<string, IndexedTx>();
  private indexedHeight = -1;
  private indexedHash = "";
  private loaded = false;
  private readonly expectedChainId: bigint;
  private readonly nativeSymbol: string;

  constructor(chain: Chain, path: string) {
    this.chain = chain;
    this.path = path;
    this.expectedChainId = BigInt(chain.config.evm.chainId);
    this.nativeSymbol = chain.profile?.nativeCoin?.symbol ?? chain.config.nativeCoin?.symbol ?? "NIGHTOWL";
  }

  /** Index height after the last sync. */
  get height(): number {
    return this.indexedHeight;
  }

  /** Scans new blocks, rebuilding from genesis when the indexed tip no longer matches. */
  sync(): void {
    if (!this.loaded) this.loadFile();
    let tipHash = "";
    if (this.indexedHeight >= 0) {
      const tip = this.chain.blockAt(this.indexedHeight);
      tipHash = tip ? blockHash(tip.header) : "";
    }
    if (this.indexedHeight > this.chain.height || this.indexedHeight < 0 || tipHash !== this.indexedHash) {
      this.rebuild();
      return;
    }
    if (this.indexedHeight === this.chain.height) return;
    let changed = false;
    for (;;) {
      const batch = this.chain.blocksAfter(this.indexedHeight, SCAN_BATCH);
      if (batch.length === 0) break;
      for (const block of batch) this.addBlock(block);
      changed = true;
    }
    if (changed) this.persist();
  }

  /** All indexed entries that touch `address`, newest first, optionally older than `before` (ms). */
  addressTransactions(address: string, limit: number, before?: number): TxHistoryEntry[] {
    const normalized = normalizeChainAddress(address);
    if (!normalized) return [];
    this.sync();
    const list = this.byAddress.get(normalized) ?? [];
    const out: TxHistoryEntry[] = [];
    for (let i = list.length - 1; i >= 0 && out.length < limit; i -= 1) {
      const entry = list[i]!;
      if (before !== undefined && entry.timestamp >= before) continue;
      out.push(this.toHistoryEntry(entry, normalized));
    }
    return out;
  }

  /** Confirmed transaction by hash (native or EVM), or undefined. */
  findByHash(hash: string): IndexedTx | undefined {
    this.sync();
    const normalized = hash.startsWith("0x") || hash.startsWith("0X") ? hash.toLowerCase() : hash;
    return this.byHash.get(normalized) ?? this.byHash.get(hash);
  }

  toHistoryEntry(entry: IndexedTx, address?: string): TxHistoryEntry {
    const direction: TxHistoryEntry["direction"] =
      address === undefined
        ? entry.from === entry.to
          ? "self"
          : "out"
        : entry.from === address && entry.to === address
          ? "self"
          : entry.from === address
            ? "out"
            : "in";
    let tx: Record<string, unknown>;
    if (entry.kind === "native") {
      tx = { ...(entry.tx ?? {}) };
    } else {
      tx = this.evmTxPayload(entry);
    }
    return {
      hash: entry.hash,
      kind: entry.kind,
      height: entry.height,
      blockHash: entry.blockHash,
      timestamp: entry.timestamp,
      from: entry.from,
      to: entry.to,
      amount: entry.amount,
      fee: entry.fee,
      coin: entry.coin ?? this.nativeSymbol,
      direction,
      tx,
    };
  }

  // -------------------------------------------------------------------------
  // internals

  private evmTxPayload(entry: IndexedTx): Record<string, unknown> {
    const block = this.chain.blockAt(entry.height);
    const raw = block?.evmTransactions?.[entry.evmIndex ?? -1];
    let decoded: DecodedEvmTransaction | null = null;
    if (raw !== undefined) {
      try {
        decoded = decodeEvmTransaction(raw, this.expectedChainId);
      } catch {
        decoded = null;
      }
    }
    return {
      hash: entry.hash,
      from: ethAddressOfChainAddress(entry.from),
      to: ethAddressOfChainAddress(entry.to),
      amount: entry.amount,
      fee: entry.fee,
      ...(decoded ? { value: `0x${decoded.value.toString(16)}`, nonce: Number(decoded.nonce), type: decoded.type } : {}),
    };
  }

  private rebuild(): void {
    this.entries = [];
    this.byAddress = new Map();
    this.byHash = new Map();
    this.indexedHeight = 0;
    const genesis = this.chain.blockAt(0);
    this.indexedHash = genesis ? blockHash(genesis.header) : "";
    for (;;) {
      const batch = this.chain.blocksAfter(this.indexedHeight, SCAN_BATCH);
      if (batch.length === 0) break;
      for (const block of batch) this.addBlock(block);
    }
    this.persist();
  }

  private addBlock(block: Block): void {
    const height = block.header.height;
    const hash = blockHash(block.header);
    const timestamp = block.header.timestamp;
    for (const tx of block.transactions) {
      const entry: IndexedTx = {
        hash: txHash(tx),
        kind: "native",
        height,
        blockHash: hash,
        timestamp,
        from: tx.from,
        to: tx.to,
        amount: tx.amount,
        fee: tx.fee,
        coin: tx.coin ?? null,
        tx,
      };
      this.append(entry);
    }
    const evmRaws = block.evmTransactions ?? [];
    for (let index = 0; index < evmRaws.length; index += 1) {
      const raw = evmRaws[index]!;
      try {
        const decoded = decodeEvmTransaction(raw, this.expectedChainId);
        const entry: IndexedTx = {
          hash: decoded.hash,
          kind: "evm",
          height,
          blockHash: hash,
          timestamp,
          from: decoded.fromChainAddress,
          to: chainAddressOfEthAddress(decoded.to),
          amount: weiToUnits(decoded.value, "value").toString(),
          fee: weiToUnits(decoded.gasPrice * TRANSFER_GAS, "fee").toString(),
          coin: null,
          evmIndex: index,
        };
        this.append(entry);
      } catch {
        // The chain already validated block bodies; skip an entry that cannot be decoded.
      }
    }
    this.indexedHeight = height;
    this.indexedHash = hash;
  }

  private append(entry: IndexedTx): void {
    this.entries.push(entry);
    this.byHash.set(entry.hash, entry);
    appendTo(this.byAddress, entry.from, entry);
    if (entry.to !== entry.from) appendTo(this.byAddress, entry.to, entry);
  }

  private loadFile(): void {
    this.loaded = true;
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(this.path, "utf8"));
    } catch {
      this.indexedHeight = -1;
      return;
    }
    if (
      typeof raw !== "object" ||
      raw === null ||
      (raw as IndexFile).version !== INDEX_VERSION ||
      typeof (raw as IndexFile).indexedHeight !== "number" ||
      typeof (raw as IndexFile).indexedHash !== "string" ||
      !Array.isArray((raw as IndexFile).entries)
    ) {
      this.indexedHeight = -1;
      return;
    }
    const file = raw as IndexFile;
    this.entries = file.entries.filter(
      (entry) =>
        typeof entry?.hash === "string" &&
        (entry.kind === "native" || entry.kind === "evm") &&
        typeof entry.from === "string" &&
        typeof entry.to === "string" &&
        typeof entry.height === "number" &&
        typeof entry.timestamp === "number",
    );
    this.byAddress = new Map();
    this.byHash = new Map();
    for (const entry of this.entries) {
      this.byHash.set(entry.hash, entry);
      appendTo(this.byAddress, entry.from, entry);
      if (entry.to !== entry.from) appendTo(this.byAddress, entry.to, entry);
    }
    this.indexedHeight = file.indexedHeight;
    this.indexedHash = file.indexedHash;
  }

  private persist(): void {
    mkdirSync(dirname(this.path), { recursive: true });
    const file: IndexFile = {
      version: INDEX_VERSION,
      indexedHeight: this.indexedHeight,
      indexedHash: this.indexedHash,
      entries: this.entries,
    };
    const tmp = `${this.path}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(file), { encoding: "utf8", mode: 0o600 });
    renameSync(tmp, this.path);
  }
}

function appendTo(map: Map<string, IndexedTx[]>, key: string, entry: IndexedTx): void {
  const list = map.get(key);
  if (list) list.push(entry);
  else map.set(key, [entry]);
}
