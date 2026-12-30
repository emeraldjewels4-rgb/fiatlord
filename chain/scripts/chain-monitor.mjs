#!/usr/bin/env node
// Health monitor for one Loveriver chain (Ember or Tide) and its follower node.
//
// Usage:
//   node chain/scripts/chain-monitor.mjs --chain ember|tide [options]
//
// Options:
//   --chain NAME              ember or tide (required)
//   --seed URL                seed node API (default http://127.0.0.1:8555 for Ember, 8565 for Tide)
//   --follower URL            follower node API (default http://127.0.0.1:8557 for Ember, 8567 for Tide)
//   --data-dir DIR            chain data directory for the disk check
//   --state-dir DIR           where alert, heal and monitor state is written (default data dir)
//   --min-peers N             minimum peers required on seed and follower (default 1)
//   --max-block-age M         maximum minutes since the last block (default 5)
//   --max-lag-blocks N        maximum follower lag behind the seed (default 10)
//   --backup-dir DIR          backup directory to check (default /var/backups/loveriver-<chain>)
//   --max-backup-age-hours N  maximum age of the newest backup (default 26)
//   --max-restarts N          maximum follower restarts in the last hour before alerting (default 2)
//   --max-peer-churn N        maximum peer set changes between checks before alerting (default 20)
//   --alert-repeat-minutes N  repeat an unchanged alert after this many minutes (default 60)
//   --skip-backup             skip the backup age check (used by rollout checks)
//   --text                    print a short operator summary instead of JSON
//   --min-free-disk P         minimum free disk percent (default 10)
//   --alert-webhook URL       Slack-compatible webhook URL (env ALERT_WEBHOOK_URL)
//   --alert-log FILE          alert log file (default <state-dir>/monitor-alerts.log)
//
// Checks for stalled height, lost peers, follower lag, follower restarts, peer
// churn, stale backups and low disk space on seed and follower. Prints JSON by
// default or a short text summary with --text. Exit 0 when all checks pass, 1
// otherwise. On failure the script appends a line to the alert log, writes
// MONITOR_FAILED in the state directory and posts to the webhook when one is
// configured. Repeat alerts for the same failing checks are suppressed for the
// repeat window. A recovered node sends one recovery notice. No private key or
// secret is read or printed.

import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  statfsSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const RESTART_WINDOW_MS = 60 * 60 * 1000;

function defaultsFor(chain) {
  if (chain === "ember") {
    return {
      chainId: "loveriver-ember-1",
      seed: "http://127.0.0.1:8555",
      follower: "http://127.0.0.1:8557",
      dataDir: "/var/lib/loveriver-ember",
      backupDir: "/var/backups/loveriver-ember",
    };
  }
  if (chain === "tide") {
    return {
      chainId: "loveriver-tide-1",
      seed: "http://127.0.0.1:8565",
      follower: "http://127.0.0.1:8567",
      dataDir: "/var/lib/loveriver-tide",
      backupDir: "/var/backups/loveriver-tide",
    };
  }
  throw new Error("--chain must be ember or tide");
}

function parseArgs(argv) {
  const raw = {
    chain: "",
    seed: "",
    follower: "",
    dataDir: "",
    stateDir: "",
    alertLog: "",
    backupDir: "",
  };
  const names = {
    "--chain": "chain",
    "--seed": "seed",
    "--follower": "follower",
    "--data-dir": "dataDir",
    "--state-dir": "stateDir",
    "--alert-log": "alertLog",
    "--backup-dir": "backupDir",
    "--min-peers": "minPeers",
    "--max-block-age": "maxBlockAge",
    "--min-free-disk": "minFreeDisk",
    "--max-lag-blocks": "maxLagBlocks",
    "--max-backup-age-hours": "maxBackupAgeHours",
    "--max-restarts": "maxRestarts",
    "--max-peer-churn": "maxPeerChurn",
    "--alert-repeat-minutes": "alertRepeatMinutes",
    "--alert-webhook": "alertWebhook",
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--skip-backup") {
      raw.skipBackup = true;
      continue;
    }
    if (arg === "--text") {
      raw.text = true;
      continue;
    }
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
  const env = process.env;
  const number = (value, fallback, label) => {
    if (value === undefined || value === "") return fallback;
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed < 0) {
      throw new Error(`${label} must be a non-negative number`);
    }
    return parsed;
  };
  return {
    chain,
    chainId: def.chainId,
    seed: raw.seed || env.CHAIN_MONITOR_SEED || def.seed,
    follower: raw.follower || env.CHAIN_MONITOR_FOLLOWER || def.follower,
    dataDir: raw.dataDir || env.CHAIN_MONITOR_DATA_DIR || def.dataDir,
    stateDir: raw.stateDir || env.CHAIN_MONITOR_STATE_DIR || raw.dataDir || def.dataDir,
    alertLog: raw.alertLog || "",
    backupDir: raw.backupDir || env.CHAIN_MONITOR_BACKUP_DIR || def.backupDir,
    minPeers: number(env.CHAIN_MONITOR_MIN_PEERS ?? raw.minPeers, 1, "--min-peers"),
    maxBlockAge: number(
      env.CHAIN_MONITOR_MAX_BLOCK_AGE_MINUTES ?? raw.maxBlockAge,
      5,
      "--max-block-age",
    ),
    minFreeDisk: number(
      env.CHAIN_MONITOR_MIN_FREE_DISK_PERCENT ?? raw.minFreeDisk,
      10,
      "--min-free-disk",
    ),
    maxLagBlocks: number(
      env.CHAIN_MONITOR_MAX_LAG_BLOCKS ?? raw.maxLagBlocks,
      10,
      "--max-lag-blocks",
    ),
    maxBackupAgeHours: number(
      env.CHAIN_MONITOR_MAX_BACKUP_AGE_HOURS ?? raw.maxBackupAgeHours,
      26,
      "--max-backup-age-hours",
    ),
    maxRestarts: number(
      env.CHAIN_MONITOR_MAX_RESTARTS ?? raw.maxRestarts,
      2,
      "--max-restarts",
    ),
    maxPeerChurn: number(
      env.CHAIN_MONITOR_MAX_PEER_CHURN ?? raw.maxPeerChurn,
      20,
      "--max-peer-churn",
    ),
    alertRepeatMinutes: number(
      env.CHAIN_MONITOR_ALERT_REPEAT_MINUTES ?? raw.alertRepeatMinutes,
      60,
      "--alert-repeat-minutes",
    ),
    skipBackup: raw.skipBackup === true || env.CHAIN_MONITOR_SKIP_BACKUP === "1",
    text: raw.text === true,
    alertWebhook: raw.alertWebhook ?? (env.ALERT_WEBHOOK_URL || ""),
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

async function fetchPeerIds(baseUrl) {
  const url = `${baseUrl.replace(/\/+$/, "")}/api/peers`;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || !Array.isArray(body?.peers)) {
      return { ok: false, peers: [], reason: `peers endpoint returned ${res.status}` };
    }
    const peers = body.peers
      .map((peer) => String(peer?.id ?? peer?.nodeId ?? `${peer?.host ?? ""}:${peer?.port ?? ""}`))
      .filter((id) => id.length > 0)
      .sort();
    return { ok: true, peers };
  } catch (error) {
    return { ok: false, peers: [], reason: String(error?.message ?? error) };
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

function syncLagResult(chain, seed, follower, maxLagBlocks, previous, now) {
  if (!seed.ok || !follower.ok) {
    return {
      label: `${chain}-follower-sync-lag`,
      ok: false,
      reason: "seed or follower status is unavailable",
    };
  }
  const seedHeight = Number(seed.body.height);
  const followerHeight = Number(follower.body.height);
  const lagBlocks = Math.max(0, seedHeight - followerHeight);
  const ok = lagBlocks <= maxLagBlocks;
  const result = {
    label: `${chain}-follower-sync-lag`,
    ok,
    seedHeight,
    followerHeight,
    lagBlocks,
    maxLagBlocks,
    ...(ok
      ? {}
      : { reason: `follower height ${followerHeight} is ${lagBlocks} block(s) behind seed ${seedHeight} (max ${maxLagBlocks})` }),
  };
  if (
    previous?.followerHeight !== undefined &&
    previous?.checkedAtMs !== undefined &&
    now > previous.checkedAtMs
  ) {
    const minutes = (now - previous.checkedAtMs) / 60_000;
    if (minutes > 0) {
      result.syncRateBlocksPerMinute = Number(
        ((followerHeight - previous.followerHeight) / minutes).toFixed(2),
      );
    }
  }
  return result;
}

function peerChurnResult(chain, peerSets, previousSets, maxPeerChurn) {
  let changedPeers = 0;
  let measured = false;
  for (const key of ["seed", "follower"]) {
    const current = peerSets[key];
    const previous = previousSets?.[key];
    if (!current?.ok || !Array.isArray(previous)) continue;
    measured = true;
    const before = new Set(previous);
    const after = new Set(current.peers);
    for (const id of after) if (!before.has(id)) changedPeers += 1;
    for (const id of before) if (!after.has(id)) changedPeers += 1;
  }
  if (!measured) {
    return {
      label: `${chain}-peer-churn`,
      ok: true,
      changedPeers: 0,
      maxPeerChurn,
      note: "no earlier peer snapshot yet",
    };
  }
  const ok = changedPeers <= maxPeerChurn;
  return {
    label: `${chain}-peer-churn`,
    ok,
    changedPeers,
    maxPeerChurn,
    ...(ok
      ? {}
      : { reason: `${changedPeers} peer change(s) since the last check (max ${maxPeerChurn})` }),
  };
}

function restartResult(chain, follower, previous, restarts, maxRestarts, now) {
  const previousUptime = previous?.followerUptimeSeconds;
  const currentUptime = follower.ok ? follower.body?.uptimeSeconds : undefined;
  if (
    typeof previousUptime === "number" &&
    typeof currentUptime === "number" &&
    currentUptime + 2 < previousUptime
  ) {
    restarts.push(now);
  }
  const recent = restarts.filter((at) => now - at <= RESTART_WINDOW_MS);
  restarts.length = 0;
  restarts.push(...recent);
  const ok = recent.length <= maxRestarts;
  return {
    label: `${chain}-follower-restarts`,
    ok,
    restartsInLastHour: recent.length,
    maxRestarts,
    ...(ok
      ? {}
      : { reason: `follower restarted ${recent.length} time(s) in the last hour (max ${maxRestarts})` }),
  };
}

function backupAgeResult(backupDir, chain, maxAgeHours, now) {
  try {
    if (!existsSync(backupDir)) {
      return {
        label: `${chain}-backup-age`,
        ok: false,
        path: backupDir,
        reason: `backup directory ${backupDir} is missing`,
      };
    }
    const archives = readdirSync(backupDir)
      .filter((name) => new RegExp(`^loveriver-${chain}-backup-.*\\.tar\\.gz(\\.bak)?$`).test(name))
      .map((name) => {
        const path = join(backupDir, name);
        const stat = statSync(path);
        return { name, path, mtimeMs: stat.mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    if (archives.length === 0) {
      return {
        label: `${chain}-backup-age`,
        ok: false,
        path: backupDir,
        reason: `no ${chain} backup archive in ${backupDir}`,
      };
    }
    const newest = archives[0];
    const checksumPath = `${newest.path}.sha256`;
    const checksumOk = existsSync(checksumPath);
    const ageHours = Math.max(0, (now - newest.mtimeMs) / 3_600_000);
    const ageOk = ageHours <= maxAgeHours;
    const ok = ageOk && checksumOk;
    let reason;
    if (!checksumOk) reason = `checksum file is missing: ${checksumPath}`;
    else if (!ageOk) {
      reason = `newest backup is ${ageHours.toFixed(1)}h old (max ${maxAgeHours}h)`;
    }
    return {
      label: `${chain}-backup-age`,
      ok,
      path: newest.path,
      ageHours: Number(ageHours.toFixed(2)),
      maxAgeHours,
      checksumPresent: checksumOk,
      ...(ok ? {} : { reason }),
    };
  } catch (error) {
    return {
      label: `${chain}-backup-age`,
      ok: false,
      path: backupDir,
      error: String(error?.message ?? error),
    };
  }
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

function stateFilePath(options) {
  return join(options.stateDir, "monitor-state.json");
}

function readMonitorState(options) {
  try {
    return JSON.parse(readFileSync(stateFilePath(options), "utf8"));
  } catch {
    return {};
  }
}

function writeMonitorState(options, state) {
  try {
    mkdirSync(options.stateDir, { recursive: true, mode: 0o750 });
    const target = stateFilePath(options);
    const temp = `${target}.tmp`;
    writeFileSync(temp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
    renameSync(temp, target);
  } catch {
    // A read-only or missing state dir must not hide the check result.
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
    if (!existsSync(markerPath)) return false;
    const logPath = options.alertLog || join(options.stateDir, "monitor-alerts.log");
    appendFileSync(logPath, `${checkedAt} ${options.chain} recovered\n`, { mode: 0o640 });
    rmSync(markerPath, { force: true });
    return true;
  } catch {
    // A missing marker or read-only state dir must not hide the check result.
    return false;
  }
}

export async function runChainMonitor(options, { now } = {}) {
  const checkedAtMs = now ?? Date.now();
  const checkedAt = new Date(checkedAtMs).toISOString();
  const maxLagBlocks = options.maxLagBlocks ?? 10;
  const maxBackupAgeHours = options.maxBackupAgeHours ?? 26;
  const maxRestarts = options.maxRestarts ?? 2;
  const maxPeerChurn = options.maxPeerChurn ?? 20;
  const alertRepeatMinutes = options.alertRepeatMinutes ?? 60;
  const backupDir = options.backupDir ?? `/var/backups/loveriver-${options.chain}`;
  const previous = readMonitorState(options);

  const [seed, follower] = await Promise.all([
    fetchStatus(`${options.chain}-seed-health`, options.seed, options.chainId),
    fetchStatus(`${options.chain}-follower-health`, options.follower, options.chainId),
  ]);
  const [seedPeers, followerPeers] = await Promise.all([
    seed.ok ? fetchPeerIds(options.seed) : Promise.resolve({ ok: false, peers: [] }),
    follower.ok ? fetchPeerIds(options.follower) : Promise.resolve({ ok: false, peers: [] }),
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
  results.push(syncLagResult(options.chain, seed, follower, maxLagBlocks, previous, checkedAtMs));
  results.push(
    peerChurnResult(
      options.chain,
      { seed: seedPeers, follower: followerPeers },
      previous.peerSets,
      maxPeerChurn,
    ),
  );
  const restarts = Array.isArray(previous.followerRestarts) ? [...previous.followerRestarts] : [];
  results.push(restartResult(options.chain, follower, previous, restarts, maxRestarts, checkedAtMs));
  if (!options.skipBackup) {
    results.push(backupAgeResult(backupDir, options.chain, maxBackupAgeHours, checkedAtMs));
  }
  results.push(checkDisk(options.dataDir, options.minFreeDisk));

  const failed = results.filter((r) => !r.ok);
  const ok = failed.length === 0;
  const output = { ok, chain: options.chain, chainId: options.chainId, checkedAt, results };
  const baseState = {
    version: 1,
    chain: options.chain,
    checkedAtMs,
    followerUptimeSeconds:
      follower.ok && typeof follower.body?.uptimeSeconds === "number"
        ? follower.body.uptimeSeconds
        : previous.followerUptimeSeconds,
    followerHeight:
      follower.ok && typeof follower.body?.height === "number"
        ? follower.body.height
        : previous.followerHeight,
    followerRestarts: restarts,
    peerSets: {
      seed: seedPeers.ok ? seedPeers.peers : previous.peerSets?.seed,
      follower: followerPeers.ok ? followerPeers.peers : previous.peerSets?.follower,
    },
  };

  if (ok) {
    const recovered = clearFailureMarker(options, checkedAt);
    if (recovered && options.alertWebhook) {
      output.alert = {
        webhook: await sendAlert(options.alertWebhook, {
          text: `Loveriver ${options.chain} monitor recovered: all checks pass`,
          ok: true,
          chain: options.chain,
          chainId: options.chainId,
          checkedAt,
        }),
      };
    }
    writeMonitorState(options, {
      ...baseState,
      wasFailing: false,
      lastFailureKey: "",
      lastAlertAt: 0,
    });
    return output;
  }

  const summary = `Loveriver ${options.chain} monitor: ${failed.length} check(s) failed: ${failed
    .map((r) => r.label + (r.reason ? ` (${r.reason})` : r.error ? ` (${r.error})` : ""))
    .join(", ")}`;
  const failureKey = failed
    .map((r) => r.label)
    .sort()
    .join(",");
  const unchanged = previous.wasFailing === true && previous.lastFailureKey === failureKey;
  const repeatMs = alertRepeatMinutes * 60_000;
  const withinRepeat =
    unchanged &&
    typeof previous.lastAlertAt === "number" &&
    previous.lastAlertAt > 0 &&
    checkedAtMs - previous.lastAlertAt < repeatMs;
  const shouldAlert = !withinRepeat;
  output.alert = { text: summary, trace: writeAlertTrace(options, failed, checkedAt), suppressed: !shouldAlert };
  let lastAlertAt = previous.lastAlertAt ?? 0;
  if (shouldAlert) {
    lastAlertAt = checkedAtMs;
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
  }
  writeMonitorState(options, {
    ...baseState,
    wasFailing: true,
    lastFailureKey: failureKey,
    lastAlertAt,
  });
  return output;
}

export function formatMonitorText(output) {
  const lines = [`Loveriver ${output.chain} (${output.chainId}) at ${output.checkedAt}`];
  for (const result of output.results) {
    const detail = [];
    if (result.height !== undefined) detail.push(`height ${result.height}`);
    if (result.lagBlocks !== undefined) detail.push(`lag ${result.lagBlocks} block(s)`);
    if (result.peers !== undefined) detail.push(`peers ${result.peers}`);
    if (result.ageSeconds !== undefined) detail.push(`block age ${result.ageSeconds}s`);
    if (result.ageHours !== undefined) detail.push(`backup age ${result.ageHours}h`);
    if (result.restartsInLastHour !== undefined) detail.push(`restarts ${result.restartsInLastHour}`);
    if (result.changedPeers !== undefined) detail.push(`peer changes ${result.changedPeers}`);
    if (result.freePercent !== undefined) detail.push(`free disk ${result.freePercent}%`);
    const extra = detail.length > 0 ? ` (${detail.join(", ")})` : "";
    lines.push(`${result.ok ? "PASS" : "FAIL"}  ${result.label}${extra}${result.reason ? ` - ${result.reason}` : ""}`);
  }
  if (output.alert?.suppressed) {
    lines.push("Alert suppressed: same failure set is still inside the repeat window.");
  } else if (output.alert) {
    lines.push(`Alert: ${output.alert.text}`);
  }
  lines.push(output.ok ? "HEALTHY" : "NEEDS ATTENTION");
  return `${lines.join("\n")}\n`;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const output = await runChainMonitor(options);
  if (options.text) {
    process.stdout.write(formatMonitorText(output));
  } else {
    console.log(JSON.stringify(output, null, 2));
  }
  process.exit(output.ok ? 0 : 1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
