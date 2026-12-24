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
//   node scripts/snapshot.mjs verify  <snapshotDir>
//   node scripts/snapshot.mjs restore <snapshotDir> <dataDir> [--force]
//
// Snapshot creation reads blocks.jsonl without locking. If the last line is a
// partial append (the node is writing), that unfinished line is dropped and the
// snapshot stops at the previous complete block. For a strict cut, stop the node
// (or the container) before create/restore. Restore never overwrites a
// non-empty data directory unless --force is given.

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

function fail(message) {
  console.error(`error: ${message}`);
  process.exit(1);
}

function usage() {
  console.log(`Usage:
  node scripts/snapshot.mjs create  <dataDir> <snapshotDir> [--force]
  node scripts/snapshot.mjs verify  <snapshotDir>
  node scripts/snapshot.mjs restore <snapshotDir> <dataDir> [--force]

A snapshot holds blocks.jsonl, meta/ and manifest.json (height, head, SHA-256).
Stop the node first for a strict snapshot. Restore refuses a non-empty target
unless --force is given.`);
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
  const last = blocks[blocks.length - 1];
  const height = last.header.height;
  const head = await blockHashOf(last.header);

  rmSync(target, { recursive: true, force: true });
  mkdirSync(target, { recursive: true });
  writeFileSync(join(target, "blocks.jsonl"), bytes, { mode: 0o644 });

  const metaSource = join(source, "meta");
  const metaTarget = join(target, "meta");
  if (existsSync(metaSource)) mkdirSync(metaTarget, { recursive: true });
  for (const file of listFiles(metaSource)) {
    const rel = relative(source, file);
    const destination = join(target, rel);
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
    height,
    head,
    blockCount: blocks.length,
    files,
  };
  writeFileSync(join(target, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o644 });
  console.log(`snapshot created ${target}`);
  console.log(`height  ${height}`);
  console.log(`head    ${head}`);
  console.log(`blocks  ${blocks.length}`);
}

async function verify(snapshotDir) {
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
  const last = blocks[blocks.length - 1];
  const height = last.header.height;
  const head = await blockHashOf(last.header);
  if (blocks.length !== manifest.blockCount) fail(`manifest blockCount ${manifest.blockCount} != ${blocks.length}`);
  if (height !== manifest.height) fail(`manifest height ${manifest.height} != ${height}`);
  if (head !== manifest.head) fail(`manifest head ${manifest.head} != ${head}`);
  console.log(`snapshot ok ${root}`);
  console.log(`height  ${height}`);
  console.log(`head    ${head}`);
  console.log(`blocks  ${blocks.length}`);
  return manifest;
}

async function restore(snapshotDir, dataDir, force) {
  const root = resolve(snapshotDir);
  const target = resolve(dataDir);
  await verify(root);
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
const positional = args.filter((arg) => !arg.startsWith("--"));
const command = positional.shift();

try {
  if (command === "create") {
    if (positional.length !== 2) fail("create needs <dataDir> <snapshotDir>");
    await create(positional[0], positional[1], force);
  } else if (command === "verify") {
    if (positional.length !== 1) fail("verify needs <snapshotDir>");
    await verify(positional[0]);
  } else if (command === "restore") {
    if (positional.length !== 2) fail("restore needs <snapshotDir> <dataDir>");
    await restore(positional[0], positional[1], force);
  } else if (command === undefined || command === "help" || args.includes("--help")) {
    usage();
    process.exit(command === undefined ? 1 : 0);
  } else {
    fail(`unknown command ${JSON.stringify(command)}`);
  }
} catch (error) {
  fail(error?.message ?? String(error));
}

