/**
 * Polygon log polling helpers for the bridge relayer.
 *
 * Public Polygon RPCs load-balance each request across nodes, so the node that
 * answers eth_blockNumber can be ahead of the node that handles the next
 * eth_getLogs call. A range that ends at the reported tip is then rejected with
 * "invalid block range params". Keep the scan a few blocks below the tip, and
 * shrink the range on that error so the caller still advances over exactly the
 * blocks that were scanned.
 */

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Parse a non-negative integer head lag from an environment value. */
export function parseHeadLag(value, fallback = 5) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : fallback;
}

/** True for a Polygon/Bor invalid block range rejection. */
export function isInvalidBlockRange(err) {
  const text = `${err?.shortMessage ?? ""} ${err?.message ?? err}`.toLowerCase();
  return text.includes("invalid block range");
}

/**
 * Next range to scan, or null when the cursor is already at the safe tip.
 * `headLag` keeps eth_getLogs below the reported tip; `maxWindow` caps a poll.
 */
export function polygonPollRange(cursor, tip, { headLag = 5, maxWindow = 1000 } = {}) {
  const safeTip = Math.max(0, tip - headLag);
  if (cursor > safeTip) return null;
  return { safeTip, toBlock: Math.min(safeTip, cursor + maxWindow) };
}

/**
 * Run `query(fromBlock, toBlock)` and, on an invalid block range rejection,
 * lower `toBlock` toward `fromBlock` and retry. Returns the events and the end
 * block actually scanned, so the caller can advance its cursor without skipping
 * an unscanned block.
 */
export async function queryRangeWithRetry(
  query,
  fromBlock,
  toBlock,
  { maxRetries = 5, retryDelayMs = 300, wait = sleep } = {},
) {
  const start = Math.max(0, fromBlock);
  let end = toBlock;
  for (let attempt = 0; ; attempt += 1) {
    try {
      const events = await query(start, end);
      return { events, toBlock: end };
    } catch (err) {
      if (!isInvalidBlockRange(err) || end <= start || attempt >= maxRetries) throw err;
      const width = end - start + 1;
      end = Math.max(start, end - Math.max(1, Math.ceil(width / 4)));
      if (retryDelayMs > 0) await wait(retryDelayMs);
    }
  }
}
