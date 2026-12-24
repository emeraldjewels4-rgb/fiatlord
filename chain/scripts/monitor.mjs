#!/usr/bin/env node
// Lightweight health monitor for the single-server stack.
// Exit code 0 when everything is healthy, 1 otherwise. Prints a JSON summary.
// Usage: node chain/scripts/monitor.mjs [--loveriver http://127.0.0.1:8545] [--zipchain http://127.0.0.1:5000]

const args = process.argv.slice(2);
function arg(name, fallback) {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
}
const loveriver = arg("--loveriver", "http://127.0.0.1:8545");
const zipchain = arg("--zipchain", "http://127.0.0.1:5000");

async function check(label, url, fn) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
    const body = await res.json().catch(() => ({}));
    const ok = res.ok && (typeof fn === "function" ? fn(body) : true);
    return { label, url, ok, status: res.status, body };
  } catch (error) {
    return { label, url, ok: false, error: String(error?.message ?? error) };
  }
}

const results = await Promise.all([
  check("loveriver-health", `${loveriver}/health`, (b) => b?.status === "ok"),
  check("loveriver-status", `${loveriver}/api/status`, (b) => typeof b?.height === "number"),
  check("zipchain-health", `${zipchain}/health`, (b) => b?.status === "ok"),
]);

const ok = results.every((r) => r.ok);
console.log(JSON.stringify({ ok, checkedAt: new Date().toISOString(), results }, null, 2));
process.exit(ok ? 0 : 1);
