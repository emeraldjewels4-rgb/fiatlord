/**
 * Safe runtime config reload.
 *
 * Only local settings that the running node reads on demand can change without
 * a restart: the faucet key and the mining switch/key. Everything else —
 * genesis, chain id, ports, bind hosts, peers, fees — belongs to the running
 * process or to consensus, so a reload refuses it and reports the ignored
 * fields. The caller logs that a restart is needed.
 */

import { watchFile, unwatchFile, type Stats } from "node:fs";
import type { ChainConfig } from "./config.ts";
import type { Logger } from "./log.ts";

/** Fields that `reloadConfig` may apply while the node is running. */
export const RELOADABLE_FIELDS = [
  "rpc.faucetPrivateKey",
  "mining.enabled",
  "mining.minerKey",
] as const;

export type ReloadableField = (typeof RELOADABLE_FIELDS)[number];

export interface ReloadLocks {
  /** set when `--mine` forced mining on; the file cannot turn it off */
  miningEnabled?: boolean;
  /** set when `--key` overrode the miner key; the file cannot replace it */
  minerKey?: boolean;
}

export interface ReloadChanges {
  "rpc.faucetPrivateKey"?: string | null;
  "mining.enabled"?: boolean;
  "mining.minerKey"?: string | null;
}

export interface ConfigChanges {
  /** values to apply, keyed by dotted field path */
  changes: ReloadChanges;
  /** changed fields that can be applied now */
  reloadable: ReloadableField[];
  /** changed fields that need a restart */
  ignored: string[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function flatten(value: unknown, prefix: string, out: Map<string, string>): void {
  if (isPlainObject(value)) {
    for (const [key, entry] of Object.entries(value)) {
      flatten(entry, prefix.length === 0 ? key : `${prefix}.${key}`, out);
    }
    return;
  }
  out.set(prefix, JSON.stringify(value) ?? "undefined");
}

function flattenConfig(config: ChainConfig): Map<string, string> {
  const out = new Map<string, string>();
  flatten(config, "", out);
  return out;
}

function isReloadable(path: string): path is ReloadableField {
  return (RELOADABLE_FIELDS as readonly string[]).includes(path);
}

/**
 * Compare the running config with a freshly loaded one. Nothing is mutated
 * here: the result says which values may be applied and which changes were
 * refused. Unknown nested fields are flattened to dotted paths so a log line
 * names them exactly.
 */
export function classifyConfigChanges(
  base: ChainConfig,
  next: ChainConfig,
  locks: ReloadLocks = {},
): ConfigChanges {
  const before = flattenConfig(base);
  const after = flattenConfig(next);
  const paths = new Set<string>([...before.keys(), ...after.keys()]);
  const changes: ReloadChanges = {};
  const reloadable: ReloadableField[] = [];
  const ignored: string[] = [];

  for (const path of [...paths].sort()) {
    if (before.get(path) === after.get(path)) continue;
    if (!isReloadable(path)) {
      ignored.push(path);
      continue;
    }
    if (path === "mining.enabled" && locks.miningEnabled) {
      ignored.push(path);
      continue;
    }
    if (path === "mining.minerKey" && locks.minerKey) {
      ignored.push(path);
      continue;
    }
    reloadable.push(path);
    if (path === "rpc.faucetPrivateKey") changes["rpc.faucetPrivateKey"] = next.rpc.faucetPrivateKey;
    else if (path === "mining.enabled") changes["mining.enabled"] = next.mining.enabled;
    else changes["mining.minerKey"] = next.mining.minerKey;
  }

  return { changes, reloadable, ignored };
}

export interface ConfigWatcherOptions {
  /** poll interval in milliseconds; fs.watchFile uses stat polling */
  intervalMs?: number;
  log?: Logger;
}

export interface ConfigWatcher {
  close(): void;
}

/**
 * Poll a config file's mtime/size and call `onChange` after each change.
 * Overlapping changes are serialized, and a second change that lands during a
 * reload triggers one more reload rather than running two at once. Errors are
 * caught so a bad edit never crashes the node.
 */
export function watchConfigFile(
  path: string,
  onChange: () => Promise<void> | void,
  options: ConfigWatcherOptions = {},
): ConfigWatcher {
  const interval = options.intervalMs ?? 2_000;
  let closed = false;
  let running = false;
  let again = false;

  const trigger = async (): Promise<void> => {
    if (closed) return;
    if (running) {
      again = true;
      return;
    }
    running = true;
    try {
      await onChange();
    } catch (error) {
      options.log?.error("config reload failed", {
        reason: error instanceof Error ? error.message : String(error),
      });
    } finally {
      running = false;
      if (again && !closed) {
        again = false;
        void trigger();
      }
    }
  };

  const listener = (current: Stats, previous: Stats): void => {
    if (closed) return;
    if (current.mtimeMs === previous.mtimeMs && current.size === previous.size) return;
    void trigger();
  };

  watchFile(path, { interval, persistent: false }, listener);

  return {
    close(): void {
      if (closed) return;
      closed = true;
      unwatchFile(path, listener);
    },
  };
}
