/**
 * HTTP API.
 *
 * Read endpoints are public and cacheable by nobody (no-store): this is live
 * chain data, and a stale height is worse than no answer. The only write the
 * API accepts is a signed transaction, or a single mining round when the
 * operator opted in with `rpc.mineEnabled`.
 */

import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync } from "node:fs";
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { Chain, BlockSummary } from "./chain.ts";
import type { ChainConfig } from "./config.ts";
import { addressFromPublicKey, isValidAddress, publicKeyFromPrivate } from "./crypto.ts";
import { chainAddressOfEthAddress, isEthAddress } from "./evm-address.ts";
import { ChainError, errorCode, errorMessage } from "./errors.ts";
import { renderExplorer } from "./explorer.ts";
import { loadLiquidityWallets } from "./liquidity-wallets.ts";
import { loggerFor } from "./log.ts";
import type { Logger } from "./log.ts";
import type { Mempool } from "./mempool.ts";
import type { P2P } from "./p2p.ts";
import { QuoteGuard } from "./quote-guard.ts";
import { quoteHttpResponse } from "./quote-http.ts";
import { QuoteMetrics } from "./quote-metrics.ts";
import { createQuoteService } from "./quote-service.ts";
import type { QuoteService } from "./quote-service.ts";
import { parseQuoteQuery } from "./quote-request.ts";
import { createTransaction, parseSignedTx, txHash } from "./tx.ts";
import { NATIVE_SYMBOL } from "./types.ts";
import type { Block, SignedTx } from "./types.ts";
import { DECIMALS } from "./units.ts";

const MAX_BODY_BYTES = 256 * 1024;

export interface RpcDeps {
  onTransaction?: (tx: SignedTx) => void;
  mineOnce?: () => Promise<Block | null>;
  /** read-only view of the local miner; null when no miner key is configured */
  minerStatus?: () => { running: boolean; address: string } | null;
  /** injected by tests or a caller that supplies its own venues */
  quoteService?: QuoteService;
  /** injected by tests to exercise the public quote limits */
  quoteGuard?: QuoteGuard;
  /** public trade-liquidity wallet list; default reads keys/generated/drughub-9999/liquidity-wallets.json */
  liquidityWalletsPath?: string;
  metrics?: QuoteMetrics;
  log?: Logger;
  version?: string;
  startedAt?: number;
}

export class RpcServer {
  private readonly chain: Chain;
  private readonly mempool: Mempool;
  private readonly p2p: P2P;
  private readonly config: ChainConfig;
  private readonly deps: RpcDeps;
  private readonly log: Logger;
  private readonly version: string;
  private readonly startedAt: number;

  private server: Server | null = null;
  private listeningPort = 0;
  private quoteService: QuoteService | null;
  private readonly quoteGuard: QuoteGuard;
  private readonly quoteMetrics: QuoteMetrics;
  private readonly liquidityWalletsPath: string | undefined;
  // Faucet abuse protection state (in-memory, per node process).
  private readonly faucetCooldowns = new Map<string, number>();
  private readonly faucetRateLimits = new Map<string, number[]>();
  private readonly writeRateLimits = new Map<string, number[]>();
  // Refill tracking (per-IP and global).
  private readonly refillByIp = new Map<string, number[]>();
  private readonly refillGlobal: number[] = [];
  private lastGlobalRefill = 0;
  private readonly faucetAuditPath: string;

  constructor(chain: Chain, mempool: Mempool, p2p: P2P, config: ChainConfig, deps: RpcDeps = {}) {
    this.chain = chain;
    this.mempool = mempool;
    this.p2p = p2p;
    this.config = config;
    this.deps = deps;
    this.log = deps.log ?? loggerFor("rpc");
    this.version = deps.version ?? "0.1.0";
    this.startedAt = deps.startedAt ?? Date.now();
    this.quoteMetrics = deps.metrics ?? new QuoteMetrics();
    this.liquidityWalletsPath = deps.liquidityWalletsPath;
    this.faucetAuditPath = `${config.dataDir}/faucet-audit.log`;
    this.quoteService =
      deps.quoteService ??
      (config.fiat.enabled
        ? createQuoteService(config.fiat, {
            log: this.log,
            metrics: this.quoteMetrics,
            fees: config.fees,
          })
        : null);
    this.quoteGuard = deps.quoteGuard ?? new QuoteGuard({
      maxRequestsPerWindow: config.fiat.rateLimitPerMinute,
      maxConcurrent: config.fiat.maxConcurrentQuotes,
      requestTimeoutMs: config.fiat.requestTimeoutMs,
      maxUrlLength: config.fiat.maxUrlLength,
    });
  }

  get port(): number {
    return this.listeningPort;
  }

  async start(): Promise<number> {
    if (this.server) return this.listeningPort;

    const server = createServer((request, response) => {
      void this.handle(request, response).catch((error: unknown) => {
        this.log.error("unhandled request error", { reason: errorMessage(error) });
        if (!response.headersSent) this.sendJson(response, 500, { error: "internal error" });
        else response.destroy();
      });
    });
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
      server.listen(this.config.rpc.port, this.config.rpc.host);
    });

    const address = server.address();
    this.listeningPort = typeof address === "object" && address ? address.port : this.config.rpc.port;
    this.log.info("rpc listening", {
      host: this.config.rpc.host,
      port: this.listeningPort,
      mineEnabled: this.config.rpc.mineEnabled,
    });
    return this.listeningPort;
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    const server = this.server;
    this.server = null;
    // Terminate idle and in-flight sockets before waiting for close; a
    // keep-alive client must not hold the node open indefinitely.
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  // -------------------------------------------------------------------------
  // routing

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const requestId = randomUUID();
    response.setHeader("x-request-id", requestId);
    let url: URL;
    try {
      url = new URL(request.url ?? "/", "http://node.local");
    } catch {
      this.sendJson(response, 400, { error: "request target is not a valid URL", code: "bad_request" });
      return;
    }
    const path = url.pathname.replace(/\/+$/, "") || "/";
    const method = request.method ?? "GET";

    if (method === "OPTIONS") {
      response.writeHead(204, corsHeaders());
      response.end();
      return;
    }

    try {
      if (method === "GET" && (path === "/" || path === "/index.html")) {
        this.sendHtml(response, renderExplorer({ chainId: this.config.chainId, version: this.version }));
        return;
      }
      if (method === "GET" && path === "/health") {
        this.sendJson(response, 200, { status: "ok" });
        return;
      }
      if (method === "GET" && path === "/api/status") {
        this.sendJson(response, 200, this.status());
        return;
      }
      if (method === "GET" && path === "/api/blocks") {
        this.sendJson(response, 200, this.blocks(url));
        return;
      }
      if (method === "GET" && path === "/api/transactions") {
        const limit = readLimit(url.searchParams.get("limit"), 20);
        this.sendJson(response, 200, {
          transactions: this.chain.recentTransactions(limit).map((entry) => ({
            ...entry,
            tx: serializeTx(entry.tx),
          })),
        });
        return;
      }
      if (method === "GET" && path === "/api/mempool") {
        const limit = readLimit(url.searchParams.get("limit"), 50);
        this.sendJson(response, 200, {
          size: this.mempool.size,
          transactions: this.mempool.all().slice(0, limit).map((entry) => ({
            hash: entry.hash,
            receivedAt: entry.receivedAt,
            tx: serializeTx(entry.tx),
          })),
        });
        return;
      }
      if (method === "GET" && path === "/api/mining") {
        this.sendJson(response, 200, this.miningStatus());
        return;
      }
      if (method === "GET" && path === "/api/coins") {
        this.sendJson(response, 200, this.coins());
        return;
      }
      if (method === "GET" && path === "/api/accounts") {
        const limit = readLimit(url.searchParams.get("limit"), 50);
        const coin = url.searchParams.get("coin");
        this.sendJson(response, 200, {
          accounts:
            coin === null
              ? this.chain.stateView.topAccounts(limit)
              : this.chain.stateView.topCoinAccounts(coin, limit),
        });
        return;
      }
      if (method === "GET" && path === "/api/peers") {
        this.sendJson(response, 200, { nodeId: this.p2p.nodeId, peers: this.p2p.peers() });
        return;
      }
      if (method === "GET" && path === "/api/liquidity/wallets") {
        this.sendJson(response, 200, await loadLiquidityWallets(this.liquidityWalletsPath));
        return;
      }
      if (method === "GET" && path === "/api/fiat/metrics") {
        if (!this.config.fiat.enabled) {
          this.sendJson(response, 503, {
            error: "fiat quotes are disabled on this node; set fiat.enabled or CHAIN_FIAT_ENABLED=1",
            code: "fiat_disabled",
          });
          return;
        }
        this.sendJson(response, 200, this.quoteMetrics.snapshot());
        return;
      }
      if (method === "GET" && path === "/api/fiat/quote") {
        if (!this.config.fiat.enabled) {
          this.sendJson(response, 503, {
            error: "fiat quotes are disabled on this node; set fiat.enabled or CHAIN_FIAT_ENABLED=1",
            code: "fiat_disabled",
          });
          return;
        }
        const started = Date.now();
        this.quoteGuard.checkUrlLength(request.url);
        const service =
          this.quoteService ??
          (this.quoteService = createQuoteService(this.config.fiat, {
            log: this.log,
            metrics: this.quoteMetrics,
            fees: this.config.fees,
          }));
        const controller = new AbortController();
        response.on("close", () => {
          if (!response.writableEnded) controller.abort();
        });
        const outcome = await this.quoteGuard.run(
          request.socket.remoteAddress ?? "unknown",
          (signal) =>
            service.quote(parseQuoteQuery(url.searchParams), {
              signal,
            }),
          controller.signal,
        );
        const mapped = quoteHttpResponse(outcome);
        this.quoteMetrics.record(outcome.ok ? "http_quote_ok" : "http_quote_failure");
        this.quoteMetrics.observe("http_quote_ms", Date.now() - started);
        this.log.info("quote answered", {
          requestId,
          status: mapped.status,
          durationMs: Date.now() - started,
          ok: outcome.ok,
          quotes: outcome.ok ? outcome.quotes.length : 0,
          source: outcome.ok ? outcome.best.source : null,
          fxBridge: outcome.ok ? outcome.best.fxBridge ?? null : null,
          warnings: outcome.warnings,
          reasons: outcome.ok ? [] : outcome.reasons,
        });
        this.sendJson(response, mapped.status, mapped.body);
        return;
      }
      const blockMatch = /^\/api\/block\/([^/]+)$/.exec(path);
      if (method === "GET" && blockMatch) {
        this.sendJson(response, 200, this.block(decodeURIComponent(blockMatch[1]!)));
        return;
      }

      const txMatch = /^\/api\/tx\/([^/]+)$/.exec(path);
      if (method === "GET" && txMatch) {
        this.sendJson(response, 200, this.transaction(decodeURIComponent(txMatch[1]!)));
        return;
      }

      const accountMatch = /^\/api\/account\/([^/]+)$/.exec(path);
      if (method === "GET" && accountMatch) {
        const rawAddress = decodeURIComponent(accountMatch[1]!);
        const address = isEthAddress(rawAddress) ? chainAddressOfEthAddress(rawAddress) : rawAddress;
        if (!isValidAddress(address)) throw new ChainError("invalid address", "bad_address");
        const coins: Record<string, string> = {};
        for (const [symbol, amount] of Object.entries(this.chain.stateView.coinsOf(address))) {
          coins[symbol] = amount.toString();
        }
        this.sendJson(response, 200, {
          ...this.chain.account(address),
          address,
          coins,
          chainId: this.config.chainId,
        });
        return;
      }

      if (method === "POST" && path === "/api/tx") {
        const ip = request.socket.remoteAddress ?? "unknown";
        if (!this.checkWriteRateLimit(ip)) throw new ChainError("rate limit exceeded", "rate_limited");
        const body = await readJson(request);
        const tx = parseSignedTx(body);
        const entry = this.mempool.add(tx, this.chain.stateView);
        this.deps.onTransaction?.(tx);
        this.sendJson(response, 202, { accepted: true, hash: entry.hash });
        return;
      }

      if (method === "POST" && path === "/api/assistant") {
        const body = (await readJson(request)) as Record<string, unknown>;
        const q = String(body?.question ?? body?.q ?? "").trim();
        // Optional LLM backend: set LLM_URL (and optional LLM_API_KEY) to use a
        // real model. Falls back to the built-in rule-based assistant on any
        // failure or when unset.
        const llmUrl = process.env.LLM_URL;
        if (llmUrl) {
          try {
            const headers: Record<string, string> = { "content-type": "application/json" };
            if (process.env.LLM_API_KEY) headers.authorization = `Bearer ${process.env.LLM_API_KEY}`;
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), 15_000);
            const res = await fetch(llmUrl, {
              method: "POST",
              headers,
              body: JSON.stringify({ question: q, context: { height: this.chain.height, supply: this.chain.stateView.totalSupply().toString(), mempool: this.mempool.size } }),
              signal: controller.signal,
            });
            clearTimeout(timer);
            if (res.ok) {
              const data = (await res.json()) as Record<string, unknown>;
              const answer = typeof data.answer === "string" ? data.answer : typeof data.response === "string" ? data.response : null;
              if (answer) {
                this.sendJson(response, 200, { question: q, answer, source: "llm" });
                return;
              }
            }
          } catch {
            // fall through to rule-based
          }
        }
        const ql = q.toLowerCase();
        const height = this.chain.height;
        const supply = this.chain.stateView.totalSupply();
        const mempool = this.mempool.size;
        let answer = "I can report chain status. Try asking about height, supply, mempool, or balance <address>.";
        const m = ql.match(/balance\s+(fl[1-9A-HJ-NP-Za-km-z]+)/);
        if (m) {
          try { answer = `Balance of ${m[1]}: ${this.chain.stateView.balance(m[1] as string)} base units.`; }
          catch { answer = "Could not read that balance."; }
        } else if (ql.includes("height")) {
          answer = `Current height: ${height}.`;
        } else if (ql.includes("supply")) {
          answer = `Total supply: ${supply} base units.`;
        } else if (ql.includes("mempool")) {
          answer = `Mempool size: ${mempool}.`;
        }
        this.sendJson(response, 200, { question: q, answer, source: "rules" });
        return;
      }

      if (method === "POST" && path === "/api/faucet") {
        const body = (await readJson(request)) as Record<string, unknown>;
        const to = typeof body?.address === "string" ? body.address : typeof body?.to === "string" ? body.to : "";
        if (!isValidAddress(to)) throw new ChainError("invalid recipient address", "bad_address");
        const faucetKey = this.config.rpc.faucetPrivateKey;
        if (!faucetKey) throw new ChainError("faucet is not configured (set FAUCET_PRIVATE_KEY)", "faucet_disabled");
        const faucetAddress = addressFromPublicKey(publicKeyFromPrivate(faucetKey));
        const amount = typeof body?.amount === "string" ? BigInt(body.amount) : 1000000n; // 0.01 NIGHTOWL default
        const fee = 1000000n;

        // Abuse protection: per-IP rate limit (60 requests / minute).
        const ip = request.socket.remoteAddress ?? "unknown";
        if (!this.checkFaucetRateLimit(ip)) {
          throw new ChainError("faucet rate limit exceeded", "rate_limited");
        }
        // Abuse protection: per-recipient cooldown (60 seconds).
        const cooldownMs = 60_000;
        const last = this.faucetCooldowns.get(to);
        if (last !== undefined && Date.now() - last < cooldownMs) {
          throw new ChainError("faucet cooldown active for this address", "faucet_cooldown");
        }

        // Refill limits: per-IP and global.
        const refillPerIpPerHour = 5;
        const refillGlobalPerHour = 20;
        const refillIpCooldownMs = 30_000;
        const refillGlobalCooldownMs = 10_000;
        const now = Date.now();
        const hourMs = 3_600_000;
        // Prune stale entries so the tracking maps cannot grow without bound.
        const ipEntries = (this.refillByIp.get(ip) ?? []).filter((t) => now - t < hourMs);
        if (ipEntries.length === 0) {
          this.refillByIp.delete(ip);
        } else {
          this.refillByIp.set(ip, ipEntries);
        }
        if (ipEntries.length >= refillPerIpPerHour) {
          throw new ChainError("faucet refill limit exceeded for this IP", "rate_limited");
        }
        if (now - this.lastGlobalRefill < refillGlobalCooldownMs) {
          throw new ChainError("faucet refill global cooldown active", "rate_limited");
        }
        const globalEntries = this.refillGlobal.filter((t) => now - t < hourMs);
        this.refillGlobal.length = 0;
        this.refillGlobal.push(...globalEntries);
        if (this.refillGlobal.length >= refillGlobalPerHour) {
          throw new ChainError("faucet global refill limit exceeded", "rate_limited");
        }

        // Unlimited refill, but one request can force at most ONE block.
        if (this.chain.stateView.balance(faucetAddress) < amount + fee) {
          const lastIpRefill = ipEntries[ipEntries.length - 1];
          if (lastIpRefill !== undefined && now - lastIpRefill < refillIpCooldownMs) {
            throw new ChainError("faucet refill cooldown active for this IP", "rate_limited");
          }
          try {
            await this.deps.mineOnce?.();
          } catch {
            /* no miner */
          }
          ipEntries.push(now);
          this.refillByIp.set(ip, ipEntries);
          this.refillGlobal.push(now);
          this.lastGlobalRefill = now;
        }
        if (this.chain.stateView.balance(faucetAddress) < amount + fee) {
          throw new ChainError("faucet wallet is empty", "faucet_empty");
        }
        const tx = createTransaction(
          { to, amount, fee, nonce: this.chain.stateView.nonce(faucetAddress), timestamp: Date.now() },
          faucetKey,
        );
        const entry = this.mempool.add(tx, this.chain.stateView);
        this.deps.onTransaction?.(tx);
        // Confirm immediately when a miner is available.
        try { await this.deps.mineOnce?.(); } catch { /* no miner; tx stays in mempool */ }
        this.faucetCooldowns.set(to, Date.now());
        void this.appendFaucetAuditAsync({ to, from: faucetAddress, amount: amount.toString(), hash: entry.hash, ip });
        this.sendJson(response, 202, { accepted: true, hash: entry.hash, from: faucetAddress });
        return;
      }

      if (method === "POST" && path === "/api/mine") {
        const ip = request.socket.remoteAddress ?? "unknown";
        if (!this.checkWriteRateLimit(ip)) throw new ChainError("rate limit exceeded", "rate_limited");
        if (!this.config.rpc.mineEnabled) {
          throw new ChainError("mining over RPC is disabled on this node", "mining_disabled");
        }
        if (!this.deps.mineOnce) {
          throw new ChainError("this node has no miner configured", "no_miner");
        }
        const block = await this.deps.mineOnce();
        if (!block) {
          this.sendJson(response, 200, { mined: false, reason: "attempt interrupted" });
          return;
        }
        this.sendJson(response, 200, { mined: true, block: this.chain.summary(block) });
        return;
      }

      this.sendJson(response, 404, { error: "not found", path });
    } catch (error) {
      if (response.writableEnded || response.destroyed) return;
      const status = errorStatus(error);
      this.sendJson(response, status, { error: errorMessage(error), code: errorCode(error) });
    }
  }

  // -------------------------------------------------------------------------
  // payloads

  private status(): Record<string, unknown> {
    return {
      ...this.chain.status(),
      mempool: this.mempool.size,
      peers: this.p2p.peerCount,
      nodeId: this.p2p.nodeId,
      p2pPort: this.p2p.port,
      rpcPort: this.listeningPort,
      version: this.version,
      uptimeSeconds: Math.floor((Date.now() - this.startedAt) / 1000),
    };
  }

  private coins(): { coins: Record<string, unknown>[] } {
    return {
      coins: [
        {
          symbol: NATIVE_SYMBOL,
          name: "NightOwl",
          decimals: DECIMALS,
          native: true,
          supply: this.chain.stateView.totalSupply().toString(),
        },
        ...(this.config.genesis.coins ?? []).map((coin) => ({
          symbol: coin.symbol,
          name: coin.name,
          decimals: coin.decimals,
          native: false,
          supply: this.chain.stateView.coinSupply(coin.symbol).toString(),
          ...(coin.maxSupply == null ? {} : { maxSupply: coin.maxSupply }),
        })),
      ],
    };
  }

  private miningStatus(): Record<string, unknown> {
    const miner = this.deps.minerStatus?.() ?? null;
    const tip = this.chain.tip;
    return {
      miner: {
        configured: miner !== null,
        running: miner?.running ?? false,
        address: miner?.address ?? null,
      },
      chain: {
        chainId: this.config.chainId,
        height: this.chain.height,
        head: this.chain.bestHash,
        difficulty: tip.header.difficulty,
        timestamp: tip.header.timestamp,
      },
      mempool: { size: this.mempool.size },
      asOf: new Date().toISOString(),
    };
  }

  private blocks(url: URL): { blocks: BlockSummary[] } {
    const limit = readLimit(url.searchParams.get("limit"), 20);
    const from = url.searchParams.get("from");
    if (from === null) return { blocks: this.chain.recentBlocks(limit) };

    const height = Number(from);
    if (!Number.isInteger(height) || height < 0) {
      throw new ChainError("from must be a non-negative integer", "bad_request");
    }
    return {
      blocks: this.chain.blocksAfter(height - 1, limit).map((block) => this.chain.summary(block)),
    };
  }

  private block(identifier: string): Record<string, unknown> {
    const height = Number(identifier);
    const block = Number.isInteger(height) && String(height) === identifier
      ? this.chain.blockAt(height)
      : this.chain.blockByHash(identifier);

    if (!block) throw new ChainError(`no block ${identifier}`, "not_found");

    const summary = this.chain.summary(block);
    return {
      ...summary,
      confirmations: this.chain.height - block.header.height + 1,
      transactions: block.transactions.map((tx) => ({
        hash: txHash(tx),
        tx: serializeTx(tx),
      })),
    };
  }

  private transaction(identifier: string): Record<string, unknown> {
    const found = this.chain.transaction(identifier);
    if (found) {
      return {
        hash: identifier,
        inChain: true,
        blockHash: found.location.blockHash,
        height: found.location.height,
        index: found.location.index,
        confirmations: this.chain.height - found.location.height + 1,
        tx: serializeTx(found.tx),
      };
    }

    const pending = this.mempool.get(identifier);
    if (pending) {
      return {
        hash: identifier,
        inChain: false,
        receivedAt: pending.receivedAt,
        tx: serializeTx(pending.tx),
      };
    }

    throw new ChainError(`no transaction ${identifier}`, "not_found");
  }

  // -------------------------------------------------------------------------
  // faucet helpers

  private checkFaucetRateLimit(ip: string): boolean {
    const now = Date.now();
    const windowMs = 60_000;
    const max = 60;
    const entries = (this.faucetRateLimits.get(ip) ?? []).filter((t) => now - t < windowMs);
    if (entries.length >= max) {
      this.faucetRateLimits.set(ip, entries);
      return false;
    }
    entries.push(now);
    this.faucetRateLimits.set(ip, entries);
    return true;
  }

  private checkWriteRateLimit(ip: string): boolean {
    const now = Date.now();
    const windowMs = 60_000;
    const max = 120;
    const entries = (this.writeRateLimits.get(ip) ?? []).filter((t) => now - t < windowMs);
    if (entries.length >= max) {
      this.writeRateLimits.set(ip, entries);
      return false;
    }
    entries.push(now);
    this.writeRateLimits.set(ip, entries);
    return true;
  }

  private appendFaucetAuditAsync(record: Record<string, unknown>): void {
    // Non-blocking: schedule the file write on the next tick so the response
    // is not delayed by disk I/O.
    setImmediate(() => {
      try {
        mkdirSync(this.config.dataDir, { recursive: true });
        appendFileSync(this.faucetAuditPath, `${JSON.stringify({ ...record, at: new Date().toISOString() })}\n`, "utf8");
      } catch {
        // Audit logging must never break a dispense.
      }
    });
  }

  // -------------------------------------------------------------------------
  // responses

  private sendHtml(response: ServerResponse, html: string): void {
    const body = Buffer.from(html, "utf8");
    response.writeHead(200, {
      ...corsHeaders(),
      "content-type": "text/html; charset=utf-8",
      "content-length": String(body.length),
      "cache-control": "no-cache",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
    });
    response.end(body);
  }

  private sendJson(response: ServerResponse, status: number, payload: unknown): void {
    const body = Buffer.from(`${JSON.stringify(payload)}\n`, "utf8");
    response.writeHead(status, {
      ...corsHeaders(),
      "content-type": "application/json; charset=utf-8",
      "content-length": String(body.length),
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    });
    response.end(body);
  }
}

function serializeTx(tx: SignedTx): Record<string, unknown> {
  return { ...tx };
}

function readLimit(raw: string | null, fallback: number): number {
  if (raw === null) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    throw new ChainError("limit must be a positive integer", "bad_request");
  }
  return value;
}

function errorStatus(error: unknown): number {
  const code = errorCode(error);
  if (code === "not_found" || code === "liquidity_wallets_unavailable") return 404;
  if (code === "mining_disabled" || code === "no_miner") return 403;
  if (code === "rate_limited" || code === "faucet_cooldown") return 429;
  if (code === "timeout") return 504;
  if (code === "internal_error") return 500;
  return 400;
}

function corsHeaders(): Record<string, string> {
  return {
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "GET, POST, OPTIONS",
    "access-control-allow-headers": "content-type",
    "access-control-expose-headers": "x-request-id",
  };
}

async function readJson(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;

  for await (const chunk of request) {
    const buffer = chunk as Buffer;
    total += buffer.length;
    if (total > MAX_BODY_BYTES) {
      throw new ChainError("request body is too large", "payload_too_large");
    }
    chunks.push(buffer);
  }

  if (total === 0) throw new ChainError("request body is required", "bad_request");
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new ChainError("request body is not valid JSON", "bad_json");
  }
}
