/**
 * Shared transport for read-only JSON APIs.
 *
 * The clients that use this module only perform GET requests and decode JSON.
 * Keeping URL validation, timeouts, body parsing and HTTP error mapping here
 * means each service only describes its endpoints and its error profile.
 */

import { ChainError } from "./errors.ts";

export const DEFAULT_READ_ONLY_TIMEOUT_MS = 10_000;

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
}

export interface ReadOnlyJsonClientOptions extends ReadOnlyJsonProfile {
  baseUrl: string;
  /** Injectable for tests; defaults to the global fetch. */
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  headers?: Readonly<Record<string, string>>;
}

export class ReadOnlyJsonClient {
  readonly baseUrl: string;
  private readonly service: string;
  private readonly codes: ReadOnlyJsonCodes;
  private readonly notFoundMessage: string;
  private readonly unauthorizedHint: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly headers: Readonly<Record<string, string>>;

  constructor(options: ReadOnlyJsonClientOptions) {
    this.baseUrl = normalizeBaseUrl(options.baseUrl, options.service, options.credentialsHint);
    this.service = options.service;
    this.codes = options.codes;
    this.notFoundMessage = options.notFoundMessage;
    this.unauthorizedHint = options.unauthorizedHint ?? "";
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_READ_ONLY_TIMEOUT_MS;
    this.headers = { accept: "application/json", ...options.headers };
  }

  async get<T>(path: string): Promise<T> {
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method: "GET",
        headers: this.headers,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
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

    const text = await response.text();
    if (!response.ok) {
      throw new ChainError(
        this.describeFailure(response.status, text),
        this.codeForStatus(response.status),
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

  private describeFailure(status: number, body: string): string {
    if (status === 401 || status === 403) {
      return `${this.service} rejected the request (HTTP ${status})${this.unauthorizedHint}`;
    }
    if (status === 404) return this.notFoundMessage;
    if (status === 429) return `${this.service} rate limit reached (HTTP ${status})`;
    const detail = body.trim().slice(0, 200);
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
