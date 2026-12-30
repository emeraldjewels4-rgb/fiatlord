#!/usr/bin/env node
// Health monitor for one Loveriver chain (Ember or Tide) and its follower node.
//
// Usage:
//   node chain/scripts/chain-monitor.mjs --chain ember|tide [options]
//
// Options:
//   --chain NAME            ember or tide (required)
//   --seed URL              seed node API (default http://127.0.0.1:8555 for Ember, 8565 for Tide)
//   --follower URL          follower node API (default http://127.0.0.1:8557 for Ember, 8567 for Tide)
//   --data-dir DIR          chain data directory for the disk check
//   --state-dir DIR         where alert log and failure marker are written (default data dir)
//   --min-peers N           minimum peers required on seed and follower (default 1)
//   --max-block-age M       maximum minutes since the last block (default 5)
//   --min-free-disk P       minimum free disk percent (default 10)
//   --alert-webhook URL     Slack-compatible webhook URL (env ALERT_WEBHOOK_URL)
//   --alert-log FILE        alert log file (default <state-dir>/monitor-alerts.log)
//
// Checks for stalled height, lost peers and low disk space on both the seed and
// the follower. Prints a JSON summary. Exit 0 when all checks pass, 1 otherwise.
// On failure the script appends a line to the alert log, writes MONITOR_FAILED
// in the state directory and posts to the webhook when one is configured. No
// private key or secret is read or printed.

import { appendFileSync, existsSync, mkdirSync, rmSync, statfsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

function defaultsFor(chain) {
  if (chain === "ember") {
    return {
      chainId: "loveriver-ember-1",
      seed: "http://127.0.0.1:8555",
      follower: "http://127.0.0.1:8557",
      dataDir: "/var/lib/loveriver-ember",
    };
  }
  if (chain === "tide") {
    return {
      chainId: "loveriver-tide-1",
      seed: "http://127.0.0.1:8565",
      follower: "http://127.0.0.1:8567",
      dataDir: "/var/lib/loveriver-tide",
    };
  }
  throw new Error("--chain must be ember or tide");
}

function parseArgs(argv) {
  const raw = { chain: "", seed: "", follower: "", dataDir: "", stateDir: "", alertLog: "" };
  const names = {
    "--chain": "chain",
    "--seed": "seed",
    "--follower": "follower",
    "--data-dir": "dataDir",
    "--state-dir": "stateDir",
    "--alert-log": "alertLog",
    "--min-peers": "minPeers",
    "--max-block-age": "maxBlockAge",
    "--min-free-disk": "minFreeDisk",
    "--alert-webhook": "alertWebhook",
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const eq = arg.indexOf("=");
    const flag = eq >= 0 ? arg.slice(0, eq) : arg;
    const key = names[flag];
    if (!key) continue;
    if (eq >= 0) {
      raw[key] = arg.slice(eq + 1);
    } else if (i + 1 < argv.length) {
      raw[key] = argv[i + 1];
      i += 1;
    }
  }
  const chain = String(raw.chain || "").trim().toLowerCase();
  const def = defaultsFor(chain);
  return {
    chain,
    chainId: def.chainId,
    seed: raw.seed || def.seed,
    follower: raw.follower || def.follower,
    dataDir: raw.dataDir || def.dataDir,
    stateDir: raw.stateDir || raw.dataDir || def.dataDir,
    alertLog: raw.alertLog || "",
    minPeers: Number(process.env.CHAIN_MONITOR_MIN_PEERS ?? raw.minPeers ?? "1"),
    maxBlockAge: Number(process.env.CHAIN_MONITOR_MAX_BLOCK_AGE_MINUTES ?? raw.maxBlockAge ?? "5"),
    minFreeDisk: Number(process.env.CHAIN_MONITOR_MIN_FREE_DISK_PERCENT ?? raw.minFreeDisk ?? "10"),
    alertWebhook: raw.alertWebhook ?? (process.env.ALERT_WEBHOOK_URL || ""),
  };
}

async function fetchStatus(label, baseUrl, chainId) {
  const url = `${baseUrl.replace(/\/+$/, "")}/api/status`;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
    const body = await res.json().catch(() => ({}));
    const ok = res.ok && typeof body?.height === "number" && body?.chainId === chainId;
    return {
      label,
      url,
      ok,
      status: res.status,
      ...(ok ? {} : { reason: `status did not return ${chainId}` }),
      body,
    };
  } catch (error) {
    return { label, url, ok: false, error: String(error?.message ?? error) };
  }
}

function blockAgeResult(label, status, maxMinutes, now) {
  const timestamp = status.body?.timestamp;
  if (typeof timestamp !== "number" || !Number.isFinite(timestamp)) {
    return { label: `${label}-block-age`, ok: false, reason: "status has no block timestamp" };
  }
  const ageSeconds = Math.max(0, Math.floor((now - timestamp) / 1000));
  const maxSeconds = maxMinutes * 60;
  const ok = ageSeconds <= maxSeconds;
  return {
    label: `${label}-block-age`,
    ok,
    ageSeconds,
    maxAgeSeconds: maxSeconds,
    height: status.body.height,
    ...(ok ? {} : { reason: `height ${status.body.height} is stalled: last block is ${ageSeconds}s old (max ${maxSeconds}s)` }),
  };
}

function peersResult(label, status, minPeers) {
  const peers = typeof status.body?.peers === "number" ? status.body.peers : 0;
  const ok = peers >= minPeers;
  return {
    label: `${label}-peers`,
    ok,
    peers,
    minPeers,
    ...(ok ? {} : { reason: `only ${peers} peer(s) connected (min ${minPeers})` }),
  };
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

function writeAlertTrace(options, failed, checkedAt) {
  try {
    mkdirSync(options.stateDir, { recursive: true, mode: 0o750 });
    const logPath = options.alertLog || join(options.stateDir, "monitor-alerts.log");
    const markerPath = join(options.stateDir, "MONITOR_FAILED");
    const reasons = failed
      .map((r) => `${r.label}${r.reason ? ` (${r.reason})` : r.error ? ` (${r.error})` : ""}`)
      .join("; ");
    appendFileSync(logPath, `${checkedAt} ${options.chain} ${reasons}\n`, { mode: 0o640 });
    writeFileSync(markerPath, `${checkedAt} ${options.chain} ${reasons}\n`, { mode: 0o640 });
    return { log: logPath, marker: markerPath };
  } catch (error) {
    return { error: String(error?.message ?? error) };
  }
}

function clearFailureMarker(options, checkedAt) {
  const markerPath = join(options.stateDir, "MONITOR_FAILED");
  try {
    if (!existsSync(markerPath)) return;
    const logPath = options.alertLog || join(options.stateDir, "monitor-alerts.log");
    appendFileSync(logPath, `${checkedAt} ${options.chain} recovered\n`, { mode: 0o640 });
    rmSync(markerPath, { force: true });
  } catch {
    // A missing marker or read-only state dir must not hide the check result.
  }
}

export async function runChainMonitor(options, { now } = {}) {
  const checkedAtMs = now ?? Date.now();
  const checkedAt = new Date(checkedAtMs).toISOString();
  const [seed, follower] = await Promise.all([
    fetchStatus(`${options.chain}-seed-health`, options.seed, options.chainId),
    fetchStatus(`${options.chain}-follower-health`, options.follower, options.chainId),
  ]);
  const results = [seed, follower];
  if (seed.ok) {
    results.push(blockAgeResult(`${options.chain}-seed`, seed, options.maxBlockAge, checkedAtMs));
    results.push(peersResult(`${options.chain}-seed`, seed, options.minPeers));
  }
  if (follower.ok) {
    results.push(blockAgeResult(`${options.chain}-follower`, follower, options.maxBlockAge, checkedAtMs));
    results.push(peersResult(`${options.chain}-follower`, follower, options.minPeers));
  }
  results.push(checkDisk(options.dataDir, options.minFreeDisk));

  const failed = results.filter((r) => !r.ok);
  const ok = failed.length === 0;
  const output = { ok, chain: options.chain, chainId: options.chainId, checkedAt, results };

  if (ok) {
    clearFailureMarker(options, checkedAt);
    return output;
  }

  const summary = `Loveriver ${options.chain} monitor: ${failed.length} check(s) failed: ${failed
    .map((r) => r.label + (r.reason ? ` (${r.reason})` : r.error ? ` (${r.error})` : ""))
    .join(", ")}`;
  output.alert = { text: summary, trace: writeAlertTrace(options, failed, checkedAt) };
  if (options.alertWebhook) {
    output.alert.webhook = await sendAlert(options.alertWebhook, {
      text: summary,
      ok: false,
      chain: options.chain,
      chainId: options.chainId,
      checkedAt,
      failed: failed.map((r) => ({ label: r.label, reason: r.reason, error: r.error })),
    });
  }
  return output;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const output = await runChainMonitor(options);
  console.log(JSON.stringify(output, null, 2));
  process.exit(output.ok ? 0 : 1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
