/**
 * Peer network.
 *
 * Newline-delimited JSON over TCP. Two nodes shake hands on protocol version,
 * chain id and genesis hash before anything else; a mismatch closes the socket,
 * so a node can never be tricked into following a different chain. Sync uses
 * locators: the dialler sends the block hashes it knows, the peer answers with
 * the blocks after the highest one they share, and the dialler adopts them only
 * if the branch carries more cumulative work.
 */

import { connect, createServer } from "node:net";
import type { Server, Socket } from "node:net";
import { blockHash, parseBlock } from "./block.ts";
import type { Chain } from "./chain.ts";
import type { ChainConfig } from "./config.ts";
import { randomId } from "./crypto.ts";
import { errorMessage } from "./errors.ts";
import { isJsonObject } from "./encoding.ts";
import { validateEvmTransfer } from "./evm-tx.ts";
import { minimumFeeForProfile } from "./fee-policy.ts";
import { loggerFor } from "./log.ts";
import type { Logger } from "./log.ts";
import type { Mempool } from "./mempool.ts";
import { parseSignedTx, txHash } from "./tx.ts";
import type { Block, PeerInfo, SignedTx } from "./types.ts";

const PROTOCOL_VERSION = 1;
const PROTOCOL_NAME = "loveriver-entangle/1";
const MAX_BUFFER_BYTES = 8 * 1024 * 1024;
const MAX_BLOCKS_PER_REQUEST = 200;
const SYNC_BATCH = 100;
const MAX_SYNC_ROUNDS = 500;
const HANDSHAKE_TIMEOUT_MS = 10_000;
const REQUEST_TIMEOUT_MS = 20_000;
const PING_INTERVAL_MS = 30_000;
const RECONNECT_TICK_MS = 5_000;
const RECONNECT_MIN_MS = 15_000;
const RECONNECT_MAX_MS = 5 * 60_000;
/**
 * Minimum gap between block requests to one peer. Status messages are tiny and
 * can claim any height, so without this a peer could open a sync per message.
 */
const SYNC_COOLDOWN_MS = 1_000;
/**
 * Inbound block requests. One `getblocks` can cost up to
 * MAX_BLOCKS_PER_REQUEST blocks to collect and send, so a peer that repeats it
 * can make us walk the chain over and over. A peer is answered at most
 * GETBLOCKS_PER_WINDOW times per window. A request over that is held until the
 * window resets, and a burst collapses into one held request, so a syncing peer
 * keeps moving instead of timing out while a spammer still gets at most one
 * answer per window. The budget leaves room for catch-up: a syncing peer asks
 * for 100 blocks at a time, so 16 answers cover 1,600 blocks a second. A peer
 * can receive up to two windows' worth across a boundary (32 answers); that
 * bounds the work without punishing one that has been idle. The budget belongs
 * to the connection, so a reconnect starts a fresh one; counting by node id or
 * address would let a peer rotate identities and would merge peers behind one
 * NAT.
 */
const GETBLOCKS_PER_WINDOW = 16;
const GETBLOCKS_WINDOW_MS = 1_000;

type Message =
  | {
      t: "hello";
      protocol: number;
      chainId: string;
      genesisHash: string;
      height: number;
      work: string;
      nodeId: string;
      listenPort: number;
      agent: string;
    }
  | { t: "status"; height: number; work: string }
  | { t: "getblocks"; locators: string[]; limit: number }
  | { t: "blocks"; blocks: Block[] }
  | { t: "block"; block: Block }
  | { t: "tx"; tx: SignedTx }
  | { t: "evm-tx"; raw: string }
  | { t: "ping"; at: number }
  | { t: "pong"; at: number }
  | { t: "reject"; reason: string };

interface Peer {
  id: string;
  nodeId: string;
  socket: Socket;
  host: string;
  port: number;
  direction: "in" | "out";
  /** original host:port for an outbound seed, for reconnect backoff */
  dialKey?: string;
  /** set when this outbound dial failed before the socket closed */
  dialFailed?: boolean;
  height: number;
  work: bigint;
  connectedAt: number;
  handshakeDone: boolean;
  buffer: string;
  pendingBlocks: ((blocks: Block[]) => void) | null;
  handshakeTimer: NodeJS.Timeout | null;
  /** when the last sync with this peer started, for the cooldown */
  lastSyncAt: number;
  /** a sync waiting out the cooldown, so the trigger is not lost */
  syncTimer: NodeJS.Timeout | null;
  /** answered getblocks requests in the current rate-limit window */
  getBlocksAnswered: number;
  /** start of that window; 0 until the first request */
  getBlocksWindowAt: number;
  /** request held for the next window instead of dropped */
  pendingGetBlocks: Extract<Message, { t: "getblocks" }> | null;
  /** answers pendingGetBlocks once the window resets */
  getBlocksTimer: NodeJS.Timeout | null;
}

export interface P2PStats {
  configuredPeers: number;
  connected: number;
  dialAttempts: number;
  dialFailures: number;
  reconnects: number;
  connects: number;
  disconnects: number;
  backoffPeers: number;
}

export interface P2POptions {
  chain: Chain;
  mempool: Mempool;
  config: ChainConfig;
  nodeId?: string;
  log?: Logger;
  /** tests can shorten peer reconnect backoff; production uses 15s to 5min */
  reconnectMinMs?: number;
  reconnectMaxMs?: number;
  reconnectTickMs?: number;
}

export class P2P {
  private readonly chain: Chain;
  private readonly mempool: Mempool;
  private readonly config: ChainConfig;
  private readonly log: Logger;
  readonly nodeId: string;

  private server: Server | null = null;
  private readonly connections = new Set<Peer>();
  private readonly byNodeId = new Map<string, Peer>();
  private readonly dialing = new Set<string>();
  private readonly syncing = new Set<string>();

  private pingTimer: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private listeningPort = 0;
  private stopped = false;
  private readonly reconnectMinMs: number;
  private readonly reconnectMaxMs: number;
  private readonly reconnectTickMs: number;
  private readonly peerBackoff = new Map<string, { failures: number; nextAt: number }>();
  private dialAttempts = 0;
  private dialFailures = 0;
  private reconnects = 0;
  private connects = 0;
  private disconnects = 0;

  constructor(options: P2POptions) {
    this.chain = options.chain;
    this.mempool = options.mempool;
    this.config = options.config;
    this.log = options.log ?? loggerFor("p2p");
    this.nodeId = options.nodeId ?? randomId(8);
    this.reconnectMinMs = Math.max(1, options.reconnectMinMs ?? RECONNECT_MIN_MS);
    this.reconnectMaxMs = Math.max(this.reconnectMinMs, options.reconnectMaxMs ?? RECONNECT_MAX_MS);
    this.reconnectTickMs = Math.max(1, options.reconnectTickMs ?? RECONNECT_TICK_MS);
  }

  /** Outbound connection health and peer churn counters for monitoring. */
  stats(): P2PStats {
    const now = Date.now();
    let backoffPeers = 0;
    for (const entry of this.peerBackoff.values()) {
      if (entry.nextAt > now) backoffPeers += 1;
    }
    return {
      configuredPeers: this.config.p2p.peers.length,
      connected: this.peerCount,
      dialAttempts: this.dialAttempts,
      dialFailures: this.dialFailures,
      reconnects: this.reconnects,
      connects: this.connects,
      disconnects: this.disconnects,
      backoffPeers,
    };
  }

  get port(): number {
    return this.listeningPort;
  }

  get peerCount(): number {
    return [...this.connections].filter((peer) => peer.handshakeDone).length;
  }

  peers(): PeerInfo[] {
    return [...this.connections]
      .filter((peer) => peer.handshakeDone)
      .map((peer) => ({
        id: peer.nodeId,
        host: peer.host,
        port: peer.port,
        height: peer.height,
        work: peer.work.toString(),
        direction: peer.direction,
        connectedAt: peer.connectedAt,
      }));
  }

  async start(): Promise<number> {
    if (this.server) return this.listeningPort;

    const server = createServer((socket) => this.handleInbound(socket));
    this.server = server;

    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => {
        server.off("listening", onListening);
        reject(error);
      };
      const onListening = () => {
        server.off("error", onError);
        resolve();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(this.config.p2p.port, this.config.p2p.host);
    });

    const address = server.address();
    this.listeningPort = typeof address === "object" && address ? address.port : this.config.p2p.port;
    this.log.info("p2p listening", { host: this.config.p2p.host, port: this.listeningPort, nodeId: this.nodeId });

    for (const seed of this.config.p2p.peers) this.dial(seed, false);

    this.pingTimer = setInterval(() => this.pingAll(), PING_INTERVAL_MS);
    this.pingTimer.unref();
    this.reconnectTimer = setInterval(() => this.reconnectSeeds(), this.reconnectTickMs);
    this.reconnectTimer.unref();

    return this.listeningPort;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.pingTimer) clearInterval(this.pingTimer);
    if (this.reconnectTimer) clearInterval(this.reconnectTimer);
    this.pingTimer = null;
    this.reconnectTimer = null;

    for (const peer of this.connections) {
      peer.socket.destroy();
      if (peer.handshakeTimer) clearTimeout(peer.handshakeTimer);
    }
    this.connections.clear();
    this.byNodeId.clear();

    if (this.server) {
      const server = this.server;
      this.server = null;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  broadcastBlock(block: Block): void {
    for (const peer of this.connections) {
      if (peer.handshakeDone) this.send(peer, { t: "block", block });
    }
    this.broadcastStatus();
  }

  /**
   * Announces our tip: height and cumulative work. Peers refresh the numbers
   * they report in PeerInfo from it and use it to decide whether they are
   * behind, so /api/peers stays live instead of showing handshake-time values.
   */
  broadcastStatus(): void {
    const message: Message = { t: "status", height: this.chain.height, work: this.chain.totalWork.toString() };
    for (const peer of this.connections) {
      if (peer.handshakeDone) this.send(peer, message);
    }
  }

  broadcastTransaction(tx: SignedTx): void {
    for (const peer of this.connections) {
      if (peer.handshakeDone) this.send(peer, { t: "tx", tx });
    }
  }

  /** Passes one accepted raw EVM transfer to every handshaked peer. */
  broadcastEvmTransaction(raw: string): void {
    for (const peer of this.connections) {
      if (peer.handshakeDone) this.send(peer, { t: "evm-tx", raw });
    }
  }

  // -------------------------------------------------------------------------
  // connections

  /** Whether the deny list names this host or node id. */
  private isDenied(host: string, nodeId?: string): boolean {
    for (const entry of this.config.p2p.deny) {
      if (entry === host) return true;
      if (nodeId !== undefined && entry === nodeId) return true;
    }
    return false;
  }

  private handleInbound(socket: Socket): void {
    if (this.stopped || this.connections.size >= this.config.p2p.maxPeers) {
      socket.destroy();
      return;
    }
    const host = remoteHost(socket);
    if (this.isDenied(host)) {
      this.log.debug("refused a denied peer", { host });
      socket.destroy();
      return;
    }
    const peer = this.createPeer(socket, host, socket.remotePort ?? 0, "in");
    this.attach(peer);
  }

  private dial(seed: string, reconnect: boolean): void {
    if (this.stopped) return;
    if (this.connections.size >= this.config.p2p.maxPeers) return;

    const parsed = parsePeer(seed);
    if (!parsed) {
      this.log.warn("ignoring malformed peer address", { seed });
      return;
    }
    if (this.isDenied(parsed.host)) {
      this.log.debug("skipping a denied peer", { host: parsed.host });
      return;
    }
    const key = `${parsed.host}:${parsed.port}`;
    if (this.dialing.has(key) || this.isConnected(key)) return;
    const backoff = this.peerBackoff.get(key);
    if (backoff && backoff.nextAt > Date.now()) return;

    this.dialing.add(key);
    this.dialAttempts += 1;
    if (reconnect) this.reconnects += 1;
    const socket = connect({ host: parsed.host, port: parsed.port });
    const peer = this.createPeer(socket, parsed.host, parsed.port, "out");
    peer.dialKey = key;
    this.attach(peer);
    socket.once("close", () => this.dialing.delete(key));
    socket.once("error", () => {
      this.dialing.delete(key);
      if (!peer.dialFailed) {
        peer.dialFailed = true;
        this.recordDialFailure(key);
      }
    });
  }

  private recordDialFailure(key: string): void {
    const previous = this.peerBackoff.get(key);
    const failures = (previous?.failures ?? 0) + 1;
    const delay = Math.min(
      this.reconnectMaxMs,
      this.reconnectMinMs * 2 ** Math.min(failures - 1, 10),
    );
    this.dialFailures += 1;
    this.peerBackoff.set(key, { failures, nextAt: Date.now() + delay });
    this.log.debug("peer dial failed; backing off", { peer: key, failures, retryInMs: delay });
  }

  private isConnected(key: string): boolean {
    for (const peer of this.connections) {
      if (peer.handshakeDone && (peer.dialKey === key || `${peer.host}:${peer.port}` === key)) return true;
    }
    return false;
  }

  private reconnectSeeds(): void {
    for (const seed of this.config.p2p.peers) this.dial(seed, true);
  }

  private createPeer(socket: Socket, host: string, port: number, direction: "in" | "out"): Peer {
    socket.setEncoding("utf8");
    socket.setNoDelay(true);
    socket.setKeepAlive(true, PING_INTERVAL_MS);
    return {
      id: randomId(4),
      nodeId: "",
      socket,
      host,
      port,
      direction,
      ...(direction === "out" ? { dialKey: `${host}:${port}` } : {}),
      height: 0,
      work: 0n,
      connectedAt: Date.now(),
      handshakeDone: false,
      buffer: "",
      pendingBlocks: null,
      handshakeTimer: null,
      lastSyncAt: 0,
      syncTimer: null,
      getBlocksAnswered: 0,
      getBlocksWindowAt: 0,
      pendingGetBlocks: null,
      getBlocksTimer: null,
    };
  }

  private attach(peer: Peer): void {
    this.connections.add(peer);

    peer.handshakeTimer = setTimeout(() => {
      if (!peer.handshakeDone) {
        this.log.debug("handshake timeout", { host: peer.host });
        peer.socket.destroy();
      }
    }, HANDSHAKE_TIMEOUT_MS);
    peer.handshakeTimer.unref();

    peer.socket.on("data", (chunk: string) => this.onData(peer, chunk));
    peer.socket.on("error", (error: Error) => {
      this.log.debug("socket error", { host: peer.host, reason: error.message });
    });
    peer.socket.on("close", () => this.drop(peer));

    if (peer.direction === "out") this.sendHello(peer);
  }

  private drop(peer: Peer): void {
    this.connections.delete(peer);
    if (peer.direction === "out" && !peer.handshakeDone && !peer.dialFailed) {
      peer.dialFailed = true;
      this.recordDialFailure(peer.dialKey ?? `${peer.host}:${peer.port}`);
    }
    if (peer.handshakeDone) {
      this.disconnects += 1;
      if (peer.dialKey) this.peerBackoff.delete(peer.dialKey);
    }
    if (peer.nodeId && this.byNodeId.get(peer.nodeId) === peer) {
      this.byNodeId.delete(peer.nodeId);
      this.log.info("peer disconnected", { id: peer.nodeId, host: peer.host });
    }
    if (peer.handshakeTimer) clearTimeout(peer.handshakeTimer);
    peer.handshakeTimer = null;
    if (peer.syncTimer) clearTimeout(peer.syncTimer);
    peer.syncTimer = null;
    if (peer.getBlocksTimer) clearTimeout(peer.getBlocksTimer);
    peer.getBlocksTimer = null;
    peer.pendingGetBlocks = null;
    peer.pendingBlocks = null;
    this.syncing.delete(peer.id);
  }

  private sendHello(peer: Peer): void {
    this.send(peer, {
      t: "hello",
      protocol: PROTOCOL_VERSION,
      chainId: this.chain.chainId,
      genesisHash: this.chain.genesisHash,
      height: this.chain.height,
      work: this.chain.totalWork.toString(),
      nodeId: this.nodeId,
      listenPort: this.listeningPort || this.config.p2p.port,
      agent: `${PROTOCOL_NAME} node`,
    });
  }

  private send(peer: Peer, message: Message): void {
    if (peer.socket.destroyed) return;
    peer.socket.write(`${JSON.stringify(message)}\n`);
  }

  private pingAll(): void {
    for (const peer of this.connections) {
      if (peer.handshakeDone) this.send(peer, { t: "ping", at: Date.now() });
    }
  }

  // -------------------------------------------------------------------------
  // framing

  private onData(peer: Peer, chunk: string): void {
    peer.buffer += chunk;
    if (peer.buffer.length > MAX_BUFFER_BYTES) {
      this.log.warn("peer sent an oversized message", { host: peer.host });
      peer.socket.destroy();
      return;
    }

    let newline = peer.buffer.indexOf("\n");
    while (newline >= 0) {
      const line = peer.buffer.slice(0, newline);
      peer.buffer = peer.buffer.slice(newline + 1);
      if (line.trim().length > 0) this.onLine(peer, line);
      newline = peer.buffer.indexOf("\n");
    }
  }

  private onLine(peer: Peer, line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      this.log.warn("peer sent invalid JSON", { host: peer.host });
      peer.socket.destroy();
      return;
    }
    if (!isJsonObject(parsed) || typeof parsed.t !== "string") {
      peer.socket.destroy();
      return;
    }

    void this.handleMessage(peer, parsed as unknown as Message).catch((error: unknown) => {
      this.log.warn("message handling failed", { type: (parsed as { t: string }).t, reason: errorMessage(error) });
    });
  }

  private async handleMessage(peer: Peer, message: Message): Promise<void> {
    if (!peer.handshakeDone) {
      if (message.t !== "hello") {
        peer.socket.destroy();
        return;
      }
      this.handshake(peer, message);
      return;
    }

    switch (message.t) {
      case "hello":
        return;
      case "getblocks":
        this.handleGetBlocks(peer, message);
        return;
      case "blocks":
        await this.handleBlocks(peer, message);
        return;
      case "block":
        await this.handleBlock(peer, message.block, true);
        return;
      case "tx":
        this.handleTransaction(peer, message.tx, true);
        return;
      case "evm-tx":
        this.handleEvmTransaction(peer, message.raw, true);
        return;
      case "status":
        this.noteStatus(peer, message.height, message.work);
        return;
      case "ping":
        this.send(peer, { t: "pong", at: message.at });
        return;
      case "pong":
        return;
      case "reject":
        this.log.debug("peer rejected a message", { host: peer.host, reason: message.reason });
        return;
      default:
        return;
    }
  }

  private handshake(peer: Peer, hello: Extract<Message, { t: "hello" }>): void {
    if (hello.protocol !== PROTOCOL_VERSION) {
      this.log.warn("peer runs an incompatible protocol", { host: peer.host, protocol: hello.protocol });
      peer.socket.destroy();
      return;
    }
    if (hello.chainId !== this.chain.chainId) {
      this.log.warn("peer is on a different chain", { host: peer.host, chainId: hello.chainId });
      peer.socket.destroy();
      return;
    }
    if (hello.genesisHash !== this.chain.genesisHash) {
      this.log.warn("peer shares the chain id but not the genesis block", {
        host: peer.host,
        genesis: hello.genesisHash,
      });
      peer.socket.destroy();
      return;
    }
    if (hello.nodeId === this.nodeId) {
      peer.socket.destroy();
      return;
    }
    if (this.isDenied(peer.host, hello.nodeId)) {
      this.log.warn("refused a denied peer", { host: peer.host, id: hello.nodeId });
      peer.socket.destroy();
      return;
    }
    if (this.byNodeId.has(hello.nodeId)) {
      peer.socket.destroy();
      return;
    }

    peer.nodeId = hello.nodeId;
    peer.height = Number.isInteger(hello.height) && hello.height >= 0 ? hello.height : 0;
    peer.work = typeof hello.work === "string" ? safeBigInt(hello.work) : 0n;
    peer.port = typeof hello.listenPort === "number" && hello.listenPort > 0 ? hello.listenPort : peer.port;
    peer.handshakeDone = true;
    this.connects += 1;
    if (peer.dialKey) this.peerBackoff.delete(peer.dialKey);
    this.byNodeId.set(peer.nodeId, peer);
    if (peer.handshakeTimer) clearTimeout(peer.handshakeTimer);
    peer.handshakeTimer = null;

    if (peer.direction === "in") this.sendHello(peer);

    this.log.info("peer connected", {
      id: peer.nodeId,
      host: peer.host,
      height: peer.height,
      direction: peer.direction,
    });

    this.requestSync(peer);
  }

  // -------------------------------------------------------------------------
  // protocol

  private handleGetBlocks(peer: Peer, message: Extract<Message, { t: "getblocks" }>): void {
    if (!this.allowGetBlocks(peer)) {
      this.deferGetBlocks(peer, message);
      return;
    }

    const locators = Array.isArray(message.locators)
      ? message.locators.filter((value): value is string => typeof value === "string")
      : [];
    const limit = Number.isInteger(message.limit)
      ? Math.min(Math.max(message.limit, 1), MAX_BLOCKS_PER_REQUEST)
      : SYNC_BATCH;

    const common = this.chain.commonHeight(locators);
    const blocks = this.chain.blocksAfter(common ?? -1, limit);
    this.send(peer, { t: "blocks", blocks });
  }

  /**
   * Holds one request until the peer's window resets. Deferring rather than
   * dropping keeps a syncing peer moving: its request is answered up to one
   * window later instead of leaving its 20s block-request timeout to expire. A
   * burst collapses into a single pending request, so a spammer still gets at
   * most one extra answer per window.
   */
  private deferGetBlocks(peer: Peer, message: Extract<Message, { t: "getblocks" }>): void {
    peer.pendingGetBlocks = message;
    if (peer.getBlocksTimer) return;

    const wait = Math.max(1, GETBLOCKS_WINDOW_MS - (Date.now() - peer.getBlocksWindowAt));
    peer.getBlocksTimer = setTimeout(() => {
      peer.getBlocksTimer = null;
      const pending = peer.pendingGetBlocks;
      peer.pendingGetBlocks = null;
      if (!pending || this.stopped || peer.socket.destroyed) return;
      // Same boundary as a message arriving on the socket: a throw here would
      // otherwise escape the timer and take the process down.
      try {
        this.handleGetBlocks(peer, pending);
      } catch (error) {
        this.log.warn("deferred block request failed", { host: peer.host, reason: errorMessage(error) });
      }
    }, wait);
    peer.getBlocksTimer.unref();
    this.log.debug("deferring a block request", { host: peer.host, nodeId: peer.nodeId, wait });
  }

  /**
   * Spends one answer from the peer's window. The window opens on the first
   * answer and resets GETBLOCKS_WINDOW_MS later, so a peer that has been idle
   * gets one full budget rather than an accumulating one.
   */
  private allowGetBlocks(peer: Peer): boolean {
    const now = Date.now();
    if (now - peer.getBlocksWindowAt >= GETBLOCKS_WINDOW_MS) {
      peer.getBlocksWindowAt = now;
      peer.getBlocksAnswered = 0;
    }
    if (peer.getBlocksAnswered >= GETBLOCKS_PER_WINDOW) return false;
    peer.getBlocksAnswered += 1;
    return true;
  }

  private async handleBlocks(peer: Peer, message: Extract<Message, { t: "blocks" }>): Promise<void> {
    if (!Array.isArray(message.blocks)) return;

    let blocks: Block[];
    try {
      blocks = message.blocks.map((block) => parseBlock(block));
    } catch (error) {
      this.log.warn("peer sent an unparsable block batch", { host: peer.host, reason: errorMessage(error) });
      this.send(peer, { t: "reject", reason: "invalid blocks" });
      return;
    }

    const waiter = peer.pendingBlocks;
    if (waiter) {
      peer.pendingBlocks = null;
      waiter(blocks);
      return;
    }

    if (blocks.length > 0) await this.acceptBranch(blocks, peer);
  }

  private async handleBlock(peer: Peer, raw: Block, relay: boolean): Promise<void> {
    let block: Block;
    try {
      block = parseBlock(raw);
    } catch (error) {
      this.log.debug("peer sent an invalid block", { host: peer.host, reason: errorMessage(error) });
      return;
    }

    const result = await this.chain.addBlock(block);
    if (!result.accepted) {
      if (result.orphan) {
        this.requestSync(peer);
      }
      return;
    }

    this.mempool.removeIncluded(block.transactions);
    this.mempool.purgeEvm(this.chain.stateView);
    this.log.info("block accepted", { height: block.header.height, hash: blockHash(block.header), from: peer.nodeId });
    this.notePeerTip(peer, block.header.height);
    this.broadcastStatus();

    if (relay) {
      for (const other of this.connections) {
        if (other !== peer && other.handshakeDone) this.send(other, { t: "block", block });
      }
    }
  }

  private handleTransaction(peer: Peer, raw: SignedTx, relay: boolean): void {
    let tx: SignedTx;
    try {
      tx = parseSignedTx(raw);
    } catch (error) {
      this.log.debug("peer sent an invalid transaction", { host: peer.host, reason: errorMessage(error) });
      return;
    }

    try {
      this.mempool.add(tx, this.chain.stateView);
    } catch {
      return;
    }

    if (relay) {
      for (const other of this.connections) {
        if (other !== peer && other.handshakeDone) this.send(other, { t: "tx", tx });
      }
    }
  }

  /**
   * Accepts an EVM transfer relayed by a peer under the same rules as the RPC
   * endpoint, then passes it on. A peer can send any raw bytes, so every check
   * runs here before the mempool sees them.
   */
  private handleEvmTransaction(peer: Peer, raw: unknown, relay: boolean): void {
    if (typeof raw !== "string") return;

    try {
      const transfer = validateEvmTransfer(raw, {
        chainId: BigInt(this.config.evm.chainId),
        nextHeight: this.chain.height + 1,
        nativeSymbol: this.chain.profile.nativeCoin.symbol,
        minimumFee: minimumFeeForProfile(this.chain.profile),
      });
      this.mempool.addEvm(transfer, this.chain.stateView);
    } catch (error) {
      this.log.debug("peer sent an invalid EVM transfer", {
        host: peer.host,
        reason: errorMessage(error),
      });
      return;
    }

    if (relay) {
      for (const other of this.connections) {
        if (other !== peer && other.handshakeDone) this.send(other, { t: "evm-tx", raw });
      }
    }
  }

  private async acceptBranch(blocks: Block[], peer: Peer): Promise<void> {
    const prevHash = blocks[0]!.header.prevHash;
    if (this.chain.heightOf(prevHash) === undefined) return;

    try {
      const result = await this.chain.adoptCandidate(prevHash, blocks);
      if (result.adopted) {
        this.mempool.purge(this.chain.stateView);
        this.mempool.purgeEvm(this.chain.stateView);
        this.log.info("branch adopted", {
          from: peer.nodeId,
          height: result.height,
          added: result.added,
          removed: result.removed,
        });
        this.notePeerTip(peer, result.height);
        this.broadcastStatus();
      }
    } catch (error) {
      this.log.warn("rejected a branch", { from: peer.nodeId, reason: errorMessage(error) });
    }
  }

  private async syncFrom(peer: Peer): Promise<void> {
    if (this.stopped || this.syncing.has(peer.id)) return;
    if (peer.height <= this.chain.height && peer.work <= this.chain.totalWork) return;

    peer.lastSyncAt = Date.now();
    this.syncing.add(peer.id);
    try {
      for (let round = 0; round < MAX_SYNC_ROUNDS; round += 1) {
        if (this.stopped || peer.socket.destroyed) return;
        if (peer.height <= this.chain.height) return;

        const blocks = await this.requestBlocks(peer, this.chain.locators(), SYNC_BATCH);
        if (blocks.length === 0) return;

        const prevHash = blocks[0]!.header.prevHash;
        if (this.chain.heightOf(prevHash) === undefined) {
          this.log.debug("sync batch does not connect to our chain", {
            from: peer.nodeId,
            height: blocks[0]!.header.height,
          });
          return;
        }

        const result = await this.chain.adoptCandidate(prevHash, blocks);
        this.mempool.purge(this.chain.stateView);
        this.mempool.purgeEvm(this.chain.stateView);

        if (!result.adopted) {
          this.log.debug("sync branch not adopted", { from: peer.nodeId, reason: result.reason });
          return;
        }

        this.log.info("synced blocks", {
          from: peer.nodeId,
          height: this.chain.height,
          added: result.added,
          removed: result.removed,
        });
        this.notePeerTip(peer, blocks[blocks.length - 1]!.header.height);
        this.broadcastStatus();

        for (const other of this.connections) {
          if (other !== peer && other.handshakeDone && blocks.length > 0) {
            this.send(other, { t: "block", block: blocks[blocks.length - 1]! });
          }
        }
      }
    } catch (error) {
      this.log.warn("sync failed", { from: peer.nodeId, reason: errorMessage(error) });
    } finally {
      this.syncing.delete(peer.id);
    }
  }

  /** Applies an announced tip exactly: it describes the peer's chain, not ours. */
  private noteStatus(peer: Peer, height: unknown, work: unknown): void {
    if (Number.isInteger(height) && (height as number) >= 0) peer.height = height as number;
    if (typeof work === "string") peer.work = safeBigInt(work);

    if (peer.height > this.chain.height || peer.work > this.chain.totalWork) {
      this.requestSync(peer);
    }
  }

  /**
   * Schedules one sync per peer, at most once per cooldown. A peer controls how
   * often it sends status, so syncing directly from that message would let it
   * drive a block request per message. A trigger inside the cooldown is queued
   * rather than dropped, so a peer that is genuinely ahead still gets followed
   * instead of stalling until it happens to send another announcement.
   */
  private requestSync(peer: Peer): void {
    if (this.stopped || peer.socket.destroyed || this.syncing.has(peer.id)) return;
    if (peer.syncTimer) return;

    const wait = Math.max(0, SYNC_COOLDOWN_MS - (Date.now() - peer.lastSyncAt));
    if (wait === 0) {
      void this.syncFrom(peer);
      return;
    }

    peer.syncTimer = setTimeout(() => {
      peer.syncTimer = null;
      if (this.stopped || peer.socket.destroyed) return;
      void this.syncFrom(peer);
    }, wait);
    peer.syncTimer.unref();
  }

  /**
   * The lowest tip a peer is known to have: they handed us a block at this
   * height, so their chain is at least as heavy as ours now.
   */
  private notePeerTip(peer: Peer, height: number): void {
    if (height > peer.height) peer.height = height;
    if (this.chain.totalWork > peer.work) peer.work = this.chain.totalWork;
  }

  private requestBlocks(peer: Peer, locators: string[], limit: number): Promise<Block[]> {
    return new Promise<Block[]>((resolve, reject) => {
      const timer = setTimeout(() => {
        peer.pendingBlocks = null;
        reject(new Error("block request timed out"));
      }, REQUEST_TIMEOUT_MS);
      timer.unref();

      peer.pendingBlocks = (blocks) => {
        clearTimeout(timer);
        resolve(blocks);
      };
      this.send(peer, { t: "getblocks", locators, limit });
    });
  }
}

export function parsePeer(text: string): { host: string; port: number } | null {
  const separator = text.lastIndexOf(":");
  if (separator <= 0) return null;
  const host = text.slice(0, separator).trim();
  const port = Number(text.slice(separator + 1));
  if (host.length === 0 || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { host, port };
}

function remoteHost(socket: Socket): string {
  return (socket.remoteAddress ?? "").replace(/^::ffff:/, "");
}

function safeBigInt(value: string): bigint {
  // Bound the length before parsing: 2^256 is 78 decimal digits, and these
  // strings arrive straight off the wire.
  if (value.length === 0 || value.length > 78 || !/^\d+$/.test(value)) return 0n;
  try {
    return BigInt(value);
  } catch {
    return 0n;
  }
}
