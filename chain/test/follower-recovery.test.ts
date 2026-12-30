import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { blockHash, createGenesisBlock } from "../src/block.ts";
import { loadConfig } from "../src/config.ts";
import { State } from "../src/state.ts";
import { createWallet } from "../src/wallet.ts";
import { Mempool } from "../src/mempool.ts";
import { P2P } from "../src/p2p.ts";
import { Chain } from "../src/chain.ts";
import { silentLogger, testConfig } from "./helpers.ts";

const CHAIN_DIR = fileURLToPath(new URL("..", import.meta.url));
const SCRIPTS_DIR = join(CHAIN_DIR, "scripts");
const DEPLOY_DIR = join(CHAIN_DIR, "deploy");
const EMBER_CONFIG = join(CHAIN_DIR, "ember.config.json");
const TIDE_CONFIG = join(CHAIN_DIR, "tide.config.json");
const BACKUP_SCRIPT = join(SCRIPTS_DIR, "chain-backup.sh");
const RESTORE_SCRIPT = join(SCRIPTS_DIR, "chain-restore.sh");
const RECOVER_SCRIPT = join(SCRIPTS_DIR, "follower-recover.sh");
const MONITOR_SCRIPT = join(SCRIPTS_DIR, "chain-monitor.mjs");
const HEAL_SCRIPT = join(SCRIPTS_DIR, "follower-heal.mjs");
const DRILL_SCRIPT = join(SCRIPTS_DIR, "recovery-drill.mjs");
const ROLLOUT_SCRIPT = join(DEPLOY_DIR, "rollout-followers.sh");
const PASSPHRASE = "correct horse battery staple";

interface RunResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

function runSync(command: string, args: string[], env: Record<string, string> = {}, cwd = CHAIN_DIR): RunResult {
  const result = spawnSync(command, args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

function runAsync(
  command: string,
  args: string[],
  options: { env?: Record<string, string>; cwd?: string; input?: string } = {},
): Promise<RunResult> {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd: options.cwd ?? CHAIN_DIR,
      env: { ...process.env, ...(options.env ?? {}) },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("close", (code) => resolve({ status: code, stdout, stderr }));
    child.stdin.end(options.input ?? "");
  });
}

function genesisBlockFor(configPath: string): { chainId: string; genesisHash: string; block: unknown } {
  const config = loadConfig(configPath, {});
  const state = State.fromAllocations(
    config.genesis.allocations,
    config.genesis.coins ?? [],
    config.genesis.bridgeAuthority ?? null,
  );
  const block = createGenesisBlock(config, state);
  return { chainId: config.chainId, genesisHash: blockHash(block.header), block };
}

function makeChainData(root: string, configPath = EMBER_CONFIG): { dataDir: string; genesisHash: string; chainId: string } {
  const { chainId, genesisHash, block } = genesisBlockFor(configPath);
  const dataDir = join(root, "data");
  mkdirSync(join(dataDir, "meta"), { recursive: true });
  writeFileSync(join(dataDir, "blocks.jsonl"), `${JSON.stringify(block)}\n`);
  writeFileSync(join(dataDir, "meta", "identity.json"), '{"nodeId":"test-seed"}\n');
  return { dataDir, genesisHash, chainId };
}

function makeKeys(root: string, chain: string, asset: string): { keysDir: string; feeWalletFile: string } {
  const keysDir = join(root, "keys");
  mkdirSync(keysDir, { recursive: true });
  for (const name of ["treasury.json", "deployment.json", "miner.json"]) {
    writeFileSync(join(keysDir, name), JSON.stringify({ address: `fl${name}`, test: true }));
  }
  const feeWalletFile = join(root, `${asset}.json`);
  writeFileSync(feeWalletFile, JSON.stringify({ address: `fl${asset}-fee`, test: true }));
  return { keysDir, feeWalletFile };
}

async function startServer(
  handler: (req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse, body: string) => void,
): Promise<{ url: string; port: number; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => handler(req, res, body));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    port,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address() as AddressInfo;
      server.close(() => resolve(address.port));
    });
  });
}

async function waitForHttp(url: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(1000) });
      if (response.ok) return;
    } catch {
      // Keep waiting for the node to start.
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`timed out waiting for ${url}`);
}

async function waitForChildExit(child: import("node:child_process").ChildProcess, timeoutMs = 10_000): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolve();
    }, timeoutMs);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

test("chain backup makes a verified encrypted offsite copy that restore can verify and open", () => {
  const root = mkdtempSync(join(tmpdir(), "loveriver-offsite-"));
  try {
    const { dataDir } = makeChainData(root);
    const { keysDir, feeWalletFile } = makeKeys(root, "ember", "embr");
    const backupDir = join(root, "backups");
    const offsiteDir = join(root, "offsite");

    const backup = runSync(
      "bash",
      [
        BACKUP_SCRIPT,
        "--chain",
        "ember",
        "--data-dir",
        dataDir,
        "--keys-dir",
        keysDir,
        "--fee-wallet-file",
        feeWalletFile,
        "--backup-dir",
        backupDir,
        "--config",
        EMBER_CONFIG,
        "--offsite-dir",
        offsiteDir,
      ],
      { CHAIN_BACKUP_PASSPHRASE: PASSPHRASE },
    );
    assert.equal(backup.status, 0, backup.stdout + backup.stderr);
    assert.match(backup.stdout, /offsite encrypted backup written/);
    assert.equal(backup.stdout.includes(PASSPHRASE), false, "the passphrase is never printed");
    const encrypted = readdirSync(offsiteDir).find((name) => name.endsWith(".tar.gz.bak"));
    assert.ok(encrypted, "offsite encrypted archive exists");
    assert.ok(existsSync(join(offsiteDir, `${encrypted}.sha256`)), "offsite checksum exists");
    const encryptedPath = join(offsiteDir, encrypted!);
    assert.equal(
      readFileSync(encryptedPath).subarray(0, 12).toString("ascii"),
      "NIGHTOWLBAK1",
      "offsite archive is encrypted",
    );
    assert.equal(readFileSync(encryptedPath).includes(Buffer.from("blocks.jsonl")), false);

    const verified = runSync(
      "bash",
      [RESTORE_SCRIPT, "--chain", "ember", "--offsite-dir", offsiteDir, "--latest", "--verify-only", "--config", EMBER_CONFIG],
      { CHAIN_BACKUP_PASSPHRASE: PASSPHRASE },
    );
    assert.equal(verified.status, 0, verified.stdout + verified.stderr);
    assert.match(verified.stdout, /restore check passed chain=loveriver-ember-1/);

    const wrongPassphrase = runSync(
      "bash",
      [RESTORE_SCRIPT, "--chain", "ember", "--offsite-dir", offsiteDir, "--latest", "--verify-only", "--config", EMBER_CONFIG],
      { CHAIN_BACKUP_PASSPHRASE: "wrong passphrase here" },
    );
    assert.notEqual(wrongPassphrase.status, 0);
    assert.match(wrongPassphrase.stderr, /could not decrypt backup archive/);

    const wrongChain = runSync(
      "bash",
      [RESTORE_SCRIPT, "--chain", "ember", "--offsite-dir", offsiteDir, "--latest", "--verify-only", "--config", TIDE_CONFIG],
      { CHAIN_BACKUP_PASSPHRASE: PASSPHRASE },
    );
    assert.notEqual(wrongChain.status, 0);
    assert.match(wrongChain.stderr, /does not match config loveriver-tide-1/);

    const restored = runSync(
      "bash",
      [
        RESTORE_SCRIPT,
        "--chain",
        "ember",
        "--offsite-dir",
        offsiteDir,
        "--latest",
        "--target",
        join(root, "restored"),
        "--config",
        EMBER_CONFIG,
      ],
      { CHAIN_BACKUP_PASSPHRASE: PASSPHRASE },
    );
    assert.equal(restored.status, 0, restored.stdout + restored.stderr);
    assert.equal(
      readFileSync(join(root, "restored", "data", "blocks.jsonl"), "utf8"),
      readFileSync(join(dataDir, "blocks.jsonl"), "utf8"),
    );
    assert.equal(existsSync(join(root, "restored", "keys", "etc", "loveriver-ember", "miner.json")), true);
    assert.equal(existsSync(join(root, "restored", "data", "meta", "identity.json")), false);

    // Any tampering with the offsite checksum or archive is refused.
    const checksumPath = join(offsiteDir, `${encrypted}.sha256`);
    writeFileSync(checksumPath, `${"0".repeat(64)}  ${encrypted}\n`);
    const badChecksum = runSync(
      "bash",
      [RESTORE_SCRIPT, "--chain", "ember", "--offsite-dir", offsiteDir, "--latest", "--verify-only", "--config", EMBER_CONFIG],
      { CHAIN_BACKUP_PASSPHRASE: PASSPHRASE },
    );
    assert.notEqual(badChecksum.status, 0);
    assert.match(badChecksum.stderr, /checksum mismatch/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("follower-recover restores one archive in one command and preserves identity", async () => {
  const root = mkdtempSync(join(tmpdir(), "loveriver-follower-recover-"));
  let server: Awaited<ReturnType<typeof startServer>> | null = null;
  try {
    const { dataDir: seedData } = makeChainData(root);
    const { keysDir, feeWalletFile } = makeKeys(root, "ember", "embr");
    const backupDir = join(root, "backups");
    const made = runSync("bash", [
      BACKUP_SCRIPT,
      "--chain",
      "ember",
      "--data-dir",
      seedData,
      "--keys-dir",
      keysDir,
      "--fee-wallet-file",
      feeWalletFile,
      "--backup-dir",
      backupDir,
      "--config",
      EMBER_CONFIG,
    ]);
    assert.equal(made.status, 0, made.stdout + made.stderr);
    const archive = join(backupDir, readdirSync(backupDir).find((name) => name.endsWith(".tar.gz"))!);

    const liveData = join(root, "follower", "data");
    mkdirSync(join(liveData, "meta"), { recursive: true });
    writeFileSync(join(liveData, "blocks.jsonl"), '{"broken":true}\n');
    writeFileSync(join(liveData, "meta", "identity.json"), '{"nodeId":"follower-own-id"}\n');

    const genesis = genesisBlockFor(EMBER_CONFIG);
    server = await startServer((req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.url === "/health") res.end('{"status":"ok"}');
      else if (req.url === "/api/status") {
        res.end(JSON.stringify({ chainId: genesis.chainId, genesisHash: genesis.genesisHash, height: 0 }));
      } else res.end("{}");
    });
    const systemctlLog = join(root, "systemctl.log");
    const fakeSystemctl = join(root, "systemctl");
    writeFileSync(
      fakeSystemctl,
      `#!/bin/sh\necho "$@" >> "${systemctlLog}"\nif [ "$1" = "is-active" ]; then exit 0; fi\nexit 0\n`,
      { mode: 0o755 },
    );

    const recovered = await runAsync(
      "bash",
      [
        RECOVER_SCRIPT,
        "--chain",
        "ember",
        "--archive",
        archive,
        "--config",
        EMBER_CONFIG,
        "--data-dir",
        liveData,
        "--unit",
        "loveriver-ember-follower.service",
        "--rpc-port",
        String(server.port),
        "--health-timeout",
        "10",
      ],
      { env: { SYSTEMCTL_BIN: fakeSystemctl } },
    );
    assert.equal(recovered.status, 0, recovered.stdout + recovered.stderr);
    assert.match(recovered.stdout, /follower restored chain=loveriver-ember-1/);
    assert.equal(
      readFileSync(join(liveData, "blocks.jsonl"), "utf8"),
      readFileSync(join(seedData, "blocks.jsonl"), "utf8"),
    );
    assert.equal(
      JSON.parse(readFileSync(join(liveData, "meta", "identity.json"), "utf8")).nodeId,
      "follower-own-id",
      "restore keeps the follower node identity",
    );
    const siblings = readdirSync(join(root, "follower"));
    assert.ok(siblings.some((name) => name.startsWith("data.pre-restore-")), "old data is kept for rollback");
    const log = readFileSync(systemctlLog, "utf8");
    assert.match(log, /is-active --quiet loveriver-ember-follower\.service/);
    assert.match(log, /stop loveriver-ember-follower\.service/);
    assert.match(log, /start loveriver-ember-follower\.service/);

    // A failed start rolls the previous follower data back.
    const liveData2 = join(root, "follower2", "data");
    mkdirSync(join(liveData2, "meta"), { recursive: true });
    writeFileSync(join(liveData2, "blocks.jsonl"), '{"old":"follower-data"}\n');
    const failingSystemctl = join(root, "systemctl-fail");
    const failLog = join(root, "systemctl-fail.log");
    writeFileSync(
      failingSystemctl,
      `#!/bin/sh\necho "$@" >> "${failLog}"\nif [ "$1" = "is-active" ]; then exit 1; fi\nif [ "$1" = "start" ]; then exit 1; fi\nexit 0\n`,
      { mode: 0o755 },
    );
    const failed = await runAsync(
      "bash",
      [
        RECOVER_SCRIPT,
        "--chain",
        "ember",
        "--archive",
        archive,
        "--config",
        EMBER_CONFIG,
        "--data-dir",
        liveData2,
        "--rpc-port",
        String(server.port),
        "--health-timeout",
        "1",
      ],
      { env: { SYSTEMCTL_BIN: failingSystemctl } },
    );
    assert.notEqual(failed.status, 0);
    assert.match(failed.stderr, /did not start with the restored data/);
    assert.equal(
      readFileSync(join(liveData2, "blocks.jsonl"), "utf8"),
      '{"old":"follower-data"}\n',
      "old follower data is put back after a failed start",
    );
  } finally {
    await server?.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("chain monitor checks lag, restarts, peer churn, backup age and suppresses repeat alerts", async () => {
  const root = mkdtempSync(join(tmpdir(), "loveriver-monitor-recovery-"));
  const alerts: unknown[] = [];
  let seedHeight = 100;
  let followerHeight = 99;
  let followerPeers = ["p1"];
  let followerUptime = 1000;
  let followerStale = false;
  const servers: Array<Awaited<ReturnType<typeof startServer>>> = [];
  try {
    // Two tiny servers make seed and follower state independently controllable.
    const seedServer = await startServer((req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.url === "/api/status") {
        res.end(
          JSON.stringify({
            chainId: "loveriver-ember-1",
            height: seedHeight,
            timestamp: Date.now(),
            peers: 2,
            uptimeSeconds: 5000,
          }),
        );
      } else if (req.url === "/api/peers") {
        res.end(JSON.stringify({ nodeId: "seed", peers: [{ id: "seed-peer" }] }));
      } else if (req.url === "/api/accounts?limit=20") {
        res.end(JSON.stringify({ accounts: [] }));
      } else res.end("{}");
    });
    servers.push(seedServer);
    const followerServer = await startServer((req, res, body) => {
      const url = new URL(req.url ?? "/", "http://stub.local");
      res.setHeader("content-type", "application/json");
      if (req.method === "POST" && url.pathname === "/webhook") {
        alerts.push(JSON.parse(body));
        res.end("{}");
      } else if (url.pathname === "/api/status") {
        res.end(
          JSON.stringify({
            chainId: "loveriver-ember-1",
            height: followerHeight,
            timestamp: followerStale ? Date.now() - 3_600_000 : Date.now(),
            peers: followerPeers.length,
            uptimeSeconds: followerUptime,
          }),
        );
      } else if (url.pathname === "/api/peers") {
        res.end(
          JSON.stringify({ nodeId: "follower", peers: followerPeers.map((id) => ({ id })) }),
        );
      } else res.end("{}");
    });
    servers.push(followerServer);
    const backupDir = join(root, "backups");
    mkdirSync(backupDir, { recursive: true });
    const archive = join(backupDir, "loveriver-ember-backup-20261230T000000Z.tar.gz");
    writeFileSync(archive, "backup");
    writeFileSync(`${archive}.sha256`, "checksum");
    const stateDir = join(root, "state");
    const args = [
      MONITOR_SCRIPT,
      "--chain",
      "ember",
      "--seed",
      seedServer.url,
      "--follower",
      followerServer.url,
      "--data-dir",
      root,
      "--state-dir",
      stateDir,
      "--backup-dir",
      backupDir,
      "--min-peers",
      "1",
      "--max-block-age",
      "90",
      "--max-lag-blocks",
      "2",
      "--max-restarts",
      "0",
      "--max-peer-churn",
      "2",
      "--min-free-disk",
      "0",
      "--alert-webhook",
      `${followerServer.url}/webhook`,
      "--alert-repeat-minutes",
      "60",
    ];
    const healthy = await runAsync(process.execPath, args);
    assert.equal(healthy.status, 0, healthy.stdout + healthy.stderr);
    assert.equal(JSON.parse(healthy.stdout).ok, true, healthy.stdout + healthy.stderr);

    // Follower lags too far behind and peers churn: fail and alert once.
    followerHeight = 95;
    followerPeers = ["p2", "p3", "p4", "p5"];
    const lagging = await runAsync(process.execPath, args);
    assert.equal(lagging.status, 1);
    const lagOutput = JSON.parse(lagging.stdout);
    assert.ok(lagOutput.results.some((r: { label: string; ok: boolean }) => r.label === "ember-follower-sync-lag" && !r.ok));
    assert.ok(lagOutput.results.some((r: { label: string; ok: boolean }) => r.label === "ember-peer-churn" && !r.ok));
    assert.equal(alerts.length, 1, "first failure sends one alert");

    followerPeers = ["p6"];
    const repeated = await runAsync(process.execPath, args);
    assert.equal(repeated.status, 1);
    assert.equal(JSON.parse(repeated.stdout).alert?.suppressed, true, repeated.stdout + repeated.stderr);
        assert.equal(alerts.length, 1, "same failing checks do not spam the webhook");

    // Recovery sends one notice and clears the failure marker.
    followerHeight = 100;
    followerPeers = ["p7"];
    const recovered = await runAsync(process.execPath, args);
    assert.equal(recovered.status, 0, recovered.stdout + recovered.stderr);
    assert.equal(existsSync(join(stateDir, "MONITOR_FAILED")), false);
    assert.equal(alerts.length, 2, "recovery sends one notice");

    // A restart (uptime drops) and a stale backup are reported.
    followerUptime = 10;
    const old = Date.now() - 48 * 3_600_000;
    utimesSync(archive, new Date(old), new Date(old));
    const restarted = await runAsync(process.execPath, args);
    assert.equal(restarted.status, 1);
    const restartOutput = JSON.parse(restarted.stdout);
    assert.ok(
      restartOutput.results.some((r: { label: string; ok: boolean }) => r.label === "ember-follower-restarts" && !r.ok),
    );
    assert.ok(
      restartOutput.results.some((r: { label: string; ok: boolean }) => r.label === "ember-backup-age" && !r.ok),
    );
  } finally {
    await Promise.all(servers.map((item) => item.close()));
    rmSync(root, { recursive: true, force: true });
  }
});

test("follower self-heal restarts safely and stops after repeated failures", async () => {
  const root = mkdtempSync(join(tmpdir(), "loveriver-heal-"));
  const servers: Array<Awaited<ReturnType<typeof startServer>>> = [];
  try {
    const healthyFile = join(root, "healthy");
    const seedServer = await startServer((req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.url === "/api/status") {
        res.end(
          JSON.stringify({
            chainId: "loveriver-ember-1",
            height: 100,
            timestamp: Date.now(),
            peers: 2,
          }),
        );
      } else res.end("{}");
    });
    servers.push(seedServer);
    const followerServer = await startServer((req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.url === "/api/status" && existsSync(healthyFile)) {
        res.end(
          JSON.stringify({
            chainId: "loveriver-ember-1",
            height: 100,
            timestamp: Date.now(),
            peers: 1,
          }),
        );
      } else {
        res.writeHead(503);
        res.end('{"status":"down"}');
      }
    });
    servers.push(followerServer);
    const log = join(root, "systemctl.log");
    const fakeSystemctl = join(root, "systemctl");
    writeFileSync(
      fakeSystemctl,
      `#!/bin/sh\necho "$@" >> "${log}"\nif [ "$1" = "restart" ] && [ -n "\${HEAL_MAKE_HEALTHY:-}" ]; then touch "${healthyFile}"; fi\nexit 0\n`,
      { mode: 0o755 },
    );
    const stateDir = join(root, "state");
    const common = [
      HEAL_SCRIPT,
      "--chain",
      "ember",
      "--seed",
      seedServer.url,
      "--follower",
      followerServer.url,
      "--state-dir",
      stateDir,
      "--max-lag-blocks",
      "2",
      "--min-peers",
      "1",
      "--max-restarts",
      "2",
      "--backoff-base-seconds",
      "0",
      "--recovery-timeout-seconds",
      "1",
      "--systemctl-bin",
      fakeSystemctl,
    ];
    const healed = await runAsync(process.execPath, common, { env: { HEAL_MAKE_HEALTHY: "1" } });
    assert.equal(healed.status, 0, healed.stdout + healed.stderr);
    assert.equal(JSON.parse(healed.stdout).action, "restarted");
    assert.match(readFileSync(log, "utf8"), /restart loveriver-ember-follower\.service/);
    assert.equal(existsSync(join(stateDir, "HEAL_STOPPED")), false);

    // Crash loop: the follower stays down after restart, so after max attempts
    // the watchdog stops and requires an operator.
    rmSync(healthyFile, { force: true });
    rmSync(stateDir, { recursive: true, force: true });
    const failing = await runAsync(process.execPath, common, { env: { HEAL_MAKE_HEALTHY: "" } });
    assert.equal(failing.status, 1);
    const first = JSON.parse(failing.stdout);
    assert.equal(first.stopped, false);
    assert.equal(first.action, "restart-not-recovered");
    assert.equal(existsSync(join(stateDir, "HEAL_STOPPED")), false);
    const stopped = await runAsync(process.execPath, common, { env: { HEAL_MAKE_HEALTHY: "" } });
    assert.equal(stopped.status, 1);
    const second = JSON.parse(stopped.stdout);
    assert.equal(second.stopped, true);
    assert.equal(second.action, "stopped");
    assert.equal(existsSync(join(stateDir, "HEAL_STOPPED")), true);
    const callsAfterFail = readFileSync(log, "utf8").trim().split("\n").length;
    const stoppedAgain = await runAsync(process.execPath, common, { env: { HEAL_MAKE_HEALTHY: "" } });
    assert.equal(stoppedAgain.status, 1);
    assert.equal(JSON.parse(stoppedAgain.stdout).action, "stopped");
    assert.equal(readFileSync(log, "utf8").trim().split("\n").length, callsAfterFail, "stopped watchdog does not restart again");
  } finally {
    await Promise.all(servers.map((item) => item.close()));
    rmSync(root, { recursive: true, force: true });
  }
});

test("follower rollout updates in batches and pauses before later hosts on bad health", async () => {
  const root = mkdtempSync(join(tmpdir(), "loveriver-rollout-"));
  try {
    const log = join(root, "rollout.log");
    const deploy = join(root, "deploy-remote-fake");
    writeFileSync(
      deploy,
      `#!/usr/bin/env bash\necho "deploy $*" >> "${log}"\necho "profile args: $*"\nexit 0\n`,
      { mode: 0o755 },
    );
    const ssh = join(root, "ssh-fake");
    writeFileSync(
      ssh,
      `#!/usr/bin/env bash\necho "ssh $*" >> "${log}"\nargs=("$@")\nn=\${#args[@]}\nhost="\${args[$((n-2))]}"\ncmd="\${args[$((n-1))]}"\nif [[ "$cmd" == *"systemctl show"* ]]; then\n  if [[ "$host" == "\${FAIL_RESTART_HOST:-}" ]] && grep -q "^deploy .*\${host}$" "${log}"; then echo 4; else echo 0; fi\n  exit 0\nfi\nif [[ "$cmd" == *"chain-monitor.mjs"* ]]; then\n  if [[ "$host" == "\${FAIL_HEALTH_HOST:-}" ]]; then echo '{"ok":false}'; exit 1; fi\n  echo '{"ok":true}'; exit 0\nfi\nexit 0\n`,
      { mode: 0o755 },
    );
    const result = await runAsync(
      "bash",
      [
        ROLLOUT_SCRIPT,
        "--profile",
        "ember",
        "--hosts",
        "root@h1,root@h2,root@h3,root@h4,root@h5",
        "--batch-size",
        "2",
        "--pause-seconds",
        "0",
        "--max-lag-blocks",
        "4",
        "--max-restarts",
        "1",
        "--no-push",
      ],
      { env: { DEPLOY_REMOTE_BIN: deploy, SSH_BIN: ssh, FAIL_HEALTH_HOST: "root@h3" } },
    );
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, /ROLLOUT PAUSED/);
    assert.match(result.stderr, /root@h5/);
    const text = readFileSync(log, "utf8");
    const deployed = text
      .split("\n")
      .filter((line) => line.startsWith("deploy "))
      .map((line) => line.trim().split(" ").pop());
    assert.deepEqual(deployed, ["root@h1", "root@h2", "root@h3", "root@h4"], "batch 3 is not started after batch 2 fails");
    assert.equal(/deploy .*root@h5/.test(text), false);

    // A restart counter jump pauses the rollout even when the health API is up.
    writeFileSync(log, "");
    const restarted = await runAsync(
      "bash",
      [ROLLOUT_SCRIPT, "--profile", "tide", "--hosts", "root@h1,root@h2", "--batch-size", "1", "--pause-seconds", "0", "--max-restarts", "1", "--no-push"],
      { env: { DEPLOY_REMOTE_BIN: deploy, SSH_BIN: ssh, FAIL_RESTART_HOST: "root@h1" } },
    );
    assert.equal(restarted.status, 1);
    assert.match(restarted.stderr, /restarted 4 time\(s\)/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("peer reconnects use exponential backoff and expose peer stats", async () => {
  const deadPort = await freePort();
  const config = await testConfig({
    p2p: { host: "127.0.0.1", port: 0, peers: [`127.0.0.1:${deadPort}`], maxPeers: 8, deny: [] },
  });
  const chain = await Chain.open(config, { log: silentLogger });
  const p2p = new P2P({
    chain,
    mempool: new Mempool(100),
    config,
    nodeId: "abcabcabcabcabca",
    log: silentLogger,
    reconnectMinMs: 60,
    reconnectMaxMs: 200,
    reconnectTickMs: 10,
  });
  try {
    await p2p.start();
    await new Promise((resolve) => setTimeout(resolve, 260));
    const stats = p2p.stats();
    assert.ok(stats.dialFailures >= 1, "failed dials are counted");
    assert.ok(stats.reconnects >= 1, "reconnect ticks are counted");
    assert.ok(stats.dialAttempts <= 5, `backoff limits retries, got ${stats.dialAttempts} attempts in 260ms`);
    assert.ok(stats.backoffPeers >= 1, "the failed peer is in backoff");
  } finally {
    await p2p.stop();
    await chain.close();
  }
});

test("node repairs a torn block-store tail on restart and recovery drill reaches the seed tip", async () => {
  const root = mkdtempSync(join(tmpdir(), "loveriver-drill-"));
  const childEnv = { ...process.env };
  const seedRpcPort = await freePort();
  const seedP2pPort = await freePort();
  const walletPath = join(root, "miner.json");
  writeFileSync(walletPath, JSON.stringify(createWallet("seed"), null, 2), { mode: 0o600 });
  const seedData = join(root, "seed-data");
  const env = {
    ...childEnv,
    CHAIN_CONFIG: EMBER_CONFIG,
    CHAIN_DATA_DIR: seedData,
    CHAIN_P2P_HOST: "127.0.0.1",
    CHAIN_P2P_PORT: String(seedP2pPort),
    CHAIN_P2P_PEERS: "",
    CHAIN_RPC_HOST: "127.0.0.1",
    CHAIN_RPC_PORT: String(seedRpcPort),
    CHAIN_RPC_MINE: "1",
    CHAIN_MINE: "0",
    CHAIN_MINER_KEY: walletPath,
    CHAIN_EVM_RPC_ENABLED: "0",
    CHAIN_EVM_RPC_PORT: "0",
  };
  const startSeed = () => {
    const log = join(root, `seed-${Date.now()}.log`);
    const child = spawn(process.execPath, ["src/cli.ts", "node"], {
      cwd: CHAIN_DIR,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    const append = (chunk: Buffer) => {
      output += chunk.toString();
      appendFileSync(log, chunk);
    };
    child.stdout?.on("data", append);
    child.stderr?.on("data", append);
    return { child, log, output: () => output };
  };
  let seed = startSeed();
  try {
    const base = `http://127.0.0.1:${seedRpcPort}`;
    await waitForHttp(`${base}/health`);
    const mined = await fetch(`${base}/api/mine`, { method: "POST" });
    assert.equal(mined.status, 200, await mined.text());
    seed.child.kill("SIGKILL");
    await waitForChildExit(seed.child);

    // Simulate a killed append: leave a partial JSON line after the good blocks.
    const blocksPath = join(seedData, "blocks.jsonl");
    const bought = readFileSync(blocksPath, "utf8");
    writeFileSync(blocksPath, `${bought}{"header":{"height":2,"prevHash":"`, { flag: "w" });
    seed = startSeed();
    await waitForHttp(`${base}/health`);
    const status = (await (await fetch(`${base}/api/status`)).json()) as { height: number; chainId: string };
    assert.equal(status.chainId, "loveriver-ember-1");
    assert.equal(status.height, 1, "the torn trailing line is dropped and the chain restarts at the last good block");
    assert.match(readFileSync(seed.log, "utf8") + seed.output(), /repaired|block store|torn/i);

    // Build a verified backup from the recovered seed and run the weekly drill.
    const keys = makeKeys(root, "ember", "embr");
    const backups = join(root, "backups");
    const backup = runSync("bash", [
      BACKUP_SCRIPT,
      "--chain",
      "ember",
      "--data-dir",
      seedData,
      "--keys-dir",
      keys.keysDir,
      "--fee-wallet-file",
      keys.feeWalletFile,
      "--backup-dir",
      backups,
      "--config",
      EMBER_CONFIG,
    ]);
    assert.equal(backup.status, 0, backup.stdout + backup.stderr);
    const drill = await runAsync(process.execPath, [
      DRILL_SCRIPT,
      "--chain",
      "ember",
      "--latest",
      "--backup-dir",
      backups,
      "--config",
      EMBER_CONFIG,
      "--seed",
      base,
      "--seed-peer",
      `127.0.0.1:${seedP2pPort}`,
      "--timeout-seconds",
      "30",
      "--state-dir",
      join(root, "drill-state"),
    ]);
    assert.equal(drill.status, 0, drill.stdout + drill.stderr);
    const report = JSON.parse(drill.stdout);
    assert.equal(report.ok, true);
    assert.ok(report.checks.some((check: { label: string; ok: boolean }) => check.label === "best-hash" && check.ok));
    assert.ok(
      report.checks.some((check: { label: string; ok: boolean }) => check.label === "top-account-balances" && check.ok),
    );
    assert.equal(existsSync(join(root, "drill-state", "RECOVERY_DRILL_FAILED")), false);
  } finally {
    seed.child.kill("SIGTERM");
    await waitForChildExit(seed.child);
    rmSync(root, { recursive: true, force: true });
  }
});
