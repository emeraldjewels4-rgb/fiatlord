/**
 * A running node: chain + mempool + peer network + HTTP API + optional miner,
 * started and stopped as one unit.
 */

import { Chain } from "./chain.ts";
import { loadConfig } from "./config.ts";
import type { ChainConfig } from "./config.ts";
import { randomId } from "./crypto.ts";
import { ChainError } from "./errors.ts";
import { loggerFor } from "./log.ts";
import type { Logger } from "./log.ts";
import {
  assertLvrFeeTreasuryReachable,
  assertLvrForkApprovedReachable,
} from "./lvr-fork.ts";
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
}

export interface RunningNode {
  config: ChainConfig;
  chain: Chain;
  mempool: Mempool;
  p2p: P2P;
  rpc: RpcServer;
  miner: Miner | null;
  ports: { p2p: number; rpc: number };
  stop(): Promise<void>;
}

export async function startNode(options: NodeOptions = {}): Promise<RunningNode> {
  const config = options.config ?? loadConfig(options.configPath);
  if (options.minerKey) config.mining.minerKey = options.minerKey;

  const log = options.log ?? loggerFor("node");
  const store = new BlockStore(config.dataDir);
  await store.init();

  const chain = await Chain.open(config, { store, log: log.child("chain") });
  try {
    assertLvrFeeTreasuryReachable(config, chain.height + 1);
    assertLvrForkApprovedReachable(chain.height + 1);
  } catch (error) {
    await chain.close().catch(() => {});
    throw error;
  }

  const nodeId = await resolveNodeId(store, options.nodeId);
  const mempool = new Mempool(config.mempool.maxTransactions);
  const p2p = new P2P({ chain, mempool, config, nodeId, log: log.child("p2p") });

  const miningEnabled = options.mine ?? config.mining.enabled;
  let miner: Miner | null = null;

  // A key is enough to build a miner (so POST /api/mine works); `mining.enabled`
  // decides whether it mines continuously.
  if (miningEnabled || config.mining.minerKey !== null) {
    const identity = resolveMinerKey(config);
    if (!identity) {
      throw new ChainError(
        "mining is enabled but mining.minerKey is not set (use --key or CHAIN_MINER_KEY)",
        "no_miner_key",
      );
    }
    miner = new Miner(chain, mempool, identity.address, {
      log: log.child("miner"),
      onBlock: (block) => p2p.broadcastBlock(block),
    });
  }

  const rpc = new RpcServer(chain, mempool, p2p, config, {
    log: log.child("rpc"),
    version: options.version,
    quoteService: options.quoteService,
    metrics: options.metrics,
    onTransaction: (tx) => p2p.broadcastTransaction(tx),
    mineOnce: async () => {
      if (!miner) throw new ChainError("this node has no miner configured", "no_miner");
      return miner.mineOnce();
    },
  });

  await p2p.start();
  await rpc.start();
  if (miningEnabled) miner?.start();

  let stopping = false;
  const stop = async (): Promise<void> => {
    if (stopping) return;
    stopping = true;
    await miner?.stop();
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
    mining: miningEnabled,
    explorer: `http://127.0.0.1:${rpc.port}/`,
  });

  return {
    config,
    chain,
    mempool,
    p2p,
    rpc,
    miner,
    ports: { p2p: p2p.port, rpc: rpc.port },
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
