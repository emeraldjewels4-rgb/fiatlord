/**
 * A running node: chain + mempool + peer network + HTTP API + optional miner,
 * started and stopped as one unit.
 */

import { Chain } from "./chain.ts";
import { loadConfig, resolveConfigPath } from "./config.ts";
import type { ChainConfig } from "./config.ts";
import { classifyConfigChanges, watchConfigFile } from "./config-watch.ts";
import type { ConfigWatcher } from "./config-watch.ts";
import { randomId } from "./crypto.ts";
import { ChainError, errorMessage } from "./errors.ts";
import { EvmRpcServer } from "./evm-rpc.ts";
import { loggerFor } from "./log.ts";
import type { Logger } from "./log.ts";
import { Mempool } from "./mempool.ts";
import { Miner } from "./miner.ts";
import { P2P } from "./p2p.ts";
import type { QuoteMetrics } from "./quote-metrics.ts";
import type { QuoteService } from "./quote-service.ts";
import { RpcServer } from "./rpc.ts";
import { BlockStore } from "./store.ts";
import { resolveMinerKey } from "./wallet.ts";

export interface NodeOptions {
  config?: ChainConfig;
  configPath?: string;
  /** force mining on/off; leave undefined to follow config.mining.enabled */
  mine?: boolean;
  /** override config.mining.minerKey */
  minerKey?: string;
  nodeId?: string;
  log?: Logger;
  version?: string;
  /** override the configured fiat price source; tests and custom deployments use it */
  quoteService?: QuoteService;
  /** share quote counters with an injected service or an external collector */
  metrics?: QuoteMetrics;
  /** public trade-liquidity wallet list; default reads keys/generated/drughub-9999/liquidity-wallets.json */
  liquidityWalletsPath?: string;
  /** poll the config file and apply safe changes while running */
  watchConfig?: boolean;
  /** config file polling interval in milliseconds (tests use a short one) */
  configWatchIntervalMs?: number;
}

/** Result of a runtime config reload: what was applied and what needs a restart. */
export interface ConfigReloadSummary {
  ok: boolean;
  applied: string[];
  ignored: string[];
  error?: string;
  at: string;
}

export interface RunningNode {
  config: ChainConfig;
  chain: Chain;
  mempool: Mempool;
  p2p: P2P;
  rpc: RpcServer;
  evmRpc: EvmRpcServer | null;
  miner: Miner | null;
  ports: { p2p: number; rpc: number; evmRpc: number | null };
  /**
   * Reload local-only settings (faucet key, mining switch/key) from the config
   * file or a supplied config. Consensus and network fields are refused and
   * returned in `ignored`. Never throws; errors come back as `ok: false`.
   */
  reloadConfig(source?: ChainConfig | string): Promise<ConfigReloadSummary>;
  stop(): Promise<void>;
}

export async function startNode(options: NodeOptions = {}): Promise<RunningNode> {
  const config = options.config ?? loadConfig(options.configPath);
  const configPath = options.config ? options.configPath : resolveConfigPath(options.configPath);
  if (options.minerKey) config.mining.minerKey = options.minerKey;

  const log = options.log ?? loggerFor("node");
  const chainLog = log.child("chain");
  const store = new BlockStore(config.dataDir, (repair) =>
    chainLog.warn("repaired the block store", {
      bytes: repair.bytes,
      duplicateBlocks: repair.duplicateBlocks,
      tornFinalLine: repair.tornFinalLine,
    }),
  );
  await store.init();

  const chain = await Chain.open(config, { store, log: chainLog });

  const nodeId = await resolveNodeId(store, options.nodeId);
  const mempool = new Mempool(config.mempool.maxTransactions);
  const p2p = new P2P({ chain, mempool, config, nodeId, log: log.child("p2p") });

  // `options.mine` and `options.minerKey` are command-line overrides. A config
  // reload must not undo them, so changes to those fields are reported as
  // ignored while a lock is held.
  const lockMiningEnabled = options.mine !== undefined;
  const lockMinerKey = options.minerKey !== undefined;
  let miningEnabled = options.mine ?? config.mining.enabled;
  const smartMining = process.env.CHAIN_MINE_SMART === "1" || process.env.CHAIN_MINE_SMART === "true";
  let miner: Miner | null = null;

  const buildMiner = (minerKey: string): Miner => {
    const identity = resolveMinerKey({
      ...config,
      mining: { ...config.mining, minerKey },
    });
    if (!identity) {
      throw new ChainError(
        "mining is enabled but mining.minerKey is not set (use --key or CHAIN_MINER_KEY)",
        "no_miner_key",
      );
    }
    return new Miner(chain, mempool, identity.address, {
      log: log.child("miner"),
      onBlock: (block) => p2p.broadcastBlock(block),
      smart: smartMining,
    });
  };

  // A key is enough to build a miner (so POST /api/mine works); `mining.enabled`
  // decides if it mines continuously.
  if (miningEnabled || config.mining.minerKey !== null) {
    miner = buildMiner(config.mining.minerKey ?? "");
  }

  const rpc = new RpcServer(chain, mempool, p2p, config, {
    log: log.child("rpc"),
    version: options.version,
    quoteService: options.quoteService,
    metrics: options.metrics,
    liquidityWalletsPath: options.liquidityWalletsPath ?? process.env.CHAIN_LIQUIDITY_WALLETS_PATH,
    onTransaction: (tx) => p2p.broadcastTransaction(tx),
    mineOnce: async () => {
      if (!miner) throw new ChainError("this node has no miner configured", "no_miner");
      return miner.mineOnce();
    },
    minerStatus: () =>
      miner ? { running: miner.mining, address: miner.minerAddress } : null,
  });

  const evmRpc = config.evm.enabled
    ? new EvmRpcServer(chain, mempool, config, {
        log: log.child("evm-rpc"),
        version: options.version,
        peerCount: () => p2p.peerCount,
        onEvmTransaction: (raw) => p2p.broadcastEvmTransaction(raw),
      })
    : null;

  await p2p.start();
  await rpc.start();
  await evmRpc?.start();
  if (miningEnabled) miner?.start();

  const reloadConfig = async (source?: ChainConfig | string): Promise<ConfigReloadSummary> => {
    const at = new Date().toISOString();
    const applied: string[] = [];
    try {
      let next: ChainConfig;
      if (source === undefined) {
        if (!configPath) {
          return {
            ok: false,
            applied,
            ignored: [],
            error: "no config file is in use; pass a path to reloadConfig",
            at,
          };
        }
        next = loadConfig(configPath, process.env);
      } else if (typeof source === "string") {
        next = loadConfig(source, process.env);
      } else {
        next = source;
      }

      const diff = classifyConfigChanges(config, next, {
        miningEnabled: lockMiningEnabled,
        minerKey: lockMinerKey,
      });
      const changes = diff.changes;
      const currentKey = config.mining.minerKey;
      const keyChanged =
        changes["mining.minerKey"] !== undefined && changes["mining.minerKey"] !== currentKey;
      const nextKey = keyChanged ? (changes["mining.minerKey"] as string | null) : currentKey;
      const enabledChanged =
        changes["mining.enabled"] !== undefined && changes["mining.enabled"] !== miningEnabled;
      const nextEnabled = enabledChanged ? (changes["mining.enabled"] as boolean) : miningEnabled;

      // Validate a new miner key before mutating the live config, so a typo
      // leaves the running node exactly as it was.
      let nextMiner: Miner | null = null;
      if (keyChanged && nextKey !== null) {
        nextMiner = buildMiner(nextKey);
      }

      if (changes["rpc.faucetPrivateKey"] !== undefined) {
        // RpcServer reads config.rpc.faucetPrivateKey on each request.
        config.rpc.faucetPrivateKey = changes["rpc.faucetPrivateKey"];
        applied.push("rpc.faucetPrivateKey");
      }

      if (keyChanged) {
        const wasRunning = miner?.mining === true;
        if (miner) await miner.stop();
        miner = nextKey === null ? null : nextMiner;
        config.mining.minerKey = nextKey;
        applied.push("mining.minerKey");
        // Restart a mining loop that was running with the old key (or start
        // one now if mining is still enabled).
        if ((wasRunning || miningEnabled) && miner) miner.start();
        if (miningEnabled && !miner) {
          log.error("config reload: mining is enabled but the miner key was removed; mining stopped");
          miningEnabled = false;
          config.mining.enabled = false;
        }
      }

      if (enabledChanged) {
        if (nextEnabled && !miner) {
          log.error("config reload: mining.enabled was true but no miner key is set; mining stays off");
        } else {
          if (nextEnabled) miner!.start();
          else await miner?.stop();
          miningEnabled = nextEnabled;
          config.mining.enabled = nextEnabled;
          applied.push("mining.enabled");
        }
      }

      if (diff.ignored.length > 0) {
        log.warn("config reload: ignored fields need a restart", { fields: diff.ignored });
      }
      if (applied.length > 0) log.info("config reloaded", { applied });
      return { ok: true, applied, ignored: diff.ignored, at };
    } catch (error) {
      const reason = errorMessage(error);
      log.error("config reload failed", { reason });
      return { ok: false, applied, ignored: [], error: reason, at };
    }
  };

  let configWatcher: ConfigWatcher | null = null;
  if (options.watchConfig) {
    if (configPath) {
      configWatcher = watchConfigFile(
        configPath,
        async () => {
          await reloadConfig(configPath);
        },
        { intervalMs: options.configWatchIntervalMs, log: log.child("config") },
      );
      log.info("watching config for safe reloads", { path: configPath });
    } else {
      log.info("config watch requested but no config file is in use");
    }
  }

  let stopping = false;
  const stop = async (): Promise<void> => {
    if (stopping) return;
    stopping = true;
    configWatcher?.close();
    configWatcher = null;
    await miner?.stop();
    await evmRpc?.stop();
    await rpc.stop();
    await p2p.stop();
    await chain.close();
    log.info("node stopped");
  };

  log.info("node ready", {
    chainId: config.chainId,
    height: chain.height,
    p2pPort: p2p.port,
    rpcPort: rpc.port,
    evmRpcPort: evmRpc?.port ?? null,
    mining: miningEnabled,
    explorer: `http://127.0.0.1:${rpc.port}/`,
  });

  return {
    config,
    chain,
    mempool,
    p2p,
    rpc,
    evmRpc,
    get miner(): Miner | null {
      return miner;
    },
    set miner(value: Miner | null) {
      miner = value;
    },
    ports: { p2p: p2p.port, rpc: rpc.port, evmRpc: evmRpc?.port ?? null },
    reloadConfig,
    stop,
  };
}

async function resolveNodeId(store: BlockStore, override?: string): Promise<string> {
  if (override) return override;

  const saved = await store.readMeta<{ nodeId?: string }>("identity");
  if (saved?.nodeId && /^[0-9a-f]{8,32}$/.test(saved.nodeId)) return saved.nodeId;

  const nodeId = randomId(8);
  await store.writeMeta("identity", { nodeId, createdAt: new Date().toISOString() });
  return nodeId;
}
