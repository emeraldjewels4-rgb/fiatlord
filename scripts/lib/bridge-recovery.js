/**
 * Crash-safe checkpoint state for the bridge relayer.
 *
 * A restart must never send a mint or unlock twice, and must never skip a
 * transfer. Each transfer therefore moves through two durable records:
 *
 *   1. Before broadcast, a pending record stores the exact signed transaction
 *      (same nonce, same hash, same payload).
 *   2. After confirmation, the record becomes processed and the pending entry
 *      is removed.
 *
 * On restart `reconcile()` inspects every pending record. A confirmed
 * transaction is marked processed; one that never reached the network is
 * re-broadcast unchanged. Because the bytes are identical, the chain can
 * accept the transfer at most once.
 *
 * Scan cursors are persisted too and are advanced by the caller only after
 * every transfer in the range is confirmed. A crash re-scans the same block:
 * entries already marked processed are skipped, so nothing is skipped and
 * nothing is paid twice.
 */
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const STATE_VERSION = 1;

export function emptyState() {
  return {
    version: STATE_VERSION,
    polygonNextBlock: null,
    loveriverNextHeight: null,
    processedMints: {},
    processedBurns: {},
    pendingMints: {},
    pendingUnlocks: {},
  };
}

/** Load the checkpoint, migrating the old processed-burn list on first run. */
export function loadRelayerState(file, legacyProcessedFile = null) {
  let parsed = null;
  try {
    parsed = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    parsed = null;
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    const fresh = emptyState();
    if (legacyProcessedFile) {
      try {
        const legacy = JSON.parse(fs.readFileSync(legacyProcessedFile, "utf8"));
        if (Array.isArray(legacy)) {
          for (const hash of legacy) {
            if (typeof hash === "string" && hash.length > 0) {
              fresh.processedBurns[hash] = { txHash: hash, migrated: true };
            }
          }
        }
      } catch {
        // No legacy file; start clean.
      }
    }
    return fresh;
  }

  const base = emptyState();
  return {
    ...base,
    ...parsed,
    version: STATE_VERSION,
    polygonNextBlock: Number.isInteger(parsed.polygonNextBlock) ? parsed.polygonNextBlock : null,
    loveriverNextHeight: Number.isInteger(parsed.loveriverNextHeight) ? parsed.loveriverNextHeight : null,
    processedMints: { ...(parsed.processedMints ?? {}) },
    processedBurns: { ...(parsed.processedBurns ?? {}) },
    pendingMints: { ...(parsed.pendingMints ?? {}) },
    pendingUnlocks: { ...(parsed.pendingUnlocks ?? {}) },
  };
}

/** Write JSON through a unique temp file, fsync, then atomic rename. */
export function saveRelayerState(file, state) {
  const resolved = path.resolve(file);
  const dir = path.dirname(resolved);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(
    dir,
    `.${path.basename(resolved)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
  );
  const text = `${JSON.stringify(state, null, 2)}\n`;
  let fd = null;
  try {
    fd = fs.openSync(tmp, "w", 0o600);
    fs.writeFileSync(fd, text);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmp, resolved);
  } catch (err) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore cleanup failure
      }
    }
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // ignore cleanup failure
    }
    throw err;
  }
}

export class BridgeRecovery {
  constructor({
    file,
    legacyProcessedFile = null,
    confirm = true,
    handlers = {},
    log = console.log,
    now = () => new Date().toISOString(),
  }) {
    if (!file) throw new Error("a checkpoint file path is required");
    this.file = file;
    this.confirm = confirm;
    this.handlers = handlers;
    this.log = log;
    this.now = now;
    this.state = loadRelayerState(file, legacyProcessedFile);
  }

  summary() {
    const s = this.state;
    return {
      file: this.file,
      polygonNextBlock: s.polygonNextBlock,
      loveriverNextHeight: s.loveriverNextHeight,
      pendingMints: Object.keys(s.pendingMints),
      pendingUnlocks: Object.keys(s.pendingUnlocks),
      processedMints: Object.keys(s.processedMints).length,
      processedBurns: Object.keys(s.processedBurns).length,
    };
  }

  get polygonNextBlock() {
    return this.state.polygonNextBlock;
  }

  get loveriverNextHeight() {
    return this.state.loveriverNextHeight;
  }

  logCheckpoint(reason = "") {
    const s = this.state;
    const suffix = reason ? ` ${reason}` : "";
    this.log(
      `[relayer] checkpoint${suffix} polygonNextBlock=${s.polygonNextBlock ?? "tip"} ` +
        `loveriverNextHeight=${s.loveriverNextHeight ?? "tip"} ` +
        `pending=${Object.keys(s.pendingMints).length + Object.keys(s.pendingUnlocks).length} ` +
        `processed=${Object.keys(s.processedMints).length + Object.keys(s.processedBurns).length}`,
    );
  }

  save(reason = "checkpoint", { quiet = false } = {}) {
    saveRelayerState(this.file, this.state);
    if (!quiet) this.logCheckpoint(reason);
  }

  setPolygonNextBlock(block) {
    if (!Number.isInteger(block) || block < 0) throw new Error(`invalid Polygon block ${block}`);
    if (this.state.polygonNextBlock === block) return;
    this.state.polygonNextBlock = block;
    this.save(`polygon block ${block}`, { quiet: true });
  }

  setLoveriverNextHeight(height) {
    if (!Number.isInteger(height) || height < 0) throw new Error(`invalid Lover River height ${height}`);
    if (this.state.loveriverNextHeight === height) return;
    this.state.loveriverNextHeight = height;
    this.save(`loveriver height ${height}`, { quiet: true });
  }

  /**
   * Resolve pending records left by a crash. Confirmed transfers are marked
   * done; unsent ones are re-broadcast with their original signed bytes.
   */
  async reconcile() {
    if (!this.confirm) {
      this.logCheckpoint("dry-run");
      return { mints: 0, unlocks: 0 };
    }
    let mints = 0;
    let unlocks = 0;
    for (const [key, pending] of Object.entries({ ...this.state.pendingMints })) {
      try {
        if ((await this.resolveMint(key, pending)) === "done") mints++;
      } catch (err) {
        this.log(`[relayer] reconcile mint ${key} failed: ${err.message}`);
      }
    }
    for (const [key, pending] of Object.entries({ ...this.state.pendingUnlocks })) {
      try {
        if ((await this.resolveUnlock(key, pending)) === "done") unlocks++;
      } catch (err) {
        this.log(`[relayer] reconcile unlock ${key} failed: ${err.message}`);
      }
    }
    if (mints + unlocks === 0) this.logCheckpoint("startup");
    return { mints, unlocks };
  }

  async resolveMint(key, pending) {
    const status = await this.handlers.checkMint(pending.txHash);
    if (status === "confirmed") return this.completeMint(key, pending, "recovered");
    if (status === "missing") {
      this.log(`[relayer] (P->LR) re-sending pending mint ${key} tx=${pending.txHash}`);
      await this.handlers.sendMint(pending);
      const after = await this.handlers.checkMint(pending.txHash);
      if (after === "confirmed") return this.completeMint(key, pending, "recovered");
      return "pending";
    }
    return "pending";
  }

  completeMint(key, pending, label) {
    this.state.processedMints[key] = { txHash: pending.txHash, at: this.now() };
    delete this.state.pendingMints[key];
    this.log(`[relayer] (P->LR) mint ${key} ${label} tx=${pending.txHash}`);
    this.save(`mint ${key} done`);
    return "done";
  }

  /** Process one Polygon Locked event exactly once. */
  async processLock(lock) {
    const { key } = lock;
    if (!key) throw new Error("lock event needs a key");
    if (this.state.processedMints[key]) {
      this.log(`[relayer] (P->LR) skip already-minted lock ${key}`);
      return "duplicate";
    }
    if (!this.confirm) {
      this.log(`[relayer] (P->LR) DRY RUN mint ${lock.amount} KLDA base units to ${lock.user} for lock ${key}`);
      return "dry-run";
    }
    if (this.state.pendingMints[key]) {
      const result = await this.resolveMint(key, this.state.pendingMints[key]);
      return result === "done" ? "done" : "pending";
    }
    const prepared = await this.handlers.prepareMint(lock);
    const pending = { tx: prepared.tx, txHash: prepared.txHash, at: this.now() };
    this.state.pendingMints[key] = pending;
    this.save(`mint ${key} pending tx=${pending.txHash}`);
    this.log(`[relayer] (P->LR) mint ${lock.amount} KLDA base units to ${lock.user} for lock ${key} tx=${pending.txHash}`);
    try {
      await this.handlers.sendMint(pending);
    } catch (err) {
      this.log(`[relayer] (P->LR) mint send error for ${key} (will retry): ${err.message}`);
    }
    let status = "pending";
    try {
      status = await this.handlers.checkMint(prepared.txHash);
    } catch (err) {
      this.log(`[relayer] (P->LR) mint status check failed for ${key}: ${err.message}`);
    }
    if (status === "confirmed") return this.completeMint(key, pending, "minted");
    return "pending";
  }

  /** Process a list of lock events in order; stop at the first pending one. */
  async processLocks(locks) {
    for (const lock of locks) {
      if ((await this.processLock(lock)) === "pending") return "pending";
    }
    return "done";
  }

  async resolveUnlock(key, pending) {
    const status = await this.handlers.checkUnlock(pending);
    if (status === "confirmed") return this.completeUnlock(key, pending, "recovered");
    if (status === "missing") {
      this.log(`[relayer] (LR->P) re-sending pending unlock for burn ${key} tx=${pending.txHash}`);
      await this.handlers.sendUnlock(pending);
      const after = await this.handlers.checkUnlock(pending);
      if (after === "confirmed") return this.completeUnlock(key, pending, "recovered");
      return "pending";
    }
    if (status === "reverted" || status === "conflict") {
      this.log(`[relayer] (LR->P) pending unlock for burn ${key} is blocked (${status}); manual action needed`);
    }
    return "pending";
  }

  completeUnlock(key, pending, label) {
    this.state.processedBurns[key] = { txHash: pending.txHash, at: this.now() };
    delete this.state.pendingUnlocks[key];
    this.log(`[relayer] (LR->P) burn ${key} ${label} tx=${pending.txHash}`);
    this.save(`burn ${key} done`);
    return "done";
  }

  /** Process one Lover River burn transaction exactly once. */
  async processBurn(burn) {
    const { key } = burn;
    if (!key) throw new Error("burn transaction needs a tx hash key");
    if (this.state.processedBurns[key]) {
      this.log(`[relayer] (LR->P) skip already-processed burn ${key}`);
      return "duplicate";
    }
    if (!this.confirm) {
      this.log(`[relayer] (LR->P) DRY RUN unlock ${burn.amount} token base units to ${burn.to} for burn ${key}`);
      return "dry-run";
    }
    if (this.state.pendingUnlocks[key]) {
      const result = await this.resolveUnlock(key, this.state.pendingUnlocks[key]);
      return result === "done" ? "done" : "pending";
    }
    const prepared = await this.handlers.prepareUnlock(burn);
    const pending = {
      rawTx: prepared.rawTx,
      txHash: prepared.txHash,
      nonce: prepared.nonce,
      at: this.now(),
    };
    this.state.pendingUnlocks[key] = pending;
    this.save(`unlock ${key} pending tx=${pending.txHash}`);
    this.log(
      `[relayer] (LR->P) unlock ${burn.amount} token base units to ${burn.to} on Polygon ` +
        `(burn nonce ${burn.nonce}) burn=${key} tx=${pending.txHash}`,
    );
    try {
      await this.handlers.sendUnlock(pending);
    } catch (err) {
      this.log(`[relayer] (LR->P) unlock send error for ${key} (will retry): ${err.message}`);
    }
    let status = "pending";
    try {
      status = await this.handlers.checkUnlock(pending);
    } catch (err) {
      this.log(`[relayer] (LR->P) unlock status check failed for ${key}: ${err.message}`);
    }
    if (status === "confirmed") return this.completeUnlock(key, pending, "unlocked");
    if (status === "reverted" || status === "conflict") {
      this.log(`[relayer] (LR->P) burn ${key} is blocked (${status}); manual action needed`);
    }
    return "pending";
  }

  /** Process a block's burns in order; stop at the first pending one. */
  async processBurns(burns) {
    for (const burn of burns) {
      if ((await this.processBurn(burn)) === "pending") return "pending";
    }
    return "done";
  }
}
