#!/usr/bin/env node
// Create, verify and restore a Loveriver chain data snapshot.
//
// A chain data directory holds:
//   blocks.jsonl   one JSON block per line (append-only; atomic rewrite on reorg)
//   meta/          small JSON metadata files written by the node
//
// A snapshot copies those files plus a manifest.json with the height, head hash
// and a SHA-256 for every file. Restoring a snapshot into a new node skips the
// peer download: the node starts with the full chain and only fetches new blocks.
//
// Usage:
//   node scripts/snapshot.mjs create  <dataDir> <snapshotDir> [--force]
//   node scripts/snapshot.mjs verify  <snapshotDir> [--config <path>]
//   node scripts/snapshot.mjs restore <snapshotDir> <dataDir> [--config <path>] [--force]
//
// Snapshot creation reads blocks.jsonl without locking. If the last line is a
// partial append (the node is writing), that unfinished line is dropped and the
// snapshot stops at the previous complete block. For a strict cut, stop the node
// (or the container) before create/restore. Restore never overwrites a
// non-empty data directory unless --force is given. The node identity file
// (meta/identity.json) is node-local and is never copied by a snapshot.
// Pass --config to verify that the snapshot belongs to the chain and genesis in
// that config before restoring it.

import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";

const FORMAT = "loveriver-chain-snapshot";
const VERSION = 1;
const IDENTITY_FILE = "identity.json";

function fail(message) {
  console.error(`error: ${message}`);
  process.exit(1);
}

function usage() {
  console.log(`Usage:
  node scripts/snapshot.mjs create  <dataDir> <snapshotDir> [--force]
  node scripts/snapshot.mjs verify  <snapshotDir> [--config <path>]
  node scripts/snapshot.mjs restore <snapshotDir> <dataDir> [--config <path>] [--force]

A snapshot holds blocks.jsonl, meta/ (without identity.json) and manifest.json
(height, head, genesis, chainId, SHA-256). Stop the node first for a strict
snapshot. Restore refuses a non-empty target unless --force is given.`);
}

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function isBlockShape(value) {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof value.header === "object" &&
    value.header !== null &&
    typeof value.header.height === "number" &&
    typeof value.header.prevHash === "string" &&
    Array.isArray(value.transactions)
  );
}

// Reads blocks.jsonl and returns the canonical complete-block bytes. A trailing
// partial line from a live append is dropped with a warning; any other bad line
// fails.
function readBlocks(blocksPath) {
  if (!existsSync(blocksPath)) fail(`no blocks.jsonl at ${blocksPath}`);
  const text = readFileSync(blocksPath, "utf8");
  const rawLines = text.split("\n");
  const blocks = [];
  const encoded = [];
  for (let i = 0; i < rawLines.length; i += 1) {
    const line = rawLines[i].trim();
    if (line.length === 0) continue;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      const isLast = rawLines.slice(i + 1).every((rest) => rest.trim().length === 0);
      if (isLast) {
        console.error("warning: dropped an incomplete final line from blocks.jsonl");
        break;
      }
      fail(`blocks.jsonl line ${i + 1} is not valid JSON`);
    }
    if (!isBlockShape(parsed)) fail(`blocks.jsonl line ${i + 1} is not a block`);
    blocks.push(parsed);
    encoded.push(JSON.stringify(parsed));
  }
  if (blocks.length === 0) fail("blocks.jsonl holds no complete blocks");
  return { blocks, bytes: Buffer.from(`${encoded.join("\n")}\n`, "utf8") };
}

async function blockHashOf(header) {
  const module = await import("../src/block.ts");
  return module.blockHash(header);
}

async function expectedGenesis(configPath) {
  const { loadConfig } = await import("../src/config.ts");
  const { State } = await import("../src/state.ts");
  const { createGenesisBlock, blockHash } = await import("../src/block.ts");
  const config = loadConfig(configPath, {});
  const state = State.fromAllocations(
    config.genesis.allocations,
    config.genesis.coins ?? [],
    config.genesis.bridgeAuthority ?? null,
  );
  const genesis = createGenesisBlock(config, state);
  return { chainId: config.chainId, genesisHash: blockHash(genesis.header) };
}

function isIdentityFile(rel) {
  return rel.split(sep).join("/") === IDENTITY_FILE;
}

function listFiles(root) {
  const files = [];
  function walk(directory) {
    if (!existsSync(directory)) return;
    for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = join(directory, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) files.push(full);
    }
  }
  walk(root);
  return files;
}

async function create(dataDir, snapshotDir, force) {
  const source = resolve(dataDir);
  const target = resolve(snapshotDir);
  if (source === target) fail("snapshotDir must differ from dataDir");
  if (existsSync(target)) {
    if (statSync(target).isDirectory() && readdirSync(target).length > 0 && !force) {
      fail(`${target} is not empty; pass --force to replace the snapshot files`);
    }
    if (!statSync(target).isDirectory()) fail(`${target} exists and is not a directory`);
  }
  const { blocks, bytes } = readBlocks(join(source, "blocks.jsonl"));
  const first = blocks[0];
  const last = blocks[blocks.length - 1];
  if (first.header.height !== 0) fail("blocks.jsonl does not start at genesis height 0");
  const height = last.header.height;
  const head = await blockHashOf(last.header);
  const genesisHash = await blockHashOf(first.header);
  const chainId = typeof first.header.chainId === "string" ? first.header.chainId : null;

  rmSync(target, { recursive: true, force: true });
  mkdirSync(target, { recursive: true });
  writeFileSync(join(target, "blocks.jsonl"), bytes, { mode: 0o644 });

  const metaSource = join(source, "meta");
  const metaTarget = join(target, "meta");
  if (existsSync(metaSource)) mkdirSync(metaTarget, { recursive: true });
  for (const file of listFiles(metaSource)) {
    const rel = relative(metaSource, file);
    if (isIdentityFile(rel)) continue;
    const destination = join(metaTarget, rel);
    mkdirSync(dirname(destination), { recursive: true });
    copyFileSync(file, destination);
  }

  const files = listFiles(target)
    .map((file) => {
      const rel = relative(target, file).split(sep).join("/");
      const content = readFileSync(file);
      return { path: rel, bytes: content.length, sha256: sha256(content) };
    })
    .sort((a, b) => a.path.localeCompare(b.path));

  const manifest = {
    format: FORMAT,
    version: VERSION,
    createdAt: new Date().toISOString(),
    chainId,
    genesisHash,
    height,
    head,
    blockCount: blocks.length,
    files,
  };
  writeFileSync(join(target, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o644 });
  console.log(`snapshot created ${target}`);
  console.log(`chain   ${chainId ?? "unknown"}`);
  console.log(`genesis ${genesisHash}`);
  console.log(`height  ${height}`);
  console.log(`head    ${head}`);
  console.log(`blocks  ${blocks.length}`);
}

async function verify(snapshotDir, configPath) {
  const root = resolve(snapshotDir);
  const manifestPath = join(root, "manifest.json");
  if (!existsSync(manifestPath)) fail(`no manifest.json in ${root}`);
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  } catch (error) {
    fail(`manifest.json is not valid JSON: ${error?.message ?? error}`);
  }
  if (manifest?.format !== FORMAT) fail(`manifest format is not ${FORMAT}`);
  if (manifest?.version !== VERSION) fail(`unsupported snapshot version ${manifest?.version}`);
  if (!Array.isArray(manifest.files) || manifest.files.length === 0) fail("manifest lists no files");
  for (const entry of manifest.files) {
    if (typeof entry?.path !== "string" || entry.path.startsWith("/") || entry.path.includes("..")) {
      fail(`unsafe file path in manifest: ${entry?.path}`);
    }
    const file = join(root, entry.path);
    if (!existsSync(file)) fail(`missing file ${entry.path}`);
    const content = readFileSync(file);
    if (content.length !== entry.bytes) fail(`${entry.path}: size mismatch`);
    if (sha256(content) !== entry.sha256) fail(`${entry.path}: checksum mismatch`);
  }
  const { blocks } = readBlocks(join(root, "blocks.jsonl"));
  const first = blocks[0];
  const last = blocks[blocks.length - 1];
  if (first.header.height !== 0) fail("blocks.jsonl does not start at genesis height 0");
  const height = last.header.height;
  const head = await blockHashOf(last.header);
  const genesisHash = await blockHashOf(first.header);
  if (blocks.length !== manifest.blockCount) fail(`manifest blockCount ${manifest.blockCount} != ${blocks.length}`);
  if (height !== manifest.height) fail(`manifest height ${manifest.height} != ${height}`);
  if (head !== manifest.head) fail(`manifest head ${manifest.head} != ${head}`);
  if (manifest.genesisHash !== undefined && manifest.genesisHash !== genesisHash) {
    fail(`manifest genesisHash ${manifest.genesisHash} != ${genesisHash}`);
  }
  if (manifest.chainId !== undefined && manifest.chainId !== null && manifest.chainId !== first.header.chainId) {
    fail(`manifest chainId ${manifest.chainId} != ${first.header.chainId}`);
  }
  if (configPath) {
    const expected = await expectedGenesis(configPath);
    if (manifest.chainId !== expected.chainId || first.header.chainId !== expected.chainId) {
      fail(
        `snapshot chain ${manifest.chainId ?? "unknown"} does not match config ${expected.chainId}` +
          (manifest.chainId === undefined ? " (recreate the snapshot with the current tool)" : ""),
      );
    }
    if (manifest.genesisHash !== expected.genesisHash || genesisHash !== expected.genesisHash) {
      fail(
        `snapshot genesis ${manifest.genesisHash ?? "unknown"} does not match config ${expected.genesisHash}` +
          (manifest.genesisHash === undefined ? " (recreate the snapshot with the current tool)" : ""),
      );
    }
  }
  console.log(`snapshot ok ${root}`);
  console.log(`chain   ${manifest.chainId ?? "unknown"}`);
  console.log(`genesis ${genesisHash}`);
  console.log(`height  ${height}`);
  console.log(`head    ${head}`);
  console.log(`blocks  ${blocks.length}`);
  return manifest;
}

async function restore(snapshotDir, dataDir, force, configPath) {
  const root = resolve(snapshotDir);
  const target = resolve(dataDir);
  await verify(root, configPath);
  const blocksTarget = join(target, "blocks.jsonl");
  const metaTarget = join(target, "meta");
  const nonEmpty = existsSync(blocksTarget) || (existsSync(metaTarget) && readdirSync(metaTarget).length > 0);
  if (nonEmpty && !force) fail(`${target} already has chain data; stop the node and pass --force to replace it`);

  mkdirSync(target, { recursive: true });
  const temporary = `${blocksTarget}.snapshot.tmp`;
  copyFileSync(join(root, "blocks.jsonl"), temporary);
  renameSync(temporary, blocksTarget);

  const metaSource = join(root, "meta");
  if (existsSync(metaSource)) {
    mkdirSync(metaTarget, { recursive: true });
    for (const file of listFiles(metaSource)) {
      const rel = relative(metaSource, file);
      if (isIdentityFile(rel)) continue;
      const destination = join(metaTarget, rel);
      mkdirSync(dirname(destination), { recursive: true });
      const tmp = `${destination}.snapshot.tmp`;
      copyFileSync(file, tmp);
      renameSync(tmp, destination);
    }
  }
  console.log(`restored ${root} -> ${target}`);
  console.log("Start or restart the node now. Keep its wallet file and configuration unchanged.");
}

const args = process.argv.slice(2);
const force = args.includes("--force");
const positional = [];
let configPath;
for (let index = 0; index < args.length; index += 1) {
  const arg = args[index];
  if (arg === "--force" || arg === "--help" || arg === "-h") continue;
  if (arg === "--config") {
    if (index + 1 >= args.length) fail("--config needs a path");
    configPath = args[++index];
    continue;
  }
  if (arg.startsWith("--config=")) {
    configPath = arg.slice("--config=".length);
    if (!configPath) fail("--config needs a path");
    continue;
  }
  if (arg.startsWith("-")) fail(`unknown option ${arg}`);
  positional.push(arg);
}
const command = positional.shift();

try {
  if (command === "create") {
    if (positional.length !== 2) fail("create needs <dataDir> <snapshotDir>");
    await create(positional[0], positional[1], force);
  } else if (command === "verify") {
    if (positional.length !== 1) fail("verify needs <snapshotDir>");
    await verify(positional[0], configPath);
  } else if (command === "restore") {
    if (positional.length !== 2) fail("restore needs <snapshotDir> <dataDir>");
    await restore(positional[0], positional[1], force, configPath);
  } else if (command === undefined || command === "help" || args.includes("--help")) {
    usage();
    process.exit(command === undefined ? 1 : 0);
  } else {
    fail(`unknown command ${JSON.stringify(command)}`);
  }
} catch (error) {
  fail(error?.message ?? String(error));
}
