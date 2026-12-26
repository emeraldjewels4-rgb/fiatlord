import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Chain } from "../src/chain.ts";
import type { ChainConfig, EvmRpcConfig, GenesisConfig } from "../src/config.ts";
import { defaultConfig } from "../src/config.ts";
import { generateKeyPair } from "../src/crypto.ts";
import type { KeyPair } from "../src/crypto.ts";
import { silentLogger } from "../src/log.ts";
import { Mempool } from "../src/mempool.ts";
import { Miner } from "../src/miner.ts";

export async function tempDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), "loveriver-entangle-"));
}

/**
 * A fast chain: difficulty 2 (about two hashes per block), four-block retarget,
 * one-second target spacing, ephemeral ports.
 */
export async function testConfig(
  overrides: Partial<Omit<ChainConfig, "evm" | "genesis">> & {
    evm?: Partial<EvmRpcConfig>;
    genesis?: Partial<GenesisConfig>;
  } = {},
): Promise<ChainConfig> {
  const base = defaultConfig();
  const dataDir = overrides.dataDir ?? (await tempDir());

  return {
    chainId: overrides.chainId ?? "loveriver-entangle-test-1",
    dataDir,
    genesis: {
      ...base.genesis,
      timestamp: Date.now() - 3_600_000,
      difficulty: 2,
      minDifficulty: 1,
      blockTimeMs: 1000,
      retargetInterval: 4,
      halvingInterval: 1_000_000,
      allocations: [],
      ...(overrides.genesis ?? {}),
    },
    p2p: { ...base.p2p, host: "127.0.0.1", port: 0, peers: [], maxPeers: 8, ...(overrides.p2p ?? {}) },
    rpc: { ...base.rpc, host: "127.0.0.1", port: 0, mineEnabled: true, ...(overrides.rpc ?? {}) },
    evm: { ...base.evm, ...(overrides.evm ?? {}) },
    mining: { ...base.mining, enabled: false, minerKey: null, ...(overrides.mining ?? {}) },
    mempool: {
      ...base.mempool,
      maxTransactions: 100,
      maxBlockTransactions: 20,
      ...(overrides.mempool ?? {}),
    },
    fees: {
      ...base.fees,
      ...(overrides.fees ?? {}),
    },
    fiat: {
      ...base.fiat,
      ...(overrides.fiat ?? {}),
    },
  };
}

export async function openChain(config: ChainConfig): Promise<Chain> {
  return Chain.open(config, { log: silentLogger });
}

export function newWallet(): KeyPair {
  return generateKeyPair();
}

export function minerFor(chain: Chain, mempool: Mempool, address: string): Miner {
  return new Miner(chain, mempool, address, { log: silentLogger });
}

/** Mines `count` empty blocks on a chain. */
export async function mineBlocks(
  chain: Chain,
  address: string,
  count: number,
  mempool = new Mempool(100),
): Promise<void> {
  const miner = minerFor(chain, mempool, address);
  for (let index = 0; index < count; index += 1) {
    const block = await miner.mineOnce();
    if (!block) throw new Error(`mining block ${index + 1}/${count} was interrupted`);
  }
}

export async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  label: string,
  timeoutMs = 8000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`timed out waiting for ${label}`);
}

export async function removeDir(directory: string): Promise<void> {
  await rm(directory, { recursive: true, force: true });
}

export { silentLogger };
