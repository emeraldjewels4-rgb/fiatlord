/**
 * Wait for the local Lover River API before a poller starts.
 *
 * On boot the bridge relayer can start before the chain node is listening.
 * Retry the status endpoint without logging an error until it answers, so a
 * normal boot does not fill the log with fetch failures.
 */

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function waitForLoveriverApi({
  url,
  fetchImpl = globalThis.fetch,
  retryMs = 2000,
  log = console.log,
  sleep = defaultSleep,
}) {
  let announced = false;
  for (;;) {
    try {
      const res = await fetchImpl(`${url}/api/status`);
      if (!res.ok) throw new Error(`status fetch: ${res.status}`);
      const body = await res.json();
      const height = Number(body.height ?? body.tipHeight ?? 0);
      if (!Number.isFinite(height)) throw new Error("status fetch: invalid height");
      if (announced) log(`[relayer] Lover River API is ready (height ${height})`);
      return height;
    } catch {
      if (!announced) {
        log(`[relayer] waiting for Lover River API at ${url}...`);
        announced = true;
      }
      await sleep(retryMs);
    }
  }
}
