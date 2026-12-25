/**
 * Shared fixed-window rate limits for nodes that share one Redis.
 *
 * When `CHAIN_RATE_LIMIT_REDIS_URL` is set, quote, write and faucet limits use
 * atomic Redis counters keyed by namespace and client IP, so the total across
 * every node stays inside the configured limit. Without the variable (or when
 * Redis is unreachable) each node keeps its local limits.
 */

import { errorMessage } from "./errors.ts";
import { loggerFor } from "./log.ts";
import type { Logger } from "./log.ts";
import { RedisClient } from "./redis-client.ts";

export interface RateLimitDecision {
  allowed: boolean;
  limit: number;
  remaining: number;
  reset: number;
}

export interface RateLimitStatus {
  limit: number;
  remaining: number;
  reset: number;
}

export interface RateLimitBackend {
  /** Spend one slot and report the window state. */
  hit(key: string, limit: number, windowMs: number): Promise<RateLimitDecision>;
  /** Read the window state without spending a slot. */
  peek(key: string, limit: number, windowMs: number): Promise<RateLimitStatus>;
  close?(): void;
}

const HIT_SCRIPT = `
local count = tonumber(redis.call('GET', KEYS[1]) or '0')
local window = tonumber(ARGV[1])
local limit = tonumber(ARGV[2])
if count >= limit then
  local ttl = redis.call('PTTL', KEYS[1])
  if ttl < 0 then ttl = window end
  return {count, ttl, 0}
end
count = redis.call('INCR', KEYS[1])
if count == 1 then redis.call('PEXPIRE', KEYS[1], window) end
local ttl = redis.call('PTTL', KEYS[1])
if ttl < 0 then
  redis.call('PEXPIRE', KEYS[1], window)
  ttl = window
end
return {count, ttl, 1}
`;

const PEEK_SCRIPT = `
local count = tonumber(redis.call('GET', KEYS[1]) or '0')
local ttl = redis.call('PTTL', KEYS[1])
return {count, ttl}
`;

export const DEFAULT_RATE_LIMIT_PREFIX = "loveriver:ratelimit";

export interface RedisRateLimitOptions {
  url: string;
  namespace: string;
  prefix?: string;
  connectTimeoutMs?: number;
  commandTimeoutMs?: number;
}

function parseNumbers(reply: unknown, count: number): number[] {
  if (!Array.isArray(reply) || reply.length < count) {
    throw new Error("Redis rate-limit script returned an unexpected reply");
  }
  const out: number[] = [];
  for (let index = 0; index < count; index += 1) {
    const value = reply[index];
    if (typeof value !== "number" || !Number.isFinite(value)) {
      throw new Error("Redis rate-limit script returned a non-numeric value");
    }
    out.push(value);
  }
  return out;
}

export class RedisRateLimitBackend implements RateLimitBackend {
  private readonly client: RedisClient;
  private readonly prefix: string;
  private readonly namespace: string;

  constructor(options: RedisRateLimitOptions) {
    this.client = new RedisClient(options.url, {
      connectTimeoutMs: options.connectTimeoutMs,
      commandTimeoutMs: options.commandTimeoutMs,
    });
    this.prefix = options.prefix ?? DEFAULT_RATE_LIMIT_PREFIX;
    this.namespace = options.namespace;
  }

  async hit(key: string, limit: number, windowMs: number): Promise<RateLimitDecision> {
    const reply = await this.client.command([
      "EVAL",
      HIT_SCRIPT,
      "1",
      this.key(key),
      String(windowMs),
      String(limit),
    ]);
    const [count, ttl, allowed] = parseNumbers(reply, 3) as [number, number, number];
    return {
      allowed: allowed === 1,
      limit,
      remaining: Math.max(0, limit - count),
      reset: this.resetFromTtl(ttl, windowMs),
    };
  }

  async peek(key: string, limit: number, windowMs: number): Promise<RateLimitStatus> {
    const reply = await this.client.command(["EVAL", PEEK_SCRIPT, "1", this.key(key)]);
    const [count, ttl] = parseNumbers(reply, 2) as [number, number];
    return {
      limit,
      remaining: Math.max(0, limit - count),
      reset: this.resetFromTtl(ttl, windowMs),
    };
  }

  close(): void {
    this.client.close();
  }

  private key(key: string): string {
    return `${this.prefix}:${this.namespace}:${key}`;
  }

  private resetFromTtl(ttlMs: number, windowMs: number): number {
    const now = Date.now();
    const remainingMs = ttlMs > 0 ? ttlMs : windowMs;
    return Math.ceil((now + remainingMs) / 1000);
  }
}

/** Creates a Redis backend from the environment, or null for local limits. */
export function createSharedRateLimiter(namespace: string, log?: Logger): RateLimitBackend | null {
  const url = process.env.CHAIN_RATE_LIMIT_REDIS_URL?.trim();
  if (!url) return null;
  const prefix = process.env.CHAIN_RATE_LIMIT_REDIS_PREFIX?.trim() || DEFAULT_RATE_LIMIT_PREFIX;
  try {
    return new RedisRateLimitBackend({ url, namespace, prefix });
  } catch (error) {
    (log ?? loggerFor("rate-limit")).warn("ignoring CHAIN_RATE_LIMIT_REDIS_URL", {
      error: errorMessage(error),
    });
    return null;
  }
}
