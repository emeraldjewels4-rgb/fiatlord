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
import { clientIp } from "./client-ip.ts";
import { chainAddressOfEthAddress, isEthAddress } from "./evm-address.ts";
import { ChainError, errorCode, errorMessage } from "./errors.ts";
import { FAUCET_DAY_MS, FAUCET_REFILL_WINDOW_MS, FAUCET_WINDOW_MS, FaucetStateStore } from "./faucet-state.ts";
import type { FaucetPruneOptions, FaucetStateData } from "./faucet-state.ts";
import { TxIndex, normalizeChainAddress } from "./tx-index.ts";
import { renderExplorer } from "./explorer.ts";
import { evmForkHeight } from "./evm-tx.ts";
import { loadLiquidityWallets } from "./liquidity-wallets.ts";
import { loggerFor } from "./log.ts";
import type { Logger } from "./log.ts";
import type { Mempool } from "./mempool.ts";
import type { P2P } from "./p2p.ts";
import { QuoteGuard } from "./quote-guard.ts";
import { createSharedRateLimiter } from "./rate-limit-store.ts";
import type { RateLimitBackend, RateLimitStatus } from "./rate-limit-store.ts";
import { quoteHttpResponse } from "./quote-http.ts";
import { QuoteMetrics } from "./quote-metrics.ts";
import { createQuoteService } from "./quote-service.ts";
import type { QuoteService } from "./quote-service.ts";
import { parseQuoteQuery } from "./quote-request.ts";
import { sendFeeForProfile } from "./fee-policy.ts";
import { minimumFeeForTransaction } from "./state.ts";
import { createTransaction, parseSignedTx, txHash } from "./tx.ts";
import type { Block, SignedTx } from "./types.ts";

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

const FAUCET_RATE_LIMIT = 60;
const WRITE_RATE_LIMIT = 120;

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
  private readonly sharedWriteLimiter: RateLimitBackend | null;
  private readonly sharedFaucetLimiter: RateLimitBackend | null;
  private sharedLimitWarned = false;
  private readonly quoteMetrics: QuoteMetrics;
  private readonly liquidityWalletsPath: string | undefined;
  // Faucet abuse protection state, persisted to the data directory.
  private readonly faucetStatePath: string;
  private readonly faucetStateStore: FaucetStateStore;
  private readonly faucetStateData: FaucetStateData;
  private readonly faucetPruneOptions: FaucetPruneOptions;
  private faucetSaveTimer: ReturnType<typeof setTimeout> | null = null;
  private faucetStateDirty = false;
  private lastRateLimitAlertAt = 0;
  /** in-flight faucet requests carrying an idempotency key */
  private readonly faucetInFlight = new Map<
    string,
    { fingerprint: string; promise: Promise<{ status: number; body: unknown }> }
  >();
  // Tunables, overridable by env for operators and tests.
  private readonly faucetCooldownMs: number;
  private readonly faucetRecipientDailyMax: number;
  private readonly faucetGlobalDailyMax: number;
  private readonly faucetIdempotencyTtlMs: number;
  private readonly faucetAuditPath: string;
  private readonly txIndex: TxIndex;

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
    this.faucetCooldownMs = readEnvDuration("FAUCET_COOLDOWN_MS", 60_000);
    this.faucetRecipientDailyMax = readEnvInt("FAUCET_RECIPIENT_DAILY_MAX", 3);
    this.faucetGlobalDailyMax = readEnvInt("FAUCET_GLOBAL_DAILY_MAX", 5000);
    this.faucetIdempotencyTtlMs = readEnvDuration("FAUCET_IDEMPOTENCY_TTL_MS", 86_400_000);
    this.faucetPruneOptions = {
      idempotencyTtlMs: this.faucetIdempotencyTtlMs,
      recipientWindowMs: FAUCET_DAY_MS,
      globalWindowMs: FAUCET_DAY_MS,
    };
    this.faucetStatePath = `${config.dataDir}/faucet-state.json`;
    this.faucetStateStore = new FaucetStateStore(this.faucetStatePath);
    this.faucetStateData = this.faucetStateStore.load(Date.now(), this.faucetPruneOptions);
    this.txIndex = new TxIndex(chain, `${config.dataDir}/tx-index.json`);
    this.quoteService =
      deps.quoteService ??
      (config.fiat.enabled
        ? createQuoteService(config.fiat, {
            log: this.log,
            metrics: this.quoteMetrics,
            fees: config.fees,
          })
        : null);
    this.quoteGuard =
      deps.quoteGuard ??
      new QuoteGuard({
        maxRequestsPerWindow: config.fiat.rateLimitPerMinute,
        maxConcurrent: config.fiat.maxConcurrentQuotes,
        requestTimeoutMs: config.fiat.requestTimeoutMs,
        maxUrlLength: config.fiat.maxUrlLength,
        statePath: `${config.dataDir}/quote-guard-state.json`,
        shared: createSharedRateLimiter("quote", this.log) ?? undefined,
        log: this.log,
      });
    this.sharedWriteLimiter = createSharedRateLimiter("write", this.log);
    this.sharedFaucetLimiter = createSharedRateLimiter("faucet", this.log);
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
    this.flushFaucetState();
    this.quoteGuard.close();
    this.sharedWriteLimiter?.close?.();
    this.sharedFaucetLimiter?.close?.();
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
      const explorerPath = this.chain.profile.explorerBasePath.replace(/\/+$/, "") || "/";
      if (
        method === "GET" &&
        (path === "/" ||
          path === "/index.html" ||
          path === explorerPath ||
          path === `${explorerPath}/index.html`)
      ) {
        this.sendHtml(
          response,
          renderExplorer({
            chainId: this.config.chainId,
            version: this.version,
            evmForkHeight: evmForkHeight(),
            profile: this.chain.profile,
            nativeCoin: this.chain.profile.nativeCoin,
          }),
        );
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
        this.sendJson(
          response,
          200,
          await loadLiquidityWallets(this.liquidityWalletsPath, { profile: this.chain.profile }),
        );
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
        const ip = clientIp(request);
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
          ip,
          (signal) =>
            service.quote(parseQuoteQuery(url.searchParams), {
              signal,
            }),
          controller.signal,
        );
        const mapped = quoteHttpResponse(outcome);
        this.quoteMetrics.record(outcome.ok ? "http_quote_ok" : "http_quote_failure");
        this.quoteMetrics.observe("http_quote_ms", Date.now() - started);
        const rateLimit = await this.quoteGuard.rateLimitStatus(ip);
        response.setHeader("x-ratelimit-limit", String(rateLimit.limit));
        response.setHeader("x-ratelimit-remaining", String(rateLimit.remaining));
        response.setHeader("x-ratelimit-reset", String(rateLimit.reset));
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
        this.sendJson(response, 200, this.accountDetails(address));
        return;
      }

      if (method === "GET" && path === "/api/search") {
        const query = (url.searchParams.get("q") ?? url.searchParams.get("query") ?? "").trim();
        if (!query) throw new ChainError("q is required", "bad_request");
        this.sendJson(response, 200, this.search(query));
        return;
      }

      const addressTransactionsMatch = /^\/api\/address\/([^/]+)\/transactions$/.exec(path);
      if (method === "GET" && addressTransactionsMatch) {
        const rawAddress = decodeURIComponent(addressTransactionsMatch[1]!);
        const address = normalizeChainAddress(rawAddress);
        if (!address || !isValidAddress(address)) throw new ChainError("invalid address", "bad_address");
        const limit = readLimit(url.searchParams.get("limit"), 20);
        const beforeRaw = url.searchParams.get("before");
        let before: number | undefined;
        if (beforeRaw !== null) {
          const value = Number(beforeRaw);
          if (!Number.isFinite(value) || value < 0) {
            throw new ChainError("before must be a non-negative millisecond timestamp", "bad_request");
          }
          before = value;
        }
        this.sendJson(response, 200, {
          address,
          transactions: this.txIndex.addressTransactions(address, limit, before),
        });
        return;
      }

      if (method === "POST" && path === "/api/tx") {
        const ip = clientIp(request);
        if (!(await this.checkWriteRateLimit(ip))) {
          throw new ChainError("rate limit exceeded", "rate_limited");
        }
        const body = await readJson(request);
        const nativeSymbol = this.chain.profile.nativeCoin.symbol;
        const tx = parseSignedTx(body, { nativeSymbol });
        const policy = this.chain.feePolicyAt(this.chain.height + 1);
        if (policy?.mode === "split") {
          const fee = BigInt(tx.fee);
          const minimum = minimumFeeForTransaction(tx, policy);
          if (fee < minimum) {
            const asset = tx.coin ?? nativeSymbol;
            throw new ChainError(
              `transaction fee ${fee} ${asset} is below the ${minimum} ${asset} minimum; ` +
                `send at least ${minimum} ${asset}`,
              "fee_below_minimum",
            );
          }
        }
        const entry = this.mempool.add(tx, this.chain.stateView, {
          feeInCoin: policy?.mode === "split",
        });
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
        const nativeCoin = this.chain.profile.nativeCoin;
        const amount =
          typeof body?.amount === "string"
            ? BigInt(body.amount)
            : 10n ** BigInt(Math.max(0, nativeCoin.decimals - 2));
        const fee = sendFeeForProfile(this.chain.profile, this.chain.height + 1);
        const ip = clientIp(request);

        // Idempotency: a client-supplied key (body or Idempotency-Key header)
        // makes a retried request return the original result instead of a
        // second dispense. The fingerprint covers the recipient and amount.
        const headerKey = request.headers["idempotency-key"];
        const rawKey = (Array.isArray(headerKey) ? headerKey[0] : headerKey) ??
          (typeof body?.idempotencyKey === "string" ? body.idempotencyKey : "");
        const idempotencyKey = String(rawKey).trim();
        if (idempotencyKey.length > 200) {
          throw new ChainError("idempotency key is too long", "bad_request");
        }
        const fingerprint = `${to}:${amount.toString()}`;
        if (idempotencyKey) {
          const now = Date.now();
          const existing = this.faucetStateData.idempotency[idempotencyKey];
          if (existing && now - existing.at < this.faucetIdempotencyTtlMs) {
            if (existing.fingerprint !== fingerprint) {
              throw new ChainError(
                "idempotency key was already used with a different recipient or amount",
                "idempotency_conflict",
              );
            }
            this.sendJson(response, existing.status, existing.body);
            return;
          }
          const inFlight = this.faucetInFlight.get(idempotencyKey);
          if (inFlight) {
            if (inFlight.fingerprint !== fingerprint) {
              throw new ChainError(
                "idempotency key was already used with a different recipient or amount",
                "idempotency_conflict",
              );
            }
            const replay = await inFlight.promise;
            this.sendJson(response, replay.status, replay.body);
            return;
          }
        }

        const dispense = async (): Promise<{ status: number; body: unknown }> => {
          // Abuse protection: per-IP rate limit (60 requests / minute).
          if (!(await this.checkFaucetRateLimit(ip))) {
            throw new ChainError("faucet rate limit exceeded", "rate_limited");
          }
          const now = Date.now();
          // Abuse protection: per-recipient cooldown.
          const last = this.faucetStateData.cooldowns[to];
          if (last !== undefined && now - last < this.faucetCooldownMs) {
            throw new ChainError("faucet cooldown active for this address", "faucet_cooldown");
          }
          // Anti-sybil: per-recipient and global daily dispense caps, across IPs.
          const recipientEntries = (this.faucetStateData.recipientDispenses[to] ?? []).filter(
            (t) => now - t < FAUCET_DAY_MS,
          );
          if (recipientEntries.length >= this.faucetRecipientDailyMax) {
            throw new ChainError("faucet daily limit reached for this address", "rate_limited");
          }
          const globalDispenses = this.faucetStateData.dispenseGlobal.filter(
            (t) => now - t < FAUCET_DAY_MS,
          );
          this.faucetStateData.dispenseGlobal = globalDispenses;
          if (globalDispenses.length >= this.faucetGlobalDailyMax) {
            throw new ChainError("faucet global daily limit reached", "rate_limited");
          }

          // Refill limits: per-IP and global, inside the 1 h window.
          const refillPerIpPerHour = 5;
          const refillGlobalPerHour = 20;
          const refillIpCooldownMs = 30_000;
          const refillGlobalCooldownMs = 10_000;
          const ipEntries = (this.faucetStateData.refillByIp[ip] ?? []).filter(
            (t) => now - t < FAUCET_REFILL_WINDOW_MS,
          );
          if (ipEntries.length === 0) delete this.faucetStateData.refillByIp[ip];
          else this.faucetStateData.refillByIp[ip] = ipEntries;
          if (ipEntries.length >= refillPerIpPerHour) {
            throw new ChainError("faucet refill limit exceeded for this IP", "rate_limited");
          }
          if (now - this.faucetStateData.lastGlobalRefill < refillGlobalCooldownMs) {
            throw new ChainError("faucet refill global cooldown active", "rate_limited");
          }
          const globalRefills = this.faucetStateData.refillGlobal.filter(
            (t) => now - t < FAUCET_REFILL_WINDOW_MS,
          );
          this.faucetStateData.refillGlobal = globalRefills;
          if (globalRefills.length >= refillGlobalPerHour) {
            throw new ChainError("faucet global refill limit exceeded", "rate_limited");
          }

          // One request can force at most ONE refill block.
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
            this.faucetStateData.refillByIp[ip] = ipEntries;
            globalRefills.push(now);
            this.faucetStateData.lastGlobalRefill = now;
            // Persist the refill before the balance check so a failed refill
            // still counts against the limits after a restart.
            this.flushFaucetState();
          }
          if (this.chain.stateView.balance(faucetAddress) < amount + fee) {
            throw new ChainError("faucet wallet is empty", "faucet_empty");
          }
          const tx = createTransaction(
            { to, amount, fee, nonce: this.chain.stateView.nonce(faucetAddress), timestamp: Date.now() },
            faucetKey,
            nativeCoin.symbol,
          );
          const entry = this.mempool.add(tx, this.chain.stateView);
          this.deps.onTransaction?.(tx);
          // Confirm immediately when a miner is available.
          try { await this.deps.mineOnce?.(); } catch { /* no miner; tx stays in mempool */ }
          const at = Date.now();
          this.faucetStateData.cooldowns[to] = at;
          recipientEntries.push(at);
          this.faucetStateData.recipientDispenses[to] = recipientEntries;
          globalDispenses.push(at);
          const payload = { accepted: true, hash: entry.hash, from: faucetAddress };
          if (idempotencyKey) {
            this.faucetStateData.idempotency[idempotencyKey] = {
              fingerprint,
              status: 202,
              body: payload,
              at,
            };
          }
          this.flushFaucetState();
          void this.appendFaucetAuditAsync({
            to,
            from: faucetAddress,
            amount: amount.toString(),
            hash: entry.hash,
            ip,
            ...(idempotencyKey ? { idempotencyKey } : {}),
          });
          return { status: 202, body: payload };
        };

        if (!idempotencyKey) {
          const result = await dispense();
          this.sendJson(response, result.status, result.body);
          return;
        }
        const promise = dispense();
        this.faucetInFlight.set(idempotencyKey, { fingerprint, promise });
        let result: { status: number; body: unknown };
        try {
          result = await promise;
        } finally {
          if (this.faucetInFlight.get(idempotencyKey)?.promise === promise) {
            this.faucetInFlight.delete(idempotencyKey);
          }
        }
        this.sendJson(response, result.status, result.body);
        return;
      }

      if (method === "POST" && path === "/api/mine") {
        const ip = clientIp(request);
        if (!(await this.checkWriteRateLimit(ip))) {
          throw new ChainError("rate limit exceeded", "rate_limited");
        }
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
      if (status === 429) {
        response.setHeader("retry-after", "60");
        const ip = clientIp(request);
        const rateLimit = await this.rateLimitStatusFor(path, ip);
        response.setHeader("x-ratelimit-limit", String(rateLimit.limit));
        response.setHeader("x-ratelimit-remaining", "0");
        response.setHeader("x-ratelimit-reset", String(rateLimit.reset));
        this.quoteMetrics.record("rate_limited");
        this.maybeAlertRateLimit(ip, errorMessage(error));
      }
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
    const nativeCoin = this.chain.profile.nativeCoin;
    return {
      coins: [
        {
          symbol: nativeCoin.symbol,
          name: nativeCoin.name,
          decimals: nativeCoin.decimals,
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

  private accountDetails(address: string): Record<string, unknown> {
    const coins: Record<string, string> = {};
    for (const [symbol, amount] of Object.entries(this.chain.stateView.coinsOf(address))) {
      coins[symbol] = amount.toString();
    }
    const native = this.chain.profile.nativeCoin;
    return {
      ...this.chain.account(address),
      address,
      coins,
      chainId: this.config.chainId,
      nativeSymbol: native.symbol,
      nativeName: native.name,
      nativeDecimals: native.decimals,
    };
  }

  /**
   * One search entry point for a height, block hash, transaction hash, or
   * address (fl… or 0x…). Addresses also return their recent indexed history.
   */
  private search(raw: string): Record<string, unknown> {
    const query = raw.trim();
    if (/^\d+$/.test(query)) {
      return { query, type: "block", result: this.block(query) };
    }
    const address = normalizeChainAddress(query);
    if (address && isValidAddress(address)) {
      return {
        query,
        type: "address",
        result: {
          ...this.accountDetails(address),
          transactions: this.txIndex.addressTransactions(address, 20),
        },
      };
    }
    const indexed = this.txIndex.findByHash(query);
    if (indexed) {
      return { query, type: "transaction", result: this.txIndex.toHistoryEntry(indexed) };
    }
    const isHash = /^0x[0-9a-fA-F]{64}$/.test(query) || /^[0-9a-fA-F]{64}$/.test(query);
    if (isHash) {
      const hash = query.startsWith("0x") || query.startsWith("0X") ? query.slice(2).toLowerCase() : query.toLowerCase();
      if (this.chain.transaction(hash) || this.mempool.get(hash)) {
        return { query, type: "transaction", result: this.transaction(hash) };
      }
      if (this.chain.blockByHash(hash)) {
        return { query, type: "block", result: this.block(hash) };
      }
    }
    throw new ChainError(`no block, transaction or account matches ${query}`, "not_found");
  }

  // -------------------------------------------------------------------------
  // faucet helpers

  private async checkFaucetRateLimit(ip: string): Promise<boolean> {
    if (this.sharedFaucetLimiter) {
      try {
        const decision = await this.sharedFaucetLimiter.hit(ip, FAUCET_RATE_LIMIT, FAUCET_WINDOW_MS);
        this.sharedLimitWarned = false;
        return decision.allowed;
      } catch (error) {
        this.warnSharedLimiter(error);
      }
    }
    return this.checkLocalFaucetRateLimit(ip);
  }

  private checkLocalFaucetRateLimit(ip: string): boolean {
    const now = Date.now();
    const entries = (this.faucetStateData.rateLimits[ip] ?? []).filter(
      (t) => now - t < FAUCET_WINDOW_MS,
    );
    if (entries.length >= FAUCET_RATE_LIMIT) {
      this.faucetStateData.rateLimits[ip] = entries;
      this.scheduleFaucetStateSave();
      return false;
    }
    entries.push(now);
    this.faucetStateData.rateLimits[ip] = entries;
    this.scheduleFaucetStateSave();
    return true;
  }

  private async checkWriteRateLimit(ip: string): Promise<boolean> {
    if (this.sharedWriteLimiter) {
      try {
        const decision = await this.sharedWriteLimiter.hit(ip, WRITE_RATE_LIMIT, FAUCET_WINDOW_MS);
        this.sharedLimitWarned = false;
        return decision.allowed;
      } catch (error) {
        this.warnSharedLimiter(error);
      }
    }
    return this.checkLocalWriteRateLimit(ip);
  }

  private checkLocalWriteRateLimit(ip: string): boolean {
    const now = Date.now();
    const entries = (this.faucetStateData.writeRateLimits[ip] ?? []).filter(
      (t) => now - t < FAUCET_WINDOW_MS,
    );
    if (entries.length >= WRITE_RATE_LIMIT) {
      this.faucetStateData.writeRateLimits[ip] = entries;
      this.scheduleFaucetStateSave();
      return false;
    }
    entries.push(now);
    this.faucetStateData.writeRateLimits[ip] = entries;
    this.scheduleFaucetStateSave();
    return true;
  }

  private async rateLimitStatusFor(path: string, ip: string): Promise<RateLimitStatus> {
    if (path === "/api/fiat/quote") return this.quoteGuard.rateLimitStatus(ip);
    const faucet = path === "/api/faucet";
    const shared = faucet ? this.sharedFaucetLimiter : this.sharedWriteLimiter;
    const limit = faucet ? FAUCET_RATE_LIMIT : WRITE_RATE_LIMIT;
    if (shared) {
      try {
        const status = await shared.peek(ip, limit, FAUCET_WINDOW_MS);
        this.sharedLimitWarned = false;
        return status;
      } catch (error) {
        this.warnSharedLimiter(error);
      }
    }
    return this.windowRateLimitStatus(
      ip,
      faucet ? this.faucetStateData.rateLimits : this.faucetStateData.writeRateLimits,
      limit,
    );
  }

  private warnSharedLimiter(error: unknown): void {
    if (this.sharedLimitWarned) return;
    this.sharedLimitWarned = true;
    this.log.warn("shared rate limit unavailable; using local write limits", {
      error: errorMessage(error),
    });
  }

  private windowRateLimitStatus(
    ip: string,
    entriesByIp: Record<string, number[]>,
    limit: number,
  ): { limit: number; remaining: number; reset: number } {
    const now = Date.now();
    const entries = (entriesByIp[ip] ?? []).filter((t) => now - t < FAUCET_WINDOW_MS);
    const oldest = entries[0];
    return {
      limit,
      remaining: Math.max(0, limit - entries.length),
      reset: Math.ceil(
        (oldest === undefined ? now + FAUCET_WINDOW_MS : oldest + FAUCET_WINDOW_MS) / 1000,
      ),
    };
  }

  /** Best-effort webhook alert for a rate-limited client, with a cooldown. */
  private maybeAlertRateLimit(client: string, reason: string): void {
    const webhook = process.env.ALERT_WEBHOOK_URL;
    if (!webhook) return;
    const now = Date.now();
    if (now - this.lastRateLimitAlertAt < 300_000) return;
    this.lastRateLimitAlertAt = now;
    void fetch(webhook, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        text: `Loveriver rate limit: client ${client} was limited (${reason})`,
        client,
        reason,
        at: new Date(now).toISOString(),
      }),
      signal: AbortSignal.timeout(5_000),
    }).catch(() => {
      /* alerts must never break a request */
    });
  }

  /** Debounced write of the faucet state. `stop()` flushes immediately. */
  private scheduleFaucetStateSave(): void {
    this.faucetStateDirty = true;
    if (this.faucetSaveTimer) return;
    this.faucetSaveTimer = setTimeout(() => {
      this.faucetSaveTimer = null;
      this.flushFaucetState();
    }, 250);
    this.faucetSaveTimer.unref?.();
  }

  /** Writes the faucet state now when it has unsaved changes. */
  private flushFaucetState(): void {
    if (this.faucetSaveTimer) {
      clearTimeout(this.faucetSaveTimer);
      this.faucetSaveTimer = null;
    }
    if (!this.faucetStateDirty) return;
    try {
      this.faucetStateStore.save(this.faucetStateData, Date.now(), this.faucetPruneOptions);
      this.faucetStateDirty = false;
    } catch (error) {
      this.log.warn("could not persist faucet state", {
        path: this.faucetStatePath,
        reason: errorMessage(error),
      });
    }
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
  if (code === "idempotency_conflict") return 409;
  if (code === "timeout") return 504;
  if (code === "internal_error") return 500;
  return 400;
}

function corsHeaders(): Record<string, string> {
  return {
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "GET, POST, OPTIONS",
    "access-control-allow-headers": "content-type,idempotency-key",
    "access-control-expose-headers": "x-request-id, retry-after, x-ratelimit-limit, x-ratelimit-remaining, x-ratelimit-reset",
  };
}

function readEnvInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) return fallback;
  return value;
}

function readEnvDuration(name: string, fallback: number): number {
  return readEnvInt(name, fallback);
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
