/**
 * Durable replay store for the bridge prototype.
 *
 * A reserve writes a key to disk before the caller sends an external
 * transaction. The lock is held across the read-modify-write, so two local
 * processes cannot claim the same deposit or burn.
 *
 * This is a single-host store. A multi-host deployment needs a transactional
 * database with a unique key constraint.
 */

import {
  closeSync,
  existsSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import type { BridgeStore } from "./bridge.ts";
import { ChainError } from "./errors.ts";

interface StoreFile {
  keys: string[];
}

export interface BridgeStoreSnapshot {
  file: string;
  exists: boolean;
  keys: string[];
}

/** Read the replay store without creating files, taking a lock or writing. */
export function readBridgeStoreSnapshot(file: string): BridgeStoreSnapshot {
  if (!file.trim()) throw new ChainError("bridge store path is required", "bridge_store");
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if (isCode(error, "ENOENT")) return { file, exists: false, keys: [] };
    throw new ChainError(`cannot read bridge store ${file}`, "bridge_store");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new ChainError(`cannot read bridge store ${file}`, "bridge_store");
  }
  if (typeof parsed !== "object" || parsed === null || !Array.isArray((parsed as StoreFile).keys)) {
    throw new ChainError(`bridge store ${file} has no keys array`, "bridge_store");
  }
  const keys: string[] = [];
  const seen = new Set<string>();
  for (const key of (parsed as StoreFile).keys) {
    if (typeof key !== "string") {
      throw new ChainError(`bridge store ${file} has a non-string key`, "bridge_store");
    }
    if (seen.has(key)) continue;
    seen.add(key);
    keys.push(key);
  }
  return { file, exists: true, keys };
}

export class FileBridgeStore implements BridgeStore {
  private readonly file: string;
  private readonly lockFile: string;

  constructor(file: string) {
    if (!file.trim()) throw new ChainError("bridge store path is required", "bridge_store");
    this.file = file;
    this.lockFile = `${file}.lock`;
    mkdirSync(dirname(file), { recursive: true });
    if (!existsSync(file)) this.writeKeys([]);
  }

  reserve(key: string): boolean {
    if (!key.trim()) throw new ChainError("bridge store key is required", "bridge_store");
    this.acquireLock();

    try {
      const keys = this.readKeys();
      if (keys.has(key)) return false;
      keys.add(key);
      this.writeKeys([...keys]);
      return true;
    } finally {
      rmSync(this.lockFile, { force: true });
    }
  }

  /**
   * Create the lock atomically with the owner PID already in it. When a lock
   * exists, a dead owner is stale and can be removed; a live owner keeps the
   * lock and gets a recovery instruction.
   */
  private acquireLock(): void {
    const temporary = `${this.lockFile}.${process.pid}.${Date.now()}.tmp`;
    try {
      const fd = openSync(temporary, "wx", 0o600);
      try {
        writeFileSync(fd, `${process.pid}\n`);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }

      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          // link is atomic and fails when the lock already exists. Unlike an
          // open-then-write lock, a reader never sees an empty lock file.
          linkSync(temporary, this.lockFile);
          return;
        } catch (error) {
          if (!isCode(error, "EEXIST")) throw error;
          const owner = this.lockOwner();
          if (owner !== null && processIsAlive(owner)) {
            throw new ChainError(
              `bridge store is locked by process ${owner}; if that process is gone, delete ${this.lockFile} and retry`,
              "bridge_store_busy",
            );
          }
          // A malformed lock or a dead owner cannot hold the store. Remove it
          // before the next attempt; another process may win that race, in
          // which case the next EEXIST sees its live PID.
          rmSync(this.lockFile, { force: true });
        }
      }

      throw new ChainError(
        `could not acquire bridge store lock ${this.lockFile}; delete the lock file if no other process is using the store`,
        "bridge_store_busy",
      );
    } finally {
      rmSync(temporary, { force: true });
    }
  }

  /** The PID in the lock file, or null for an empty or malformed lock. */
  private lockOwner(): number | null {
    let raw: string;
    try {
      raw = readFileSync(this.lockFile, "utf8").trim();
    } catch (error) {
      if (isCode(error, "ENOENT")) return null;
      throw error;
    }
    if (!/^\d+$/.test(raw)) return null;
    const pid = Number(raw);
    return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
  }

  private readKeys(): Set<string> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(this.file, "utf8"));
    } catch {
      throw new ChainError(`cannot read bridge store ${this.file}`, "bridge_store");
    }
    if (typeof parsed !== "object" || parsed === null || !Array.isArray((parsed as StoreFile).keys)) {
      throw new ChainError(`bridge store ${this.file} has no keys array`, "bridge_store");
    }
    return new Set((parsed as StoreFile).keys);
  }

  private writeKeys(keys: string[]): void {
    const tmp = `${this.file}.${process.pid}.${Date.now()}.tmp`;
    const fd = openSync(tmp, "w", 0o600);
    try {
      writeFileSync(fd, `${JSON.stringify({ keys }, null, 2)}\n`);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, this.file);
  }
}

function isCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && (error as { code?: unknown }).code === code;
}

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the process exists but this user cannot signal it.
    return isCode(error, "EPERM");
  }
}

/** A durable marker for the last Loveriver block the deposit watcher scanned. */
export interface DepositCursorStore {
  load(): Promise<number | null>;
  save(height: number): Promise<void>;
}

export class FileDepositCursorStore implements DepositCursorStore {
  private readonly file: string;

  constructor(file: string) {
    if (!file.trim()) throw new ChainError("bridge cursor path is required", "bridge_store");
    this.file = file;
    mkdirSync(dirname(file), { recursive: true });
  }

  async load(): Promise<number | null> {
    let raw: string;
    try {
      raw = readFileSync(this.file, "utf8");
    } catch (error) {
      if (isCode(error, "ENOENT")) return null;
      throw new ChainError(`cannot read bridge cursor ${this.file}`, "bridge_store");
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new ChainError(`bridge cursor ${this.file} is not valid JSON`, "bridge_store");
    }
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      !Number.isSafeInteger((parsed as { height?: unknown }).height) ||
      ((parsed as { height: number }).height) < 0
    ) {
      throw new ChainError(`bridge cursor ${this.file} has no valid height`, "bridge_store");
    }
    return (parsed as { height: number }).height;
  }

  async save(height: number): Promise<void> {
    if (!Number.isSafeInteger(height) || height < 0) {
      throw new ChainError("bridge cursor height must be a non-negative integer", "bridge_store");
    }
    const tmp = `${this.file}.${process.pid}.${Date.now()}.tmp`;
    const fd = openSync(tmp, "w", 0o600);
    try {
      writeFileSync(fd, `${JSON.stringify({ height }, null, 2)}\n`);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, this.file);
  }
}
