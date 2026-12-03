/**
 * Shared transport for read-only JSON APIs.
 *
 * The clients that use this module only perform read-only GET or query POST
 * requests and decode JSON. Keeping URL validation, timeouts, body parsing and
 * HTTP error mapping here means each service only describes its endpoints,
 * authentication headers and its error profile.
 */

import { ChainError } from "./errors.ts";

export const DEFAULT_READ_ONLY_TIMEOUT_MS = 10_000;
export const DEFAULT_READ_ONLY_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

export class ReadOnlyHttpError extends ChainError {
  readonly status: number;
  readonly retryAfterMs: number | undefined;

  constructor(message: string, code: string, status: number, retryAfterMs: number | undefined) {
    super(message, code);
    this.name = "ReadOnlyHttpError";
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

export interface ReadOnlyJsonCodes {
  timeout: string;
  unreachable: string;
  badResponse: string;
  unauthorized: string;
  rateLimited: string;
  notFound: string;
  error: string;
}

export interface ReadOnlyJsonProfile {
  /** Display name used in error messages, e.g. "p2pool". */
  service: string;
  codes: ReadOnlyJsonCodes;
  /** Service-specific 404 message. */
  notFoundMessage: string;
  /** Extra text appended to a 401/403 message. */
  unauthorizedHint?: string;
  /** Extra text appended when a URL contains credentials. */
  credentialsHint?: string;
  /** Optional service-specific message for a status the shared mapping does not cover. */
  failureMessage?: (status: number, body: string) => string | undefined;
}

export interface ReadOnlyJsonClientOptions extends ReadOnlyJsonProfile {
  baseUrl: string;
  /** Injectable for tests; defaults to the global fetch. */
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  headers?: Readonly<Record<string, string>>;
  /** Maximum bytes read from one response; defaults to 4 MiB. */
  maxResponseBytes?: number;
}

export interface ReadOnlyJsonRequestOptions {
  /** The transport is read-only; only GET and read-query POST are allowed. */
  method?: "GET" | "POST";
  /** Pre-serialized JSON body for a POST request. */
  body?: string;
  /** Per-request headers, merged over the client defaults. */
  headers?: Readonly<Record<string, string>>;
  /** Caller-owned cancellation, combined with the per-request timeout. */
  signal?: AbortSignal;
}

export class ReadOnlyJsonClient {
  readonly baseUrl: string;
  private readonly service: string;
  private readonly codes: ReadOnlyJsonCodes;
  private readonly notFoundMessage: string;
  private readonly unauthorizedHint: string;
  private readonly failureMessage: ((status: number, body: string) => string | undefined) | undefined;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly headers: Readonly<Record<string, string>>;
  private readonly maxResponseBytes: number;

  constructor(options: ReadOnlyJsonClientOptions) {
    this.baseUrl = normalizeBaseUrl(options.baseUrl, options.service, options.credentialsHint);
    this.service = options.service;
    this.codes = options.codes;
    this.notFoundMessage = options.notFoundMessage;
    this.unauthorizedHint = options.unauthorizedHint ?? "";
    this.failureMessage = options.failureMessage;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_READ_ONLY_TIMEOUT_MS;
    this.headers = { accept: "application/json", ...options.headers };
    this.maxResponseBytes = options.maxResponseBytes ?? DEFAULT_READ_ONLY_MAX_RESPONSE_BYTES;
    if (!Number.isSafeInteger(this.maxResponseBytes) || this.maxResponseBytes < 1) {
      throw new ChainError(`${this.service} response limit must be a positive integer`, "bad_flag");
    }
  }

  async get<T>(path: string, signal?: AbortSignal): Promise<T> {
    return this.request<T>(path, signal === undefined ? {} : { signal });
  }

  async request<T>(path: string, options: ReadOnlyJsonRequestOptions = {}): Promise<T> {
    const headers = options.headers === undefined
      ? this.headers
      : { ...this.headers, ...options.headers };
    // A credential-bearing request must never echo an upstream body. This is
    // checked after merging so per-request headers (e.g. Blink's x-api-key)
    // are covered as well as client-wide headers.
    const includeResponseBody = !carriesCredentials(headers);
    const timeout = AbortSignal.timeout(this.timeoutMs);
    const signal = options.signal === undefined
      ? timeout
      : AbortSignal.any([timeout, options.signal]);
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method: options.method ?? "GET",
        headers,
        ...(options.body === undefined ? {} : { body: options.body }),
        signal,
      });
    } catch (error) {
      if (options.signal?.aborted) throw error;
      const name = (error as Error).name;
      if (name === "TimeoutError" || name === "AbortError") {
        throw new ChainError(
          `${this.service} did not answer within ${this.timeoutMs} ms`,
          this.codes.timeout,
        );
      }
      throw new ChainError(
        `cannot reach ${this.service} at ${this.baseUrl}: ${(error as Error).message}`,
        this.codes.unreachable,
      );
    }

    const text = await this.readText(response);
    if (!response.ok) {
      throw new ReadOnlyHttpError(
        this.describeFailure(response.status, text, includeResponseBody),
        this.codeForStatus(response.status),
        response.status,
        parseRetryAfter(response.headers.get("retry-after")),
      );
    }

    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      throw new ChainError(
        `${this.service} returned a non-JSON response`,
        this.codes.badResponse,
      );
    }
    return body as T;
  }

  private async readText(response: Response): Promise<string> {
    return readCappedText(response, this.maxResponseBytes, () => this.responseTooLarge());
  }

  private responseTooLarge(): ChainError {
    return new ChainError(
      `${this.service} response exceeded ${this.maxResponseBytes} bytes`,
      this.codes.badResponse,
    );
  }

  private describeFailure(status: number, body: string, includeResponseBody: boolean): string {
    const safeBody = includeResponseBody ? body : "";
    const custom = this.failureMessage?.(status, safeBody);
    if (custom !== undefined) return custom;
    if (status === 401 || status === 403) {
      return `${this.service} rejected the request (HTTP ${status})${this.unauthorizedHint}`;
    }
    if (status === 404) return this.notFoundMessage;
    if (status === 429) return `${this.service} rate limit reached (HTTP ${status})`;
    const detail = safeBody.trim().slice(0, 200);
    return detail.length > 0
      ? `${this.service} request failed with HTTP ${status}: ${detail}`
      : `${this.service} request failed with HTTP ${status}`;
  }

  private codeForStatus(status: number): string {
    if (status === 401 || status === 403) return this.codes.unauthorized;
    if (status === 404) return this.codes.notFound;
    if (status === 429) return this.codes.rateLimited;
    return this.codes.error;
  }
}

/** Read a response body without ever buffering more than `maxBytes`. */
export async function readCappedText(
  response: Response,
  maxBytes: number,
  tooLarge: () => Error,
): Promise<string> {
  const declared = response.headers.get("content-length");
  if (declared !== null) {
    const length = Number(declared);
    if (Number.isSafeInteger(length) && length >= 0 && length > maxBytes) {
      await response.body?.cancel().catch(() => undefined);
      throw tooLarge();
    }
  }

  if (response.body === null) return "";

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw tooLarge();
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

const CREDENTIAL_HEADER = /(^|[-_])(authorization|cookie|credential|secret|token|api[-_]?key|apikey|auth)([-_]|$)/i;

function carriesCredentials(headers: Readonly<Record<string, string>>): boolean {
  return Object.keys(headers).some((name) => CREDENTIAL_HEADER.test(name));
}

function parseRetryAfter(value: string | null): number | undefined {
  if (value === null) return undefined;
  const seconds = Number(value.trim());
  if (Number.isFinite(seconds) && seconds >= 0) return Math.ceil(seconds * 1_000);
  const date = Date.parse(value);
  if (!Number.isFinite(date)) return undefined;
  return Math.max(0, date - Date.now());
}

function normalizeBaseUrl(value: string, service: string, credentialsHint?: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ChainError(`${service} URL must be an absolute http(s) URL`, "bad_flag");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new ChainError(`${service} URL must use http or https`, "bad_flag");
  }
  if (url.search !== "" || url.hash !== "") {
    throw new ChainError(`${service} URL must not include a query or fragment`, "bad_flag");
  }
  if (url.username !== "" || url.password !== "") {
    throw new ChainError(
      `${service} URL must not include credentials${credentialsHint ? `; ${credentialsHint}` : ""}`,
      "bad_flag",
    );
  }
  url.pathname = url.pathname.replace(/\/+$/, "");
  return url.toString().replace(/\/+$/, "");
}
