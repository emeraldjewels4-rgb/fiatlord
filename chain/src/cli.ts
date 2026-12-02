#!/usr/bin/env node
/**
 * Command line.
 *
 *   node src/cli.ts node   [--config chain.config.json] [--mine]
 *   node src/cli.ts mine   [--key wallet.json]
 *   node src/cli.ts wallet new|show|balance|send ...
 *
 * Everything a server needs is in `node`; the wallet verbs talk to a running
 * node over the same public HTTP API any other client would use.
 */

import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { createBtcRpcExplorerClient } from "./btc-rpc-explorer.ts";
import { loadConfig } from "./config.ts";
import { createElectrumClient } from "./electrs.ts";
import type { JsonValue } from "./encoding.ts";
import { loggerFor } from "./log.ts";
import { createOrdiscanClient } from "./ordiscan.ts";
import { startNode } from "./node.ts";
import { ChainError, errorMessage } from "./errors.ts";
import { createQuoteService } from "./quote-service.ts";
import { parseQuoteQuery } from "./quote-request.ts";
import type { RuneEtchSpec, RuneNetwork } from "./rune-etch.ts";
import { startQuoteServer } from "./quote-server.ts";
import { createWallet, readWallet } from "./wallet.ts";
import { createTransaction } from "./tx.ts";
import { formatAmount, parseAmount } from "./units.ts";

const VERSION = "0.1.0";

const HELP = `loveriver-entangle ${VERSION}

Usage:
  node src/cli.ts <command> [options]

Commands:
  node                 Run a full node (P2P, RPC, block explorer).
  mine                 Run a node that also mines with your key.
  status               Print the status of a running node.
  peers                List the peers of a running node.
  wallet new           Create a wallet file.
  wallet show          Print the address of a wallet file.
  wallet balance       Print the balance of a wallet file.
  wallet send          Sign and broadcast a transfer.
  ordiscan inscription <id>   Read one inscription from Ordiscan.
  ordiscan address <btc>      Inscriptions held by a Bitcoin address.
  ordiscan runes <btc>        Rune balances of a Bitcoin address.
  ordiscan rune <name>        One rune by name.
  ordiscan tx <txid>          One Bitcoin transaction.
  bitcoin tip                 Bitcoin tip height and block hash (read-only).
  bitcoin header <height>     One block header, hex.
  bitcoin tx <txid>           One transaction; add --hex for the raw bytes.
  bitcoin fees [--blocks n]   Fee estimate in sat/vB for a confirmation target.
  bitcoin scripthash <hex>    Balance plus UTXO and history counts.
  bitcoin balance <scripthash>  Balance of an Electrum scripthash.
  bitcoin utxos <scripthash>    Unspent outputs of an Electrum scripthash.
  bitcoin history <scripthash>  Confirmed history of an Electrum scripthash.
  bitcoin explorer tip          btc-rpc-explorer tip JSON.
  bitcoin explorer block <id>   Block by height or hash from btc-rpc-explorer.
  bitcoin explorer header <id>  Block header by height or hash.
  bitcoin explorer tx <txid>    Transaction with explorer input/fee details.
  bitcoin explorer address <a>  Address details from btc-rpc-explorer.
  bitcoin explorer fees         Mempool fee estimates from btc-rpc-explorer.
  quote                Quote a swap in AUD across LI.FI and the configured venues.
  swap                 Sign the best executable quote; --broadcast sends it.
  quote-server         Run the standalone quote service (no chain node).
  rune preflight       Check a Rune etch offline (no signing, funding or broadcast).
  help                 Show this help.

Options:
  --config <path>      Chain config (default: ./chain.config.json).
  --key <path>         Wallet file, for mine/wallet/send.
  --rpc <url>          Node RPC base URL (default: http://127.0.0.1:8545).
  --out <path>         Where to write output (wallet new, ordiscan).
  --to <address>       Recipient address for wallet send.
  --amount <n>         LVR for wallet send; integer units for quote/rune.
  --fee <decimal>      Fee in LVR (default: 0.001).
  --memo <text>        Optional memo, at most 256 bytes.
  --print-key          Also print a new wallet's private key.
  --mine               Force mining on for the node command.
  --page <n>           Page number for ordiscan address.
  --rpc-url <url>      Bitcoin Electrum JSON-RPC URL (default: Tatum mainnet).
  --explorer-url <url> btc-rpc-explorer UI root (default: http://127.0.0.1:3002).
  --blocks <n>         Confirmation target for bitcoin fees (default: 2).
  --hex                Print a bitcoin transaction as raw hex.
  --from <code>        Asset to sell, e.g. BTC, USDC or AUD.
  --to <code>          Asset to buy, e.g. AUD, ETH or USDC.
  --from-chain <id>    LI.FI chain id/key for --from (default: fiat for AUD).
  --to-chain <id>      LI.FI chain id/key for --to (default: fiat for AUD).
  --from-token <addr>  LI.FI token address (default: the code).
  --to-token <addr>    LI.FI token address (default: the code).
  --from-decimals <n>  Decimals of --from (default: 2 for AUD).
  --to-decimals <n>    Decimals of --to (default: 2 for AUD).
  --from-address <a>   Sender wallet; required for an on-chain route.
  --to-address <a>     Recipient (default: the sender).
  --slippage <n>       Slippage tolerance, e.g. 0.005.
  --evm-key <path>     EVM key file for swap (raw hex or JSON privateKey).
  --evm-rpc <url>      EVM JSON-RPC endpoint for swap.
  --rune <name>        Rune name for rune preflight.
  --network <name>     mainnet, testnet, signet or regtest (default: mainnet).
  --height <n>         Expected reveal block height for rune preflight.
  --premine <n>        Premine units for rune preflight.
  --cap <n>            Mint cap for rune preflight.
  --divisibility <n>   Divisibility for rune preflight (0-38).
  --symbol <char>      Symbol for rune preflight.
  --turbo              Turbo etching for rune preflight.
  --broadcast          Send the swap; without it the transactions are only signed.
  --no-approve         Refuse an ERC-20 approval instead of preparing it.
  --wait <seconds>     Receipt wait for swap (default: 120).
  --poll <ms>          Receipt poll interval for swap (default: 1500).
  --host <host>        Bind address for quote-server (default: 127.0.0.1).
  --port <n>           Port for quote-server (default: 8600).
  --help               Show this help.

For quote, --from and --to are asset codes, not wallet addresses, and --amount
is an integer in the source asset's smallest unit (100000000 sats for 1 BTC,
1000000 for 1 USDC). Wallet send uses --to for an address and --amount for
decimal LVR.

Quote usage:
  quote --from BTC --to AUD --amount 100000000 --from-decimals 8
  quote-server --host 127.0.0.1 --port 8600

Rune usage:
  rune preflight --rune BUFFRUNE --network mainnet --height 1050000 \
    --premine 1000 --cap 100 --amount 1

Environment:
  CHAIN_CONFIG, CHAIN_DATA_DIR, CHAIN_P2P_PORT, CHAIN_P2P_PEERS,
  CHAIN_P2P_DENY, CHAIN_RPC_PORT, CHAIN_MINE, CHAIN_MINER_KEY, CHAIN_LOG_LEVEL,
  CHAIN_FIAT_ENABLED, CHAIN_FIAT_SPREAD_BPS, CHAIN_FIAT_MAX_AGE_MS,
  CHAIN_FIAT_AGGREGATOR_URL, CHAIN_FIAT_VENUES (JSON list),
  ORDISCAN_API_KEY,
  BITCOIN_RPC_URL, BITCOIN_API_KEY, TATUM_API_KEY,
  BITCOIN_EXPLORER_URL, BITCOIN_EXPLORER_USERNAME, BITCOIN_EXPLORER_PASSWORD
`;

interface ParsedArgs {
  command: string;
  flags: Map<string, string>;
  positional: string[];
}

function parseArgs(argv: readonly string[]): ParsedArgs {
  const flags = new Map<string, string>();
  const positional: string[] = [];

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]!;
    if (!argument.startsWith("--")) {
      positional.push(argument);
      continue;
    }

    const equals = argument.indexOf("=");
    if (equals > 2) {
      flags.set(argument.slice(2, equals), argument.slice(equals + 1));
      continue;
    }

    const name = argument.slice(2);
    const next = argv[index + 1];
    if (next !== undefined && !next.startsWith("--")) {
      flags.set(name, next);
      index += 1;
    } else {
      flags.set(name, "true");
    }
  }

  return { command: positional.shift() ?? "help", flags, positional };
}

function rpcBase(flags: Map<string, string>): string {
  return (flags.get("rpc") ?? "http://127.0.0.1:8545").replace(/\/+$/, "");
}

async function rpcGet<T>(base: string, path: string): Promise<T> {
  const response = await fetch(`${base}${path}`, { headers: { accept: "application/json" } });
  const body = (await response.json()) as unknown;
  if (!response.ok) {
    throw new ChainError(describeApiError(body, response.status), "rpc_error");
  }
  return body as T;
}

async function rpcPost<T>(base: string, path: string, payload: unknown): Promise<T> {
  const response = await fetch(`${base}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  const body = (await response.json()) as unknown;
  if (!response.ok) {
    throw new ChainError(describeApiError(body, response.status), "rpc_error");
  }
  return body as T;
}

function describeApiError(body: unknown, status: number): string {
  if (typeof body === "object" && body !== null && "error" in body) {
    const error = (body as { error?: unknown }).error;
    if (typeof error === "string") return error;
  }
  return `request failed with HTTP ${status}`;
}

function requireFlag(flags: Map<string, string>, name: string): string {
  const value = flags.get(name);
  if (!value || value === "true") {
    throw new ChainError(`--${name} is required`, "missing_flag");
  }
  return value;
}

function requirePositional(value: string | undefined, label: string): string {
  if (!value || value.trim().length === 0) {
    throw new ChainError(`an ${label} is required`, "missing_argument");
  }
  return value.trim();
}

function parsePage(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    throw new ChainError(`--page must be a positive integer, got ${JSON.stringify(raw)}`, "bad_flag");
  }
  return value;
}

async function runNode(flags: Map<string, string>, mine: boolean | undefined): Promise<void> {
  const log = loggerFor("cli");
  const config = loadConfig(flags.get("config"));

  if (!mine && !config.mining.enabled && !config.mining.minerKey) {
    log.warn("starting without a miner key; this node will follow the chain but never produce a block");
  }

  const node = await startNode({
    config,
    mine,
    minerKey: flags.get("key"),
    version: VERSION,
  });

  process.stdout.write(
    [
      `chain        ${node.config.chainId}`,
      `height       ${node.chain.height}`,
      `genesis      ${node.chain.genesisHash}`,
      `p2p          ${node.config.p2p.host}:${node.ports.p2p}`,
      `rpc          http://${node.config.rpc.host === "0.0.0.0" ? "127.0.0.1" : node.config.rpc.host}:${node.ports.rpc}`,
      `explorer     http://127.0.0.1:${node.ports.rpc}/`,
      `mining       ${node.miner ? `yes (${node.miner.minerAddress})` : "no"}`,
      "",
    ].join("\n"),
  );

  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log.info("shutting down", { signal });
    void node.stop().then(
      () => process.exit(0),
      (error: unknown) => {
        log.error("shutdown failed", { reason: errorMessage(error) });
        process.exit(1);
      },
    );
  };

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));

  await new Promise<void>(() => {
    // The servers keep the process alive until a signal arrives.
  });
}

async function walletNew(flags: Map<string, string>): Promise<void> {
  const wallet = createWallet();
  const out = flags.get("out");

  if (out) {
    const target = resolve(out);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, `${JSON.stringify(wallet, null, 2)}\n`, { mode: 0o600 });
    process.stdout.write(`address      ${wallet.address}\nwallet       ${target}\n`);
  } else {
    process.stdout.write(`${JSON.stringify(wallet, null, 2)}\n`);
  }

  if (flags.get("print-key") === "true") {
    process.stdout.write(`private key  ${wallet.privateKey}\n`);
  } else if (out) {
    process.stdout.write("private key  stored in the wallet file (mode 0600)\n");
  }
  process.stdout.write("Back up this file. Anyone with it can spend the balance.\n");
}

async function walletShow(flags: Map<string, string>): Promise<void> {
  const wallet = readWallet(requireFlag(flags, "key"));
  process.stdout.write(`address      ${wallet.address}\npublic key   ${wallet.publicKey}\n`);
}

async function walletBalance(flags: Map<string, string>): Promise<void> {
  const wallet = readWallet(requireFlag(flags, "key"));
  const account = await rpcGet<{ address: string; balance: string; nonce: number }>(
    rpcBase(flags),
    `/api/account/${encodeURIComponent(wallet.address)}`,
  );
  process.stdout.write(
    `address      ${account.address}\nbalance      ${formatAmount(BigInt(account.balance))} LVR\nnonce        ${account.nonce}\n`,
  );
}

async function walletSend(flags: Map<string, string>): Promise<void> {
  const wallet = readWallet(requireFlag(flags, "key"));
  const to = requireFlag(flags, "to");
  const amount = parseAmount(requireFlag(flags, "amount"));
  const fee = parseAmount(flags.get("fee") ?? "0.001");
  const memo = flags.get("memo");

  const base = rpcBase(flags);
  const account = await rpcGet<{ balance: string; nonce: number }>(
    base,
    `/api/account/${encodeURIComponent(wallet.address)}`,
  );

  const balance = BigInt(account.balance);
  if (balance < amount + fee) {
    throw new ChainError(
      `insufficient funds: balance ${formatAmount(balance)} LVR, need ${formatAmount(amount + fee)} LVR`,
      "insufficient_funds",
    );
  }

  const tx = createTransaction(
    { to, amount, fee, nonce: account.nonce, memo: memo === "true" ? undefined : memo },
    wallet.privateKey,
  );
  const accepted = await rpcPost<{ accepted: boolean; hash: string }>(base, "/api/tx", tx);

  process.stdout.write(
    [
      `from         ${wallet.address}`,
      `to           ${to}`,
      `amount       ${formatAmount(amount)} LVR`,
      `fee          ${formatAmount(fee)} LVR`,
      `nonce        ${account.nonce}`,
      `tx           ${accepted.hash}`,
      "status       accepted into the mempool; it confirms when a miner includes it",
      "",
    ].join("\n"),
  );
}

async function ordiscan(flags: Map<string, string>, positional: string[]): Promise<void> {
  const action = positional[0];
  const subject = positional[1];
  const client = createOrdiscanClient();
  const page = parsePage(flags.get("page"));

  let result: JsonValue;
  switch (action) {
    case "inscription":
      result = await client.inscription(requirePositional(subject, "inscription id"));
      break;
    case "address":
      result = await client.addressInscriptions(requirePositional(subject, "Bitcoin address"), page);
      break;
    case "runes":
      result = await client.addressRunes(requirePositional(subject, "Bitcoin address"));
      break;
    case "rune":
      result = await client.rune(requirePositional(subject, "rune name"));
      break;
    case "tx":
      result = await client.transaction(requirePositional(subject, "transaction id"));
      break;
    default:
      throw new ChainError(
        "usage: ordiscan inscription|address|runes|rune|tx <subject>",
        "bad_command",
      );
  }

  await writeJsonOutput(result, flags);
}

function countResult(value: JsonValue, label: string): number {
  if (!Array.isArray(value)) {
    throw new ChainError(`Bitcoin RPC returned invalid ${label}`, "bitcoin_bad_response");
  }
  return value.length;
}

async function writeJsonOutput(value: unknown, flags: Map<string, string>): Promise<void> {
  const text = `${JSON.stringify(value, null, 2)}\n`;
  const out = flags.get("out");
  if (out && out !== "true") {
    const target = resolve(out);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, text);
    process.stdout.write(`${target}\n`);
    return;
  }
  process.stdout.write(text);
}

async function bitcoinExplorer(flags: Map<string, string>, positional: string[]): Promise<void> {
  const action = positional[0];
  const subject = positional[1];
  const explorerUrl = flags.get("explorer-url");
  const client = createBtcRpcExplorerClient(process.env, {
    baseUrl: explorerUrl && explorerUrl !== "true" ? explorerUrl : undefined,
  });

  let result: unknown;
  switch (action) {
    case "tip":
      result = await client.tip();
      break;
    case "block":
      result = await client.block(requirePositional(subject, "block height or hash"));
      break;
    case "header":
      result = await client.blockHeader(requirePositional(subject, "block height or hash"));
      break;
    case "tx":
      result = await client.transaction(requirePositional(subject, "transaction id"));
      break;
    case "address":
      result = await client.address(requirePositional(subject, "Bitcoin address"));
      break;
    case "fees":
      result = await client.fees();
      break;
    default:
      throw new ChainError(
        "usage: bitcoin explorer tip|block|header|tx|address|fees [subject]",
        "bad_command",
      );
  }

  await writeJsonOutput(result, flags);
}

async function bitcoin(flags: Map<string, string>, positional: string[]): Promise<void> {
  const action = positional[0];
  const subject = positional[1];
  if (action === "explorer") {
    await bitcoinExplorer(flags, positional.slice(1));
    return;
  }
  const rpcUrl = flags.get("rpc-url");
  const client = createElectrumClient(process.env, {
    baseUrl: rpcUrl && rpcUrl !== "true" ? rpcUrl : undefined,
  });

  let result: JsonValue;
  switch (action) {
    case "tip": {
      const tip = await client.tip();
      result = { height: tip.height, header: tip.header, hash: tip.hash };
      break;
    }
    case "header": {
      const height = Number(requirePositional(subject, "block height"));
      result = { height, header: await client.blockHeader(height) };
      break;
    }
    case "tx": {
      const txid = requirePositional(subject, "transaction id");
      result =
        flags.get("hex") === "true"
          ? { txid, hex: await client.transactionHex(txid) }
          : await client.transaction(txid);
      break;
    }
    case "fees": {
      const blocks = flags.get("blocks") ? Number(flags.get("blocks")) : 2;
      const btcPerKB = await client.feeEstimate(blocks);
      if (btcPerKB <= 0) {
        throw new ChainError(
          `Bitcoin RPC has no fee estimate for ${blocks} block(s)`,
          "bitcoin_no_estimate",
        );
      }
      result = {
        blocks,
        btcPerKB,
        satPerVByte: Math.round((btcPerKB * 100_000_000) / 1000 * 100) / 100,
      };
      break;
    }
    case "scripthash": {
      const scripthash = requirePositional(subject, "Electrum scripthash");
      const [balance, utxos, history] = await Promise.all([
        client.scripthashBalance(scripthash),
        client.scripthashUtxos(scripthash),
        client.scripthashHistory(scripthash),
      ]);
      result = {
        balance,
        utxos: countResult(utxos, "utxos"),
        history: countResult(history, "history"),
      };
      break;
    }
    case "balance":
      result = await client.scripthashBalance(requirePositional(subject, "Electrum scripthash"));
      break;
    case "utxos":
      result = await client.scripthashUtxos(requirePositional(subject, "Electrum scripthash"));
      break;
    case "history":
      result = await client.scripthashHistory(requirePositional(subject, "Electrum scripthash"));
      break;
    default:
      throw new ChainError(
        "usage: bitcoin tip|header|tx|fees|scripthash|balance|utxos|history|explorer [subject]",
        "bad_command",
      );
  }

  await writeJsonOutput(result, flags);
}

function quoteParams(flags: Map<string, string>): URLSearchParams {
  const params = new URLSearchParams();
  const mapping: readonly (readonly [string, string])[] = [
    ["from", "from"],
    ["to", "to"],
    ["amount", "amount"],
    ["from-chain", "fromChain"],
    ["to-chain", "toChain"],
    ["from-token", "fromToken"],
    ["to-token", "toToken"],
    ["from-decimals", "fromDecimals"],
    ["to-decimals", "toDecimals"],
    ["from-address", "fromAddress"],
    ["to-address", "toAddress"],
    ["slippage", "slippage"],
  ];
  for (const [flag, parameter] of mapping) {
    const value = flags.get(flag);
    if (value !== undefined && value !== "true") params.set(parameter, value);
  }
  return params;
}

function unsignedFlag(flags: Map<string, string>, name: string): bigint | undefined {
  const raw = flags.get(name);
  if (raw === undefined) return undefined;
  const value = raw.trim();
  if (!/^\d+$/.test(value)) {
    throw new ChainError(`--${name} must be a non-negative integer`, "bad_flag");
  }
  return BigInt(value);
}

async function rune(flags: Map<string, string>, positional: string[]): Promise<void> {
  if (positional[0] !== "preflight") {
    throw new ChainError("usage: rune preflight [options]", "bad_command");
  }

  const runeName = requireFlag(flags, "rune");
  const rawNetwork = flags.get("network") ?? "mainnet";
  const networks: readonly RuneNetwork[] = ["mainnet", "testnet", "signet", "regtest"];
  if (!networks.includes(rawNetwork as RuneNetwork)) {
    throw new ChainError(
      `--network must be one of ${networks.join(", ")}`,
      "bad_flag",
    );
  }
  const height = Number(requireFlag(flags, "height"));
  if (!Number.isInteger(height) || height < 0 || height > 0xffffffff) {
    throw new ChainError("--height must be a uint32", "bad_flag");
  }

  const premine = unsignedFlag(flags, "premine");
  const cap = unsignedFlag(flags, "cap");
  const amount = unsignedFlag(flags, "amount");
  const divisibilityRaw = flags.get("divisibility");
  const divisibility = divisibilityRaw === undefined ? undefined : Number(divisibilityRaw);
  const spec: RuneEtchSpec = {
    rune: runeName,
    ...(divisibility !== undefined ? { divisibility } : {}),
    ...(flags.get("symbol") ? { symbol: flags.get("symbol")! } : {}),
    ...(premine !== undefined ? { premine } : {}),
    ...(cap !== undefined || amount !== undefined
      ? {
          terms: {
            ...(amount !== undefined ? { amount } : {}),
            ...(cap !== undefined ? { cap } : {}),
          },
        }
      : {}),
    ...(flags.get("turbo") === "true" ? { turbo: true } : {}),
  };

  // The Rune module loads the curve library for the reference commit/reveal
  // planner; keep that dependency out of every other CLI command.
  let preflight: typeof import("./rune-etch.ts").preflightRuneEtch;
  try {
    ({ preflightRuneEtch: preflight } = await import("./rune-etch.ts"));
  } catch (error) {
    throw new ChainError(
      `rune preflight needs @noble/curves: run npm install (${errorMessage(error)})`,
      "rune_unavailable",
    );
  }
  const result = preflight({ spec, network: rawNetwork as RuneNetwork, height });
  await writeJsonOutput(result, flags);
}

async function quote(flags: Map<string, string>): Promise<void> {
  const config = loadConfig(flags.get("config"));
  const service = createQuoteService(config.fiat);
  const outcome = await service.quote(parseQuoteQuery(quoteParams(flags)));
  await writeJsonOutput(outcome, flags);
}

async function swap(flags: Map<string, string>): Promise<void> {
  const config = loadConfig(flags.get("config"));
  const keyPath = requireFlag(flags, "evm-key");
  if (/^(0[xX])?[0-9a-fA-F]{64}$/.test(keyPath.trim())) {
    throw new ChainError(
      "--evm-key takes a file path, not the key itself; put the key in a file",
      "bad_flag",
    );
  }
  // Loaded only for swap: the chain node itself must keep running without
  // ethers installed (npm install is only needed for signing).
  let swapApi: typeof import("./swap.ts");
  try {
    swapApi = await import("./swap.ts");
  } catch (error) {
    throw new ChainError(
      `swap needs the ethers dependency: run npm install (${errorMessage(error)})`,
      "swap_unavailable",
    );
  }
  const wallet = swapApi.readEvmKeyFile(keyPath);
  const rpcUrl = requireFlag(flags, "evm-rpc");

  const params = quoteParams(flags);
  if (!params.get("fromAddress")) params.set("fromAddress", wallet.address);
  const request = parseQuoteQuery(params);

  const service = createQuoteService(config.fiat);
  const outcome = await service.quote(request);
  if (!outcome.ok) {
    throw new ChainError(
      `no quote is available: ${outcome.reasons.join("; ")}`,
      "swap_unavailable",
    );
  }
  const quote = outcome.bestExecutable;
  if (!quote) {
    throw new ChainError(
      "no executable route is available; fiat references cannot be swapped on-chain",
      "swap_unavailable",
    );
  }

  const waitSeconds = flags.get("wait") ? Number(flags.get("wait")) : 120;
  if (!Number.isFinite(waitSeconds) || waitSeconds <= 0) {
    throw new ChainError("--wait must be a positive number of seconds", "bad_flag");
  }
  const pollMs = flags.get("poll") ? Number(flags.get("poll")) : 1_500;
  if (!Number.isInteger(pollMs) || pollMs < 10) {
    throw new ChainError("--poll must be an integer of at least 10 ms", "bad_flag");
  }

  const result = await swapApi.executeSwap({
    request,
    quote,
    rpcUrl,
    privateKey: wallet.privateKey,
    broadcast: flags.get("broadcast") === "true",
    approve: flags.get("no-approve") !== "true",
    waitTimeoutMs: Math.round(waitSeconds * 1_000),
    pollIntervalMs: pollMs,
  });
  await writeJsonOutput(result, flags);
}

async function runQuoteServer(flags: Map<string, string>): Promise<void> {
  const config = loadConfig(flags.get("config"));
  const port = flags.get("port") ? Number(flags.get("port")) : 8600;
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new ChainError("--port must be 0-65535", "bad_flag");
  }
  const host = flags.get("host") && flags.get("host") !== "true" ? flags.get("host")! : "127.0.0.1";
  const server = await startQuoteServer({ fiat: config.fiat, host, port });
  const log = loggerFor("cli");

  process.stdout.write(
    [
      `quote server  http://${host}:${server.port}`,
      `base          ${config.fiat.base}`,
      `spread        ${config.fiat.spreadBps} bps`,
      `max age       ${config.fiat.maxAgeMs} ms`,
      "",
    ].join("\n"),
  );

  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log.info("shutting down", { signal });
    void server.stop().then(
      () => process.exit(0),
      (error: unknown) => {
        log.error("shutdown failed", { reason: errorMessage(error) });
        process.exit(1);
      },
    );
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));

  await new Promise<void>(() => {
    // the server keeps the process alive until a signal arrives
  });
}

async function status(flags: Map<string, string>): Promise<void> {
  const body = await rpcGet<Record<string, unknown>>(rpcBase(flags), "/api/status");
  process.stdout.write(`${JSON.stringify(body, null, 2)}\n`);
}

async function peers(flags: Map<string, string>): Promise<void> {
  const body = await rpcGet<Record<string, unknown>>(rpcBase(flags), "/api/peers");
  process.stdout.write(`${JSON.stringify(body, null, 2)}\n`);
}

async function main(argv: readonly string[]): Promise<void> {
  const args = parseArgs(argv);
  const command = args.command;

  switch (command) {
    case "node":
    case "run":
      // Leave mining to the config unless --mine was given: passing false here
      // would override `mining.enabled` for the plain `node` command.
      await runNode(args.flags, args.flags.has("mine") ? args.flags.get("mine") === "true" : undefined);
      return;
    case "mine":
      await runNode(args.flags, true);
      return;
    case "status":
      await status(args.flags);
      return;
    case "peers":
      await peers(args.flags);
      return;
    case "bitcoin":
      await bitcoin(args.flags, args.positional);
      return;
    case "ordiscan":
      await ordiscan(args.flags, args.positional);
      return;
    case "quote":
      await quote(args.flags);
      return;
    case "rune":
      await rune(args.flags, args.positional);
      return;
    case "swap":
      await swap(args.flags);
      return;
    case "quote-server":
      await runQuoteServer(args.flags);
      return;
    case "wallet": {
      const action = args.positional[0] ?? "show";
      if (action === "new") return walletNew(args.flags);
      if (action === "show") return walletShow(args.flags);
      if (action === "balance") return walletBalance(args.flags);
      if (action === "send") return walletSend(args.flags);
      throw new ChainError(`unknown wallet action ${action}`, "bad_command");
    }
    case "help":
    case "--help":
    case "-h":
      process.stdout.write(HELP);
      return;
    case "version":
    case "--version":
      process.stdout.write(`${VERSION}\n`);
      return;
    default:
      throw new ChainError(`unknown command ${command}\n\n${HELP}`, "bad_command");
  }
}

main(process.argv.slice(2)).catch((error: unknown) => {
  process.stderr.write(`error: ${errorMessage(error)}\n`);
  process.exit(1);
});
