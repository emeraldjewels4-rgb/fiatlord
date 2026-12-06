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

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { createChainAiAdvisor } from "./ai-advisor.ts";
import { createBisqMarketsClient } from "./bisq-markets.ts";
import { createBitcoinDbClient } from "./bitcoin-db.ts";
import { createBlinkClient } from "./blink.ts";
import { createBtcRpcExplorerClient } from "./btc-rpc-explorer.ts";
import { createDataHub } from "./data-hub.ts";
import { MemoryStore } from "./hub-store.ts";
import { startHubServer } from "./hub-server.ts";
import { scanLoveriverEntangle } from "./loveriver-scan.ts";
import { parseUpgradeManifest, planUpgrades, renderFusionPolicy } from "./upgrade-planner.ts";
import { listBlkBlocks, listBlkTransactions } from "./blk-dat.ts";
import { createMoneroDaemonClient } from "./monero.ts";
import { createOrdClient } from "./ord.ts";
import { createP2PoolClient } from "./p2pool.ts";
import { loadConfig } from "./config.ts";
import { createElectrumClient } from "./electrs.ts";
import type { JsonValue } from "./encoding.ts";
import { loggerFor } from "./log.ts";
import { createOrdiscanClient } from "./ordiscan.ts";
import { startNode } from "./node.ts";
import { bytesToHex, hexToBytes } from "./crypto.ts";
import { ChainError, errorMessage } from "./errors.ts";
import {
  DEFAULT_READ_ONLY_MAX_RESPONSE_BYTES,
  readCappedText,
} from "./read-only-json.ts";
import { createQuoteService } from "./quote-service.ts";
import { parseQuoteQuery } from "./quote-request.ts";
import type { RuneEtchSpec, RuneNetwork } from "./rune-etch.ts";
import { startQuoteServer } from "./quote-server.ts";
import { createWallet, readWallet } from "./wallet.ts";
import { createTransaction } from "./tx.ts";
import { DECIMALS, formatAmount, parseAmount } from "./units.ts";
import {
  burnAllFeeWallets,
  burnFeeWallet,
  createFeeWallet,
  feeWalletPath,
  listFeeWallets,
  readFeeWallet,
  setFeeWalletToken,
} from "./fee-wallet.ts";
import { feeUnits, feeWalletFor, LVR_FEE_ACTIVATION_HEIGHT } from "./fees.ts";
import {
  LVR_FORK_HEIGHT_PLACEHOLDER,
  LVR_MINIMUM_FEE_PLACEHOLDER,
  lvrFeeSplit,
  sendFeeAt,
} from "./lvr-fork.ts";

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
  fee-wallet new       Create a fee wallet for one asset.
  fee-wallet list      List fee wallets without private keys.
  fee-wallet show      Show one fee wallet address.
  fee-wallet set-token Record or update an EVM wallet's ERC-20 contract.
  fee-wallet burn      Burn a fee wallet and delete its key.
  fee-wallet burn-all  Burn every fee wallet (used by the monthly systemd timer).
  ordiscan inscription <id>   Read one inscription from Ordiscan.
  ordiscan address <btc>      Inscriptions held by a Bitcoin address.
  ordiscan runes <btc>        Rune balances of a Bitcoin address.
  ordiscan rune <name>        One rune by name.
  ordiscan tx <txid>          One Bitcoin transaction.
  ord status                    ord server index status.
  ord blockcount                Latest block height indexed by ord.
  ord blocks                    Latest 100 blocks and featured inscriptions.
  ord block <id>                Block by height or hash from ord.
  ord tx <txid>                 Transaction and its ord data.
  ord decode <txid>             Decoded transaction and Runestone data.
  ord address <btc>             Assets held by an address (needs --index-addresses).
  ord rune <name>               One rune by name or ID (needs --index-runes).
  ord runes [page]              Latest runes, or one page of 100.
  ord inscription <id>          One inscription by ID.
  ord output <txid:vout>        One output and its inscriptions and runes.
  blink account                 Blink wallet balances and account info.
  blink transactions            Recent Blink transactions; --limit n, --cursor c or --all.
  blink auth                    Scopes allowed by the Blink API key.
  blink price [currency]        Public Blink BTC price (default: USD).
  monero info                   Monero daemon height, sync state and peers.
  monero height                 Monero daemon block count.
  monero header <height>        Monero block header by height.
  monero block <id>             Monero block by height or hash.
  monero fees                   Monero per-byte fee estimate.
  monero mempool                Monero mempool statistics.
  monero peers                  Monero known peers.
  bitcoin tip                 Bitcoin tip height and block hash (read-only).
  bitcoin header <height>     One block header, hex.
  bitcoin tx <txid>           One transaction; add --hex for the raw bytes.
  bitcoin blocks              List blocks from a local blk*.dat datadir.
  bitcoin transactions        List transactions from a local blk*.dat datadir.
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
  db blocks [--limit n]         Latest blocks in a BitcoinDatabaseGenerator DB.
  db block <id|hash>            One block and its aggregate view row.
  db transactions <block-id>    Transactions in one block.
  db transaction <txid>         One transaction with inputs, outputs and aggregate row.
  bisq markets                  List public Bisq Markets pairs.
  bisq currencies               Currency metadata from Bisq Markets.
  bisq ticker <market>          24-hour Bisq market ticker.
  bisq depth <market>           Open-offer price levels for a Bisq market.
  bisq offers <market>          Open Bisq offers with prices and methods.
  bisq trades <market>          Completed Bisq trades; use --limit n.
  bisq hloc <market>            Bisq hi/low/open/close history.
  bisq stats                    Bisq transaction statistics.
  bisq overview [--currency c]  Joined BTC/fiat market snapshot; use --limit n.
  p2pool global-stats            Pool/share-chain statistics from a p2pool node.
  p2pool local-stats             This p2pool node's miners and uptime.
  p2pool rate                    Current p2pool hash rates.
  p2pool users                   Miner hash rates known to p2pool.
  p2pool peer-addresses          Connected p2pool peers.
  p2pool recent-blocks           Bitcoin blocks recently found by p2pool.
  p2pool fee                     The p2pool node's pool fee.
  p2pool current-payouts         Current per-miner p2pool payouts.
  p2pool uptime                  p2pool node uptime.
  hub                          Combined read-only Bitcoin, market, mining and indexer snapshot.
  hub-server                   Run the standalone read-only hub HTTP service.
  loveriver scan               Loveriver Entangle Scan: hub plus optional Ordiscan subjects.
  entangle scan                Alias for loveriver scan.
  ai advise                    Advisory AI review of a running node; no chain writes.
  upgrade plan                 Evaluate an upgrade manifest; plan/export only, never applies or activates.
  upgrade plan --fusion        Emit the plan as a declarative Fusion policy.
  quote                Quote a swap in AUD across LI.FI and the configured venues.
  swap                 Sign the best executable quote; --broadcast sends it.
  quote-server         Run the standalone quote service (no chain node).
  rune preflight       Check a Rune etch offline (no signing, funding or broadcast).
  rune plan            Build and sign a Rune commit/reveal plan offline (no broadcast).
  help                 Show this help.

Options:
  --config <path>      Chain config (default: ./chain.config.json).
  --key <path>         Wallet file, for mine/wallet/send.
  --rpc <url>          Node RPC base URL (default: http://127.0.0.1:8545).
  --out <path>         Where to write output (wallet new, ordiscan).
  --to <address>       Recipient address for wallet send.
  --amount <n>         LVR for wallet send; integer units for quote/rune.
  --fee <decimal>      Fee in LVR (default: 0.001, or the 0.66 LVR protocol fee at
                       and after the LVR fork; it must be at least 0.66 there).
  --asset <code>       Asset for fee-wallet new/show/set-token/burn.
  --burn-address <a>   Override fees.burnAddresses for a fee-wallet burn.
  --keep-key           Keep the fee wallet key after a successful burn.
  --token <addr>       ERC-20 contract for an EVM fee wallet (new/set-token/burn).
  --memo <text>        Optional memo, at most 256 bytes.
  --print-key          Also print a new wallet's private key.
  --mine               Force mining on for the node command.
  --address <btc>      Bitcoin address for loveriver scan.
  --tx <txid>          Bitcoin transaction id for loveriver scan.
  --inscription <id>   Inscription id or number for loveriver scan.
  --page <n>           Page number for ordiscan address or loveriver scan.
  --rpc-url <url>      Bitcoin Electrum JSON-RPC URL (default: Tatum mainnet).
  --explorer-url <url> btc-rpc-explorer UI root (default: http://127.0.0.1:3002).
  --bisq-url <url>     Bisq Markets API root (default: https://markets.bisq.network/api).
  --currency <code>    Quote currency for bisq overview (default: all fiat).
  --p2pool-url <url>   p2pool web root (default: http://127.0.0.1:9332).
  --ord-url <url>      ord server root (default: http://127.0.0.1:80).
  --blink-url <url>    Blink GraphQL endpoint (default: https://api.blink.sv/graphql).
  --monero-url <url>   Monero daemon root (default: http://127.0.0.1:18081).
  --limit <n>          Row limit for bisq, blink, db queries or blk scans.
  --cursor <cursor>    Continue blink transactions after pageInfo.endCursor.
  --all                 Follow blink transactions until pageInfo.hasNextPage is false.
  --pages <n>          Maximum pages for blink transactions --all (default: 20).
  --datadir <path>     Bitcoin Core data directory for blk*.dat scans.
  --db-server <name>   SQL Server host for db commands.
  --db-database <name> SQL Server database for db commands.
  --blocks <n>         Confirmation target for bitcoin fees (default: 2).
  --hex                Print a bitcoin transaction as raw hex.
  --from <code>        Asset to sell, e.g. BTC, USDC or AUD.
  --to <code>          Asset to buy, e.g. AUD, ETH or USDC.
  --from-chain <id>    LI.FI chain id/key for --from (default: fiat book).
  --to-chain <id>      LI.FI chain id/key for --to (default: fiat book).
  --from-token <addr>  LI.FI token address (default: the code).
  --to-token <addr>    LI.FI token address (default: the code).
  --from-decimals <n>  Optional on-chain; required for fiat (AUD defaults to 2).
  --to-decimals <n>    Optional on-chain; required for fiat (AUD defaults to 2).
  --from-address <a>   Sender wallet; required for an on-chain route.
  --to-address <a>     Recipient (default: the sender).
  --slippage <n>       Slippage tolerance, e.g. 0.005.
  --evm-key <path>     EVM key file for swap (raw hex or JSON privateKey).
  --evm-rpc <url>      EVM JSON-RPC endpoint for swap.
  --rune <name>        Rune name for rune preflight or loveriver scan.
  --network <name>     mainnet, testnet, signet or regtest (default: mainnet).
  --height <n>         Height for rune preflight or upgrade plan.
  --manifest <path>    Upgrade manifest for upgrade plan.
  --activated <ids>    Comma-separated release ids already applied.
  --fusion             Emit upgrade plan as Fusion instead of JSON (use --out for a file).
  --model <name>       Model for ai advise (default: CHAIN_AI_MODEL or gpt-4o-mini).
  --premine <n>        Premine units for rune preflight.
  --cap <n>            Mint cap for rune preflight.
  --divisibility <n>   Divisibility for rune preflight (0-38).
  --symbol <char>      Symbol for rune preflight.
  --turbo              Turbo etching for rune preflight.
  --internal-key <path> File with the 32-byte hex taproot key for rune plan.
  --funding-key <path>  File with the 32-byte hex P2WPKH key for rune plan.
  --funding-txid <txid> Funding outpoint txid for rune plan.
  --funding-vout <n>    Funding outpoint index for rune plan.
  --funding-amount <n>  Funding amount in sats for rune plan.
  --change-script <hex> Change scriptPubKey for rune plan.
  --sighash <type>      Rune reveal sighash: default, all, none, single, or one
                        of those with |anyonecanpay (default: default).
  --fee-rate <n>        Fee rate in sat/vB for rune plan (default: 1).
  --postage <n>         Premine output postage in sats (default: 10000).
  --broadcast          Send the swap; without it the transactions are only signed.
  --no-approve         Refuse an ERC-20 approval instead of preparing it.
  --wait <seconds>     Receipt wait for swap (default: 120).
  --poll <ms>          Receipt poll interval for swap (default: 1500).
  --host <host>        Bind address for quote-server or hub-server (default: 127.0.0.1).
  --port <n>           Port for quote-server (8600) or hub-server (8700).
  --help               Show this help.

For quote, --from and --to are asset codes, not wallet addresses, and --amount
is an integer in the source asset's smallest unit (100000000 sats for 1 BTC,
1000000 for 1 USDC). Wallet send uses --to for an address and --amount for
decimal LVR.

Quote usage:
  quote --from BTC --to AUD --amount 100000000 --from-decimals 8
  quote-server --host 127.0.0.1 --port 8600

Hub usage:
  hub-server --host 127.0.0.1 --port 8700

Rune usage:
  rune preflight --rune BUFFRUNE --network mainnet --height 1050000 \
    --premine 1000 --cap 100 --amount 1
  rune plan --rune BUFFRUNE --internal-key internal.key \
    --funding-txid <txid> --funding-vout 0 --funding-amount 100000 \
    --funding-key funding.key --change-script 0014... --sighash single

Environment:
  CHAIN_CONFIG, CHAIN_DATA_DIR, CHAIN_P2P_PORT, CHAIN_P2P_PEERS,
  CHAIN_P2P_DENY, CHAIN_RPC_PORT, CHAIN_MINE, CHAIN_MINER_KEY, CHAIN_LOG_LEVEL,
  CHAIN_FIAT_ENABLED, CHAIN_FIAT_SPREAD_BPS, CHAIN_FIAT_MAX_AGE_MS,
  CHAIN_FIAT_AGGREGATOR_URL, CHAIN_FIAT_VENUES (JSON list),
  CHAIN_FEES_ENABLED, CHAIN_FEES_DIR, CHAIN_FEES_WALLETS (JSON object),
  CHAIN_FEES_BURN_ADDRESSES (JSON object),
  ORDISCAN_API_KEY, ORD_SERVER_URL, BLINK_API_KEY, BLINK_API_URL,
  MONERO_RPC_URL, CHAIN_AI_API_BASE, CHAIN_AI_API_KEY, CHAIN_AI_MODEL,
  BITCOIN_RPC_URL, BITCOIN_API_KEY, TATUM_API_KEY,
  BITCOIN_EXPLORER_URL, BITCOIN_EXPLORER_USERNAME, BITCOIN_EXPLORER_PASSWORD,
  BISQ_MARKETS_URL, P2POOL_URL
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
  const text = await readCappedText(response, DEFAULT_READ_ONLY_MAX_RESPONSE_BYTES, () =>
    new ChainError(
      `local node response exceeded ${DEFAULT_READ_ONLY_MAX_RESPONSE_BYTES} bytes`,
      "rpc_error",
    ),
  );
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new ChainError("local node returned a non-JSON response", "rpc_error");
  }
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

async function feeWallet(
  flags: Map<string, string>,
  positional: readonly string[],
): Promise<void> {
  const action = positional[0] ?? "list";
  const config = loadConfig(flags.get("config"));

  if (action === "new") {
    const asset = requireFlag(flags, "asset");
    const summary = await createFeeWallet(config, asset, { token: flags.get("token") });
    process.stdout.write(
      [
        `asset        ${summary.asset.toUpperCase()}`,
        `kind         ${summary.kind}`,
        `address      ${summary.address}`,
        ...(summary.token === undefined ? [] : [`token        ${summary.token}`]),
        `key          ${summary.path}`,
        "",
        "Keep this key backed up. The monthly burn deletes it after a confirmed burn.",
        "",
      ].join("\n"),
    );
    return;
  }

  if (action === "set-token") {
    const summary = await setFeeWalletToken(
      config,
      requireFlag(flags, "asset"),
      requireFlag(flags, "token"),
    );
    process.stdout.write(
      [
        `asset        ${summary.asset.toUpperCase()}`,
        `kind         ${summary.kind}`,
        `address      ${summary.address}`,
        `token        ${summary.token}`,
        `key          ${summary.path}`,
        "",
        "Token metadata updated; the private key and address are unchanged.",
        "",
      ].join("\n"),
    );
    return;
  }

  if (action === "list") {
    await writeJsonOutput(await listFeeWallets(config), flags);
    return;
  }

  if (action === "show") {
    const asset = requireFlag(flags, "asset");
    const wallet = await readFeeWallet(config, asset);
    process.stdout.write(
      [
        `asset        ${wallet.asset.toUpperCase()}`,
        `kind         ${wallet.kind}`,
        `address      ${wallet.address}`,
        ...(wallet.token === undefined ? [] : [`token        ${wallet.token}`]),
        `key          ${feeWalletPath(config, wallet.asset)}`,
        "private key  hidden",
        "",
      ].join("\n"),
    );
    return;
  }

  if (action === "burn-all") {
    const wait = flags.get("wait");
    const poll = flags.get("poll");
    const evmRpc = flags.get("evm-rpc")?.trim();
    const results = await burnAllFeeWallets(config, {
      rpcUrl: rpcBase(flags),
      evmRpcUrl: evmRpc || undefined,
      burnAddress: flags.get("burn-address"),
      token: flags.get("token"),
      fee: flags.get("fee"),
      deleteKey: !flags.has("keep-key"),
      waitTimeoutMs: wait ? Number(wait) : undefined,
      pollIntervalMs: poll ? Number(poll) : undefined,
    });
    await writeJsonOutput(results, flags);
    if (results.some((row) => !row.ok)) process.exitCode = 1;
    return;
  }

  if (action === "burn") {
    const asset = requireFlag(flags, "asset");
    const wallet = await readFeeWallet(config, asset);
    const wait = flags.get("wait");
    const poll = flags.get("poll");
    const evmRpc = flags.get("evm-rpc")?.trim();
    const result = await burnFeeWallet(config, asset, {
      rpcUrl:
        wallet.kind === "evm"
          ? (evmRpc || "http://127.0.0.1:8545")
          : rpcBase(flags),
      burnAddress: flags.get("burn-address"),
      token: flags.get("token"),
      fee: flags.get("fee"),
      deleteKey: !flags.has("keep-key"),
      waitTimeoutMs: wait ? Number(wait) : undefined,
      pollIntervalMs: poll ? Number(poll) : undefined,
    });
    process.stdout.write(
      [
        `asset        ${result.asset.toUpperCase()}`,
        `burned       ${result.amount} (base units)`,
        `to           ${result.burnAddress}`,
        `tx           ${result.tx}`,
        `key deleted  ${result.keyDeleted ? "yes" : "no"}`,
        "",
      ].join("\n"),
    );
    return;
  }

  throw new ChainError(
    `unknown fee-wallet action ${JSON.stringify(action)}; use new, list, show, set-token, burn or burn-all`,
    "bad_command",
  );
}

async function walletSend(flags: Map<string, string>): Promise<void> {
  const config = loadConfig(flags.get("config"));
  const wallet = readWallet(requireFlag(flags, "key"));
  const to = requireFlag(flags, "to");
  const amount = parseAmount(requireFlag(flags, "amount"));
  const requestedFee = flags.get("fee");
  const memo = flags.get("memo");

  const base = rpcBase(flags);
  const [account, status] = await Promise.all([
    rpcGet<{ balance: string; nonce: number }>(
      base,
      `/api/account/${encodeURIComponent(wallet.address)}`,
    ),
    rpcGet<{ height: number }>(base, "/api/status"),
  ]);

  const nextHeight = status.height + 1;
  // At and after the fork the network fee is the whole protocol fee and the
  // legacy surcharge is gone; before it, the surcharge is added on top. So the
  // default follows the protocol fee at the fork instead of staying 0.001 and
  // being refused by the minimum it has to satisfy.
  const forkActive = nextHeight >= LVR_FORK_HEIGHT_PLACEHOLDER;
  const fee = requestedFee === undefined ? sendFeeAt(nextHeight) : parseAmount(requestedFee);
  if (forkActive && fee < LVR_MINIMUM_FEE_PLACEHOLDER) {
    throw new ChainError(
      `a version-2 fee of ${formatAmount(fee)} LVR is below the ` +
        `${formatAmount(LVR_MINIMUM_FEE_PLACEHOLDER)} LVR minimum; ` +
        `pass --fee ${formatAmount(LVR_MINIMUM_FEE_PLACEHOLDER)} or more`,
      "fee_below_minimum",
    );
  }
  const split = forkActive ? lvrFeeSplit(fee) : null;
  const surcharge =
    split === null && config.fees.enabled && nextHeight >= LVR_FEE_ACTIVATION_HEIGHT
      ? feeUnits(DECIMALS)
      : 0n;
  const surchargeWallet = surcharge > 0n ? feeWalletFor(config.fees, "lvr") : null;
  if (surcharge > 0n && !surchargeWallet) {
    throw new ChainError(
      "fees are enabled but fees.wallets.lvr is not configured",
      "missing_fee_wallet",
    );
  }

  const balance = BigInt(account.balance);
  const total = amount + fee + surcharge;
  if (balance < total) {
    throw new ChainError(
      `insufficient funds: balance ${formatAmount(balance)} LVR, need ${formatAmount(total)} LVR`,
      "insufficient_funds",
    );
  }

  const tx = createTransaction(
    { to, amount, fee, nonce: account.nonce, memo: memo === "true" ? undefined : memo },
    wallet.privateKey,
  );
  const accepted = await rpcPost<{ accepted: boolean; hash: string }>(base, "/api/tx", tx);

  const lines = [
    `from         ${wallet.address}`,
    `to           ${to}`,
    `amount       ${formatAmount(amount)} LVR`,
    `network fee  ${formatAmount(fee)} LVR`,
  ];
  if (forkActive && requestedFee === undefined) {
    lines.push(
      `fee default  the ${formatAmount(LVR_MINIMUM_FEE_PLACEHOLDER)} LVR protocol fee (pass --fee to change)`,
    );
  }
  if (split) {
    lines.push(
      `miner fee    ${formatAmount(split.miner)} LVR`,
      `treasury fee ${formatAmount(split.treasury)} LVR`,
      `treasury     ${config.fees.wallets.lvr}`,
    );
  } else if (surcharge > 0n && surchargeWallet) {
    lines.push(
      `protocol fee ${formatAmount(surcharge)} LVR`,
      `fee wallet   ${surchargeWallet}`,
    );
  }
  lines.push(
    `total debit  ${formatAmount(total)} LVR`,
    `nonce        ${account.nonce}`,
    `tx           ${accepted.hash}`,
    "status       accepted into the mempool; it confirms when a miner includes it",
    "",
  );
  process.stdout.write(lines.join("\n"));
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

function jsonSafe(value: unknown): unknown {
  if (typeof value === "bigint") return value.toString();
  if (value instanceof Uint8Array) return bytesToHex(value);
  if (Array.isArray(value)) return value.map(jsonSafe);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, nested]) => [key, jsonSafe(nested)]),
    );
  }
  return value;
}

async function writeTextOutput(text: string, flags: Map<string, string>): Promise<void> {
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

async function bitcoinBlk(flags: Map<string, string>, action: string): Promise<void> {
  const datadir = requireFlag(flags, "datadir");
  const rawLimit = flags.get("limit");
  const limit = rawLimit === undefined ? undefined : Number(rawLimit);
  const result =
    action === "blocks"
      ? await listBlkBlocks(datadir, limit)
      : await listBlkTransactions(datadir, limit);
  await writeJsonOutput(result, flags);
}

async function bitcoinDb(flags: Map<string, string>, positional: string[]): Promise<void> {
  const action = positional[0];
  const subject = positional[1];
  const server = optionalFlagValue(flags, "db-server");
  const database = optionalFlagValue(flags, "db-database");
  const client = createBitcoinDbClient(process.env, {
    server,
    database,
  });

  try {
    let result: unknown;
    switch (action) {
      case "blocks":
        result = await client.blocks(optionalLimit(flags));
        break;
      case "block":
        result = await client.block(requirePositional(subject, "block id or hash"));
        break;
      case "transactions":
        result = await client.transactions(
          requirePositional(subject, "block id"),
          optionalLimit(flags),
        );
        break;
      case "transaction":
        result = await client.transaction(
          requirePositional(subject, "Bitcoin transaction id"),
        );
        break;
      default:
        throw new ChainError(
          "usage: db blocks [--limit n]|block <id|hash>|transactions <block-id> [--limit n]|transaction <txid>",
          "bad_command",
        );
    }
    await writeJsonOutput(result, flags);
  } finally {
    await client.close();
  }
}

function optionalFlagValue(flags: Map<string, string>, name: string): string | undefined {
  const value = flags.get(name);
  if (value === "true") {
    throw new ChainError(`--${name} requires a value`, "bad_flag");
  }
  return value;
}

function optionalLimit(flags: Map<string, string>): number | undefined {
  const raw = flags.get("limit");
  if (raw === undefined) return undefined;
  if (raw === "true") {
    throw new ChainError("--limit requires a value", "bad_flag");
  }
  return Number(raw);
}

async function bitcoin(flags: Map<string, string>, positional: string[]): Promise<void> {
  const action = positional[0];
  const subject = positional[1];
  if (action === "explorer") {
    await bitcoinExplorer(flags, positional.slice(1));
    return;
  }
  if (action === "blocks" || action === "transactions") {
    await bitcoinBlk(flags, action);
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
        "usage: bitcoin tip|header|tx|fees|scripthash|balance|utxos|history|blocks|transactions|explorer [subject]",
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

function runeSpec(flags: Map<string, string>): RuneEtchSpec {
  const premine = unsignedFlag(flags, "premine");
  const cap = unsignedFlag(flags, "cap");
  const amount = unsignedFlag(flags, "amount");
  const divisibilityRaw = flags.get("divisibility");
  const divisibility = divisibilityRaw === undefined ? undefined : Number(divisibilityRaw);
  const symbol = flags.get("symbol");
  return {
    rune: requireFlag(flags, "rune"),
    ...(divisibility !== undefined ? { divisibility } : {}),
    ...(symbol ? { symbol } : {}),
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
}

function runeNetwork<T extends RuneNetwork>(
  flags: Map<string, string>,
  allowed: readonly T[],
): T {
  const network = (flags.get("network") ?? "mainnet") as T;
  if (!allowed.includes(network)) {
    throw new ChainError(`--network must be one of ${allowed.join(", ")}`, "bad_flag");
  }
  return network;
}

async function readRuneKeyFile(flags: Map<string, string>, flag: string): Promise<string> {
  const path = requireFlag(flags, flag);
  const raw = (await readFile(resolve(path), "utf8")).trim().replace(/^0x/i, "");
  if (!/^[0-9a-fA-F]{64}$/.test(raw)) {
    throw new ChainError(
      `--${flag} must point to a file containing a 32-byte hex private key`,
      "bad_flag",
    );
  }
  return raw;
}

const RUNE_SIGHASH_NAMES: Record<string, number> = {
  default: 0x00,
  all: 0x01,
  none: 0x02,
  single: 0x03,
  "all|anyonecanpay": 0x81,
  "none|anyonecanpay": 0x82,
  "single|anyonecanpay": 0x83,
};

function runeSighashType(flags: Map<string, string>): number | undefined {
  const raw = flags.get("sighash");
  if (raw === undefined) return undefined;
  const value = RUNE_SIGHASH_NAMES[raw.trim().toLowerCase()];
  if (value === undefined) {
    throw new ChainError(
      "--sighash must be default, all, none, single, or one of those with |anyonecanpay",
      "bad_flag",
    );
  }
  return value;
}

async function loadRuneEtch(): Promise<typeof import("./rune-etch.ts")> {
  try {
    return await import("./rune-etch.ts");
  } catch (error) {
    throw new ChainError(
      `rune commands need @noble/curves: run npm install (${errorMessage(error)})`,
      "rune_unavailable",
    );
  }
}

async function runePreflight(flags: Map<string, string>): Promise<void> {
  const network = runeNetwork(flags, ["mainnet", "testnet", "signet", "regtest"]);
  const height = Number(requireFlag(flags, "height"));
  if (!Number.isInteger(height) || height < 0 || height > 0xffffffff) {
    throw new ChainError("--height must be a uint32", "bad_flag");
  }

  // The Rune module loads the curve library for the reference commit/reveal
  // planner; keep that dependency out of every other CLI command.
  const { preflightRuneEtch } = await loadRuneEtch();
  const result = preflightRuneEtch({ spec: runeSpec(flags), network, height });
  await writeJsonOutput(result, flags);
}

async function runePlan(flags: Map<string, string>): Promise<void> {
  const network = runeNetwork(flags, ["mainnet", "testnet"]);
  const fundingVout = Number(requireFlag(flags, "funding-vout"));
  const fundingAmount = unsignedFlag(flags, "funding-amount");
  if (fundingAmount === undefined) {
    throw new ChainError("--funding-amount is required", "missing_flag");
  }
  const changeScript = requireFlag(flags, "change-script");
  if (!/^(?:[0-9a-fA-F]{2})+$/.test(changeScript)) {
    throw new ChainError("--change-script must be hex", "bad_flag");
  }
  const feeRate = flags.get("fee-rate");
  const postage = unsignedFlag(flags, "postage");
  const sighashType = runeSighashType(flags);

  const { planRuneEtch } = await loadRuneEtch();
  const result = planRuneEtch({
    spec: runeSpec(flags),
    internalPrivateKey: await readRuneKeyFile(flags, "internal-key"),
    funding: {
      txid: requireFlag(flags, "funding-txid"),
      vout: fundingVout,
      amount: fundingAmount,
      privateKey: await readRuneKeyFile(flags, "funding-key"),
    },
    changeScript: hexToBytes(changeScript),
    network,
    ...(feeRate !== undefined ? { feeRate: Number(feeRate) } : {}),
    ...(postage !== undefined ? { postage } : {}),
    ...(sighashType !== undefined ? { sighashType } : {}),
  });
  await writeJsonOutput(jsonSafe(result), flags);
}

async function rune(flags: Map<string, string>, positional: string[]): Promise<void> {
  if (positional[0] === "preflight") {
    await runePreflight(flags);
    return;
  }
  if (positional[0] === "plan") {
    await runePlan(flags);
    return;
  }
  throw new ChainError("usage: rune preflight|plan [options]", "bad_command");
}

async function bisq(flags: Map<string, string>, positional: string[]): Promise<void> {
  const action = positional[0];
  const subject = positional[1];
  const bisqUrl = flags.get("bisq-url");
  const client = createBisqMarketsClient(process.env, {
    baseUrl: bisqUrl && bisqUrl !== "true" ? bisqUrl : undefined,
  });

  let result: unknown;
  switch (action) {
    case "markets":
      result = await client.markets();
      break;
    case "currencies":
      result = await client.currencies();
      break;
    case "ticker":
      result = await client.ticker(requirePositional(subject, "Bisq market"));
      break;
    case "depth":
      result = await client.depth(requirePositional(subject, "Bisq market"));
      break;
    case "offers":
      result = await client.offers(requirePositional(subject, "Bisq market"));
      break;
    case "trades": {
      const rawLimit = flags.get("limit");
      const limit = rawLimit === undefined ? undefined : Number(rawLimit);
      result = await client.trades(requirePositional(subject, "Bisq market"), limit);
      break;
    }
    case "hloc":
      result = await client.hloc(requirePositional(subject, "Bisq market"));
      break;
    case "stats":
      result = await client.stats();
      break;
    case "overview":
      result = await client.overview({
        currency: optionalFlagValue(flags, "currency"),
        limit: optionalLimit(flags),
      });
      break;
    default:
      throw new ChainError(
        "usage: bisq markets|currencies|stats|overview [--currency c] [--limit n]|ticker|depth|offers|trades|hloc <market>",
        "bad_command",
      );
  }

  await writeJsonOutput(result, flags);
}

async function p2pool(flags: Map<string, string>, positional: string[]): Promise<void> {
  const action = positional[0];
  const p2poolUrl = flags.get("p2pool-url");
  const client = createP2PoolClient(process.env, {
    baseUrl: p2poolUrl && p2poolUrl !== "true" ? p2poolUrl : undefined,
  });

  let result: unknown;
  switch (action) {
    case "global-stats":
      result = await client.globalStats();
      break;
    case "local-stats":
      result = await client.localStats();
      break;
    case "rate":
      result = await client.rate();
      break;
    case "users":
      result = await client.users();
      break;
    case "peer-addresses":
      result = await client.peerAddresses();
      break;
    case "recent-blocks":
      result = await client.recentBlocks();
      break;
    case "fee":
      result = await client.fee();
      break;
    case "current-payouts":
      result = await client.currentPayouts();
      break;
    case "uptime":
      result = await client.uptime();
      break;
    default:
      throw new ChainError(
        "usage: p2pool global-stats|local-stats|rate|users|peer-addresses|recent-blocks|fee|current-payouts|uptime",
        "bad_command",
      );
  }

  await writeJsonOutput(result, flags);
}

async function ord(flags: Map<string, string>, positional: string[]): Promise<void> {
  const action = positional[0];
  const subject = positional[1];
  const ordUrl = flags.get("ord-url");
  const client = createOrdClient(process.env, {
    baseUrl: ordUrl && ordUrl !== "true" ? ordUrl : undefined,
  });

  let result: unknown;
  switch (action) {
    case "status":
      result = await client.status();
      break;
    case "blockcount":
      result = await client.blockCount();
      break;
    case "blocks":
      result = await client.blocks();
      break;
    case "block":
      result = await client.block(requirePositional(subject, "block height or hash"));
      break;
    case "tx":
      result = await client.transaction(requirePositional(subject, "Bitcoin transaction id"));
      break;
    case "decode":
      result = await client.decode(requirePositional(subject, "Bitcoin transaction id"));
      break;
    case "address":
      result = await client.address(requirePositional(subject, "Bitcoin address"));
      break;
    case "rune":
      result = await client.rune(requirePositional(subject, "rune"));
      break;
    case "runes": {
      const page = subject === undefined ? undefined : Number(subject);
      result = await client.runes(page);
      break;
    }
    case "inscription":
      result = await client.inscription(requirePositional(subject, "inscription id"));
      break;
    case "output":
      result = await client.output(requirePositional(subject, "outpoint"));
      break;
    default:
      throw new ChainError(
        "usage: ord status|blockcount|blocks|block <id>|tx <txid>|decode <txid>|address <btc>|rune <name>|runes [page]|inscription <id>|output <txid:vout>",
        "bad_command",
      );
  }

  await writeJsonOutput(result, flags);
}

async function blink(flags: Map<string, string>, positional: string[]): Promise<void> {
  const action = positional[0];
  const subject = positional[1];
  const blinkUrl = flags.get("blink-url");
  const client = createBlinkClient(process.env, {
    baseUrl: blinkUrl && blinkUrl !== "true" ? blinkUrl : undefined,
  });

  let result: unknown;
  switch (action) {
    case "account":
      result = await client.account();
      break;
    case "transactions": {
      const rawLimit = flags.get("limit");
      const limit = rawLimit === undefined ? undefined : Number(rawLimit);
      const cursor = flags.get("cursor");
      if (cursor === "true") {
        throw new ChainError("--cursor requires a value for blink transactions", "bad_flag");
      }
      const all = flags.get("all") === "true";
      const rawPages = flags.get("pages");
      if (rawPages === "true") {
        throw new ChainError("--pages requires a value for blink transactions", "bad_flag");
      }
      if (rawPages !== undefined && !all) {
        throw new ChainError("--pages requires --all for blink transactions", "bad_flag");
      }
      result = all
        ? await client.transactionsAll(limit, rawPages === undefined ? undefined : Number(rawPages), cursor)
        : await client.transactions(limit, cursor);
      break;
    }
    case "auth":
      result = await client.authorization();
      break;
    case "price":
      result = await client.price(subject);
      break;
    default:
      throw new ChainError(
        "usage: blink account|transactions [--limit n] [--cursor c] [--all [--pages n]]|auth|price [currency]",
        "bad_command",
      );
  }

  await writeJsonOutput(result, flags);
}

async function monero(flags: Map<string, string>, positional: string[]): Promise<void> {
  const action = positional[0];
  const subject = positional[1];
  const moneroUrl = flags.get("monero-url");
  const client = createMoneroDaemonClient(process.env, {
    baseUrl: moneroUrl && moneroUrl !== "true" ? moneroUrl : undefined,
  });

  let result: unknown;
  switch (action) {
    case "info":
      result = await client.info();
      break;
    case "height":
      result = await client.blockCount();
      break;
    case "header":
      result = await client.header(
        Number(requirePositional(subject, "Monero block height")),
      );
      break;
    case "block":
      result = await client.block(requirePositional(subject, "Monero block height or hash"));
      break;
    case "fees":
      result = await client.fees();
      break;
    case "mempool":
      result = await client.mempool();
      break;
    case "peers":
      result = await client.peers();
      break;
    default:
      throw new ChainError(
        "usage: monero info|height|header <height>|block <height|hash>|fees|mempool|peers",
        "bad_command",
      );
  }

  await writeJsonOutput(result, flags);
}

async function hub(flags: Map<string, string>): Promise<void> {
  const rawBlocks = flags.get("blocks");
  const blocks = rawBlocks === undefined ? 2 : Number(rawBlocks);
  const result = await createDataHub(process.env, {
    feeBlocks: blocks,
    bisqLimit: optionalLimit(flags),
  }).snapshot();
  await writeJsonOutput(result, flags);
}

/**
 * Loveriver Entangle Scan: the hub snapshot plus optional Ordiscan subjects.
 * It only composes read-only clients and needs no key when no Ordiscan subject
 * was asked for.
 */
async function loveriver(flags: Map<string, string>, positional: string[]): Promise<void> {
  const action = positional[0];
  if (action !== "scan") {
    throw new ChainError(
      "usage: loveriver scan [--address <btc>] [--tx <txid>] [--inscription <id>] [--rune <name>] [--page n]",
      "bad_command",
    );
  }

  const address = optionalScanSubject(flags, "address");
  const txid = optionalScanSubject(flags, "tx");
  const inscription = optionalScanSubject(flags, "inscription");
  const rune = optionalScanSubject(flags, "rune");
  const needsOrdiscan = address !== undefined || txid !== undefined || inscription !== undefined || rune !== undefined;
  const rawBlocks = flags.get("blocks");
  const blocks = rawBlocks === undefined ? 2 : Number(rawBlocks);

  const result = await scanLoveriverEntangle(
    {
      hub: createDataHub(process.env, {
        feeBlocks: blocks,
        bisqLimit: optionalLimit(flags),
      }),
      ordiscan: needsOrdiscan ? createOrdiscanClient() : undefined,
    },
    { address, txid, inscription, rune, page: parsePage(flags.get("page")) },
  );
  await writeJsonOutput(result, flags);
}

function optionalScanSubject(flags: Map<string, string>, name: string): string | undefined {
  const value = flags.get(name);
  if (value === undefined) return undefined;
  if (value === "true" || value.trim() === "") {
    throw new ChainError(`--${name} needs a value`, "missing_flag");
  }
  return value;
}

async function ai(flags: Map<string, string>, positional: string[]): Promise<void> {
  const action = positional[0];
  if (action !== "advise") {
    throw new ChainError("usage: ai advise [--model <name>] [--out <path>]", "bad_command");
  }
  const status = await rpcGet<Record<string, unknown>>(rpcBase(flags), "/api/status");
  const model = flags.get("model");
  const advisor = createChainAiAdvisor(process.env, {
    ...(model && model !== "true" ? { model } : {}),
  });
  await writeJsonOutput(await advisor.advise(status), flags);
}

async function upgrade(flags: Map<string, string>, positional: string[]): Promise<void> {
  const action = positional[0];
  if (action !== "plan") {
    throw new ChainError(
      "usage: upgrade plan --manifest <path> [--height n] [--activated ids] [--fusion]",
      "bad_command",
    );
  }

  const manifestPath = resolve(requireFlag(flags, "manifest"));
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(manifestPath, "utf8"));
  } catch (error) {
    throw new ChainError(
      `cannot read upgrade manifest ${manifestPath}: ${errorMessage(error)}`,
      "bad_manifest",
    );
  }
  const manifest = parseUpgradeManifest(raw);

  const rawHeight = flags.get("height");
  let height: number;
  if (rawHeight !== undefined && rawHeight !== "true") {
    height = Number(rawHeight);
  } else {
    const status = await rpcGet<{ height: number }>(rpcBase(flags), "/api/status");
    height = Number(status.height);
  }

  const rawActivated = flags.get("activated");
  const activated =
    rawActivated && rawActivated !== "true"
      ? rawActivated.split(",").map((id) => id.trim()).filter(Boolean)
      : [];

  const plan = planUpgrades(manifest, { height, activated });
  const fusion = flags.get("fusion");
  if (fusion !== undefined) {
    if (fusion !== "true") {
      throw new ChainError("--fusion takes no value; use --out for a file", "bad_flag");
    }
    await writeTextOutput(renderFusionPolicy(plan), flags);
    return;
  }
  await writeJsonOutput(plan, flags);
}

async function quote(flags: Map<string, string>): Promise<void> {
  const config = loadConfig(flags.get("config"));
  const service = createQuoteService(config.fiat, { fees: config.fees });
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

  const service = createQuoteService(config.fiat, { fees: config.fees });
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
    fees: config.fees,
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
  const server = await startQuoteServer({ fiat: config.fiat, fees: config.fees, host, port });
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

async function runHubServer(flags: Map<string, string>): Promise<void> {
  const port = flags.get("port") ? Number(flags.get("port")) : 8700;
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new ChainError("--port must be 0-65535", "bad_flag");
  }
  const host = flags.get("host") && flags.get("host") !== "true" ? flags.get("host")! : "127.0.0.1";
  const rawBlocks = flags.get("blocks");
  const blocks = rawBlocks === undefined ? 2 : Number(rawBlocks);
  const server = await startHubServer({
    host,
    port,
    feeBlocks: blocks,
    bisqLimit: optionalLimit(flags),
    store: new MemoryStore(),
  });
  const log = loggerFor("cli");

  process.stdout.write(
    [
      `hub server    http://${host}:${server.port}`,
      "endpoints     /api/hub, /api/hub/health, /api/hub/sources/:name",
      "store         memory (latest capture only)",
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
    case "db":
      await bitcoinDb(args.flags, args.positional);
      return;
    case "ordiscan":
      await ordiscan(args.flags, args.positional);
      return;
    case "bisq":
      await bisq(args.flags, args.positional);
      return;
    case "p2pool":
      await p2pool(args.flags, args.positional);
      return;
    case "ord":
      await ord(args.flags, args.positional);
      return;
    case "blink":
      await blink(args.flags, args.positional);
      return;
    case "monero":
      await monero(args.flags, args.positional);
      return;
    case "hub":
      await hub(args.flags);
      return;
    case "loveriver":
    case "entangle":
      await loveriver(args.flags, args.positional);
      return;
    case "ai":
      await ai(args.flags, args.positional);
      return;
    case "upgrade":
      await upgrade(args.flags, args.positional);
      return;
    case "hub-server":
      await runHubServer(args.flags);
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
    case "fee-wallet":
      await feeWallet(args.flags, args.positional);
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
