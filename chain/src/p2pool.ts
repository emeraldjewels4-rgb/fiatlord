/**
 * Read-only client for a p2pool node's built-in web API.
 *
 * p2pool is a peer-to-peer Bitcoin mining pool with its own share chain. This
 * client does not join that share chain, submit shares, or mine Bitcoin; it
 * only reads the JSON endpoints the p2pool web server exposes for monitoring.
 *
 * The default matches a local p2pool: `http://127.0.0.1:9332`.
 */

import type { JsonValue } from "./encoding.ts";
import { ReadOnlyJsonClient } from "./read-only-json.ts";
import type { ReadOnlyJsonProfile } from "./read-only-json.ts";

export const DEFAULT_P2POOL_URL = "http://127.0.0.1:9332";

const P2POOL_PROFILE = {
  service: "p2pool",
  codes: {
    timeout: "p2pool_timeout",
    unreachable: "p2pool_unreachable",
    badResponse: "p2pool_bad_response",
    unauthorized: "p2pool_unauthorized",
    rateLimited: "p2pool_rate_limited",
    notFound: "not_found",
    error: "p2pool_error",
  },
  notFoundMessage: "p2pool has no such endpoint (HTTP 404)",
} satisfies ReadOnlyJsonProfile;

export interface P2PoolClientOptions {
  /** p2pool web root, e.g. http://127.0.0.1:9332 */
  baseUrl?: string;
  /** injectable for tests; defaults to the global fetch */
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export class P2PoolClient {
  readonly baseUrl: string;
  private readonly reader: ReadOnlyJsonClient;

  constructor(options: P2PoolClientOptions = {}) {
    this.reader = new ReadOnlyJsonClient({
      ...P2POOL_PROFILE,
      baseUrl: options.baseUrl ?? DEFAULT_P2POOL_URL,
      fetchImpl: options.fetchImpl,
      timeoutMs: options.timeoutMs,
    });
    this.baseUrl = this.reader.baseUrl;
  }

  /** Global share-chain and network statistics. */
  async globalStats(signal?: AbortSignal): Promise<JsonValue> {
    return this.get<JsonValue>("/global_stats", signal);
  }

  /** This node's miners, efficiency, peers and uptime. */
  async localStats(): Promise<JsonValue> {
    return this.get<JsonValue>("/local_stats");
  }

  /** Current local and pool hash rates. */
  async rate(): Promise<JsonValue> {
    return this.get<JsonValue>("/rate");
  }

  /** Miner hash rates known to this node. */
  async users(): Promise<JsonValue> {
    return this.get<JsonValue>("/users");
  }

  /** Connected p2pool peer addresses. */
  async peerAddresses(): Promise<JsonValue> {
    return this.get<JsonValue>("/peer_addresses");
  }

  /** Recently found Bitcoin blocks. */
  async recentBlocks(): Promise<JsonValue> {
    return this.get<JsonValue>("/recent_blocks");
  }

  /** The node's pool fee. */
  async fee(): Promise<JsonValue> {
    return this.get<JsonValue>("/fee");
  }

  /** Current per-miner payouts. */
  async currentPayouts(): Promise<JsonValue> {
    return this.get<JsonValue>("/current_payouts");
  }

  /** Node uptime. */
  async uptime(): Promise<JsonValue> {
    return this.get<JsonValue>("/uptime");
  }

  private async get<T>(path: string, signal?: AbortSignal): Promise<T> {
    return this.reader.get<T>(path, signal);
  }
}

export function createP2PoolClient(
  env: NodeJS.ProcessEnv = process.env,
  options: P2PoolClientOptions = {},
): P2PoolClient {
  const baseUrl = options.baseUrl ?? env.P2POOL_URL ?? DEFAULT_P2POOL_URL;
  return new P2PoolClient({ ...options, baseUrl });
}
