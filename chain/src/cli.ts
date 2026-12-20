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
import { bridgeServiceStatus } from "./bridge-status.ts";
import { createBisqMarketsClient } from "./bisq-markets.ts";
import { createBlinkClient } from "./blink.ts";
import { createDataHub } from "./data-hub.ts";
import { loadDrughubBalances, loadDrughubSigner } from "./drughub-signer.ts";
import { isEthAddress, unitsToWei } from "./evm-address.ts";
import { startHubServer } from "./hub-server.ts";
import { scanLoveriverEntangle } from "./loveriver-scan.ts";
import { parseUpgradeManifest, planUpgrades, renderFusionPolicy } from "./upgrade-planner.ts";
import { MemoryStore } from "./hub-store.ts";
import {
  createMoneroBlockchairClient,
  evaluateMoneroSupply,
  latestHistoryEvaluation,
  readSupplyHistory,
  recordMoneroSupply,
  xmrToPiconero,
} from "./monero-blockchair.ts";
import { createMoneroDaemonClient } from "./monero.ts";
import { createDogecoinClient } from "./dogecoin.ts";
import { createP2PoolClient } from "./p2pool.ts";
import { loadConfig } from "./config.ts";
import { isValidAddress } from "./crypto.ts";
import { loggerFor } from "./log.ts";
import { startNode } from "./node.ts";
import { ChainError, errorMessage } from "./errors.ts";
import {
  DEFAULT_READ_ONLY_MAX_RESPONSE_BYTES,
  readCappedText,
} from "./read-only-json.ts";
import { createQuoteService } from "./quote-service.ts";
import { parseQuoteQuery } from "./quote-request.ts";
import { startQuoteServer } from "./quote-server.ts";
import { createWallet, publicKeyWords, readWallet, walletLabel } from "./wallet.ts";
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
import {
  configuredFeeWalletFor,
  feeUnits,
  feeWalletFor,
  NIGHTOWL_FEE_ACTIVATION_HEIGHT,
} from "./fees.ts";
import {
  NIGHTOWL_MINIMUM_FEE,
  nightowlFeeSplit,
  nightowlForkHeight,
  sendFeeAt,
} from "./nightowl-fork.ts";

const VERSION = "0.1.0";
const DEFAULT_DRUGHUB_MAX_AMOUNT = 1_000_000n * 100_000_000n; // 1,000,000 NIGHTOWL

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
  drughub send <label> Send NIGHTOWL transfer by label (optional --asset evm).
  drughub balance <label> Print one Drughub wallet's NIGHTOWL and EVM chain address balances.
  drughub balances     Print NIGHTOWL balances for every Drughub wallet and EVM chain address (--check compares index amounts).
  fee-wallet new       Create a fee wallet for one asset.
  fee-wallet list      List fee wallets without private keys.
  fee-wallet show      Show one fee wallet address.
  fee-wallet set-token Record or update an EVM wallet's ERC-20 contract.
  fee-wallet burn      Burn a fee wallet and delete its key.
  fee-wallet burn-all  Burn every fee wallet (used by the monthly systemd timer).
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
  monero-blockchair stats       Latest Monero reading from the web9999 Blockchair endpoint.
  monero-blockchair record      Record the latest supply reading and evaluate it.
  monero-blockchair evaluate    Measure supply inflation or deflation from two readings.
  dogecoin info                 Dogecoin chain, height and sync state.
  dogecoin height               Dogecoin block count.
  dogecoin block <id>           Dogecoin block by height or hash.
  dogecoin mempool              Dogecoin mempool size and fee floor.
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
  hub                          Combined read-only market, mining and Monero snapshot.
  hub-server                   Run the standalone read-only hub HTTP service.
  loveriver scan               Loveriver Entangle Scan: one read-only snapshot.
  entangle scan                Alias for loveriver scan.

  upgrade plan                 Evaluate an upgrade manifest; plan/export only, never applies or activates.
  upgrade plan --fusion        Emit the plan as a declarative Fusion policy.
  bridge status                List reserved bridge replay keys and stuck mint or release items.
  bridge reconcile             Read-only alias for bridge status; sends no transaction.
  quote                Quote a swap in AUD across LI.FI and the configured venues.
  swap                 Sign the best executable quote; --broadcast sends it.
  quote-server         Run the standalone quote service (no chain node).
  help                 Show this help.

Options:
  --config <path>      Chain config (default: ./chain.config.json).
  --label <name>       Local public-key label for wallet new or show.
  --key <path>         Wallet file, for mine/wallet/send.
  --rpc <url>          Node RPC base URL (default: http://127.0.0.1:8545).
  --out <path>         Where to write output (wallet new, hub, upgrade plan, drughub balance, drughub balances).
  --to <address>       Recipient address for wallet send or drughub send.
  --amount <n>         NIGHTOWL for wallet send or drughub send; integer units for quote.
  --fee <decimal>      Fee in NIGHTOWL (default: 0.001, or the 0.66 NIGHTOWL protocol fee at
                       and after the NIGHTOWL fork; it must be at least 0.66 there).
  --asset <code>       Asset for fee-wallet new/show/set-token/burn, or drughub send (default nightowl; or evm).
  --nonce <n>          Optional nonce for drughub send.
  --dry-run            Build and sign a drughub send without broadcasting it.
  --max-amount <NIGHTOWL> Maximum transfer amount for drughub send (default: 1000000).
  --chain-id <id>      Expected node chain ID for drughub send.
  --index <path>       Drughub index.csv (default: keys/generated/drughub/index.csv).
  --check              With drughub balances, compare balances with index.csv amounts.
  --burn-address <a>   Override fees.burnAddresses for a fee-wallet burn.
  --keep-key           Keep the fee wallet key after a successful burn.
  --token <addr>       ERC-20 contract for an EVM fee wallet (new/set-token/burn).
  --memo <text>        Optional memo, at most 256 bytes.
  --print-key          Also print a new wallet's private key.
  --mine               Force mining on for the node command.
  --bisq-url <url>     Bisq Markets API root (default: https://markets.bisq.network/api).
  --currency <code>    Quote currency for bisq overview (default: all fiat).
  --p2pool-url <url>   p2pool web root (default: http://127.0.0.1:9332).
  --blink-url <url>    Blink GraphQL endpoint (default: https://api.blink.sv/graphql).
  --monero-url <url>   Monero daemon root (default: http://127.0.0.1:18081).
  --monero-blockchair-url <url> Monero Blockchair stats URL (default: web9999 endpoint).
  --history <path>     Monero supply history file (default: keys/generated/monero-supply-history.json).
  --previous <xmr>     Earlier circulating supply for monero-blockchair evaluate.
  --current <xmr>      Later circulating supply for monero-blockchair evaluate.
  --dogecoin-url <url> Dogecoin RPC root (default: https://dogecoin-mainnet.gateway.tatum.io).
  --limit <n>          Row limit for bisq, blink or p2pool queries.
  --cursor <cursor>    Continue blink transactions after pageInfo.endCursor.
  --all                 Follow blink transactions until pageInfo.hasNextPage is false.
  --pages <n>          Maximum pages for blink transactions --all (default: 20).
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
  --evm-rpc <url>      EVM JSON-RPC endpoint for swap or drughub send.
  --height <n>         Height for upgrade plan.
  --manifest <path>    Upgrade manifest for upgrade plan.
  --store <path>       Bridge replay store for bridge status/reconcile. Env: BRIDGE_STORE_PATH.
  --activated <ids>    Comma-separated release ids already applied.
  --broadcast          Send the swap; without it the transactions are only signed.
  --no-approve         Refuse an ERC-20 approval instead of preparing it.
  --wait <seconds>     Receipt wait for swap (default: 120).
  --poll <ms>          Receipt poll interval for swap (default: 1500).
  --host <host>        Bind address for quote-server or hub-server (default: 127.0.0.1).
  --port <n>           Port for quote-server (8600) or hub-server (8700).
  --fusion             Emit upgrade plan as Fusion instead of JSON (use --out for a file).
  --help               Show this help.

For quote, --from and --to are asset codes, not wallet addresses, and --amount
is an integer in the source asset's smallest unit (100000000 sats for 1 BTC,
1000000 for 1 USDC). Wallet send uses --to for an address and --amount for
decimal NIGHTOWL.

Drughub send usage:
  drughub send operator-01 --to <fl...> --amount 1
  drughub send operator-01 --asset evm --to <0x...> --amount 1

Drughub balance usage:
  drughub balance operator-01 --rpc http://127.0.0.1:8545

Drughub balance prints one JSON object with the wallet addresses and balances.

Drughub balances usage:
  drughub balances --rpc http://127.0.0.1:8545
  drughub balances --check --rpc http://127.0.0.1:8545

Drughub balances prints a JSON array with one row per indexed wallet.
With --check, it prints a JSON report with mismatches and exits 1 if any exist.

Drughub send uses decimal NIGHTOWL for both assets; an EVM transfer converts
1 NIGHTOWL to 10^18 wei. Before signing it checks the node chain ID, the
recipient address, and the maximum amount. --dry-run prints the plan without
broadcasting. Private keys stay in the local wallet files.

Quote usage:
  quote --from BTC --to AUD --amount 100000000 --from-decimals 8
  quote-server --host 127.0.0.1 --port 8600

Hub usage:
  hub-server --host 127.0.0.1 --port 8700

Environment:
  CHAIN_CONFIG, CHAIN_DATA_DIR, CHAIN_P2P_PORT, CHAIN_P2P_PEERS,
  CHAIN_P2P_DENY, CHAIN_RPC_PORT, CHAIN_RPC_LIQUIDITY_PLACE, CHAIN_RPC_ADVISOR,
  CHAIN_RPC_ORDISCAN,
  CHAIN_OPERATOR_TOKEN, CHAIN_MINE, CHAIN_MINER_KEY, CHAIN_LOG_LEVEL,
  CHAIN_EVM_RPC_ENABLED, CHAIN_EVM_RPC_HOST, CHAIN_EVM_RPC_PORT, CHAIN_EVM_CHAIN_ID,
  CHAIN_EVM_GAS_PRICE,
  CHAIN_FIAT_ENABLED, CHAIN_FIAT_SPREAD_BPS, CHAIN_FIAT_MAX_AGE_MS,
  CHAIN_FIAT_AGGREGATOR_URL, CHAIN_FIAT_VENUES (JSON list),
  CHAIN_FEES_ENABLED, CHAIN_FEES_DIR, CHAIN_FEES_WALLETS (JSON object),
  CHAIN_FEES_BURN_ADDRESSES (JSON object),
  BLINK_API_KEY, BLINK_API_URL,
  MONERO_RPC_URL, MONERO_BLOCKCHAIR_URL, MONERO_BLOCKCHAIR_HISTORY,
  DOGECOIN_RPC_URL, ORDISCAN_RPC_URL,
  BISQ_MARKETS_URL, P2POOL_URL, BRIDGE_STORE_PATH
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
  const wallet = createWallet(flags.get("label"));
  const out = flags.get("out");

  if (out) {
    const target = resolve(out);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, `${JSON.stringify(wallet, null, 2)}\n`, { mode: 0o600 });
    process.stdout.write(`address      ${wallet.address}\nwallet       ${target}\n`);
  } else {
    process.stdout.write(`${JSON.stringify(wallet, null, 2)}\n`);
  }

  process.stdout.write(`public words ${publicKeyWords(wallet.publicKey)}\n`);
  if (flags.get("print-key") === "true") {
    process.stdout.write(`private key  ${wallet.privateKey}\n`);
  } else if (out) {
    process.stdout.write("private key  stored in the wallet file (mode 0600)\n");
  }
  process.stdout.write("Back up this file. Anyone with it can spend the balance.\n");
}

async function walletShow(flags: Map<string, string>): Promise<void> {
  const wallet = readWallet(requireFlag(flags, "key"));
  const label = flags.get("label") ?? wallet.label;
  if (label !== undefined) process.stdout.write(`label        ${walletLabel(label)}\n`);
  process.stdout.write(`address      ${wallet.address}\npublic key   ${wallet.publicKey}\npublic words ${publicKeyWords(wallet.publicKey)}\n`);
}

async function walletBalance(flags: Map<string, string>): Promise<void> {
  const wallet = readWallet(requireFlag(flags, "key"));
  const account = await rpcGet<{ address: string; balance: string; nonce: number }>(
    rpcBase(flags),
    `/api/account/${encodeURIComponent(wallet.address)}`,
  );
  process.stdout.write(
    `address      ${account.address}\nbalance      ${formatAmount(BigInt(account.balance))} NIGHTOWL\nnonce        ${account.nonce}\n`,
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
  const forkActive = nextHeight >= nightowlForkHeight();
  const fee = requestedFee === undefined ? sendFeeAt(nextHeight) : parseAmount(requestedFee);
  if (forkActive && fee < NIGHTOWL_MINIMUM_FEE) {
    throw new ChainError(
      `a version-2 fee of ${formatAmount(fee)} NIGHTOWL is below the ` +
        `${formatAmount(NIGHTOWL_MINIMUM_FEE)} NIGHTOWL minimum; ` +
        `pass --fee ${formatAmount(NIGHTOWL_MINIMUM_FEE)} or more`,
      "fee_below_minimum",
    );
  }
  const split = forkActive ? nightowlFeeSplit(fee) : null;
  const surcharge =
    split === null && config.fees.enabled && nextHeight >= NIGHTOWL_FEE_ACTIVATION_HEIGHT
      ? feeUnits(DECIMALS)
      : 0n;
  const surchargeWallet = surcharge > 0n ? feeWalletFor(config.fees, "nightowl") : null;
  if (surcharge > 0n && !surchargeWallet) {
    throw new ChainError(
      "fees are enabled but fees.wallets.nightowl is not configured",
      "missing_fee_wallet",
    );
  }

  const balance = BigInt(account.balance);
  const total = amount + fee + surcharge;
  if (balance < total) {
    throw new ChainError(
      `insufficient funds: balance ${formatAmount(balance)} NIGHTOWL, need ${formatAmount(total)} NIGHTOWL`,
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
    `amount       ${formatAmount(amount)} NIGHTOWL`,
    `network fee  ${formatAmount(fee)} NIGHTOWL`,
  ];
  if (forkActive && requestedFee === undefined) {
    lines.push(
      `fee default  the ${formatAmount(NIGHTOWL_MINIMUM_FEE)} NIGHTOWL protocol fee (pass --fee to change)`,
    );
  }
  if (split) {
    lines.push(
      `miner fee    ${formatAmount(split.miner)} NIGHTOWL`,
      `treasury fee ${formatAmount(split.treasury)} NIGHTOWL`,
      `treasury     ${configuredFeeWalletFor(config.fees, "nightowl")}`,
    );
  } else if (surcharge > 0n && surchargeWallet) {
    lines.push(
      `protocol fee ${formatAmount(surcharge)} NIGHTOWL`,
      `fee wallet   ${surchargeWallet}`,
    );
  }
  lines.push(
    `total debit  ${formatAmount(total)} NIGHTOWL`,
    `nonce        ${account.nonce}`,
    `tx           ${accepted.hash}`,
    "status       accepted into the mempool; it confirms when a miner includes it",
    "",
  );
  process.stdout.write(lines.join("\n"));
}

async function drughub(flags: Map<string, string>, positional: readonly string[]): Promise<void> {
  const action = positional[0] ?? "send";
  const index = optionalFlagValue(flags, "index");
  if (action === "balance") {
    if (positional.length !== 2) {
      throw new ChainError("usage: drughub balance <label> [--rpc <url>] [--index <path>]", "bad_command");
    }
    const label = requirePositional(positional[1], "Drughub wallet label");
    const balances = loadDrughubBalances({
      ...(index === undefined ? {} : { indexPath: index }),
      rpcUrl: rpcBase(flags),
    });
    await writeJsonOutput(await balances.balance(label), flags);
    return;
  }
  if (action === "balances") {
    if (positional.length > 1) {
      throw new ChainError("usage: drughub balances [--rpc <url>] [--index <path>]", "bad_command");
    }
    const balances = loadDrughubBalances({
      ...(index === undefined ? {} : { indexPath: index }),
      rpcUrl: rpcBase(flags),
    });
    if (flags.get("check") === "true") {
      const result = await balances.checkBalances();
      await writeJsonOutput(result, flags);
      if (result.mismatches.length > 0) process.exitCode = 1;
      return;
    }
    await writeJsonOutput(await balances.balances(), flags);
    return;
  }
  if (action !== "send" || positional.length > 2) {
    throw new ChainError(
      "usage: drughub send <label> --to <address> --amount <NIGHTOWL> [--asset nightowl|evm] [--fee <NIGHTOWL>] [--memo <text>] [--nonce <n>] [--dry-run] [--max-amount <NIGHTOWL>] [--chain-id <id>] [--index <path>] [--rpc <url>] [--evm-rpc <url>]",
      "bad_command",
    );
  }
  const label = requirePositional(positional[1], "Drughub wallet label");
  const asset = (optionalFlagValue(flags, "asset") ?? "nightowl").toLowerCase();
  if (asset !== "nightowl" && asset !== "evm") {
    throw new ChainError("--asset must be nightowl or evm", "bad_flag");
  }
  const to = requireFlag(flags, "to");
  if (asset === "nightowl" && !isValidAddress(to)) {
    throw new ChainError(`invalid NIGHTOWL recipient address ${to}`, "bad_address");
  }
  if (asset === "evm" && !isEthAddress(to)) {
    throw new ChainError(`invalid EVM recipient address ${to}`, "bad_address");
  }
  const amount = parseAmount(requireFlag(flags, "amount"));
  const maxAmountRaw = optionalFlagValue(flags, "max-amount");
  const maxAmount = maxAmountRaw === undefined ? DEFAULT_DRUGHUB_MAX_AMOUNT : parseAmount(maxAmountRaw);
  if (maxAmount <= 0n) {
    throw new ChainError("--max-amount must be positive", "bad_flag");
  }
  if (amount > maxAmount) {
    throw new ChainError(
      `amount ${formatAmount(amount)} NIGHTOWL exceeds the ${formatAmount(maxAmount)} NIGHTOWL maximum; raise --max-amount to send more`,
      "amount_above_limit",
    );
  }
  const nonceRaw = optionalFlagValue(flags, "nonce");
  let nonce: number | undefined;
  if (nonceRaw !== undefined) {
    if (!/^\d+$/.test(nonceRaw.trim()) || !Number.isSafeInteger(Number(nonceRaw))) {
      throw new ChainError("--nonce must be a non-negative integer", "bad_flag");
    }
    nonce = Number(nonceRaw);
  }
  const feeRaw = optionalFlagValue(flags, "fee");
  const memo = optionalFlagValue(flags, "memo");
  if (asset === "evm" && (feeRaw !== undefined || memo !== undefined)) {
    throw new ChainError("--fee and --memo apply to NIGHTOWL transfers only", "bad_flag");
  }
  const dryRun = flags.get("dry-run") === "true";
  const expectedChainId =
    optionalFlagValue(flags, "chain-id") ??
    (() => {
      const config = loadConfig(flags.get("config"));
      return asset === "nightowl" ? config.chainId : String(config.evm.chainId);
    })();
  const signer = loadDrughubSigner({
    ...(index === undefined ? {} : { indexPath: index }),
    ...(asset === "nightowl"
      ? { rpcUrl: rpcBase(flags) }
      : { evmRpcUrl: optionalFlagValue(flags, "evm-rpc") ?? "http://127.0.0.1:8546" }),
  });

  if (asset === "nightowl") {
    const fee = feeRaw === undefined ? undefined : parseAmount(feeRaw);
    const result = await signer.sendNightowl(label, {
      to,
      amount,
      expectedChainId,
      dryRun,
      ...(fee === undefined ? {} : { fee }),
      ...(nonce === undefined ? {} : { nonce }),
      ...(memo === undefined ? {} : { memo }),
    });
    const lines = [
      `wallet       ${result.label} (${result.role})`,
      "asset        nightowl",
      `from         ${result.from}`,
      `to           ${result.to}`,
      `amount       ${formatAmount(BigInt(result.amount))} NIGHTOWL`,
      `fee          ${formatAmount(BigInt(result.fee))} NIGHTOWL`,
      `nonce        ${result.nonce}`,
    ];
    if (dryRun) {
      lines.push(
        `plan hash    ${result.hash}`,
        "status       dry run; transaction was not broadcast",
        "",
      );
    } else {
      lines.push(
        `tx           ${result.hash}`,
        "status       accepted into the mempool; it confirms when a miner includes it",
        "",
      );
    }
    process.stdout.write(lines.join("\n"));
    return;
  }

  const result = await signer.sendEvm(label, {
    to,
    value: unitsToWei(amount),
    expectedChainId,
    dryRun,
    ...(nonce === undefined ? {} : { nonce }),
  });
  const lines = [
    `wallet       ${result.label} (${result.role})`,
    "asset        evm",
    `from         ${result.from}`,
    `to           ${result.to}`,
    `value        ${formatAmount(amount)} NIGHTOWL (${result.value} wei)`,
    `nonce        ${result.nonce}`,
    `chain id     ${result.chainId}`,
  ];
  if (dryRun) {
    lines.push(
      `plan hash    ${result.hash}`,
      "status       dry run; transaction was not broadcast",
      "",
    );
  } else {
    lines.push(
      `tx           ${result.hash}`,
      "status       accepted into the mempool; it confirms when a miner includes it",
      "",
    );
  }
  process.stdout.write(lines.join("\n"));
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

const RUNE_SIGHASH_NAMES: Record<string, number> = {
  default: 0x00,
  all: 0x01,
  none: 0x02,
  single: 0x03,
  "all|anyonecanpay": 0x81,
  "none|anyonecanpay": 0x82,
  "single|anyonecanpay": 0x83,
};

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

async function moneroBlockchair(
  flags: Map<string, string>,
  positional: string[],
): Promise<void> {
  const action = positional[0] ?? "stats";
  const url = flags.get("monero-blockchair-url");
  const client = createMoneroBlockchairClient(process.env, {
    url: url && url !== "true" ? url : undefined,
  });
  const rawHistory = flags.get("history");
  const historyPath = rawHistory && rawHistory !== "true"
    ? rawHistory
    : process.env.MONERO_BLOCKCHAIR_HISTORY ?? "keys/generated/monero-supply-history.json";

  if (action === "stats") {
    await writeJsonOutput(await client.stats(), flags);
    return;
  }
  if (action === "record") {
    const reading = await client.stats();
    const record = await recordMoneroSupply(historyPath, reading);
    await writeJsonOutput(
      {
        reading,
        recorded: record.recorded,
        samples: record.history.samples.length,
        history: resolve(historyPath),
        evaluation: record.evaluation,
      },
      flags,
    );
    return;
  }
  if (action === "evaluate") {
    const previous = flags.get("previous");
    const current = flags.get("current");
    const hasPrevious = previous !== undefined;
    const hasCurrent = current !== undefined;
    if (hasPrevious !== hasCurrent) {
      throw new ChainError("--previous and --current must be given together", "bad_flag");
    }
    if (hasPrevious && hasCurrent) {
      if (previous === "true" || current === "true") {
        throw new ChainError("--previous and --current require values", "bad_flag");
      }
      await writeJsonOutput(
        evaluateMoneroSupply(xmrToPiconero(previous!), xmrToPiconero(current!)),
        flags,
      );
      return;
    }
    const history = await readSupplyHistory(historyPath);
    const evaluation = latestHistoryEvaluation(history);
    if (!evaluation) {
      throw new ChainError(
        `Monero supply history ${resolve(historyPath)} has fewer than two samples; record again later`,
        "monero_history_insufficient",
      );
    }
    await writeJsonOutput(
      { history: resolve(historyPath), samples: history.samples.length, evaluation },
      flags,
    );
    return;
  }
  throw new ChainError(
    "usage: monero-blockchair stats|record [--history path]|evaluate [--history path|--previous xmr --current xmr]",
    "bad_command",
  );
}

async function dogecoin(flags: Map<string, string>, positional: string[]): Promise<void> {
  const action = positional[0];
  const subject = positional[1];
  const dogecoinUrl = flags.get("dogecoin-url");
  const client = createDogecoinClient(process.env, {
    baseUrl: dogecoinUrl && dogecoinUrl !== "true" ? dogecoinUrl : undefined,
  });

  let result: unknown;
  switch (action) {
    case "info":
      result = await client.info();
      break;
    case "height":
      result = await client.height();
      break;
    case "block":
      result = await client.block(requirePositional(subject, "Dogecoin block height or hash"));
      break;
    case "mempool":
      result = await client.mempool();
      break;
    default:
      throw new ChainError(
        "usage: dogecoin info|height|block <height|hash>|mempool",
        "bad_command",
      );
  }

  await writeJsonOutput(result, flags);
}

async function hub(flags: Map<string, string>): Promise<void> {
  const result = await createDataHub(process.env, {
    bisqLimit: optionalLimit(flags),
  }).snapshot();
  await writeJsonOutput(result, flags);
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

/** Loveriver Entangle Scan: one read-only snapshot of the hub sources. */
async function loveriver(flags: Map<string, string>, positional: string[]): Promise<void> {
  const action = positional[0];
  if (action !== "scan") {
    throw new ChainError("usage: loveriver scan", "bad_command");
  }

  const result = await scanLoveriverEntangle({
    hub: createDataHub(process.env, {
      bisqLimit: optionalLimit(flags),
    }),
  });
  await writeJsonOutput(result, flags);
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

async function bridge(flags: Map<string, string>, positional: readonly string[]): Promise<void> {
  const action = positional[0] ?? "status";
  if ((action !== "status" && action !== "reconcile") || positional.length > 1) {
    throw new ChainError(
      "usage: bridge status|reconcile --store <path> [--out <path>]",
      "bad_command",
    );
  }
  const storePath = flags.get("store") ?? process.env.BRIDGE_STORE_PATH;
  if (!storePath || storePath === "true") {
    throw new ChainError("--store is required (or BRIDGE_STORE_PATH)", "missing_flag");
  }
  await writeJsonOutput(bridgeServiceStatus(storePath), flags);
}

async function runHubServer(flags: Map<string, string>): Promise<void> {
  const port = flags.get("port") ? Number(flags.get("port")) : 8700;
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new ChainError("--port must be 0-65535", "bad_flag");
  }
  const host = flags.get("host") && flags.get("host") !== "true" ? flags.get("host")! : "127.0.0.1";
  const server = await startHubServer({
    host,
    port,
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
    case "bisq":
      await bisq(args.flags, args.positional);
      return;
    case "p2pool":
      await p2pool(args.flags, args.positional);
      return;
    case "blink":
      await blink(args.flags, args.positional);
      return;
    case "monero":
      await monero(args.flags, args.positional);
      return;
    case "monero-blockchair":
      await moneroBlockchair(args.flags, args.positional);
      return;
    case "dogecoin":
      await dogecoin(args.flags, args.positional);
      return;
    case "hub":
      await hub(args.flags);
      return;
    case "loveriver":
    case "entangle":
      await loveriver(args.flags, args.positional);
      return;
    case "upgrade":
      await upgrade(args.flags, args.positional);
      return;
    case "bridge":
      await bridge(args.flags, args.positional);
      return;
    case "hub-server":
      await runHubServer(args.flags);
      return;
    case "quote":
      await quote(args.flags);
      return;
    case "swap":
      await swap(args.flags);
      return;
    case "quote-server":
      await runQuoteServer(args.flags);
      return;
    case "drughub":
      await drughub(args.flags, args.positional);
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
