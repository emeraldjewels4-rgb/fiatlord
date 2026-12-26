#!/usr/bin/env node
// Lightweight health monitor for the single-server stack.
// Exit code 0 when everything is healthy, 1 otherwise. Prints a JSON summary.
//
// Usage:
//   node chain/scripts/monitor.mjs [--loveriver http://127.0.0.1:8545]
//     [--zipchain http://127.0.0.1:5000] [--evm http://127.0.0.1:8546]
//     [--faucet <fl-address>] [--min-faucet <base units>]
//     [--data-dir /path/to/data] [--min-free-disk 10]
//     [--max-block-age 10] [--min-peers 0] [--startup-wait 0]
//
// Environment fallbacks:
//   LOVERIVER_URL, ZIPCHAIN_URL, EVM_RPC_URL, FAUCET_ADDRESS,
//   MIN_FAUCET_BALANCE, DATA_DIR, MIN_FREE_DISK_PERCENT,
//   MAX_BLOCK_AGE_MINUTES, MIN_PEERS, STARTUP_WAIT_SECONDS, ALERT_WEBHOOK_URL
//
// Zero dependencies: Node builtins only.

import { statfsSync } from "node:fs";
import { pathToFileURL } from "node:url";

const BASE_UNITS_PER_COIN = 100_000_000n;

function parseArgs(argv) {
  const options = {
    loveriver: process.env.LOVERIVER_URL || "http://127.0.0.1:8545",
    zipchain: process.env.ZIPCHAIN_URL || "http://127.0.0.1:5000",
    evm: process.env.EVM_RPC_URL || "",
    faucet: process.env.FAUCET_ADDRESS || "",
    minFaucet: process.env.MIN_FAUCET_BALANCE ?? "1000000",
    dataDir: process.env.DATA_DIR || "",
    minFreeDisk: process.env.MIN_FREE_DISK_PERCENT ?? "10",
    maxBlockAge: process.env.MAX_BLOCK_AGE_MINUTES ?? "10",
    minPeers: process.env.MIN_PEERS ?? "0",
    startupWait: process.env.STARTUP_WAIT_SECONDS ?? "0",
    alertWebhook: process.env.ALERT_WEBHOOK_URL || "",
  };
  const names = {
    "--loveriver": "loveriver",
    "--zipchain": "zipchain",
    "--evm": "evm",
    "--faucet": "faucet",
    "--min-faucet": "minFaucet",
    "--data-dir": "dataDir",
    "--min-free-disk": "minFreeDisk",
    "--max-block-age": "maxBlockAge",
    "--min-peers": "minPeers",
    "--startup-wait": "startupWait",
    "--alert-webhook": "alertWebhook",
  };
  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i];
    const eq = raw.indexOf("=");
    const flag = eq >= 0 ? raw.slice(0, eq) : raw;
    const key = names[flag];
    if (!key) continue;
    if (eq >= 0) {
      options[key] = raw.slice(eq + 1);
    } else if (i + 1 < argv.length) {
      options[key] = argv[i + 1];
      i += 1;
    }
  }
  return options;
}

async function check(label, url, fn, extra = {}) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
    const body = await res.json().catch(() => ({}));
    const verdict = typeof fn === "function" ? fn(body) : true;
    const ok = res.ok && verdict === true;
    return {
      label,
      url,
      ok,
      status: res.status,
      ...(typeof verdict === "string" && !ok ? { reason: verdict } : {}),
      body,
      ...extra,
    };
  } catch (error) {
    return { label, url, ok: false, error: String(error?.message ?? error), ...extra };
  }
}

/** Format base units (8 decimals) as a NIGHTOWL decimal string. */
export function formatUnits(baseUnits) {
  const value = BigInt(baseUnits);
  const whole = value / BASE_UNITS_PER_COIN;
  const frac = (value % BASE_UNITS_PER_COIN).toString().padStart(8, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : `${whole}`;
}

/** Evaluate the block timestamp (ms) against the maximum allowed age in minutes. */
export function blockAgeCheck(timestamp, maxMinutes, now = Date.now()) {
  if (typeof timestamp !== "number" || !Number.isFinite(timestamp)) {
    return { ok: false, ageSeconds: null, reason: "status has no block timestamp" };
  }
  const ageSeconds = Math.max(0, Math.floor((now - timestamp) / 1000));
  const maxSeconds = maxMinutes * 60;
  return {
    ok: ageSeconds <= maxSeconds,
    ageSeconds,
    reason: ageSeconds > maxSeconds ? `last block is ${ageSeconds}s old (max ${maxSeconds}s)` : undefined,
  };
}

async function checkEvm(baseUrl) {
  const url = baseUrl.replace(/\/+$/, "");
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }),
      signal: AbortSignal.timeout(5000),
    });
    const body = await res.json().catch(() => ({}));
    const result = typeof body?.result === "string" ? body.result : null;
    const ok = res.ok && result !== null && /^0x[0-9a-fA-F]+$/.test(result);
    return {
      label: "evm-rpc",
      url,
      ok,
      status: res.status,
      ...(result ? { chainId: Number.parseInt(result, 16), result } : {}),
      ...(ok ? {} : { reason: body?.error?.message ?? "eth_chainId did not return a hex chain id" }),
    };
  } catch (error) {
    return { label: "evm-rpc", url, ok: false, error: String(error?.message ?? error) };
  }
}

async function checkZipchain(baseUrl) {
  const url = baseUrl.replace(/\/+$/, "");
  const info = await check(
    "zipchain-health",
    `${url}/info`,
    (b) => (b?.service === "ZipChain node" || b?.status === "ok" ? true : "zipchain /info did not identify the node"),
  );
  if (info.ok || info.status !== 404) return info;
  return check("zipchain-health", `${url}/health`, (b) => (b?.status === "ok" ? true : "zipchain /health was not ok"));
}

function checkDisk(dataDir, minFreeDiskPercent) {
  try {
    const stats = statfsSync(dataDir);
    const blockSize = Number(stats.bsize);
    const totalBytes = Number(stats.blocks) * blockSize;
    const freeBytes = Number(stats.bavail) * blockSize;
    const freePercent = totalBytes > 0 ? (freeBytes / totalBytes) * 100 : 0;
    const ok = freePercent >= minFreeDiskPercent;
    return {
      label: "disk-usage",
      path: dataDir,
      ok,
      freePercent: Number(freePercent.toFixed(2)),
      freeBytes,
      totalBytes,
      ...(ok ? {} : { reason: `free disk ${freePercent.toFixed(2)}% is below ${minFreeDiskPercent}%` }),
    };
  } catch (error) {
    return { label: "disk-usage", path: dataDir, ok: false, error: String(error?.message ?? error) };
  }
}

async function sendAlert(webhookUrl, payload) {
  try {
    const res = await fetch(webhookUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(5000),
    });
    return { sent: res.ok, status: res.status };
  } catch (error) {
    return { sent: false, error: String(error?.message ?? error) };
  }
}

/** Poll the chain health endpoint until it reports ok or the wait expires. */
export async function waitForChainHealth(baseUrl, waitSeconds, { pollMs = 2000 } = {}) {
  const seconds = Number(waitSeconds);
  if (!Number.isFinite(seconds) || seconds <= 0) return false;
  const url = `${String(baseUrl ?? "").replace(/\/+$/, "")}/health`;
  const deadline = Date.now() + seconds * 1000;
  for (;;) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(2000) });
      if (res.ok) {
        const body = await res.json().catch(() => ({}));
        if (body?.status === "ok") return true;
      }
    } catch {
      // The node is still replaying or restarting; keep polling until the deadline.
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) return false;
    await new Promise((resolve) => setTimeout(resolve, Math.min(pollMs, remaining)));
  }
}

export async function runMonitor(options, { now } = {}) {
  await waitForChainHealth(options.loveriver, options.startupWait);
  const checkedAt = now ?? Date.now();
  const minFaucet = BigInt(options.minFaucet || "0");
  const minFreeDisk = Number(options.minFreeDisk);
  const maxBlockAge = Number(options.maxBlockAge);
  const minPeers = Number(options.minPeers);

  const checks = [
    check("loveriver-health", `${options.loveriver}/health`, (b) => b?.status === "ok"),
    check("loveriver-status", `${options.loveriver}/api/status`, (b) => typeof b?.height === "number"),
    checkZipchain(options.zipchain),
  ];

  if (options.faucet) {
    checks.push(
      check(
        "faucet-balance",
        `${options.loveriver}/api/account/${encodeURIComponent(options.faucet)}`,
        (b) => {
          try {
            return BigInt(b?.balance ?? "0") >= minFaucet ? true : `faucet balance is below ${formatUnits(minFaucet)} NIGHTOWL`;
          } catch {
            return "invalid faucet balance in response";
          }
        },
        { address: options.faucet },
      ),
    );
  }
  if (options.dataDir) checks.push(Promise.resolve(checkDisk(options.dataDir, minFreeDisk)));
  if (options.evm) checks.push(checkEvm(options.evm));

  const results = await Promise.all(checks);

  // Derived checks use the status response.
  const status = results.find((r) => r.label === "loveriver-status");
  if (status?.ok && status.body) {
    const age = blockAgeCheck(status.body.timestamp, maxBlockAge, checkedAt);
    results.push({
      label: "loveriver-block-age",
      ok: age.ok,
      ageSeconds: age.ageSeconds,
      maxAgeSeconds: maxBlockAge * 60,
      height: status.body.height,
      ...(age.reason ? { reason: age.reason } : {}),
    });
    const peers = typeof status.body.peers === "number" ? status.body.peers : 0;
    results.push({
      label: "loveriver-peers",
      ok: peers >= minPeers,
      peers,
      minPeers,
      ...(peers < minPeers ? { reason: `only ${peers} peer(s) connected (min ${minPeers})` } : {}),
    });
  }

  // Faucet balance detail: attach parsed amount to the result.
  const faucetResult = results.find((r) => r.label === "faucet-balance");
  if (faucetResult?.ok) {
    const raw = String(faucetResult.body?.balance ?? "0");
    faucetResult.balance = raw;
    faucetResult.balanceNightowl = formatUnits(raw);
  }

  const ok = results.every((r) => r.ok);
  const output = { ok, checkedAt: new Date(checkedAt).toISOString(), results };

  if (!ok && options.alertWebhook) {
    const failed = results.filter((r) => !r.ok);
    output.alert = await sendAlert(options.alertWebhook, {
      text: `Loveriver monitor: ${failed.length} check(s) failed: ${failed
        .map((r) => r.label + (r.reason ? ` (${r.reason})` : r.error ? ` (${r.error})` : ""))
        .join(", ")}`,
      ok,
      checkedAt: output.checkedAt,
      failed: failed.map((r) => r.label),
      results: results.map((r) => ({ label: r.label, ok: r.ok, reason: r.reason, error: r.error })),
    });
  }
  return output;
}

async function main() {
  const output = await runMonitor(parseArgs(process.argv.slice(2)));
  console.log(JSON.stringify(output, null, 2));
  process.exit(output.ok ? 0 : 1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
