/**
 * HTTP mapping for a quote answer, shared by the node's fiat endpoint and the
 * standalone quote server.
 *
 * A success is 200 with the outcome exactly as the desk produced it. A
 * no-quote answer is 502 and gains the stable `no_quote` code, so both
 * surfaces answer the same way.
 */

import type { QuoteFailure, QuoteOutcome, QuoteSuccess } from "./quote-service.ts";

export type QuoteHttpBody = QuoteSuccess | (QuoteFailure & { code: "no_quote" });

export interface QuoteHttpResponse {
  status: 200 | 502;
  body: QuoteHttpBody;
}

export function quoteHttpResponse(outcome: QuoteOutcome): QuoteHttpResponse {
  if (!outcome.ok) return { status: 502, body: { ...outcome, code: "no_quote" } };
  return { status: 200, body: outcome };
}
