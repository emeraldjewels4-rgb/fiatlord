#!/usr/bin/env node
// Check that an Ember or Tide update would not overwrite the live config with a
// different genesis. It reads only the config files and the first block of the
// live chain; it writes no files and starts or restarts no services.
//
// Usage:
//   node deploy/check-config-genesis.mjs --profile ember|tide \
//     --live <live-config.json> --repo <repo-config.json> [--data-dir <dir>]

import { createHash } from "node:crypto";
import { closeSync, existsSync, openSync, readFileSync, readSync } from "node:fs";
import { join } from "node:path";

const ZERO_HASH = "0".repeat(64);
const TWO_256 = 1n << 256n;
const MAX_HASH = TWO_256 - 1n;
const GENESIS_BLOCK_VERSION = 1;

function sha256Hex(value) {
  return createHash("sha256").update(value).digest("hex");
}

function canonicalInteger(value) {
  if (!Number.isFinite(value) || !Number.isSafeInteger(value)) {
    throw new Error("canonical JSON numbers must be safe integers");
  }
  return String(value);
}

function canonicalJson(value) {
  if (value === null) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") return canonicalInteger(value);
  if (typeof value === "string") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object") {
    const parts = [];
    for (const key of Object.keys(value).sort()) {
      parts.push(`${JSON.stringify(key)}:${canonicalJson(value[key])}`);
    }
    return `{${parts.join(",")}}`;
  }
  throw new Error("unsupported JSON value");
}

function parseAmount(value, label) {
  if (typeof value !== "string" || !/^\d+$/.test(value)) {
    throw new Error(`${label} must be an integer unit string`);
  }
  return BigInt(value);
}

function genesisStateRoot(allocations, coins) {
  if (!Array.isArray(allocations)) throw new Error("genesis.allocations must be an array");
  const balances = new Map();
  for (const allocation of allocations) {
    if (!allocation || typeof allocation.address !== "string") {
      throw new Error("genesis allocation needs an address");
    }
    const amount = parseAmount(allocation.amount, "genesis allocation amount");
    if (amount === 0n && !balances.has(allocation.address)) continue;
    balances.set(allocation.address, (balances.get(allocation.address) ?? 0n) + amount);
  }

  const coinBalances = new Map();
  for (const coin of coins) {
    if (!coin || typeof coin.symbol !== "string" || coin.symbol.length === 0) {
      throw new Error("genesis coin needs a symbol");
    }
    if (coinBalances.has(coin.symbol)) {
      throw new Error(`duplicate genesis coin ${coin.symbol}`);
    }
    const balancesForCoin = new Map();
    coinBalances.set(coin.symbol, balancesForCoin);
    const coinAllocations = coin.allocations ?? [];
    if (!Array.isArray(coinAllocations)) {
      throw new Error(`genesis coin ${coin.symbol} allocations must be an array`);
    }
    for (const allocation of coinAllocations) {
      if (!allocation || typeof allocation.address !== "string") {
        throw new Error(`genesis coin ${coin.symbol} allocation needs an address`);
      }
      const amount = parseAmount(allocation.amount, `genesis coin ${coin.symbol} allocation amount`);
      if (amount === 0n) continue;
      balancesForCoin.set(
        allocation.address,
        (balancesForCoin.get(allocation.address) ?? 0n) + amount,
      );
    }
  }

  const coinSymbols = [...coinBalances.keys()].sort();
  const coinEntries = new Map();
  for (const symbol of coinSymbols) {
    const quoted = JSON.stringify(symbol);
    for (const [address, amount] of coinBalances.get(symbol)) {
      if (amount <= 0n) continue;
      let entries = coinEntries.get(address);
      if (entries === undefined) {
        entries = [];
        coinEntries.set(address, entries);
      }
      entries.push(`[${quoted},"${amount.toString()}"]`);
    }
  }

  const addresses = new Set();
  for (const [address, balance] of balances) {
    if (balance !== 0n) addresses.add(address);
  }
  for (const address of coinEntries.keys()) addresses.add(address);

  const entries = [...addresses].sort().map((address) => {
    const balance = balances.get(address) ?? 0n;
    const coinText = coinEntries.has(address) ? `,[${coinEntries.get(address).join(",")}]` : "";
    return `[${JSON.stringify(address)},"${balance.toString()}",0${coinText}]`;
  });
  return sha256Hex(`[${entries.join(",")}]`);
}

function configGenesis(configPath) {
  let raw;
  try {
    raw = JSON.parse(readFileSync(configPath, "utf8"));
  } catch (error) {
    throw new Error(`cannot read config ${configPath}: ${error?.message ?? error}`);
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`${configPath} is not a JSON object`);
  }
  const chainId = raw.chainId;
  if (typeof chainId !== "string" || chainId.length === 0) {
    throw new Error(`${configPath} has no chainId`);
  }
  const genesis = raw.genesis;
  if (!genesis || typeof genesis !== "object" || Array.isArray(genesis)) {
    throw new Error(`${configPath} has no genesis object`);
  }
  let timestamp = genesis.timestamp;
  if (typeof timestamp === "string") {
    const parsed = Date.parse(timestamp);
    if (Number.isNaN(parsed)) {
      throw new Error(`${configPath} genesis.timestamp is not an ISO-8601 date`);
    }
    timestamp = parsed;
  }
  if (!Number.isInteger(timestamp) || timestamp <= 0) {
    throw new Error(`${configPath} genesis.timestamp must be a positive integer`);
  }
  const difficulty = genesis.difficulty;
  if (!Number.isInteger(difficulty) || difficulty < 1) {
    throw new Error(`${configPath} genesis.difficulty must be a positive integer`);
  }
  const stateRoot = genesisStateRoot(genesis.allocations ?? [], genesis.coins ?? []);
  const header = {
    version: GENESIS_BLOCK_VERSION,
    chainId,
    height: 0,
    prevHash: ZERO_HASH,
    merkleRoot: ZERO_HASH,
    stateRoot,
    timestamp,
    difficulty,
    nonce: 0,
    miner: "",
  };
  const json = canonicalJson(header);
  const marker = '"nonce":';
  const markerAt = json.indexOf(marker);
  if (markerAt < 0) throw new Error("genesis header has no nonce");
  const valueStart = markerAt + marker.length;
  let valueEnd = valueStart;
  while (valueEnd < json.length && json.charCodeAt(valueEnd) >= 48 && json.charCodeAt(valueEnd) <= 57) {
    valueEnd += 1;
  }
  const prefix = json.slice(0, valueStart);
  const suffix = json.slice(valueEnd);
  const target = TWO_256 / BigInt(difficulty);
  const capped = target >= TWO_256 ? MAX_HASH : target;
  for (let nonce = 0; nonce <= 0xffffffff; nonce += 1) {
    const hash = sha256Hex(`${prefix}${nonce}${suffix}`);
    if (BigInt(`0x${hash}`) < capped) {
      return { chainId, timestamp, difficulty, genesisHash: hash };
    }
  }
  throw new Error(`${configPath}: no genesis nonce found at difficulty ${difficulty}`);
}

function firstBlockGenesisHash(blocksPath) {
  if (!existsSync(blocksPath)) return null;
  const fd = openSync(blocksPath, "r");
  try {
    const buffer = Buffer.alloc(65536);
    let offset = 0;
    let text = "";
    let line = "";
    while (offset < 16 * 1024 * 1024) {
      const bytes = readSync(fd, buffer, 0, buffer.length, offset);
      if (bytes <= 0) break;
      offset += bytes;
      text += buffer.subarray(0, bytes).toString("utf8");
      const newline = text.indexOf("\n");
      if (newline >= 0) {
        line = text.slice(0, newline);
        break;
      }
    }
    if (!line && text.length > 0) line = text;
    const trimmed = line.trim();
    if (trimmed.length === 0) return null;
    const block = JSON.parse(trimmed);
    if (!block || typeof block !== "object" || !block.header || typeof block.header !== "object") {
      throw new Error(`${blocksPath} first line is not a block`);
    }
    if (block.header.height !== 0) {
      throw new Error(`${blocksPath} does not start at genesis height 0`);
    }
    return sha256Hex(canonicalJson(block.header));
  } finally {
    closeSync(fd);
  }
}

function parseArgs(argv) {
  const args = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--profile" || arg === "--live" || arg === "--repo" || arg === "--data-dir") {
      const value = argv[index + 1];
      if (!value) throw new Error(`${arg} needs a value`);
      args[arg.slice(2)] = value;
      index += 1;
    } else if (arg === "-h" || arg === "--help") {
      args.help = true;
    } else {
      throw new Error(`unknown option ${arg}`);
    }
  }
  return args;
}

function fail(message) {
  process.stderr.write(`error: ${message}\n`);
  process.exit(1);
}

try {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write(
      "Usage: check-config-genesis.mjs --profile ember|tide --live <config> --repo <config> [--data-dir <dir>]\n",
    );
    process.exit(0);
  }
  if (!args.profile || !args.live || !args.repo) {
    throw new Error("--profile, --live and --repo are required");
  }
  if (args.profile !== "ember" && args.profile !== "tide") {
    throw new Error(`profile ${args.profile} is not ember or tide`);
  }
  const expectedChainId = `loveriver-${args.profile}-1`;
  const live = configGenesis(args.live);
  const repo = configGenesis(args.repo);
  if (live.chainId !== expectedChainId) {
    throw new Error(`live config ${args.live} is chain ${live.chainId}, expected ${expectedChainId}`);
  }
  if (repo.chainId !== expectedChainId) {
    throw new Error(`repo config ${args.repo} is chain ${repo.chainId}, expected ${expectedChainId}`);
  }
  const liveGenesis = live.genesisHash;
  if (args["data-dir"]) {
    const chainGenesis = firstBlockGenesisHash(join(args["data-dir"], "blocks.jsonl"));
    if (chainGenesis !== null && chainGenesis !== liveGenesis) {
      throw new Error(
        `live config genesis ${liveGenesis} does not match live chain genesis ${chainGenesis}`,
      );
    }
  }
  if (repo.genesisHash !== liveGenesis) {
    throw new Error(
      `repo ${args.profile} genesis ${repo.genesisHash} does not match live genesis ${liveGenesis}; refusing to overwrite ${args.live}`,
    );
  }
  process.stdout.write(`repo and live ${args.profile} genesis match: ${liveGenesis}\n`);
} catch (error) {
  fail(error?.message ?? String(error));
}
