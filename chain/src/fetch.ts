import { ChainError, errorMessage } from "./errors.ts";
import {
  DEFAULT_READ_ONLY_MAX_RESPONSE_BYTES,
  readCappedText,
} from "./read-only-json.ts";

/** The small slice of `fetch` these modules need, so tests can inject one. */
export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/** A JSON object, or null for anything else. */
export function jsonObject(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** A finite, positive number from a JSON value, or null. */
export function positiveNumber(value: unknown): number | null {
  const number = typeof value === "number" ? value : Number(value);
  return Number.isFinite(number) && number > 0 ? number : null;
}

export interface JsonFetchOptions {
  /** Optional name in errors, e.g. "AssetPairs" */
  what?: string;
  timeoutMs?: number;
  /** Aborted when the caller disconnects or cancels the quote. */
  signal?: AbortSignal;
  /** Maximum bytes read from one response; defaults to 4 MiB. */
  maxResponseBytes?: number;
}

/**
 * Fetch one JSON document, with the timeout and error shape shared by every
 * price venue. The caller owns response validation and quote normalisation.
 */
export async function fetchJson(
  fetchImpl: FetchLike,
  input: string | URL,
  options: JsonFetchOptions = {},
): Promise<unknown> {
  const label = options.what ? ` ${options.what}` : "";
  const timeout = AbortSignal.timeout(options.timeoutMs ?? 8_000);
  const signal = options.signal
    ? AbortSignal.any([timeout, options.signal])
    : timeout;
  let response: Response;
  try {
    response = await fetchImpl(input, {
      headers: { accept: "application/json" },
      signal,
    });
  } catch (error) {
    throw new ChainError(`price feed${label} is unreachable: ${errorMessage(error)}`, "prices_unavailable");
  }

  if (!response.ok) {
    throw new ChainError(`price feed${label} returned HTTP ${response.status}`, "prices_unavailable");
  }

  const maxResponseBytes = options.maxResponseBytes ?? DEFAULT_READ_ONLY_MAX_RESPONSE_BYTES;
  const text = await readCappedText(response, maxResponseBytes, () =>
    new ChainError(
      `price feed${label} response exceeded ${maxResponseBytes} bytes`,
      "prices_unavailable",
    ),
  );
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new ChainError(`price feed${label} is not JSON: ${errorMessage(error)}`, "prices_unavailable");
  }
}
