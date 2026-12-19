/**
 * HTTP API.
 *
 * Read endpoints are public and cacheable by nobody (no-store): this is live
 * chain data, and a stale height is worse than no answer. Writes to chain
 * state are a signed transaction or a single mining round when the operator
 * opted in with `rpc.mineEnabled`. The AUD liquidity routes record external
 * backing and collected fees only; they never issue AUD or change chain state.
 * Placement and fee settlement need an operator flag or an operator token,
 * while the liquidity summary and move quotes stay public.
 */

import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { AdvisorDailyBudgetStore } from "./advisor-budget.ts";
import { createAiAdvisor } from "./advisor.mjs";
import type { AiAdvisor } from "./advisor.mjs";
import { createXeAudValuationClient, parseAudInflationBps } from "./aud-coin.ts";
import type { AudCoinValuation } from "./aud-coin.ts";
import { AudLiquidityLedger, parseAudAmount, parseAudCents } from "./aud-liquidity.ts";
import type { Chain, BlockSummary } from "./chain.ts";
import type { ChainConfig } from "./config.ts";
import { isValidAddress } from "./crypto.ts";
import { ChainError, errorCode, errorMessage } from "./errors.ts";
import { renderExplorer } from "./explorer.ts";
import { loggerFor } from "./log.ts";
import type { Logger } from "./log.ts";
import type { Mempool } from "./mempool.ts";
import { createOrdiscanRpcClient } from "./ordiscan-rpc.ts";
import type { OrdiscanRpcClient } from "./ordiscan-rpc.ts";
import {
  ORDISCAN_CATALOG,
  ORDISCAN_RARITY_COLORS,
  ORDISCAN_UNIT_MAX_STRING,
  OrdiscanLedger,
  renderOrdiscanMovementSvg,
} from "./ordiscan.ts";
import type { P2P } from "./p2p.ts";
import { QuoteGuard } from "./quote-guard.ts";
import { quoteHttpResponse } from "./quote-http.ts";
import { QuoteMetrics } from "./quote-metrics.ts";
import { createQuoteService } from "./quote-service.ts";
import type { QuoteService } from "./quote-service.ts";
import { parseQuoteQuery } from "./quote-request.ts";
import { parseSignedTx, txHash } from "./tx.ts";
import { upgradePlannerStatus } from "./upgrade-planner.ts";
import type { Block, SignedTx } from "./types.ts";

const MAX_BODY_BYTES = 256 * 1024;
const ADVISOR_RATE_LIMIT_MAX = 10;
const ADVISOR_RATE_LIMIT_WINDOW_MS = 60_000;
const ADVISOR_DAILY_BUDGET_DEFAULT = 200;

export interface RpcDeps {
  onTransaction?: (tx: SignedTx) => void;
  mineOnce?: () => Promise<Block | null>;
  /** read-only view of the local miner; null when no miner key is configured */
  minerStatus?: () => { running: boolean; address: string } | null;
  /** injected by tests or a caller that supplies its own venues */
  quoteService?: QuoteService;
  /** injected by tests to exercise the public quote limits */
  quoteGuard?: QuoteGuard;
  /** external AUD backing and trade-liquidity ledger */
  liquidity?: AudLiquidityLedger;
  /** read-only XE.com AUD/USDC valuation; default reads XE_API_KEY from the environment */
  audValuation?: AudCoinValuation;
  /** shared secret for operator-only routes; default from CHAIN_OPERATOR_TOKEN */
  operatorToken?: string;
  /** shared AI advisor; default reads AI_API_KEY from the environment */
  advisor?: AiAdvisor;
  /** maximum advisor POST requests per UTC day; default reads AI_DAILY_BUDGET or 200 */
  advisorDailyBudget?: number;
  /** injected budget store; default loads from the node data directory */
  advisorBudget?: AdvisorDailyBudgetStore;
  /** internal Ordiscan catalog and wallet/shard ledger */
  ordiscan?: OrdiscanLedger;
  /** read-only Ordiscan Ordinals / Electrs JSON-RPC gateway */
  ordiscanRpc?: OrdiscanRpcClient;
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
  private readonly liquidity: AudLiquidityLedger;
  private readonly audValuation: AudCoinValuation;
  private readonly operatorToken: string | null;
  private readonly advisor: AiAdvisor;
  private readonly advisorDailyBudget: number;
  private readonly advisorBudget: AdvisorDailyBudgetStore;
  private readonly ordiscan: OrdiscanLedger;
  private readonly ordiscanRpc: OrdiscanRpcClient;
  private readonly advisorRate = new Map<string, { start: number; count: number }>();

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
    this.liquidity = deps.liquidity ?? new AudLiquidityLedger();
    this.audValuation = deps.audValuation ?? createXeAudValuationClient(process.env);
    const operatorToken = deps.operatorToken?.trim();
    this.operatorToken = operatorToken ? operatorToken : null;
    this.advisor = deps.advisor ?? createAiAdvisor();
    this.advisorDailyBudget = parseAdvisorDailyBudget(
      deps.advisorDailyBudget !== undefined ? deps.advisorDailyBudget : process.env.AI_DAILY_BUDGET,
    );
    this.advisorBudget = deps.advisorBudget ?? new AdvisorDailyBudgetStore(config.dataDir);
    this.ordiscan = deps.ordiscan ?? new OrdiscanLedger();
    this.ordiscanRpc = deps.ordiscanRpc ?? createOrdiscanRpcClient(process.env);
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
    await this.advisorBudget.load();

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
      liquidityPlaceEnabled: this.config.rpc.liquidityPlaceEnabled,
      advisorEnabled: this.config.rpc.advisorEnabled,
      ordiscanEnabled: this.config.rpc.ordiscanEnabled,
      operatorTokenConfigured: this.operatorToken !== null,
      advisorDailyBudget: this.advisorDailyBudget,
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
      if (method === "GET" && path === "/api/upgrade") {
        this.sendJson(response, 200, {
          ok: true,
          version: this.version,
          height: this.chain.height,
          upgrade: upgradePlannerStatus(),
        });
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
      if (method === "GET" && path === "/api/accounts") {
        const limit = readLimit(url.searchParams.get("limit"), 50);
        this.sendJson(response, 200, { accounts: this.chain.stateView.topAccounts(limit) });
        return;
      }
      if (method === "GET" && path === "/api/peers") {
        this.sendJson(response, 200, { nodeId: this.p2p.nodeId, peers: this.p2p.peers() });
        return;
      }
      if (method === "GET" && path === "/api/liquidity") {
        this.sendJson(response, 200, this.liquidity.publicSummary());
        return;
      }
      if (path === "/api/liquidity/aud-coin" && method !== "GET") {
        this.sendJson(
          response,
          405,
          {
            error: "method not allowed: /api/liquidity/aud-coin is quote-only and does not support USDC redemption",
            code: "method_not_allowed",
          },
          { allow: "GET" },
        );
        return;
      }
      if (method === "GET" && path === "/api/liquidity/aud-coin") {
        const aud = url.searchParams.get("aud");
        const audCents = url.searchParams.get("audCents");
        if (aud !== null && audCents !== null) {
          throw new ChainError("use aud or audCents, not both", "bad_request");
        }
        const amountCents =
          aud !== null
            ? parseAudAmount(aud)
            : audCents !== null
              ? parseAudCents(audCents)
              : parseAudCents(this.liquidity.publicSummary().audCents);
        const inflationBps = parseAudInflationBps(url.searchParams.get("inflationBps") ?? 0);
        this.sendJson(response, 200, await this.audValuation.quote(amountCents, inflationBps));
        return;
      }
      if (method === "GET" && path === "/api/ai/advisor") {
        this.sendJson(response, 200, {
          ok: true,
          ...this.advisor.status(),
          dailyBudget: this.advisorDailyBudget,
        });
        return;
      }
      if (method === "GET" && path === "/api/ordiscan") {
        this.sendJson(response, 200, { ok: true, ...this.ordiscan.summary() });
        return;
      }
      if (method === "GET" && path === "/api/ordiscan/catalog") {
        this.sendJson(response, 200, {
          ok: true,
          catalog: ORDISCAN_CATALOG,
          rarityColors: ORDISCAN_RARITY_COLORS,
          unitMax: ORDISCAN_UNIT_MAX_STRING,
        });
        return;
      }
      if (
        method === "GET" &&
        (path === "/api/ordiscan/preview.svg" || path === "/api/ordiscan/movement.svg")
      ) {
        this.sendSvg(response, renderOrdiscanMovementSvg());
        return;
      }
      if (method === "GET" && path === "/api/ordiscan/rpc") {
        this.sendJson(response, 200, { ok: true, ...this.ordiscanRpc.status() });
        return;
      }
      if (method === "GET" && path === "/api/ordiscan/wallets") {
        const summary = this.ordiscan.summary();
        this.sendJson(response, 200, {
          ok: true,
          wallets: summary.wallets,
          walletLimit: summary.walletLimit,
          walletsTruncated: summary.walletsTruncated,
          totals: summary.totals,
          rules: summary.rules,
        });
        return;
      }
      const ordiscanWalletMatch = /^\/api\/ordiscan\/wallets\/([^/]+)$/.exec(path);
      if (method === "GET" && ordiscanWalletMatch) {
        const address = decodeURIComponent(ordiscanWalletMatch[1]!);
        const wallet = this.ordiscan.wallet(address);
        if (!wallet) throw new ChainError("Ordiscan wallet not found", "not_found");
        this.sendJson(response, 200, { ok: true, wallet });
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
        const address = decodeURIComponent(accountMatch[1]!);
        if (!isValidAddress(address)) throw new ChainError("invalid address", "bad_address");
        this.sendJson(response, 200, {
          ...this.chain.account(address),
          chainId: this.config.chainId,
        });
        return;
      }

      if (method === "POST" && path === "/api/liquidity/place") {
        this.requireOperatorAccess(request, {
          enabled: this.config.rpc.liquidityPlaceEnabled,
          action: "AUD liquidity placement",
          disabledCode: "liquidity_place_disabled",
          disabledMessage:
            "AUD liquidity placement is disabled on this node; set rpc.liquidityPlaceEnabled or CHAIN_RPC_LIQUIDITY_PLACE=1, or set CHAIN_OPERATOR_TOKEN",
        });
        const body = readBodyObject(await readJson(request));
        const audCents = body.audCents !== undefined
          ? parseAudCents(body.audCents)
          : parseAudAmount(body.aud);
        const result = await this.liquidity.place(audCents);
        this.sendJson(response, 200, { ok: true, ...result });
        return;
      }
      if (method === "POST" && path === "/api/liquidity/settle-fee") {
        this.requireOperatorAccess(request, {
          enabled: this.config.rpc.liquidityPlaceEnabled,
          action: "AUD fee settlement",
          disabledCode: "liquidity_settle_disabled",
          disabledMessage:
            "AUD fee settlement is disabled on this node; set rpc.liquidityPlaceEnabled or CHAIN_RPC_LIQUIDITY_PLACE=1, or set CHAIN_OPERATOR_TOKEN",
        });
        const body = readBodyObject(await readJson(request));
        const tradeCents = body.tradeCents !== undefined ? body.tradeCents : body.audCents;
        const reference = body.reference !== undefined ? body.reference : body.paymentReference;
        const result = await this.liquidity.settleMoveFee(body.from, body.to, tradeCents, reference);
        this.sendJson(response, 200, { ok: true, ...result });
        return;
      }
      if (method === "POST" && path === "/api/liquidity/move-quote") {
        const body = readBodyObject(await readJson(request));
        const tradeCents = body.tradeCents !== undefined ? body.tradeCents : body.audCents;
        const quote = this.liquidity.quoteMove(body.from, body.to, tradeCents);
        this.sendJson(response, 200, { ok: true, ...quote });
        return;
      }
      if (method === "POST" && path === "/api/ordiscan/rpc") {
        const body = readBodyObject(await readJson(request));
        const methodName = typeof body.method === "string" ? body.method.trim() : "";
        const result = await this.ordiscanRpc.call(
          methodName,
          body.params === undefined ? [] : body.params,
        );
        this.sendJson(response, 200, {
          ok: true,
          jsonrpc: "2.0",
          id: body.id === undefined ? 1 : body.id,
          method: methodName,
          result,
        });
        return;
      }
      if (
        method === "POST" &&
        (path === "/api/ordiscan/wallets" ||
          path === "/api/ordiscan/place" ||
          path === "/api/ordiscan/place-shards")
      ) {
        this.requireOperatorAccess(request, {
          enabled: this.config.rpc.ordiscanEnabled,
          action: "Ordiscan wallet writes",
          disabledCode: "ordiscan_disabled",
          disabledMessage:
            "Ordiscan wallet writes are disabled on this node; set rpc.ordiscanEnabled or CHAIN_RPC_ORDISCAN=1, or set CHAIN_OPERATOR_TOKEN",
        });
        const body = readBodyObject(await readJson(request));
        const address = body.address !== undefined ? body.address : body.wallet;
        if (path === "/api/ordiscan/wallets") {
          const result = await this.ordiscan.registerWallet(address);
          this.sendJson(response, 200, { ok: true, ...result });
          return;
        }
        if (path === "/api/ordiscan/place") {
          const result = await this.ordiscan.placeCurrency(address, body.currency, body.amount);
          this.sendJson(response, 200, { ok: true, ...result });
          return;
        }
        const shardId = body.shardId !== undefined ? body.shardId : body.shard;
        const particles = body.particles !== undefined ? body.particles : body.amount;
        const result = await this.ordiscan.placeShards(address, shardId, particles);
        this.sendJson(response, 200, { ok: true, ...result });
        return;
      }

      if (method === "POST" && path === "/api/ai/advisor") {
        this.requireOperatorAccess(request, {
          enabled: this.config.rpc.advisorEnabled,
          action: "AI advisor requests",
          disabledCode: "advisor_disabled",
          disabledMessage:
            "AI advisor requests are disabled on this node; set rpc.advisorEnabled or CHAIN_RPC_ADVISOR=1, or set CHAIN_OPERATOR_TOKEN",
        });
        this.checkAdvisorRate(request);
        await this.checkAdvisorBudget();
        const body = readBodyObject(await readJson(request));
        const asOf = new Date().toISOString();
        const context = {
          service: "Loveriver Entangle RPC",
          asOf,
          chain: this.chain.status(),
          mempool: { size: this.mempool.size },
          liquidity: this.liquidity.publicSummary(),
          ordiscan: this.ordiscan.summary(),
        };
        const answer = await this.advisor.ask(
          typeof body.question === "string" ? body.question : "",
          context,
        );
        this.sendJson(response, 200, {
          ok: true,
          ...answer,
          snapshotTimes: {
            chainAt: new Date(this.chain.tip.header.timestamp).toISOString(),
            liquidityAt: asOf,
          },
        });
        return;
      }

      if (method === "POST" && path === "/api/tx") {
        const body = await readJson(request);
        const tx = parseSignedTx(body);
        const entry = this.mempool.add(tx, this.chain.stateView);
        this.deps.onTransaction?.(tx);
        this.sendJson(response, 202, { accepted: true, hash: entry.hash });
        return;
      }

      if (method === "POST" && path === "/api/mine") {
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
      const payload: Record<string, unknown> = { error: errorMessage(error), code: errorCode(error) };
      const headers: Record<string, string> = {};
      if (error instanceof AdvisorBudgetError) {
        payload.retryAfter = error.retryAfter;
        payload.resetsAt = error.resetsAt;
        headers["retry-after"] = String(error.retryAfter);
      }
      this.sendJson(response, status, payload, headers);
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
  // responses

  private requireOperatorAccess(
    request: IncomingMessage,
    options: {
      enabled: boolean;
      action: string;
      disabledCode: string;
      disabledMessage: string;
    },
  ): void {
    if (this.operatorToken !== null) {
      if (!operatorTokenMatches(request, this.operatorToken)) {
        throw new ChainError(
          `a valid operator token is required for ${options.action}`,
          "operator_auth_required",
        );
      }
      return;
    }
    if (!options.enabled) {
      throw new ChainError(options.disabledMessage, options.disabledCode);
    }
  }

  private checkAdvisorRate(request: IncomingMessage): void {
    const client = request.socket.remoteAddress ?? "unknown";
    const now = Date.now();
    const bucket = this.advisorRate.get(client);
    if (!bucket || now - bucket.start >= ADVISOR_RATE_LIMIT_WINDOW_MS) {
      this.advisorRate.set(client, { start: now, count: 1 });
      if (this.advisorRate.size > 1_000) {
        for (const [key, entry] of this.advisorRate) {
          if (now - entry.start >= ADVISOR_RATE_LIMIT_WINDOW_MS) this.advisorRate.delete(key);
        }
      }
      return;
    }
    if (bucket.count >= ADVISOR_RATE_LIMIT_MAX) {
      throw new ChainError("too many AI advisor requests; try again later", "rate_limited");
    }
    bucket.count += 1;
  }

  private async checkAdvisorBudget(): Promise<void> {
    const now = Date.now();
    const day = new Date(now).toISOString().slice(0, 10);
    const reservation = await this.advisorBudget.reserve(day, this.advisorDailyBudget);
    if (!reservation.allowed) {
      const resetMs = Date.parse(`${day}T00:00:00.000Z`) + 86_400_000;
      const retryAfter = Math.max(1, Math.ceil((resetMs - now) / 1000));
      throw new AdvisorBudgetError(retryAfter, new Date(resetMs).toISOString());
    }
  }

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

  private sendSvg(response: ServerResponse, svg: string): void {
    const body = Buffer.from(svg, "utf8");
    response.writeHead(200, {
      ...corsHeaders(),
      "content-type": "image/svg+xml; charset=utf-8",
      "content-length": String(body.length),
      "cache-control": "public, max-age=60",
      "x-content-type-options": "nosniff",
    });
    response.end(body);
  }

  private sendJson(
    response: ServerResponse,
    status: number,
    payload: unknown,
    extraHeaders: Record<string, string> = {},
  ): void {
    const body = Buffer.from(`${JSON.stringify(payload)}\n`, "utf8");
    response.writeHead(status, {
      ...corsHeaders(),
      ...extraHeaders,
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

class AdvisorBudgetError extends ChainError {
  readonly retryAfter: number;
  readonly resetsAt: string;

  constructor(retryAfter: number, resetsAt: string) {
    super(
      "The AI advisor has reached its daily budget. Try again tomorrow (UTC).",
      "advisor_daily_budget",
    );
    this.name = "AdvisorBudgetError";
    this.retryAfter = retryAfter;
    this.resetsAt = resetsAt;
  }
}

function parseAdvisorDailyBudget(raw: unknown): number {
  const parsed = typeof raw === "number" ? raw : Number(String(raw ?? "").trim());
  return Number.isInteger(parsed) && parsed > 0 ? parsed : ADVISOR_DAILY_BUDGET_DEFAULT;
}

function errorStatus(error: unknown): number {
  const code = errorCode(error);
  if (code === "not_found") return 404;
  if (code === "operator_auth_required") return 401;
  if (code === "settlement_reference_conflict" || code === "settlement_reference_index_full") return 409;
  if (
    code === "liquidity_place_disabled" ||
    code === "liquidity_settle_disabled" ||
    code === "advisor_disabled" ||
    code === "ordiscan_disabled" ||
    code === "mining_disabled" ||
    code === "no_miner"
  ) {
    return 403;
  }
  if (code === "advisor_not_configured" || code === "xe_not_configured") return 503;
  if (
    code === "advisor_upstream" ||
    code === "advisor_empty" ||
    code === "xe_unavailable" ||
    code === "xe_auth_failed" ||
    code === "ordiscan_rpc_unreachable" ||
    code === "ordiscan_rpc_bad_response" ||
    code === "ordiscan_rpc_unauthorized" ||
    code === "ordiscan_rpc_error"
  ) {
    return 502;
  }
  if (code === "ordiscan_rpc_rate_limited") return 429;
  if (code === "ordiscan_rpc_timeout") return 504;
  if (
    code === "bad_liquidity_state" ||
    code === "liquidity_store_failed" ||
    code === "bad_advisor_budget_state" ||
    code === "advisor_budget_store_failed" ||
    code === "bad_ordiscan_state" ||
    code === "ordiscan_store_failed"
  ) {
    return 500;
  }
  if (code === "rate_limited" || code === "advisor_daily_budget") return 429;
  if (code === "timeout") return 504;
  if (code === "internal_error") return 500;
  return 400;
}

function corsHeaders(): Record<string, string> {
  return {
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "GET, POST, OPTIONS",
    "access-control-allow-headers": "content-type, authorization, x-operator-token",
    "access-control-expose-headers": "x-request-id",
  };
}

function readOperatorToken(request: IncomingMessage): string | null {
  const direct = request.headers["x-operator-token"];
  if (typeof direct === "string" && direct.trim().length > 0) return direct.trim();
  const header = request.headers.authorization;
  const match = typeof header === "string" ? /^Bearer\s+(.+)$/i.exec(header.trim()) : null;
  const token = match?.[1]?.trim();
  return token ? token : null;
}

function operatorTokenMatches(request: IncomingMessage, expected: string): boolean {
  const provided = readOperatorToken(request);
  if (provided === null) return false;
  const digest = (value: string) => createHash("sha256").update(value, "utf8").digest();
  return timingSafeEqual(digest(provided), digest(expected));
}

function readBodyObject(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ChainError("request body must be a JSON object", "bad_request");
  }
  return value as Record<string, unknown>;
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
