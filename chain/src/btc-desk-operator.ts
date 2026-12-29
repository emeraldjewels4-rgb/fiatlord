/**
 * Operator client for the NIGHTOWL BTC desk HTTP API.
 *
 * It signs each request with a fresh timestamp and nonce, so operators do not
 * hand-sign raw HTTP requests. The secret stays in memory and is never logged.
 */

import { randomBytes } from "node:crypto";
import { REVIEW_ACTIONS } from "./btc-desk.ts";
import type { ReviewAction, ReviewInput } from "./btc-desk.ts";
import { signOperatorRequest } from "./btc-desk-auth.ts";
import type { OperatorAction } from "./btc-desk-auth.ts";
import { ChainError, errorMessage } from "./errors.ts";

export type { ReviewAction } from "./btc-desk.ts";

const REVIEW_ACTION_LIST = [...REVIEW_ACTIONS].join(", ");

export interface BtcDeskOperatorOptions {
  baseUrl: string;
  secret: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
  nonce?: () => string;
}

export interface RefundInput {
  reason: string;
  txid: string;
}

export interface ReconciliationQuery {
  from?: number;
  to?: number;
}

export type DeskResponse = Record<string, unknown>;

export interface BtcDeskOperatorClient {
  payout(orderId: string): Promise<DeskResponse>;
  review(orderId: string, input: ReviewInput): Promise<DeskResponse>;
  refund(orderId: string, input: RefundInput): Promise<DeskResponse>;
  pause(reason: string): Promise<DeskResponse>;
  resume(): Promise<DeskResponse>;
  reconciliation(query?: ReconciliationQuery): Promise<DeskResponse>;
}

function nonEmpty(value: unknown, name: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new ChainError(`${name} is required`, "bad_request");
  }
  return value.trim();
}

function optionalTxid(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    throw new ChainError("txid must be a string", "bad_request");
  }
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

function wholeTime(value: unknown, name: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new ChainError(`${name} must be a non-negative whole millisecond timestamp`, "bad_request");
  }
  return value;
}

export function createBtcDeskOperatorClient(
  options: BtcDeskOperatorOptions,
): BtcDeskOperatorClient {
  const baseUrl = nonEmpty(options?.baseUrl, "desk base URL").replace(/\/+$/, "");
  if (!/^https?:\/\//i.test(baseUrl)) {
    throw new ChainError("desk base URL must start with http:// or https://", "bad_config");
  }
  const secret = nonEmpty(options?.secret, "operator secret");
  const fetchImpl = options.fetchImpl ?? fetch;
  const clock = options.now ?? (() => Date.now());
  const newNonce = options.nonce ?? (() => randomBytes(16).toString("hex"));

  const call = async (
    method: "GET" | "POST",
    path: string,
    action: OperatorAction,
    signedId: string,
    body?: unknown,
    query?: Record<string, string>,
  ): Promise<DeskResponse> => {
    const timestamp = clock();
    const nonce = newNonce();
    const headers: Record<string, string> = {
      accept: "application/json",
      "x-operator-signature": signOperatorRequest(secret, action, signedId, timestamp, nonce),
      "x-operator-timestamp": String(timestamp),
      "x-operator-nonce": nonce,
    };
    if (body !== undefined) headers["content-type"] = "application/json";

    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query ?? {})) params.set(key, value);
    const suffix = params.toString() === "" ? "" : `?${params.toString()}`;

    let response: Response;
    try {
      response = await fetchImpl(`${baseUrl}${path}${suffix}`, {
        method,
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch (error) {
      throw new ChainError(
        `BTC desk request failed: ${errorMessage(error)}`,
        "desk_unreachable",
      );
    }

    let parsed: unknown;
    const text = await response.text();
    if (text.trim() !== "") {
      try {
        parsed = JSON.parse(text);
      } catch {
        if (response.ok) {
          throw new ChainError("BTC desk returned a non-JSON response", "bad_desk_response");
        }
      }
    }

    if (!response.ok) {
      const record =
        typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>)
          : {};
      const message =
        typeof record.error === "string" && record.error.trim() !== ""
          ? record.error
          : `BTC desk request failed with HTTP ${response.status}`;
      const code =
        typeof record.code === "string" && record.code.trim() !== ""
          ? record.code
          : "desk_error";
      throw new ChainError(message, code);
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new ChainError("BTC desk returned an invalid JSON body", "bad_desk_response");
    }
    return parsed as DeskResponse;
  };

  const review = async (orderId: string, input: ReviewInput): Promise<DeskResponse> => {
    const id = nonEmpty(orderId, "order id");
    const action = nonEmpty(input?.action, "review action") as ReviewAction;
    if (!REVIEW_ACTIONS.has(action)) {
      throw new ChainError(`unknown review action ${action}; use ${REVIEW_ACTION_LIST}`, "bad_request");
    }
    const reason = nonEmpty(input?.reason, "review reason");
    const txid = optionalTxid(input?.txid);
    return await call("POST", `/orders/${encodeURIComponent(id)}/review`, "review", id, {
      action,
      reason,
      ...(txid === undefined ? {} : { txid }),
    });
  };

  return {
    async payout(orderId) {
      const id = nonEmpty(orderId, "order id");
      return await call("POST", `/orders/${encodeURIComponent(id)}/payout`, "payout", id);
    },

    review,

    async refund(orderId, input) {
      const reason = nonEmpty(input?.reason, "refund reason");
      const txid = nonEmpty(input?.txid, "refund transaction id");
      return await review(orderId, { action: "refund", reason, txid });
    },

    async pause(reason) {
      const trimmed = nonEmpty(reason, "pause reason");
      return await call("POST", "/payouts/pause", "pause", "payout-control", {
        reason: trimmed,
      });
    },

    async resume() {
      return await call("POST", "/payouts/resume", "resume", "payout-control");
    },

    async reconciliation(query = {}) {
      const from = wholeTime(query.from, "from");
      const to = wholeTime(query.to, "to");
      const params: Record<string, string> = {};
      if (from !== undefined) params.from = String(from);
      if (to !== undefined) params.to = String(to);
      return await call("GET", "/reconciliation", "report", "reconciliation", undefined, params);
    },
  };
}
