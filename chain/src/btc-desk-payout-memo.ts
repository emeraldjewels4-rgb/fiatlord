/**
 * Shared payout attempt memo used by the payout sender, broadcast lookup and
 * transaction confirmation check.
 */

import { ChainError } from "./errors.ts";

export const PAYOUT_ATTEMPT_MEMO_PREFIX = "nightowl-btc-desk-payout:";
const MAX_MEMO_BYTES = 256;

export function payoutAttemptMemo(attemptId: string): string {
  if (typeof attemptId !== "string" || attemptId.trim() === "") {
    throw new ChainError("attemptId is required", "bad_config");
  }
  const memo = `${PAYOUT_ATTEMPT_MEMO_PREFIX}${attemptId.trim()}`;
  if (Buffer.byteLength(memo, "utf8") > MAX_MEMO_BYTES) {
    throw new ChainError(`payout attempt memo exceeds ${MAX_MEMO_BYTES} bytes`, "bad_config");
  }
  return memo;
}
