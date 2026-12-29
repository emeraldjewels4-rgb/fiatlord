/**
 * Dead-man heartbeat sender and outside audit-head anchor for the BTC desk.
 *
 * The heartbeat carries only counts and the audit head. The outside anchor
 * keeps the last accepted head in its own file, away from the desk host. It
 * alerts on a missing heartbeat, a lower audit sequence, a changed MAC for the
 * same sequence, or an invalid audit head.
 */

import { existsSync, readFileSync } from "node:fs";
import { ChainError } from "./errors.ts";
import { writeJsonStateFile } from "./btc-desk-state.ts";

export const DEFAULT_HEARTBEAT_INTERVAL_MS = 30_000;
export const DEFAULT_HEARTBEAT_TIMEOUT_MS = 5_000;
export const DEFAULT_HEARTBEAT_MAX_SILENCE_MS = 90_000;
const ZERO_MAC = "0".repeat(64);
const HEX64_PATTERN = /^[0-9a-f]{64}$/i;

export interface HeartbeatAuditHead {
  seq: number;
  mac: string;
}

export interface HeartbeatPayload {
  service: "nightowl-btc-desk";
  status: "ok";
  at: number;
  paused: boolean;
  openHolds: number;
  audit: HeartbeatAuditHead;
  auditOk: boolean;
}

export interface HeartbeatDesk {
  getPayoutControl(): { paused: boolean };
  listHolds(): readonly unknown[];
}

export interface HeartbeatAuditLog {
  head(): HeartbeatAuditHead & { ok: boolean };
  record(type: string, orderId: string | null, details?: Record<string, unknown>): unknown;
}

export interface BtcDeskHeartbeatOptions {
  url: string;
  intervalMs?: number;
  fetchImpl?: typeof fetch;
  now?: () => number;
  desk: HeartbeatDesk;
  auditLog: HeartbeatAuditLog;
  requestTimeoutMs?: number;
}

export interface BtcDeskHeartbeat {
  sendOnce(): Promise<boolean>;
  stop(): void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateHead(value: unknown): HeartbeatAuditHead | null {
  if (!isRecord(value)) return null;
  const seq = value.seq;
  const mac = value.mac;
  if (!Number.isSafeInteger(seq) || (seq as number) < 0) return null;
  if (typeof mac !== "string" || !HEX64_PATTERN.test(mac)) return null;
  return { seq: seq as number, mac: mac.toLowerCase() };
}

export function validateHeartbeatUrl(raw: unknown): string {
  if (typeof raw !== "string" || raw.trim() === "") {
    throw new ChainError("heartbeat URL is required when heartbeat is enabled", "bad_config");
  }
  const url = raw.trim();
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new ChainError("heartbeat URL must be an http:// or https:// URL", "bad_config");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ChainError("heartbeat URL must be an http:// or https:// URL", "bad_config");
  }
  return url;
}

function validatePositiveWhole(value: unknown, name: string): number {
  if (!Number.isSafeInteger(value) || (value as number) <= 0) {
    throw new ChainError(`${name} must be a positive whole number`, "bad_config");
  }
  return value as number;
}

export function parseHeartbeatPayload(value: unknown): HeartbeatPayload | null {
  if (!isRecord(value)) return null;
  if (value.service !== "nightowl-btc-desk" || value.status !== "ok") return null;
  if (typeof value.at !== "number" || !Number.isFinite(value.at)) return null;
  if (typeof value.paused !== "boolean") return null;
  if (
    !Number.isSafeInteger(value.openHolds) ||
    (value.openHolds as number) < 0
  ) {
    return null;
  }
  if (typeof value.auditOk !== "boolean") return null;
  const audit = validateHead(value.audit);
  if (audit === null) return null;
  return {
    service: "nightowl-btc-desk",
    status: "ok",
    at: value.at,
    paused: value.paused,
    openHolds: value.openHolds as number,
    audit,
    auditOk: value.auditOk,
  };
}

/**
 * Build a heartbeat payload from live desk state and the audit head.
 * The payload has no order addresses, transaction ids, URLs or secrets.
 */
export function buildHeartbeatPayload(
  desk: HeartbeatDesk,
  auditLog: HeartbeatAuditLog,
  now: number,
): HeartbeatPayload {
  let audit: HeartbeatAuditHead = { seq: 0, mac: ZERO_MAC };
  let auditOk = false;
  try {
    const head = auditLog.head();
    const parsed = validateHead(head);
    if (parsed !== null) {
      audit = parsed;
      auditOk = head.ok === true;
    }
  } catch {
    audit = { seq: 0, mac: ZERO_MAC };
    auditOk = false;
  }
  const control = desk.getPayoutControl();
  return {
    service: "nightowl-btc-desk",
    status: "ok",
    at: now,
    paused: control.paused === true,
    openHolds: desk.listHolds().length,
    audit,
    auditOk,
  };
}

export function startBtcDeskHeartbeat(
  options: BtcDeskHeartbeatOptions,
): BtcDeskHeartbeat {
  const url = validateHeartbeatUrl(options?.url);
  const intervalMs = validatePositiveWhole(
    options.intervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS,
    "heartbeat intervalMs",
  );
  const requestTimeoutMs = validatePositiveWhole(
    options.requestTimeoutMs ?? DEFAULT_HEARTBEAT_TIMEOUT_MS,
    "heartbeat requestTimeoutMs",
  );
  if (
    typeof options.desk?.listHolds !== "function" ||
    typeof options.desk?.getPayoutControl !== "function"
  ) {
    throw new ChainError("heartbeat requires a desk with listHolds and getPayoutControl", "bad_config");
  }
  if (typeof options.auditLog?.head !== "function" || typeof options.auditLog?.record !== "function") {
    throw new ChainError("heartbeat requires an audit log", "bad_config");
  }
  const fetchImpl = options.fetchImpl ?? fetch;
  const clock = options.now ?? (() => Date.now());
  let timer: ReturnType<typeof setInterval> | null = null;
  let running: Promise<boolean> | null = null;

  const sendOnce = async (): Promise<boolean> => {
    if (running !== null) return running;
    running = (async () => {
      const payload = buildHeartbeatPayload(options.desk, options.auditLog, clock());
      const controller = new AbortController();
      const requestTimer = setTimeout(() => controller.abort(), requestTimeoutMs);
      if (typeof requestTimer.unref === "function") requestTimer.unref();
      try {
        const response = await fetchImpl(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload),
          signal: controller.signal,
        });
        if (!response.ok) throw new Error("heartbeat response was not ok");
        return true;
      } catch {
        try {
          options.auditLog.record("heartbeat_failed", null, {
            error: "heartbeat send failed",
          });
        } catch {
          // A failed audit write must not stop the heartbeat timer.
        }
        return false;
      } finally {
        clearTimeout(requestTimer);
      }
    })();
    try {
      return await running;
    } finally {
      running = null;
    }
  };

  timer = setInterval(() => {
    void sendOnce();
  }, intervalMs);
  if (typeof timer.unref === "function") timer.unref();

  return {
    sendOnce,
    stop(): void {
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
    },
  };
}

export type AnchorAlertCode =
  | "heartbeat_invalid"
  | "anchor_not_confirmed"
  | "audit_not_ok"
  | "audit_seq_regressed"
  | "audit_mac_changed"
  | "heartbeat_timeout";

export interface AnchorAlert {
  code: AnchorAlertCode;
  message: string;
  at: number;
  expected?: HeartbeatAuditHead;
  received?: HeartbeatAuditHead;
}

export interface AnchorVerifyLike {
  ok: boolean;
  head?: HeartbeatAuditHead;
}

export interface AnchorResult {
  ok: boolean;
  alerts: AnchorAlert[];
  anchor: HeartbeatAuditHead | null;
}

export interface BtcDeskAuditAnchorOptions {
  /** Anchor file on storage away from the desk host. */
  path: string;
  now?: () => number;
  /** Alert when no valid heartbeat arrives for this long. */
  maxSilenceMs?: number;
  onAlert?: (alert: AnchorAlert) => void | Promise<void>;
}

interface StoredAnchor {
  version: 1;
  seq: number;
  mac: string;
  updatedAt: number;
  lastHeartbeatAt: number;
  timeoutAlerted: boolean;
}

export interface BtcDeskAuditAnchorSnapshot {
  anchor: HeartbeatAuditHead | null;
  lastHeartbeatAt: number | null;
  timeoutAlerted: boolean;
}

export class BtcDeskAuditAnchor {
  private readonly path: string;
  private readonly clock: () => number;
  private readonly maxSilenceMs: number;
  private readonly onAlert: ((alert: AnchorAlert) => void | Promise<void>) | null;
  private anchor: HeartbeatAuditHead | null = null;
  private lastHeartbeatAt: number | null = null;
  private timeoutAlerted = false;

  constructor(options: BtcDeskAuditAnchorOptions) {
    if (typeof options?.path !== "string" || options.path.trim() === "") {
      throw new ChainError("audit anchor path is required", "bad_config");
    }
    this.path = options.path.trim();
    this.clock = options.now ?? (() => Date.now());
    this.maxSilenceMs = validatePositiveWhole(
      options.maxSilenceMs ?? DEFAULT_HEARTBEAT_MAX_SILENCE_MS,
      "audit anchor maxSilenceMs",
    );
    this.onAlert = options.onAlert ?? null;
    if (existsSync(this.path)) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(readFileSync(this.path, "utf8"));
      } catch {
        throw new ChainError("audit anchor file is invalid", "bad_config");
      }
      if (!isRecord(parsed) || parsed.version !== 1) {
        throw new ChainError("audit anchor file is invalid", "bad_config");
      }
      const head = validateHead(parsed);
      if (
        head === null ||
        !Number.isSafeInteger(parsed.updatedAt) ||
        !Number.isSafeInteger(parsed.lastHeartbeatAt) ||
        typeof parsed.timeoutAlerted !== "boolean"
      ) {
        throw new ChainError("audit anchor file is invalid", "bad_config");
      }
      this.anchor = head;
      this.lastHeartbeatAt = parsed.lastHeartbeatAt as number;
      this.timeoutAlerted = parsed.timeoutAlerted;
    }
  }

  snapshot(): BtcDeskAuditAnchorSnapshot {
    return {
      anchor: this.anchor === null ? null : { ...this.anchor },
      lastHeartbeatAt: this.lastHeartbeatAt,
      timeoutAlerted: this.timeoutAlerted,
    };
  }

  private persist(): void {
    if (this.anchor === null || this.lastHeartbeatAt === null) return;
    const stored: StoredAnchor = {
      version: 1,
      seq: this.anchor.seq,
      mac: this.anchor.mac,
      updatedAt: this.clock(),
      lastHeartbeatAt: this.lastHeartbeatAt,
      timeoutAlerted: this.timeoutAlerted,
    };
    writeJsonStateFile(this.path, stored);
  }

  private async alert(alert: AnchorAlert): Promise<AnchorAlert> {
    if (this.onAlert !== null) {
      try {
        await this.onAlert(alert);
      } catch {
        // An alert callback failure must not destroy anchor state.
      }
    }
    return alert;
  }

  private async applyConfirmedHead(head: HeartbeatAuditHead): Promise<AnchorResult> {
    const at = this.clock();
    if (this.anchor !== null) {
      if (head.seq < this.anchor.seq) {
        const alert = await this.alert({
          code: "audit_seq_regressed",
          message: `audit sequence went down from ${this.anchor.seq} to ${head.seq}`,
          at,
          expected: { ...this.anchor },
          received: head,
        });
        return { ok: false, alerts: [alert], anchor: { ...this.anchor } };
      }
      if (head.seq === this.anchor.seq && head.mac !== this.anchor.mac) {
        const alert = await this.alert({
          code: "audit_mac_changed",
          message: `audit MAC changed at sequence ${head.seq}`,
          at,
          expected: { ...this.anchor },
          received: head,
        });
        return { ok: false, alerts: [alert], anchor: { ...this.anchor } };
      }
    }
    this.anchor = head;
    this.lastHeartbeatAt = at;
    this.timeoutAlerted = false;
    this.persist();
    return { ok: true, alerts: [], anchor: { ...head } };
  }

  /**
   * Set or check the baseline from a valid GET /audit/verify result.
   * A failed verify result does not change the anchor.
   */
  async acceptVerifyResult(result: AnchorVerifyLike): Promise<AnchorResult> {
    const at = this.clock();
    const head = validateHead(result?.head);
    if (result?.ok !== true || head === null) {
      const alert = await this.alert({
        code: "audit_not_ok",
        message: "audit verification did not return a valid head",
        at,
        ...(head === null ? {} : { received: head }),
      });
      return { ok: false, alerts: [alert], anchor: this.anchor === null ? null : { ...this.anchor } };
    }
    return await this.applyConfirmedHead(head);
  }

  /**
   * Set or check the baseline from explicit operator confirmation, for use
   * when an operator has checked the audit head by hand.
   */
  async confirmAnchor(head: HeartbeatAuditHead): Promise<AnchorResult> {
    const at = this.clock();
    const parsed = validateHead(head);
    if (parsed === null) {
      const alert = await this.alert({
        code: "heartbeat_invalid",
        message: "operator audit head is invalid",
        at,
      });
      return { ok: false, alerts: [alert], anchor: this.anchor === null ? null : { ...this.anchor } };
    }
    return await this.applyConfirmedHead(parsed);
  }

  /**
   * Accept one heartbeat. The first pin is refused until a baseline exists
   * from acceptVerifyResult or confirmAnchor.
   */
  async receive(payload: unknown): Promise<AnchorResult> {
    const at = this.clock();
    const parsed = parseHeartbeatPayload(payload);
    if (parsed === null) {
      const alert = await this.alert({
        code: "heartbeat_invalid",
        message: "heartbeat payload is invalid",
        at,
      });
      return { ok: false, alerts: [alert], anchor: this.anchor === null ? null : { ...this.anchor } };
    }
    if (this.anchor === null) {
      const alert = await this.alert({
        code: "anchor_not_confirmed",
        message: "the first heartbeat pin needs a valid audit verify result or operator confirmation",
        at,
        received: parsed.audit,
      });
      return { ok: false, alerts: [alert], anchor: null };
    }
    const expected = { ...this.anchor };
    this.lastHeartbeatAt = at;
    this.timeoutAlerted = false;

    if (!parsed.auditOk) {
      this.persist();
      const alert = await this.alert({
        code: "audit_not_ok",
        message: "heartbeat reports an invalid audit log",
        at,
        expected,
        received: parsed.audit,
      });
      return { ok: false, alerts: [alert], anchor: expected };
    }

    if (parsed.audit.seq < this.anchor.seq) {
      this.persist();
      const alert = await this.alert({
        code: "audit_seq_regressed",
        message: `audit sequence went down from ${this.anchor.seq} to ${parsed.audit.seq}`,
        at,
        expected,
        received: parsed.audit,
      });
      return { ok: false, alerts: [alert], anchor: expected };
    }
    if (parsed.audit.seq === this.anchor.seq && parsed.audit.mac !== this.anchor.mac) {
      this.persist();
      const alert = await this.alert({
        code: "audit_mac_changed",
        message: `audit MAC changed at sequence ${parsed.audit.seq}`,
        at,
        expected,
        received: parsed.audit,
      });
      return { ok: false, alerts: [alert], anchor: expected };
    }

    const advanced =
      parsed.audit.seq > this.anchor.seq || parsed.audit.mac !== this.anchor.mac;
    if (advanced) this.anchor = parsed.audit;
    this.persist();
    return {
      ok: true,
      alerts: [],
      anchor: this.anchor === null ? null : { ...this.anchor },
    };
  }

  /**
   * Alert once when heartbeats stop for longer than maxSilenceMs.
   * A later accepted heartbeat resets the alert.
   */
  async checkTimeout(): Promise<AnchorResult> {
    const at = this.clock();
    if (this.anchor === null || this.lastHeartbeatAt === null) {
      return { ok: true, alerts: [], anchor: null };
    }
    if (this.timeoutAlerted || at - this.lastHeartbeatAt < this.maxSilenceMs) {
      return { ok: true, alerts: [], anchor: { ...this.anchor } };
    }
    this.timeoutAlerted = true;
    this.persist();
    const alert = await this.alert({
      code: "heartbeat_timeout",
      message: `no valid heartbeat for ${at - this.lastHeartbeatAt} ms`,
      at,
      expected: { ...this.anchor },
    });
    return { ok: false, alerts: [alert], anchor: { ...this.anchor } };
  }
}
