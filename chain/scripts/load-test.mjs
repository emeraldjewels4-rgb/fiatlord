#!/usr/bin/env node
// Sends N signed transactions to /api/tx and reports acceptance rate and latency.
// Usage: node chain/scripts/load-test.mjs --rpc http://127.0.0.1:8545 --count 100 --key <privateKey>
import { createTransaction } from "../src/tx.ts";

const args = process.argv.slice(2);
function arg(name, fallback) {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
}
const rpc = arg("--rpc", "http://127.0.0.1:8545");
const count = Number(arg("--count", "50"));
const key = arg("--key", "");
if (!key) { console.error("--key required"); process.exit(1); }

// Derive address via dynamic import of crypto.
const { addressFromPublicKey, publicKeyFromPrivate } = await import("../src/crypto.ts");
const from = addressFromPublicKey(publicKeyFromPrivate(key));

const recipient = "flVKtZaNsNpP6KYb2p1t5gd8brAwocRguTzY";
const results = { accepted: 0, rejected: 0, latencies: [] };
for (let i = 0; i < count; i++) {
  const tx = createTransaction(
    { to: recipient, amount: 1n, fee: 1000000n, nonce: i, timestamp: Date.now() },
    key,
  );
  const start = Date.now();
  try {
    const res = await fetch(`${rpc}/api/tx`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(tx),
    });
    results.latencies.push(Date.now() - start);
    if (res.ok) results.accepted++; else results.rejected++;
  } catch {
    results.rejected++;
  }
}
const avg = results.latencies.reduce((a, b) => a + b, 0) / results.latencies.length;
console.log(JSON.stringify({ from, count, accepted: results.accepted, rejected: results.rejected, avgLatencyMs: Math.round(avg) }, null, 2));
