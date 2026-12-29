/**
 * Durable state helpers for the BTC desk.
 *
 * A lock keeps two server processes from writing the same order file. State
 * writes use a unique temp file, fsync and rename, and keep one `.bak` copy.
 * These helpers store public order fields only; they never handle secrets.
 */

import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { dirname } from "node:path";
import { ChainError } from "./errors.ts";

export interface StateLockHandle {
  path: string;
  token: string;
  release(): void;
}

interface StoredLock {
  pid: number;
  token: string;
  createdAt: number;
}

function lockPathFor(statePath: string): string {
  return `${statePath}.lock`;
}

function isPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "EPERM";
  }
}

function readStoredLock(path: string): StoredLock | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const raw = parsed as Record<string, unknown>;
  if (
    !Number.isSafeInteger(raw.pid) ||
    (raw.pid as number) <= 0 ||
    typeof raw.token !== "string" ||
    raw.token === "" ||
    !Number.isSafeInteger(raw.createdAt)
  ) {
    return null;
  }
  return {
    pid: raw.pid as number,
    token: raw.token,
    createdAt: raw.createdAt as number,
  };
}

/**
 * Claim `${statePath}.lock` for this process.
 *
 * A lock owned by another live process throws `state_locked`. A stale lock is
 * removed and retried once. The same process gets `null` so restart tests and
 * multiple desk instances in one process can share the file.
 */
export function acquireStateLock(statePath: string): StateLockHandle | null {
  const path = lockPathFor(statePath);
  mkdirSync(dirname(path), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const token = randomBytes(16).toString("hex");
    let fd: number;
    try {
      fd = openSync(path, "wx", 0o600);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") {
        throw new ChainError(
          `cannot create BTC desk state lock ${JSON.stringify(path)}`,
          "state_write_failed",
        );
      }
      const existing = readStoredLock(path);
      if (existing === null) {
        throw new ChainError(
          `BTC desk state lock ${JSON.stringify(path)} is locked or unreadable`,
          "state_locked",
        );
      }
      if (existing.pid === process.pid) return null;
      if (isPidAlive(existing.pid)) {
        throw new ChainError(
          `BTC desk state ${JSON.stringify(statePath)} is locked by pid ${existing.pid}`,
          "state_locked",
        );
      }
      try {
        unlinkSync(path);
      } catch (unlinkError) {
        if ((unlinkError as NodeJS.ErrnoException).code !== "ENOENT") {
          throw new ChainError(
            `cannot remove stale BTC desk state lock ${JSON.stringify(path)}`,
            "state_locked",
          );
        }
      }
      continue;
    }

    const stored: StoredLock = { pid: process.pid, token, createdAt: Date.now() };
    try {
      writeSync(fd, `${JSON.stringify(stored)}\n`);
      fsyncSync(fd);
    } catch {
      closeSync(fd);
      try {
        unlinkSync(path);
      } catch {}
      throw new ChainError(
        `cannot write BTC desk state lock ${JSON.stringify(path)}`,
        "state_write_failed",
      );
    }
    closeSync(fd);
    return {
      path,
      token,
      release(): void {
        const current = readStoredLock(path);
        if (current === null || current.token !== token) return;
        try {
          unlinkSync(path);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
      },
    };
  }
  throw new ChainError(
    `could not claim BTC desk state lock ${JSON.stringify(path)}`,
    "state_locked",
  );
}

function fsyncDirectory(path: string): void {
  let fd: number | null = null;
  try {
    fd = openSync(path, "r");
    fsyncSync(fd);
  } catch {
    // Some filesystems do not allow fsync on a directory. The rename is still atomic.
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {}
    }
  }
}

/**
 * Write JSON state atomically. Keep one `.bak` copy of the previous file by
 * default. The temp file is removed on any failure.
 */
export function writeJsonStateFile(
  statePath: string,
  payload: unknown,
  options: { backup?: boolean } = {},
): void {
  const directory = dirname(statePath);
  const temp = `${statePath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  let fd: number | null = null;
  try {
    mkdirSync(directory, { recursive: true });
    fd = openSync(temp, "wx", 0o600);
    const text = `${JSON.stringify(payload, null, 2)}\n`;
    let offset = 0;
    const bytes = Buffer.from(text, "utf8");
    while (offset < bytes.length) {
      offset += writeSync(fd, bytes, offset, bytes.length - offset);
    }
    fsyncSync(fd);
    closeSync(fd);
    fd = null;

    if (options.backup !== false && existsSync(statePath)) {
      const backupPath = `${statePath}.bak`;
      copyFileSync(statePath, backupPath);
      try {
        chmodSync(backupPath, 0o600);
      } catch {}
    }
    renameSync(temp, statePath);
    fsyncDirectory(directory);
  } catch {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {}
    }
    try {
      unlinkSync(temp);
    } catch {}
    throw new ChainError(
      `cannot write BTC desk state ${JSON.stringify(statePath)}`,
      "state_write_failed",
    );
  }
}
