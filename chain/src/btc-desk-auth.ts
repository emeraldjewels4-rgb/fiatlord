/**
 * Operator request signing and rate limiting for the NIGHTOWL BTC desk.
 *
 * Fresh requests sign an action, order ID, timestamp and nonce and are required
 * by default. Legacy static payout signatures are accepted only for payouts
 * when `allowLegacyAuthForTests` is explicitly true.
 */

import { createHmac, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { acquireStateLock, writeJsonStateFile } from "./btc-desk-state.ts";
import type { StateLockHandle } from "./btc-desk-state.ts";
import { ChainError } from "./errors.ts";

export type OperatorAction = "payout" | "review" | "pause" | "resume" | "report" | "price" | "approve";

const OPERATOR_DOMAIN = "nightowl-btc-desk/operator";
const PAYOUT_DOMAIN = "nightowl-btc-desk/payout";
const MIN_SECRET_LENGTH = 32;
const HEX64_PATTERN = /^[0-9a-f]{64}$/i;
const TIMESTAMP_PATTERN = /^\d+$/;
const DEFAULT_MAX_SKEW_MS = 5 * 60 * 1000;
const DEFAULT_REPLAY_WINDOW_MS = 10 * 60 * 1000;
const NONCE_MIN_LENGTH = 8;
const NONCE_MAX_LENGTH = 200;

const OPERATOR_ACTIONS = new Set<OperatorAction>([
  "payout",
  "review",
  "pause",
  "resume",
  "report",
  "price",
  "approve",
]);

export interface OperatorAuthOptions {
  secret: string;
  previousSecrets?: string[];
  /** Optional read-only role key: accepted only for report actions. */
  readOnlySecret?: string;
  /** Optional payout role key: accepted only for payout actions. */
  payoutSecret?: string;
  /** Optional second-person key: accepted only for approval signatures. */
  approverSecret?: string;
  now?: () => number;
  maxSkewMs?: number;
  /** Test-only opt-out: allow legacy static payout signatures without timestamp and nonce. */
  allowLegacyAuthForTests?: boolean;
  replayWindowMs?: number;
  /** Optional JSON file that keeps used nonces across restarts. */
  nonceStatePath?: string;
}

export interface OperatorAuthInput {
  signature?: string;
  timestamp?: string;
  nonce?: string;
}

export interface RateLimiterOptions {
  limit: number;
  windowMs: number;
  now?: () => number;
}

export interface RateLimitResult {
  allowed: boolean;
  retryAfterMs: number;
  remaining: number;
}

function validateSecret(secret: unknown, label: string): string {
  if (typeof secret !== "string" || secret.trim() === "") {
    throw new ChainError(`${label} is required`, "missing_operator_secret");
  }
  const value = secret.trim();
  if (value.length < MIN_SECRET_LENGTH) {
    throw new ChainError(
      `${label} must be at least ${MIN_SECRET_LENGTH} characters`,
      "weak_operator_secret",
    );
  }
  return value;
}

function hmacLine(secret: string, line: string): string {
  return createHmac("sha256", secret).update(line).digest("hex");
}

function safeHexEqual(expected: string, actual: string): boolean {
  const left = Buffer.from(expected, "hex");
  const right = Buffer.from(actual, "hex");
  return left.length === right.length && timingSafeEqual(left, right);
}

/** The message signed by a fresh operator request. */
export function operatorRequestLine(
  action: OperatorAction,
  orderId: string,
  timestamp: number,
  nonce: string,
): string {
  return `${OPERATOR_DOMAIN}:${action}:${orderId}:${timestamp}:${nonce}`;
}

/** HMAC-SHA256 hex of a fresh operator request line. */
export function signOperatorRequest(
  secret: string,
  action: OperatorAction,
  orderId: string,
  timestamp: number,
  nonce: string,
): string {
  return hmacLine(secret, operatorRequestLine(action, orderId, timestamp, nonce));
}

/** The legacy static payout message. Kept identical to the desk payout format. */
export function payoutAuthorizationLine(orderId: string): string {
  return `${PAYOUT_DOMAIN}:${orderId}`;
}

/** Legacy static payout signature. Only payouts use it. */
export function signPayoutAuthorization(secret: string, orderId: string): string {
  return hmacLine(secret, payoutAuthorizationLine(orderId));
}

export class OperatorAuth {
  private readonly secrets: string[];
  private readonly readOnlySecrets: string[];
  private readonly payoutSecrets: string[];
  private readonly approverSecrets: string[];
  private readonly clock: () => number;
  private readonly maxSkewMs: number;
  private readonly allowLegacyAuthForTests: boolean;
  private readonly replayWindowMs: number;
  private readonly nonceStatePath?: string;
  private readonly seenNonces = new Map<string, number>();
  private lockHandle: StateLockHandle | null = null;
  private lastNonceUpdatedAt = 0;

  constructor(options: OperatorAuthOptions) {
    const current = validateSecret(options?.secret, "operator secret");
    const previous = (options.previousSecrets ?? []).map((secret) =>
      validateSecret(secret, "previous operator secret"),
    );
    this.secrets = [current, ...previous];
    const optionalRole = (raw: unknown, label: string): string[] => {
      if (raw === undefined) return [];
      const value = validateSecret(raw, label);
      if (value === current) {
        throw new ChainError(`${label} must differ from the main operator secret`, "bad_config");
      }
      return [value];
    };
    this.readOnlySecrets = optionalRole(options.readOnlySecret, "read-only operator secret");
    this.payoutSecrets = optionalRole(options.payoutSecret, "payout operator secret");
    this.approverSecrets = optionalRole(options.approverSecret, "approver secret");

    this.clock = options.now ?? (() => Date.now());
    if (typeof this.clock !== "function") {
      throw new ChainError("operator auth clock must be a function", "bad_config");
    }

    const maxSkewMs = options.maxSkewMs ?? DEFAULT_MAX_SKEW_MS;
    if (!Number.isSafeInteger(maxSkewMs) || maxSkewMs < 0) {
      throw new ChainError("maxSkewMs must be a non-negative whole number", "bad_config");
    }
    this.maxSkewMs = maxSkewMs;

    const replayWindowMs = options.replayWindowMs ?? DEFAULT_REPLAY_WINDOW_MS;
    if (!Number.isSafeInteger(replayWindowMs) || replayWindowMs <= 0) {
      throw new ChainError("replayWindowMs must be a positive whole number", "bad_config");
    }
    this.replayWindowMs = replayWindowMs;
    this.allowLegacyAuthForTests = options.allowLegacyAuthForTests === true;

    const rawNoncePath = options.nonceStatePath;
    if (rawNoncePath !== undefined) {
      if (typeof rawNoncePath !== "string" || rawNoncePath.trim() === "") {
        throw new ChainError("nonceStatePath must not be empty", "bad_config");
      }
      this.nonceStatePath = rawNoncePath.trim();
      this.lockHandle = acquireStateLock(this.nonceStatePath);
      try {
        this.loadReplayCache(this.nonceStatePath);
      } catch (error) {
        this.close();
        throw error;
      }
    }
  }

  /** Release the nonce cache lock. */
  close(): void {
    this.lockHandle?.release();
    this.lockHandle = null;
  }

  verify(action: OperatorAction, orderId: string, input: OperatorAuthInput): boolean {
    if (action === "approve" || !OPERATOR_ACTIONS.has(action)) return false;
    const secrets =
      action === "report"
        ? [...this.secrets, ...this.readOnlySecrets]
        : action === "payout"
          ? [...this.secrets, ...this.payoutSecrets]
          : this.secrets;
    return this.verifyWith(secrets, action, orderId, input, true);
  }

  /** Verify a second-person approval signature. */
  verifyApproval(orderId: string, input: OperatorAuthInput): boolean {
    if (this.approverSecrets.length === 0) return false;
    return this.verifyWith(this.approverSecrets, "approve", orderId, input, false);
  }

  private verifyWith(
    secrets: string[],
    action: OperatorAction,
    orderId: string,
    input: OperatorAuthInput,
    allowLegacy: boolean,
  ): boolean {
    if (!OPERATOR_ACTIONS.has(action)) return false;
    if (typeof orderId !== "string" || orderId === "") return false;
    if (typeof input !== "object" || input === null) return false;

    const rawSignature = input.signature;
    if (typeof rawSignature !== "string") return false;
    const signature = rawSignature.trim();
    if (!HEX64_PATTERN.test(signature)) return false;

    const rawTimestamp = input.timestamp;
    const rawNonce = input.nonce;
    if (
      (rawTimestamp !== undefined && typeof rawTimestamp !== "string") ||
      (rawNonce !== undefined && typeof rawNonce !== "string")
    ) {
      return false;
    }
    const timestampText = (rawTimestamp ?? "").trim();
    const nonce = (rawNonce ?? "").trim();
    const hasTimestamp = timestampText !== "";
    const hasNonce = nonce !== "";

    if (!hasTimestamp && !hasNonce) {
      return allowLegacy && this.verifyLegacy(secrets, action, orderId, signature);
    }
    if (!hasTimestamp || !hasNonce) return false;
    if (!TIMESTAMP_PATTERN.test(timestampText)) return false;
    const timestamp = Number(timestampText);
    if (!Number.isSafeInteger(timestamp)) return false;
    if (nonce.length < NONCE_MIN_LENGTH || nonce.length > NONCE_MAX_LENGTH) return false;
    if (/\s/.test(nonce)) return false;

    const now = this.clock();
    if (Math.abs(now - timestamp) > this.maxSkewMs) return false;
    if (now < this.lastNonceUpdatedAt) {
      throw new ChainError(
        "operator nonce clock moved earlier than the saved nonce state",
        "clock_rollback",
      );
    }

    const matches = secrets.some((secret) =>
      safeHexEqual(signOperatorRequest(secret, action, orderId, timestamp, nonce), signature),
    );
    if (!matches) return false;

    this.pruneReplayCache(now);
    if (this.seenNonces.has(nonce)) return false;
    this.seenNonces.set(nonce, now + this.replayWindowMs);
    try {
      this.saveReplayCache(now);
      this.lastNonceUpdatedAt = now;
    } catch (error) {
      this.seenNonces.delete(nonce);
      throw error;
    }
    return true;
  }

  private verifyLegacy(
    secrets: string[],
    action: OperatorAction,
    orderId: string,
    signature: string,
  ): boolean {
    if (!this.allowLegacyAuthForTests || action !== "payout") return false;
    return secrets.some((secret) =>
      safeHexEqual(signPayoutAuthorization(secret, orderId), signature),
    );
  }

  private pruneReplayCache(now: number): void {
    for (const [nonce, expiresAt] of this.seenNonces) {
      if (expiresAt <= now) this.seenNonces.delete(nonce);
    }
  }

  private loadReplayCache(path: string): void {
    if (!existsSync(path)) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(path, "utf8"));
    } catch {
      throw new ChainError(
        `operator nonce state ${JSON.stringify(path)} is corrupt`,
        "state_corrupt",
      );
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new ChainError(
        `operator nonce state ${JSON.stringify(path)} is corrupt`,
        "state_corrupt",
      );
    }
    const raw = parsed as Record<string, unknown>;
    if ((raw.version !== 1 && raw.version !== 2) || !Array.isArray(raw.nonces)) {
      throw new ChainError(
        `operator nonce state ${JSON.stringify(path)} is corrupt`,
        "state_corrupt",
      );
    }
    const now = this.clock();
    if (raw.version === 2) {
      if (!Number.isSafeInteger(raw.updatedAt) || (raw.updatedAt as number) < 0) {
        throw new ChainError(
          `operator nonce state ${JSON.stringify(path)} is corrupt`,
          "state_corrupt",
        );
      }
      const updatedAt = raw.updatedAt as number;
      if (now < updatedAt) {
        throw new ChainError(
          `operator nonce clock is earlier than the saved time ${updatedAt}`,
          "clock_rollback",
        );
      }
      this.lastNonceUpdatedAt = updatedAt;
    }
    for (const entry of raw.nonces) {
      if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
        throw new ChainError(
          `operator nonce state ${JSON.stringify(path)} is corrupt`,
          "state_corrupt",
        );
      }
      const record = entry as Record<string, unknown>;
      if (
        typeof record.nonce !== "string" ||
        record.nonce.trim() === "" ||
        !Number.isSafeInteger(record.expiresAt) ||
        (record.expiresAt as number) < 0
      ) {
        throw new ChainError(
          `operator nonce state ${JSON.stringify(path)} is corrupt`,
          "state_corrupt",
        );
      }
      if ((record.expiresAt as number) > now) {
        this.seenNonces.set(record.nonce, record.expiresAt as number);
      }
    }
  }

  private saveReplayCache(now: number): void {
    if (this.nonceStatePath === undefined) return;
    const nonces = [...this.seenNonces.entries()].map(([nonce, expiresAt]) => ({
      nonce,
      expiresAt,
    }));
    writeJsonStateFile(
      this.nonceStatePath,
      { version: 2, updatedAt: now, nonces },
      { backup: false },
    );
  }
}

export class RateLimiter {
  private readonly limit: number;
  private readonly windowMs: number;
  private readonly clock: () => number;
  private readonly buckets = new Map<string, { windowStart: number; count: number }>();

  constructor(options: RateLimiterOptions) {
    if (!Number.isSafeInteger(options?.limit) || options.limit <= 0) {
      throw new ChainError("rate limit must be a positive whole number", "bad_config");
    }
    if (!Number.isSafeInteger(options.windowMs) || options.windowMs <= 0) {
      throw new ChainError("rate limit window must be a positive whole number", "bad_config");
    }
    this.limit = options.limit;
    this.windowMs = options.windowMs;
    this.clock = options.now ?? (() => Date.now());
    if (typeof this.clock !== "function") {
      throw new ChainError("rate limit clock must be a function", "bad_config");
    }
  }

  check(key: string): RateLimitResult {
    const now = this.clock();
    let bucket = this.buckets.get(key);
    if (!bucket || now - bucket.windowStart >= this.windowMs) {
      bucket = { windowStart: now, count: 0 };
      this.buckets.set(key, bucket);
    }
    if (bucket.count >= this.limit) {
      return {
        allowed: false,
        retryAfterMs: Math.max(1, bucket.windowStart + this.windowMs - now),
        remaining: 0,
      };
    }
    bucket.count += 1;
    return {
      allowed: true,
      retryAfterMs: 0,
      remaining: this.limit - bucket.count,
    };
  }
}
