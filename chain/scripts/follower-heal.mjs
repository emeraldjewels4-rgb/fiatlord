#!/usr/bin/env node
// Safe self-healing watchdog for an Ember or Tide follower.
//
// Usage:
//   node chain/scripts/follower-heal.mjs --chain ember|tide [options]
//
// Options:
//   --chain NAME                 ember or tide (required)
//   --seed URL                   seed node API (default http://127.0.0.1:8555 or 8565)
//   --follower URL               follower node API (default http://127.0.0.1:8557 or 8567)
//   --follower-unit NAME         systemd follower unit (default loveriver-<chain>-follower.service)
//   --state-dir DIR              where heal state/marker is written (default /var/lib/loveriver-<chain>)
//   --max-lag-blocks N           lag that needs action (default 10)
//   --min-peers N                minimum follower peers (default 1)
//   --max-restarts N             attempts before stopping for an operator (default 5)
//   --backoff-base-seconds N     first retry delay (default 60)
//   --backoff-max-seconds N      largest retry delay (default 3600)
//   --recovery-timeout-seconds N wait for health and sync after a restart (default 120)
//   --systemctl-bin PATH         systemctl binary (env SYSTEMCTL_BIN)
//   --alert-webhook URL          Slack-compatible webhook URL (env ALERT_WEBHOOK_URL)
//   --dry-run                    report the planned action without changing anything
//
// The watchdog does nothing while the seed and follower are healthy. If the
// follower API is down, has no peers, or falls more than --max-lag-blocks behind
// a healthy seed, it restarts the follower unit with exponential backoff. It
// stops after --max-restarts failed attempts, writes HEAL_STOPPED and alerts.
// A healthy run clears the attempts and markers. No private key or secret is read.
// Exit 0 only when the follower is healthy or a dry-run prints its plan.

import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

function defaultsFor(chain) {
  if (chain === "ember") {
    return {
      chainId: "loveriver-ember-1",
      seed: "http://127.0.0.1:8555",
      follower: "http://127.0.0.1:8557",
      followerUnit: "loveriver-ember-follower.service",
      stateDir: "/var/lib/loveriver-ember",
    };
  }
  if (chain === "tide") {
    return {
      chainId: "loveriver-tide-1",
      seed: "http://127.0.0.1:8565",
      follower: "http://127.0.0.1:8567",
      followerUnit: "loveriver-tide-follower.service",
      stateDir: "/var/lib/loveriver-tide",
    };
  }
  throw new Error("--chain must be ember or tide");
}

function die(message) {
  process.stderr.write(`error: ${message}\n`);
  process.exit(2);
}

function parseArgs(argv) {
  const raw = { chain: "" };
  let dryRun = false;
  const names = {
    "--chain": "chain",
    "--seed": "seed",
    "--follower": "follower",
    "--follower-unit": "followerUnit",
    "--state-dir": "stateDir",
    "--max-lag-blocks": "maxLagBlocks",
    "--min-peers": "minPeers",
    "--max-restarts": "maxRestarts",
    "--backoff-base-seconds": "backoffBaseSeconds",
    "--backoff-max-seconds": "backoffMaxSeconds",
    "--recovery-timeout-seconds": "recoveryTimeoutSeconds",
    "--systemctl-bin": "systemctlBin",
    "--alert-webhook": "alertWebhook",
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--dry-run") {
      dryRun = true;
      continue;
    }
    if (arg === "-h" || arg === "--help") {
      process.stdout.write(
        "Usage: node chain/scripts/follower-heal.mjs --chain ember|tide [--dry-run] [options]\n",
      );
      process.exit(0);
    }
    const eq = arg.indexOf("=");
    const flag = eq >= 0 ? arg.slice(0, eq) : arg;
    const key = names[flag];
    if (!key) die(`unknown option ${arg}`);
    if (eq >= 0) raw[key] = arg.slice(eq + 1);
    else {
      if (i + 1 >= argv.length) die(`${flag} needs a value`);
      raw[key] = argv[++i];
    }
  }
  const chain = String(raw.chain || "").trim().toLowerCase();
  const def = defaultsFor(chain);
  const env = process.env;
  const number = (value, fallback, label, allowZero = true) => {
    if (value === undefined || value === "") return fallback;
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed < 0 || (!allowZero && parsed === 0)) {
      die(`${label} must be a ${allowZero ? "non-negative" : "positive"} number`);
    }
    return parsed;
  };
  return {
    chain,
    chainId: def.chainId,
    seed: raw.seed || env.CHAIN_HEAL_SEED || def.seed,
    follower: raw.follower || env.CHAIN_HEAL_FOLLOWER || def.follower,
    followerUnit: raw.followerUnit || env.CHAIN_HEAL_FOLLOWER_UNIT || def.followerUnit,
    stateDir: raw.stateDir || env.CHAIN_HEAL_STATE_DIR || def.stateDir,
    maxLagBlocks: number(env.CHAIN_HEAL_MAX_LAG_BLOCKS ?? raw.maxLagBlocks, 10, "--max-lag-blocks"),
    minPeers: number(env.CHAIN_HEAL_MIN_PEERS ?? raw.minPeers, 1, "--min-peers"),
    maxRestarts: number(env.CHAIN_HEAL_MAX_RESTARTS ?? raw.maxRestarts, 5, "--max-restarts", false),
    backoffBaseSeconds: number(
      env.CHAIN_HEAL_BACKOFF_BASE_SECONDS ?? raw.backoffBaseSeconds,
      60,
      "--backoff-base-seconds",
    ),
    backoffMaxSeconds: number(
      env.CHAIN_HEAL_BACKOFF_MAX_SECONDS ?? raw.backoffMaxSeconds,
      3600,
      "--backoff-max-seconds",
    ),
    recoveryTimeoutSeconds: number(
      env.CHAIN_HEAL_RECOVERY_TIMEOUT_SECONDS ?? raw.recoveryTimeoutSeconds,
      120,
      "--recovery-timeout-seconds",
    ),
    systemctlBin: raw.systemctlBin || env.SYSTEMCTL_BIN || "systemctl",
    alertWebhook: raw.alertWebhook ?? (env.ALERT_WEBHOOK_URL || ""),
    dryRun,
  };
}

async function fetchStatus(baseUrl, chainId) {
  const url = `${baseUrl.replace(/\/+$/, "")}/api/status`;
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(5000) });
    const body = await response.json().catch(() => ({}));
    const ok = response.ok && typeof body?.height === "number" && body?.chainId === chainId;
    return { ok, status: response.status, body, ...(ok ? {} : { reason: `status did not return ${chainId}` }) };
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error) };
  }
}

function statePath(options) {
  return join(options.stateDir, "heal-state.json");
}

function readState(options) {
  try {
    const value = JSON.parse(readFileSync(statePath(options), "utf8"));
    return {
      attempts: Array.isArray(value.attempts) ? value.attempts.filter(Number.isFinite) : [],
      nextAllowedAt: typeof value.nextAllowedAt === "number" ? value.nextAllowedAt : 0,
      stopped: value.stopped === true,
      lastActionAt: typeof value.lastActionAt === "number" ? value.lastActionAt : 0,
      lastReason: typeof value.lastReason === "string" ? value.lastReason : "",
    };
  } catch {
    return { attempts: [], nextAllowedAt: 0, stopped: false, lastActionAt: 0, lastReason: "" };
  }
}

function writeState(options, state) {
  try {
    mkdirSync(options.stateDir, { recursive: true, mode: 0o750 });
    const target = statePath(options);
    const temp = `${target}.tmp`;
    writeFileSync(temp, `${JSON.stringify({ version: 1, chain: options.chain, ...state }, null, 2)}\n`, {
      mode: 0o600,
    });
    renameSync(temp, target);
  } catch {
    // A missing or read-only state dir must not hide the heal result.
  }
}

function setStoppedMarker(options, result) {
  try {
    mkdirSync(options.stateDir, { recursive: true, mode: 0o750 });
    writeFileSync(
      join(options.stateDir, "HEAL_STOPPED"),
      `${new Date().toISOString()} ${options.chain} ${result.reason ?? "heal stopped"}\n`,
      { mode: 0o640 },
    );
    appendFileSync(
      join(options.stateDir, "heal.log"),
      `${new Date().toISOString()} ${options.chain} stopped: ${result.reason ?? "unknown"}\n`,
      { mode: 0o640 },
    );
  } catch {
    // State output is best effort.
  }
}

function clearStoppedMarker(options) {
  try {
    rmSync(join(options.stateDir, "HEAL_STOPPED"), { force: true });
  } catch {
    // Ignore a missing or read-only marker.
  }
}

async function sendAlert(url, payload) {
  if (!url) return null;
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(5000),
    });
    return { sent: response.ok, status: response.status };
  } catch (error) {
    return { sent: false, error: String(error?.message ?? error) };
  }
}

function sleep(ms) {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

async function isRecovered(options, seedHeight) {
  const follower = await fetchStatus(options.follower, options.chainId);
  if (!follower.ok) return { ok: false, status: follower, reason: "follower API is not healthy" };
  const peers = typeof follower.body.peers === "number" ? follower.body.peers : 0;
  if (peers < options.minPeers) {
    return { ok: false, status: follower, reason: `only ${peers} peer(s)` };
  }
  const lag = Math.max(0, seedHeight - follower.body.height);
  if (lag > options.maxLagBlocks) {
    return { ok: false, status: follower, reason: `follower is ${lag} block(s) behind` };
  }
  return { ok: true, status: follower, peers, lag };
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const now = Date.now();
  const state = readState(options);
  const [seed, follower] = await Promise.all([
    fetchStatus(options.seed, options.chainId),
    fetchStatus(options.follower, options.chainId),
  ]);

  if (!seed.ok) {
    const output = {
      ok: false,
      chain: options.chain,
      action: "waiting-for-seed",
      reason: `seed is unavailable (${seed.reason ?? seed.error}); not restarting the follower`,
      checkedAt: new Date(now).toISOString(),
    };
    process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
    process.exit(1);
  }

  let reason = "";
  let needsAction = false;
  if (!follower.ok) {
    needsAction = true;
    reason = `follower API is unavailable (${follower.reason ?? follower.error})`;
  } else if ((follower.body.peers ?? 0) < options.minPeers) {
    needsAction = true;
    reason = `follower has ${follower.body.peers ?? 0} peer(s) (min ${options.minPeers})`;
  } else {
    const lag = Math.max(0, seed.body.height - follower.body.height);
    if (lag > options.maxLagBlocks) {
      needsAction = true;
      reason = `follower is ${lag} block(s) behind the seed (max ${options.maxLagBlocks})`;
    }
  }

  if (!needsAction) {
    writeState(options, { attempts: [], nextAllowedAt: 0, stopped: false, lastActionAt: now, lastReason: "" });
    clearStoppedMarker(options);
    const output = {
      ok: true,
      chain: options.chain,
      action: "none",
      checkedAt: new Date(now).toISOString(),
      height: follower.body.height,
      seedHeight: seed.body.height,
      peers: follower.body.peers,
    };
    process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
    return;
  }

  const baseOutput = {
    chain: options.chain,
    action: "restart",
    reason,
    followerUnit: options.followerUnit,
    checkedAt: new Date(now).toISOString(),
  };

  if (state.stopped) {
    const output = {
      ...baseOutput,
      ok: false,
      action: "stopped",
      reason: state.lastReason || "restart limit reached; manual intervention required",
      stopped: true,
    };
    process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
    process.exit(1);
  }

  if (state.nextAllowedAt > now) {
    const output = {
      ...baseOutput,
      ok: false,
      action: "backoff",
      nextAllowedAt: new Date(state.nextAllowedAt).toISOString(),
      attempts: state.attempts.length,
    };
    process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
    process.exit(1);
  }

  if (options.dryRun) {
    const output = { ...baseOutput, ok: true, action: "would-restart", executed: false };
    process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
    return;
  }

  const attempts = [...state.attempts.filter((at) => now - at < 24 * 60 * 60 * 1000), now];
  const lastActionAt = now;
  const restart = spawnSync(options.systemctlBin, ["restart", options.followerUnit], {
    encoding: "utf8",
  });
  if (restart.error || restart.status !== 0) {
    const detail = (restart.stderr || restart.stdout || restart.error?.message || "").trim();
    const backoffSeconds = Math.min(
      options.backoffMaxSeconds,
      options.backoffBaseSeconds * 2 ** Math.min(attempts.length - 1, 12),
    );
    const nextAllowedAt = Date.now() + backoffSeconds * 1000;
    const stopped = attempts.length >= options.maxRestarts;
    const nextState = {
      attempts,
      nextAllowedAt: stopped ? 0 : nextAllowedAt,
      stopped,
      lastActionAt,
      lastReason: `systemctl restart failed${detail ? `: ${detail}` : ""}`,
    };
    writeState(options, nextState);
    const output = {
      ...baseOutput,
      ok: false,
      action: stopped ? "stopped" : "restart-failed",
      attempts: attempts.length,
      stopped,
      ...(stopped ? {} : { nextAllowedAt: new Date(nextAllowedAt).toISOString() }),
      error: nextState.lastReason,
    };
    if (stopped) {
      setStoppedMarker(options, output);
      output.alert = await sendAlert(options.alertWebhook, {
        text: `Loveriver ${options.chain} follower self-heal stopped after ${attempts.length} failed attempt(s): ${nextState.lastReason}`,
        ok: false,
        chain: options.chain,
        chainId: options.chainId,
        ...output,
      });
    }
    process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
    process.exit(1);
  }

  const deadline = Date.now() + options.recoveryTimeoutSeconds * 1000;
  let verdict = await isRecovered(options, seed.body.height);
  while (!verdict.ok && Date.now() < deadline) {
    await sleep(2000);
    verdict = await isRecovered(options, seed.body.height);
  }

  if (verdict.ok) {
    writeState(options, {
      attempts: [],
      nextAllowedAt: 0,
      stopped: false,
      lastActionAt,
      lastReason: "",
    });
    clearStoppedMarker(options);
    const output = {
      ...baseOutput,
      ok: true,
      action: "restarted",
      attempts: attempts.length,
      height: verdict.status.body.height,
      seedHeight: seed.body.height,
      peers: verdict.peers,
      lagBlocks: verdict.lag,
    };
    process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
    return;
  }

  const backoffSeconds = Math.min(
    options.backoffMaxSeconds,
    options.backoffBaseSeconds * 2 ** Math.min(attempts.length - 1, 12),
  );
  const nextAllowedAt = Date.now() + backoffSeconds * 1000;
  const stopped = attempts.length >= options.maxRestarts;
  const nextState = {
    attempts,
    nextAllowedAt: stopped ? 0 : nextAllowedAt,
    stopped,
    lastActionAt,
    lastReason: verdict.reason ?? "follower did not recover after restart",
  };
  writeState(options, nextState);
  const output = {
    ...baseOutput,
    ok: false,
    action: stopped ? "stopped" : "restart-not-recovered",
    attempts: attempts.length,
    stopped,
    ...(stopped ? {} : { nextAllowedAt: new Date(nextAllowedAt).toISOString() }),
    error: nextState.lastReason,
  };
  if (stopped) {
    setStoppedMarker(options, output);
    output.alert = await sendAlert(options.alertWebhook, {
      text: `Loveriver ${options.chain} follower self-heal stopped after ${attempts.length} attempt(s): ${nextState.lastReason}`,
      ok: false,
      chain: options.chain,
      chainId: options.chainId,
      ...output,
    });
  }
  process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
  process.exit(1);
}

await main();
