#!/usr/bin/env node
// Print the dry-run/profile plan for a chain profile. It never writes files,
// starts processes, installs units or reads keys.
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const CHAIN_DIR = fileURLToPath(new URL("..", import.meta.url));
const REPO_ROOT = dirname(CHAIN_DIR);

const PROFILES = {
  entangle: {
    key: "entangle",
    chainId: "loveriver-entangle-1",
    nativeCoin: { name: "NightOwl", symbol: "NIGHTOWL", decimals: 8 },
    nativeSymbol: "NIGHTOWL",
    configFile: "chain/chain.config.json",
    serviceUser: "loveriver-entangle",
    installDir: "/opt/loveriver-entangle",
    dataDir: "/var/lib/loveriver-entangle",
    feeDir: "/var/lib/loveriver-entangle/fee-wallets",
    envFile: "/etc/loveriver-entangle.env",
    backupDir: "/var/backups/loveriver-entangle",
    minerKey: "/etc/loveriver-entangle/miner.json",
    redisPrefix: "loveriver:ratelimit",
    nodeUnit: "loveriver-entangle.service",
    feeUnit: "loveriver-entangle-fee-burn.service",
    feeTimer: "loveriver-entangle-fee-burn.timer",
    p2pPort: 20100,
    rpcPort: 8545,
    evmPort: 8546,
    evmChainId: 7712,
    explorerBasePath: "/",
    feeStartHeight: 172800,
  },
  ember: {
    key: "ember",
    chainId: "loveriver-ember-1",
    nativeCoin: { name: "Ember", symbol: "EMBR", decimals: 8 },
    nativeSymbol: "EMBR",
    configFile: "chain/ember.config.json",
    serviceUser: "loveriver-ember",
    installDir: "/opt/loveriver-ember",
    dataDir: "/var/lib/loveriver-ember",
    feeDir: "/var/lib/loveriver-ember/fee-wallets",
    envFile: "/etc/loveriver-ember.env",
    backupDir: "/var/backups/loveriver-ember",
    minerKey: "/etc/loveriver-ember/miner.json",
    redisPrefix: "loveriver:ratelimit:ember",
    nodeUnit: "loveriver-ember.service",
    feeUnit: "loveriver-ember-fee-burn.service",
    feeTimer: "loveriver-ember-fee-burn.timer",
    p2pPort: 20110,
    rpcPort: 8555,
    evmPort: 8556,
    evmChainId: 7713,
    explorerBasePath: "/ember/",
    feeStartHeight: 1,
  },
  tide: {
    key: "tide",
    chainId: "loveriver-tide-1",
    nativeCoin: { name: "Tide", symbol: "TIDE", decimals: 8 },
    nativeSymbol: "TIDE",
    configFile: "chain/tide.config.json",
    serviceUser: "loveriver-tide",
    installDir: "/opt/loveriver-tide",
    dataDir: "/var/lib/loveriver-tide",
    feeDir: "/var/lib/loveriver-tide/fee-wallets",
    envFile: "/etc/loveriver-tide.env",
    backupDir: "/var/backups/loveriver-tide",
    minerKey: "/etc/loveriver-tide/miner.json",
    redisPrefix: "loveriver:ratelimit:tide",
    nodeUnit: "loveriver-tide.service",
    feeUnit: "loveriver-tide-fee-burn.service",
    feeTimer: "loveriver-tide-fee-burn.timer",
    p2pPort: 20120,
    rpcPort: 8565,
    evmPort: 8566,
    evmChainId: 7714,
    explorerBasePath: "/tide/",
    feeStartHeight: 1,
  },
};

function usage() {
  console.log("Usage: node deploy/profile-render.mjs --profile entangle|ember|tide [--json] [--preflight] [--dry-run]");
}

const args = process.argv.slice(2);
let profileName = "entangle";
let json = false;
let preflight = false;
for (let index = 0; index < args.length; index += 1) {
  const arg = args[index];
  if (arg === "--profile") {
    profileName = args[++index] ?? "";
  } else if (arg.startsWith("--profile=")) {
    profileName = arg.slice("--profile=".length);
  } else if (arg === "--json") {
    json = true;
  } else if (arg === "--preflight") {
    preflight = true;
  } else if (arg === "--dry-run") {
    // Dry-run is the only mode; accept it for the documented command shape.
  } else if (arg === "-h" || arg === "--help") {
    usage();
    process.exit(0);
  } else {
    console.error(`unknown option ${arg}`);
    usage();
    process.exit(2);
  }
}

const profile = Object.hasOwn(PROFILES, profileName) ? PROFILES[profileName] : undefined;
if (!profile) {
  console.error(`unknown profile ${JSON.stringify(profileName)} (expected entangle, ember or tide)`);
  process.exit(2);
}

const files = [
  profile.configFile,
  `chain/deploy/${profile.nodeUnit}`,
  `chain/deploy/${profile.feeUnit}`,
  `chain/deploy/${profile.feeTimer}`,
  `chain/deploy/loveriver-${profile.key}.env.example`,
];
const checks = files.map((file) => ({
  file,
  exists: existsSync(join(REPO_ROOT, file)),
}));
const missing = checks.filter((check) => !check.exists).map((check) => check.file);
const output = {
  dryRun: true,
  profile,
  files,
  units: [profile.nodeUnit, profile.feeUnit, profile.feeTimer],
  writes: [],
  starts: [],
  env: {
    CHAIN_CONFIG: profile.configFile,
    CHAIN_DATA_DIR: profile.dataDir,
    CHAIN_P2P_HOST: "0.0.0.0",
    CHAIN_P2P_PORT: String(profile.p2pPort),
    CHAIN_RPC_HOST: "127.0.0.1",
    CHAIN_RPC_PORT: String(profile.rpcPort),
    CHAIN_RPC_MINE: "0",
    CHAIN_MINE: profile.key === "entangle" ? "1" : "0",
    CHAIN_MINER_KEY: profile.minerKey,
    CHAIN_FEES_DIR: profile.feeDir,
    CHAIN_RATE_LIMIT_REDIS_PREFIX: profile.redisPrefix,
    CHAIN_EVM_RPC_ENABLED: "0",
    CHAIN_EVM_RPC_PORT: String(profile.evmPort),
    CHAIN_EVM_CHAIN_ID: String(profile.evmChainId),
  },
  preflight: {
    ok: missing.length === 0,
    missing,
    checks,
  },
};

if (json) {
  process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
} else {
  console.log(`profile ${profile.key}: ${profile.chainId} (${profile.nativeSymbol})`);
  console.log(`user ${profile.serviceUser}`);
  console.log(`install ${profile.installDir}`);
  console.log(`data ${profile.dataDir}`);
  console.log(`ports p2p ${profile.p2pPort}, api ${profile.rpcPort}, evm ${profile.evmPort} (reserved)`);
  console.log(`unit ${profile.nodeUnit}`);
  console.log(`fee unit ${profile.feeUnit}`);
  console.log(`fee timer ${profile.feeTimer}`);
  console.log(`files:\n  ${files.join("\n  ")}`);
  console.log("writes: []");
  console.log("starts: []");
}
if (preflight && missing.length > 0) process.exit(1);
