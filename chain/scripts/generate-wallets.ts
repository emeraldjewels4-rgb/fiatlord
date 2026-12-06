#!/usr/bin/env node
/**
 * Generate a bundle of Loveriver Entangle wallets.
 *
 * The bundle is written to stdout only. Pipe it into an encryptor; this script
 * never writes private keys to a file and never prints them to the terminal.
 *
 *   node scripts/generate-wallets.ts --count 9999 \
 *     | gpg --symmetric --cipher-algo AES256 --output wallets.json.gpg
 */

import { createWallet } from "../src/wallet.ts";

const DEFAULT_CHAIN_ID = "loveriver-entangle-1";
const BUNDLE_FORMAT = "loveriver-entangle-wallet-bundle";

function usage(): string {
  return [
    "usage: node scripts/generate-wallets.ts --count <n> [--chain <id>]",
    "",
    "Writes a JSON wallet bundle to stdout. Encrypt stdout before saving it.",
    "Private keys are never printed separately or written to a plaintext file.",
    "",
  ].join("\n");
}

function fail(message: string): never {
  process.stderr.write(`${message}\n`);
  process.exit(2);
}

function parseCount(value: string): number {
  if (!/^[1-9][0-9]*$/.test(value)) fail("--count must be a positive integer");
  const count = Number(value);
  if (!Number.isSafeInteger(count)) fail("--count is too large");
  return count;
}

function main(): void {
  const args = process.argv.slice(2);
  let count = 1;
  let chainId = DEFAULT_CHAIN_ID;

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === undefined) continue;

    if (arg === "--help" || arg === "-h") {
      process.stdout.write(usage());
      return;
    }

    if (arg === "--count" || arg.startsWith("--count=")) {
      const value = arg === "--count" ? args[index + 1] : arg.slice("--count=".length);
      if (value === undefined) fail("--count needs a value");
      count = parseCount(value);
      if (arg === "--count") index += 1;
      continue;
    }

    if (arg === "--chain" || arg.startsWith("--chain=")) {
      const value = arg === "--chain" ? args[index + 1] : arg.slice("--chain=".length);
      if (value === undefined || value.length === 0) fail("--chain needs a value");
      chainId = value;
      if (arg === "--chain") index += 1;
      continue;
    }

    fail(`unknown option ${JSON.stringify(arg)}\n\n${usage()}`);
  }

  const wallets = [];
  const addresses = new Set<string>();
  for (let index = 0; index < count; index += 1) {
    const wallet = createWallet();
    if (addresses.has(wallet.address)) {
      throw new Error("generated a duplicate address; refusing to write the bundle");
    }
    addresses.add(wallet.address);
    wallets.push(wallet);
  }

  const bundle = {
    format: BUNDLE_FORMAT,
    version: 1,
    chainId,
    createdAt: new Date().toISOString(),
    count: wallets.length,
    wallets,
  };

  process.stdout.write(`${JSON.stringify(bundle, null, 2)}\n`);
}

main();
