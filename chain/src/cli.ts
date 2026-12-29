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
import { createBisqMarketsClient } from "./bisq-markets.ts";
import { createBlinkClient } from "./blink.ts";
import { createDataHub } from "./data-hub.ts";
import { startHubServer } from "./hub-server.ts";
import { readOperatorSecret } from "./btc-desk.ts";
import { createRpcPayoutBroadcastLookup } from "./btc-desk-broadcast.ts";
import {
  createElectrumRefundTransactionLookup,
  createRpcPayoutTransactionLookup,
} from "./btc-desk-tx-verify.ts";
import { startBtcDeskServer } from "./btc-desk-server.ts";
import { createBtcDeskOperatorClient } from "./btc-desk-operator.ts";
import type { ReviewAction } from "./btc-desk-operator.ts";
import { createResilientBitcoinWatcher } from "./btc-desk-watcher.ts";
import { createCliNightowlPayout, createRpcTreasuryBalance } from "./btc-desk-payout.ts";
import { electrumScripthash } from "./bitcoin-address.ts";
import {
  WatchOnlyAddressGenerator,
  WATCH_ONLY_XPUB_ENV,
} from "./bitcoin-watch-only.ts";
import {
  checkWatchOnlyAddress,
  createWatchOnlySmokeClient,
} from "./bitcoin-watch-only-smoke.ts";
import { DEFAULT_BITCOIN_RPC_URL } from "./electrs.ts";
import { scanLoveriverEntangle } from "./loveriver-scan.ts";
import { parseUpgradeManifest, planUpgrades, renderFusionPolicy } from "./upgrade-planner.ts";
import { MemoryStore } from "./hub-store.ts";
import { createMoneroDaemonClient } from "./monero.ts";
import { createDogecoinClient } from "./dogecoin.ts";
import { createBitcoinClient } from "./bitcoin.ts";
import { createP2PoolClient } from "./p2pool.ts";
import { loadConfig, resolveConfigPath } from "./config.ts";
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
import { createSecp256k1Transaction, createTransaction } from "./tx.ts";
import { secp256k1AddressFromPrivate } from "./secp256k1.ts";
import {
  DECIMALS,
  formatAmount,
  formatCoinAmount,
  parseAmount,
  parseCoinAmount,
} from "./units.ts";
import {
  burnAllFeeWallets,
  burnFeeWallet,
  createFeeWallet,
  feeWalletPath,
  listFeeWallets,
  readFeeWallet,
  setFeeWalletToken,
} from "./fee-wallet.ts";
import { configuredFeeWalletFor, feeUnits, feeWalletFor } from "./fees.ts";
import { resolveChainProfile } from "./chain-profiles.ts";
import {
  feePolicyForProfile,
  minimumFeeForProfile,
  sendFeeForProfile,
  splitFee,
  splitStartHeight,
} from "./fee-policy.ts";
import { minimumFeeForTransaction } from "./state.ts";

const VERSION = "0.3.0";
const MOCK_DESK_PRICE_SATS = 100_000n;
const MOCK_DESK_MAX_SATS = 1_000_000;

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
  dogecoin info                 Dogecoin chain, height and sync state.
  dogecoin height               Dogecoin block count.
  dogecoin block <id>           Dogecoin block by height or hash.
  dogecoin mempool              Dogecoin mempool size and fee floor.
  bitcoin info                  Bitcoin chain, height and sync state.
  bitcoin height                Bitcoin block count.
  bitcoin block <id>            Bitcoin block by height or hash.
  bitcoin mempool               Bitcoin mempool size and fee floor.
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
  quote                Quote a swap in AUD across LI.FI and the configured venues.
  swap                 Sign the best executable quote; --broadcast sends it.
  quote-server         Run the standalone quote service (no chain node).
  btc-desk-server      Run the NIGHTOWL BTC desk (read-only BTC watcher; mock payout unless --payout-key is set).
  btc-desk-smoke       Check an xpub-derived address and scripthash with a read-only Electrum lookup.
  btc-desk-operator    Sign and send operator requests: payout, review, refund, pause, resume, reconciliation.
  help                 Show this help.

Options:
  --config <path>      Chain config (default: ./chain.config.json).
  --label <name>       Local public-key label for wallet new or show.
  --key <path>         Wallet file, for mine/wallet/send.
  --rpc <url>          Node RPC base URL (default: http://127.0.0.1:8545).
  --out <path>         Where to write output (wallet new, hub, upgrade plan).
  --to <address>       Recipient address for wallet send.
  --coin <SYMBOL>      Genesis coin for wallet send (default: the chain's native coin; e.g. ZPC).
  --eth-key <key|file> secp256k1 (0x) private key or file for wallet balance/send;
                       signs sends with personal_sign, for accounts imported from ZipChain.
  --amount <n>         Decimal amount of the native coin for a native wallet send;
                       units of the --coin symbol for a coin send (ZPC has 0
                       decimals); integer smallest units for quote.
  --fee <decimal>      Fee in the transferred coin: the chain's native minimum
                       (0.66 from block 1 on Ember and Tide, or from block 172800
                       on Entangle), or the coin's own minimum (1 ZPC for ZPC).
                       The minimum goes to the native fee wallet; anything above
                       it goes to the coin's own fee wallet. On Entangle before
                       the fork the legacy default is 0.001 native coin.
                       A genesis ZPC account signed with --eth-key defaults to 0).
  --asset <code>       Asset for fee-wallet new/show/set-token/burn.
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
  --dogecoin-url <url> Dogecoin RPC root (default: https://dogecoin-mainnet.gateway.tatum.io).
  --bitcoin-url <url>  Bitcoin RPC root (default: https://bitcoin-mainnet.gateway.tatum.io).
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
  --evm-rpc <url>      EVM JSON-RPC endpoint for swap.
  --height <n>         Height for upgrade plan.
  --manifest <path>    Upgrade manifest for upgrade plan.
  --activated <ids>    Comma-separated release ids already applied.
  --broadcast          Send the swap; without it the transactions are only signed.
  --no-approve         Refuse an ERC-20 approval instead of preparing it.
  --wait <seconds>     Receipt wait for swap (default: 120).
  --poll <ms>          Receipt poll interval for swap (default: 1500).
  --host <host>        Bind address for quote-server, hub-server or btc-desk-server (default: 127.0.0.1).
  --port <n>           Port for quote-server (8600), hub-server (8700) or btc-desk-server (8610).
  --state <path>       Order file for btc-desk-server (default: ./data/btc-desk-orders.json).
  --btc-xpub <xpub>    Watch-only native SegWit account xpub or zpub for fresh
                       btc-desk-server addresses or the btc-desk-smoke check
                       (or NIGHTOWL_BTC_DESK_BTC_XPUB).
  --index <n>          External address index for btc-desk-smoke (default: 0).
  --smoke-check        Run the read-only xpub smoke check before btc-desk-server
                       listens (requires --btc-xpub).
  --desk <url>         BTC desk base URL for btc-desk-operator (or NIGHTOWL_BTC_DESK_URL).
  --action <action>    Review action for btc-desk-operator review: approve_payment,
                       reject, refund, confirm_payout or retry_payout.
  --reason <text>      Reason for btc-desk-operator review, refund or pause.
  --txid <txid>        BTC transaction id for btc-desk-operator review or refund.
  --from-ms <ms>       Start time in milliseconds for btc-desk-operator reconciliation.
  --to-ms <ms>         End time in milliseconds for btc-desk-operator reconciliation.
  --format <json|csv> Output format for btc-desk-operator reconciliation (default json).
  --out <file>         Write btc-desk-operator reconciliation CSV to this file.
  --btc-address <addr> Fixed watch-only mainnet Bitcoin address for one btc-desk-server
  --max-payout-units <n>  NIGHTOWL base-unit cap per payout window for btc-desk-server
                       (or NIGHTOWL_BTC_DESK_MAX_PAYOUT_UNITS).
  --payout-window-ms <ms> Rolling window for btc-desk-server payout cap (default 24h).
  --allowed-nightowl-addresses <a,b>
                       Comma-separated NIGHTOWL payout destination allowlist for
                       btc-desk-server (or NIGHTOWL_BTC_DESK_ALLOWED_NIGHTOWL_ADDRESSES).
                       order (or NIGHTOWL_BTC_DESK_BTC_ADDRESS).
  --payout-key <path>  NIGHTOWL wallet file for real btc-desk-server payouts
                       (or NIGHTOWL_BTC_DESK_PAYOUT_KEY); default is mock. Real
                       payouts also require --treasury-address and verify
                       payout and refund transaction ids on the node.
  --price-sats-per-nightowl <sats>  Signed operator price in sats per NIGHTOWL
                       (or NIGHTOWL_BTC_DESK_PRICE_SATS); required for real payouts.
  --max-sats-per-order <sats>  Maximum BTC sats per order
                       (or NIGHTOWL_BTC_DESK_MAX_SATS); required for real payouts.
  --price-max-age-ms <ms>  Pause quotes when the price is older than this
                       (or NIGHTOWL_BTC_DESK_PRICE_MAX_AGE_MS; default 5 min real).
  --nightowl-rpc <url> NIGHTOWL node RPC for real payout/balance
                       (or NIGHTOWL_RPC_URL; default http://127.0.0.1:8545).
  --treasury-address <a> Treasury address for the payout balance check; required
                       with real payout (or NIGHTOWL_TREASURY_ADDRESS).
  --audit <path>       Append-only audit file (or NIGHTOWL_BTC_DESK_AUDIT_PATH).
  --heartbeat-url <url> Dead-man heartbeat URL for btc-desk-server
                       (or NIGHTOWL_BTC_DESK_HEARTBEAT_URL).
  --heartbeat-interval-ms <ms> Heartbeat interval (default 30000; or
                       NIGHTOWL_BTC_DESK_HEARTBEAT_INTERVAL_MS).
  --address-index <p>  Durable xpub address index (or NIGHTOWL_BTC_DESK_BTC_ADDRESS_INDEX).
  --fusion             Emit upgrade plan as Fusion instead of JSON (use --out for a file).
  --help               Show this help.

For quote, --from and --to are asset codes, not wallet addresses, and --amount
is an integer in the source asset's smallest unit (100000000 sats for 1 BTC,
1000000 for 1 USDC). Wallet send uses --to for an address and --amount for
decimal native coin.

Quote usage:
  quote --from BTC --to AUD --amount 100000000 --from-decimals 8
  quote-server --host 127.0.0.1 --port 8600

Hub usage:
  hub-server --host 127.0.0.1 --port 8700

BTC desk usage:
  btc-desk-server --host 127.0.0.1 --port 8610 --state ./data/btc-desk-orders.json \\
    --btc-xpub zpub...

BTC desk smoke check (read-only, before real orders):
  btc-desk-smoke --btc-xpub zpub... --index 0

BTC desk operator (uses NIGHTOWL_BTC_DESK_OPERATOR_SECRET):
  btc-desk-operator payout <orderId>
  btc-desk-operator review <orderId> --action <action> --reason <text> [--txid <txid>]
  btc-desk-operator refund <orderId> --reason <text> --txid <btcTxid>
  btc-desk-operator pause --reason <text>
  btc-desk-operator resume
  btc-desk-operator holds
  btc-desk-operator recover <orderId> --action confirm_payout|retry_payout --reason <text> [--txid <txid>]
  btc-desk-operator verify-audit
  btc-desk-operator price --sats-per-nightowl <sats>
  btc-desk-operator reconciliation-run
  btc-desk-operator archive [--before-ms <ms>]
  btc-desk-operator reconciliation [--from-ms <ms>] [--to-ms <ms>] [--format json|csv] [--out <file>]
  (set NIGHTOWL_BTC_DESK_APPROVER_SECRET for second-person approval of large payouts/refunds)

Environment:
  CHAIN_CONFIG, CHAIN_DATA_DIR, CHAIN_P2P_PORT, CHAIN_P2P_PEERS,
  CHAIN_P2P_DENY, CHAIN_RPC_PORT, CHAIN_MINE, CHAIN_MINER_KEY, CHAIN_LOG_LEVEL,
  CHAIN_EVM_RPC_ENABLED, CHAIN_EVM_RPC_HOST, CHAIN_EVM_RPC_PORT, CHAIN_EVM_CHAIN_ID,
  CHAIN_EVM_GAS_PRICE,
  CHAIN_FIAT_ENABLED, CHAIN_FIAT_SPREAD_BPS, CHAIN_FIAT_MAX_AGE_MS,
  CHAIN_FIAT_AGGREGATOR_URL, CHAIN_FIAT_VENUES (JSON list),
  CHAIN_FEES_ENABLED, CHAIN_FEES_DIR, CHAIN_FEES_WALLETS (JSON object),
  CHAIN_FEES_BURN_ADDRESSES (JSON object),
  CHAIN_RATE_LIMIT_REDIS_URL, CHAIN_RATE_LIMIT_REDIS_PREFIX,
  CHAIN_TRUSTED_PROXIES, ALERT_WEBHOOK_URL,
  BLINK_API_KEY, BLINK_API_URL,
  MONERO_RPC_URL,
  DOGECOIN_RPC_URL,
  BISQ_MARKETS_URL, P2POOL_URL,
  BITCOIN_RPC_URL, BITCOIN_RPC_URLS, BITCOIN_API_KEY, TATUM_API_KEY (read-only Electrum endpoint and failover list),
  NIGHTOWL_BTC_DESK_BTC_XPUB (watch-only native SegWit account xpub or zpub for btc-desk-server or btc-desk-smoke),
  NIGHTOWL_BTC_DESK_BTC_ADDRESS (fixed watch-only mainnet Bitcoin address for one btc-desk-server order),
  NIGHTOWL_BTC_DESK_OPERATOR_SECRET (required by btc-desk-server and btc-desk-operator, at least 32 characters),
  NIGHTOWL_BTC_DESK_URL (BTC desk base URL for btc-desk-operator; default http://127.0.0.1:8610),
  NIGHTOWL_BTC_DESK_OPERATOR_SECRET_PREVIOUS (comma-separated old secrets accepted during rotation),
  NIGHTOWL_BTC_DESK_READONLY_SECRET, NIGHTOWL_BTC_DESK_PAYOUT_SECRET, NIGHTOWL_BTC_DESK_APPROVER_SECRET,
  NIGHTOWL_BTC_DESK_PRICE_SATS, NIGHTOWL_BTC_DESK_MAX_SATS, NIGHTOWL_BTC_DESK_PRICE_MAX_AGE_MS,
  NIGHTOWL_BTC_DESK_DUAL_APPROVAL_UNITS, NIGHTOWL_BTC_DESK_DUAL_APPROVAL_REFUND_SATS,
  NIGHTOWL_BTC_DESK_RATE_LIMIT, NIGHTOWL_BTC_DESK_RATE_WINDOW_MS,
  NIGHTOWL_BTC_DESK_AUDIT_PATH, NIGHTOWL_BTC_DESK_ALERT_WEBHOOK, NIGHTOWL_BTC_DESK_NONCE_STATE_PATH,
  NIGHTOWL_BTC_DESK_MONITOR_INTERVAL_MS, NIGHTOWL_BTC_DESK_PENDING_PAYOUT_ALERT_MS,
  NIGHTOWL_BTC_DESK_HEARTBEAT_URL, NIGHTOWL_BTC_DESK_HEARTBEAT_INTERVAL_MS,
  NIGHTOWL_BTC_DESK_PAYOUT_DELAY_MS,
  NIGHTOWL_BTC_DESK_PAUSE_ON_REORG, NIGHTOWL_BTC_DESK_LATE_PAYMENT_REVIEW,
  NIGHTOWL_BTC_DESK_BTC_ADDRESS_INDEX,
  NIGHTOWL_BTC_DESK_PAYOUT_KEY, NIGHTOWL_RPC_URL, NIGHTOWL_TREASURY_ADDRESS (optional real payout),
  NIGHTOWL_BTC_DESK_MAX_PAYOUT_UNITS, NIGHTOWL_BTC_DESK_PAYOUT_WINDOW_MS,
  NIGHTOWL_BTC_DESK_ALLOWED_NIGHTOWL_ADDRESSES (optional payout limits)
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
  const configPath = resolveConfigPath(flags.get("config"));
  const config = loadConfig(configPath);

  if (!mine && !config.mining.enabled && !config.mining.minerKey) {
    log.warn("starting without a miner key; this node will follow the chain but never produce a block");
  }

  const node = await startNode({
    config,
    configPath,
    mine,
    minerKey: flags.get("key"),
    version: VERSION,
    watchConfig: true,
  });

  process.stdout.write(
    [
      `chain        ${node.config.chainId}`,
      `height       ${node.chain.height}`,
      `genesis      ${node.chain.genesisHash}`,
      `p2p          ${node.config.p2p.host}:${node.ports.p2p}`,
      `rpc          http://${node.config.rpc.host === "0.0.0.0" ? "127.0.0.1" : node.config.rpc.host}:${node.ports.rpc}`,
      `explorer     http://127.0.0.1:${node.ports.rpc}/`,
      `mining       ${node.miner?.mining ? `yes (${node.miner.minerAddress})` : "no"}`,
      "",
    ].join("\n"),
  );

  let shuttingDown = false;
  const onSighup = (): void => {
    log.info("config reload requested", { signal: "SIGHUP" });
    void node.reloadConfig().then((summary) => {
      if (!summary.ok) {
        log.error("config reload failed", { reason: summary.error });
        return;
      }
      log.info("config reload finished", {
        applied: summary.applied,
        ignored: summary.ignored,
      });
    });
  };
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log.info("shutting down", { signal });
    process.off("SIGHUP", onSighup);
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
  process.on("SIGHUP", onSighup);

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
  const config = loadConfig(flags.get("config"));
  const native = resolveChainProfile(config).nativeCoin;
  const wallet = readWallet(requireFlag(flags, "key"));
  const [account, coins] = await Promise.all([
    rpcGet<{ address: string; balance: string; nonce: number; coins?: Record<string, string> }>(
      rpcBase(flags),
      `/api/account/${encodeURIComponent(wallet.address)}`,
    ),
    rpcGet<{ coins: { symbol: string; decimals: number }[] }>(rpcBase(flags), "/api/coins"),
  ]);
  const lines = [
    `address      ${account.address}`,
    `balance      ${formatCoinAmount(BigInt(account.balance), native.decimals)} ${native.symbol}`,
  ];
  for (const coin of coins.coins) {
    if (coin.symbol === native.symbol) continue;
    const amount = account.coins?.[coin.symbol];
    if (amount !== undefined) {
      lines.push(`balance      ${formatCoinAmount(BigInt(amount), coin.decimals)} ${coin.symbol}`);
    }
  }
  lines.push(`nonce        ${account.nonce}`);
  process.stdout.write(`${lines.join("\n")}\n`);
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

async function readEthPrivateKey(value: string): Promise<string> {
  const keyPattern = /^(0x)?[0-9a-fA-F]{64}$/;
  let raw = value.trim();
  if (!keyPattern.test(raw)) {
    let text: string;
    try {
      text = await readFile(resolve(raw), "utf8");
    } catch {
      throw new ChainError("eth-key must be a 32-byte hex key or a readable key file", "bad_key");
    }
    let body = text.trim();
    if (body.startsWith("{")) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(body);
      } catch {
        throw new ChainError("eth key file is not valid JSON", "bad_key");
      }
      const key = (parsed as Record<string, unknown> | null)?.privateKey;
      if (typeof key !== "string") {
        throw new ChainError("eth key file must contain a privateKey string", "bad_key");
      }
      body = key.trim();
    }
    raw = body;
  }
  const normalized = raw.startsWith("0x") || raw.startsWith("0X") ? raw.slice(2) : raw;
  if (!/^[0-9a-fA-F]{64}$/.test(normalized)) {
    throw new ChainError("eth-key must be a 32-byte hex secp256k1 private key", "bad_key");
  }
  return `0x${normalized.toLowerCase()}`;
}

async function walletSend(flags: Map<string, string>): Promise<void> {
  const config = loadConfig(flags.get("config"));
  const profile = resolveChainProfile(config);
  const nativeSymbol = profile.nativeCoin.symbol;
  const nativeDecimals = profile.nativeCoin.decimals;
  const ethKeyFlag = flags.get("eth-key");
  const ethPrivateKey = ethKeyFlag === undefined ? null : await readEthPrivateKey(ethKeyFlag);
  const wallet = ethPrivateKey === null ? readWallet(requireFlag(flags, "key")) : null;
  const senderAddress =
    ethPrivateKey === null ? wallet!.address : secp256k1AddressFromPrivate(ethPrivateKey);
  const to = requireFlag(flags, "to");
  const coin = flags.get("coin");
  const coinConfig =
    coin === undefined || coin === nativeSymbol
      ? undefined
      : (config.genesis.coins ?? []).find((entry) => entry.symbol === coin);
  if (coin !== undefined && coin !== nativeSymbol && !coinConfig) {
    throw new ChainError(`unknown coin ${coin}`, "unknown_coin");
  }
  const rawAmount = requireFlag(flags, "amount");
  const amount = parseCoinAmount(rawAmount, coinConfig?.decimals ?? nativeDecimals);
  const requestedFee = flags.get("fee");
  const memo = flags.get("memo");

  const base = rpcBase(flags);
  const [account, status] = await Promise.all([
    rpcGet<{ balance: string; nonce: number; coins?: Record<string, string> }>(
      base,
      `/api/account/${encodeURIComponent(senderAddress)}`,
    ),
    rpcGet<{ height: number }>(base, "/api/status"),
  ]);

  const nextHeight = status.height + 1;
  // At and after the split fee start the network fee is the whole protocol fee,
  // paid in the transferred coin: the minimum goes to the native fee wallet and
  // any excess goes to the coin's own fee wallet. On Entangle before the fork,
  // the legacy NIGHTOWL surcharge still applies on top of the fee.
  const forkActive = nextHeight >= splitStartHeight(profile);
  let policy = null;
  if (forkActive) {
    const treasury = configuredFeeWalletFor(config.fees, nativeSymbol);
    if (!treasury) {
      throw new ChainError(
        `block is at or after the ${nativeSymbol} fee start, but fees.wallets.${nativeSymbol.toLowerCase()} is not configured`,
        "missing_fee_treasury",
      );
    }
    policy = feePolicyForProfile(profile, treasury, config.genesis.coins ?? [], config.fees.wallets);
  }
  const feeDefault =
    ethPrivateKey !== null && coinConfig !== undefined && !forkActive
      ? 0n
      : sendFeeForProfile(profile, nextHeight, coinConfig?.decimals);
  const fee =
    requestedFee === undefined
      ? feeDefault
      : parseCoinAmount(requestedFee, coinConfig?.decimals ?? nativeDecimals);
  const minimum = policy
    ? minimumFeeForTransaction({ coin: coinConfig?.symbol }, policy)
    : 0n;
  const amountDecimals = coinConfig?.decimals ?? nativeDecimals;
  const amountUnit = coinConfig?.symbol ?? nativeSymbol;
  const feeDecimals = policy && coinConfig ? coinConfig.decimals : nativeDecimals;
  const feeUnit = policy && coinConfig ? coinConfig.symbol : nativeSymbol;
  const showFee = (value: bigint): string =>
    `${formatCoinAmount(value, feeDecimals)} ${feeUnit}`;
  if (policy && fee < minimum) {
    throw new ChainError(
      `a version-2 fee of ${showFee(fee)} is below the ${showFee(minimum)} minimum; ` +
        `pass --fee ${formatCoinAmount(minimum, feeDecimals)} or more`,
      "fee_below_minimum",
    );
  }
  const ownWallet = coinConfig ? policy?.coinFeeWallets[coinConfig.symbol] : undefined;
  const split = policy
    ? splitFee(fee, minimum, {
        coin: coinConfig !== undefined,
        hasOwnWallet: ownWallet !== undefined,
      })
    : null;
  const surcharge =
    split === null &&
    profile.key === "entangle" &&
    config.fees.enabled &&
    nextHeight >= config.fees.activationHeight
      ? feeUnits(nativeDecimals)
      : 0n;
  const surchargeWallet = surcharge > 0n ? feeWalletFor(config.fees, nativeSymbol) : null;
  if (surcharge > 0n && !surchargeWallet) {
    throw new ChainError(
      `fees are enabled but fees.wallets.${nativeSymbol.toLowerCase()} is not configured`,
      "missing_fee_wallet",
    );
  }

  const balance = BigInt(account.balance);
  const coinBalance = coinConfig ? BigInt(account.coins?.[coinConfig.symbol] ?? "0") : 0n;
  if (policy && coinConfig) {
    const needed = amount + fee;
    if (coinBalance < needed) {
      throw new ChainError(
        `insufficient ${coinConfig.symbol} funds: balance ${coinBalance}, need ${needed} (amount plus fee)`,
        "insufficient_funds",
      );
    }
  } else {
    const total = (coinConfig ? 0n : amount) + fee + surcharge;
    if (balance < total) {
      throw new ChainError(
        `insufficient funds: balance ${formatCoinAmount(balance, nativeDecimals)} ${nativeSymbol}, need ${formatCoinAmount(total, nativeDecimals)} ${nativeSymbol}`,
        "insufficient_funds",
      );
    }
    if (coinConfig && coinBalance < amount) {
      throw new ChainError(
        `insufficient ${coinConfig.symbol} funds: balance ${coinBalance}, need ${amount}`,
        "insufficient_funds",
      );
    }
  }

  const transfer = {
    to,
    amount,
    fee,
    nonce: account.nonce,
    memo: memo === "true" ? undefined : memo,
    ...(coinConfig === undefined ? {} : { coin: coinConfig.symbol }),
  };
  const tx =
    ethPrivateKey === null
      ? createTransaction(transfer, wallet!.privateKey, nativeSymbol)
      : createSecp256k1Transaction(transfer, ethPrivateKey, nativeSymbol);
  const accepted = await rpcPost<{ accepted: boolean; hash: string }>(base, "/api/tx", tx);

  const lines = [
    `from         ${senderAddress}`,
    `to           ${to}`,
    `amount       ${formatCoinAmount(amount, amountDecimals)} ${amountUnit}`,
    `network fee  ${showFee(fee)}`,
  ];
  if (policy && requestedFee === undefined) {
    lines.push(`fee default  the ${showFee(minimum)} minimum for ${feeUnit} (pass --fee to change)`);
  }
  if (split && policy) {
    const feeWalletLabel = profile.key === "entangle" ? "nightowl" : nativeSymbol.toLowerCase();
    if (coinConfig) {
      lines.push(
        `${feeWalletLabel} fee ${showFee(split.treasury)}`,
        `${feeWalletLabel} wallet ${policy.treasury}`,
        `coin fee     ${showFee(split.coinWallet)}`,
        ...(ownWallet === undefined ? [] : [`coin wallet  ${ownWallet}`]),
      );
    } else {
      lines.push(
        `${feeWalletLabel} fee ${showFee(split.treasury)}`,
        `${feeWalletLabel} wallet ${policy.treasury}`,
      );
    }
  } else if (surcharge > 0n && surchargeWallet) {
    lines.push(
      `protocol fee ${formatCoinAmount(surcharge, nativeDecimals)} ${nativeSymbol}`,
      `fee wallet   ${surchargeWallet}`,
    );
  }
  const totalLine =
    policy && coinConfig
      ? `total debit  ${formatCoinAmount(amount + fee, coinConfig.decimals)} ${coinConfig.symbol} (amount plus fee)`
      : coinConfig
        ? `total debit  ${formatCoinAmount(fee + surcharge, nativeDecimals)} ${nativeSymbol} plus the ${coinConfig.symbol} amount`
        : `total debit  ${formatCoinAmount(amount + fee + surcharge, nativeDecimals)} ${nativeSymbol}`;
  lines.push(
    totalLine,
    `nonce        ${account.nonce}`,
    `tx           ${accepted.hash}`,
    "status       accepted into the mempool; it confirms when a miner includes it",
    "",
  );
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

async function bitcoin(flags: Map<string, string>, positional: string[]): Promise<void> {
  const action = positional[0];
  const subject = positional[1];
  const bitcoinUrl = flags.get("bitcoin-url");
  const client = createBitcoinClient(process.env, {
    baseUrl: bitcoinUrl && bitcoinUrl !== "true" ? bitcoinUrl : undefined,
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
      result = await client.block(requirePositional(subject, "Bitcoin block height or hash"));
      break;
    case "mempool":
      result = await client.mempool();
      break;
    default:
      throw new ChainError(
        "usage: bitcoin info|height|block <height|hash>|mempool",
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

async function runBtcDeskServer(flags: Map<string, string>): Promise<void> {
  const port = flags.get("port") ? Number(flags.get("port")) : 8610;
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new ChainError("--port must be 0-65535", "bad_flag");
  }
  const host = flags.get("host") && flags.get("host") !== "true" ? flags.get("host")! : "127.0.0.1";
  const rawState = flags.get("state");
  if (rawState === "true" || rawState === "") {
    throw new ChainError("--state requires a file path", "missing_flag");
  }
  const statePath = resolve(rawState ?? "data/btc-desk-orders.json");
  readOperatorSecret(process.env);
  const rawBtcXpub = optionalFlagValue(flags, "btc-xpub");
  const btcXpub = (rawBtcXpub ?? process.env[WATCH_ONLY_XPUB_ENV] ?? "").trim();
  const rawBtcAddress = optionalFlagValue(flags, "btc-address");
  const btcAddress = (rawBtcAddress ?? process.env.NIGHTOWL_BTC_DESK_BTC_ADDRESS ?? "").trim();
  if (btcXpub !== "" && btcAddress !== "") {
    throw new ChainError("use either --btc-xpub or --btc-address, not both", "bad_flag");
  }
  if (btcXpub === "" && btcAddress === "") {
    throw new ChainError(
      "--btc-xpub, --btc-address, NIGHTOWL_BTC_DESK_BTC_XPUB or NIGHTOWL_BTC_DESK_BTC_ADDRESS is required for btc-desk-server",
      "missing_flag",
    );
  }
  const rawSmokeCheck = flags.get("smoke-check");
  if (rawSmokeCheck !== undefined && rawSmokeCheck !== "true") {
    throw new ChainError("--smoke-check takes no value", "bad_flag");
  }
  const smokeCheck = rawSmokeCheck === "true";
  if (smokeCheck && btcXpub === "") {
    throw new ChainError(
      "--smoke-check requires --btc-xpub or NIGHTOWL_BTC_DESK_BTC_XPUB",
      "bad_flag",
    );
  }
  const addressConfig: { watchOnlyXpub?: string; newBtcAddress?: () => string } = {};
  if (btcXpub !== "") {
    new WatchOnlyAddressGenerator(btcXpub);
    addressConfig.watchOnlyXpub = btcXpub;
  } else {
    electrumScripthash(btcAddress);
    addressConfig.newBtcAddress = () => btcAddress;
  }
  const rawPayoutKey = optionalFlagValue(flags, "payout-key");
  const payoutKey = (
    rawPayoutKey ??
    process.env.NIGHTOWL_BTC_DESK_PAYOUT_KEY ??
    ""
  ).trim();
  const nightowlRpc = (
    optionalFlagValue(flags, "nightowl-rpc") ??
    process.env.NIGHTOWL_RPC_URL ??
    "http://127.0.0.1:8545"
  ).trim();
  const configFlag = flags.get("config");
  const chainConfigPath =
    configFlag && configFlag !== "true" ? configFlag : process.env.CHAIN_CONFIG;
  const payout =
    payoutKey === ""
      ? async ({ orderId }: { orderId: string }) => ({ txid: `mock-payout-${orderId}` })
      : createCliNightowlPayout({
          keyPath: payoutKey,
          rpcUrl: nightowlRpc,
          ...(chainConfigPath ? { configPath: chainConfigPath } : {}),
        });
  const treasuryAddress = (
    optionalFlagValue(flags, "treasury-address") ??
    process.env.NIGHTOWL_TREASURY_ADDRESS ??
    ""
  ).trim();
  if (payoutKey !== "" && treasuryAddress === "") {
    throw new ChainError(
      "--treasury-address or NIGHTOWL_TREASURY_ADDRESS is required with --payout-key or NIGHTOWL_BTC_DESK_PAYOUT_KEY",
      "missing_flag",
    );
  }
  const realPayout = payoutKey !== "";
  const rawPrice = (
    optionalFlagValue(flags, "price-sats-per-nightowl") ??
    process.env.NIGHTOWL_BTC_DESK_PRICE_SATS ??
    ""
  ).trim();
  const rawMaxOrderSats = (
    optionalFlagValue(flags, "max-sats-per-order") ??
    process.env.NIGHTOWL_BTC_DESK_MAX_SATS ??
    ""
  ).trim();
  let priceSatsPerNightowl = MOCK_DESK_PRICE_SATS;
  let maxSatsPerOrder = MOCK_DESK_MAX_SATS;
  if (rawPrice !== "") {
    if (!/^[1-9]\d*$/.test(rawPrice)) {
      throw new ChainError("--price-sats-per-nightowl must be a positive whole number", "bad_flag");
    }
    priceSatsPerNightowl = BigInt(rawPrice);
  } else if (realPayout) {
    throw new ChainError(
      "--price-sats-per-nightowl or NIGHTOWL_BTC_DESK_PRICE_SATS is required with real payouts",
      "missing_flag",
    );
  }
  if (rawMaxOrderSats !== "") {
    if (!/^[1-9]\d*$/.test(rawMaxOrderSats)) {
      throw new ChainError("--max-sats-per-order must be a positive whole number", "bad_flag");
    }
    const parsed = Number(rawMaxOrderSats);
    if (!Number.isSafeInteger(parsed)) {
      throw new ChainError("--max-sats-per-order is too large", "bad_flag");
    }
    maxSatsPerOrder = parsed;
  } else if (realPayout) {
    throw new ChainError(
      "--max-sats-per-order or NIGHTOWL_BTC_DESK_MAX_SATS is required with real payouts",
      "missing_flag",
    );
  }
  const rawPriceMaxAge =
    optionalFlagValue(flags, "price-max-age-ms") ??
    process.env.NIGHTOWL_BTC_DESK_PRICE_MAX_AGE_MS?.trim();
  let priceMaxAgeMs: number | undefined;
  if (rawPriceMaxAge !== undefined && rawPriceMaxAge !== "") {
    if (!/^\d+$/.test(rawPriceMaxAge)) {
      throw new ChainError("--price-max-age-ms must be a positive whole number", "bad_flag");
    }
    const parsed = Number(rawPriceMaxAge);
    if (!Number.isSafeInteger(parsed) || parsed <= 0) {
      throw new ChainError("--price-max-age-ms must be a positive whole number", "bad_flag");
    }
    priceMaxAgeMs = parsed;
  }
  const treasuryBalance =
    payoutKey !== ""
      ? createRpcTreasuryBalance({ rpcUrl: nightowlRpc, address: treasuryAddress })
      : undefined;
  const payoutBroadcastLookup =
    payoutKey !== ""
      ? createRpcPayoutBroadcastLookup({ rpcUrl: nightowlRpc })
      : undefined;
  const payoutTransactionLookup =
    payoutKey !== ""
      ? createRpcPayoutTransactionLookup({ rpcUrl: nightowlRpc })
      : undefined;
  const refundTransactionLookup =
    payoutKey !== ""
      ? createElectrumRefundTransactionLookup({ env: process.env })
      : undefined;
  const rawMaxUnits = optionalFlagValue(flags, "max-payout-units");
  let maxPayoutUnitsPerWindow: bigint | undefined;
  if (rawMaxUnits !== undefined) {
    if (!/^[1-9]\d*$/.test(rawMaxUnits.trim())) {
      throw new ChainError("--max-payout-units must be a positive whole number", "bad_flag");
    }
    maxPayoutUnitsPerWindow = BigInt(rawMaxUnits.trim());
  }
  const payoutWindowMs = optionalMsFlag(flags, "payout-window-ms");
  if (payoutWindowMs !== undefined && payoutWindowMs <= 0) {
    throw new ChainError("--payout-window-ms must be a positive whole number", "bad_flag");
  }
  const rawAllowed = optionalFlagValue(flags, "allowed-nightowl-addresses");
  let allowedNightowlAddresses: string[] | undefined;
  if (rawAllowed !== undefined) {
    allowedNightowlAddresses = rawAllowed
      .split(",")
      .map((item) => item.trim())
      .filter((item) => item !== "");
    if (allowedNightowlAddresses.length === 0) {
      throw new ChainError(
        "--allowed-nightowl-addresses requires at least one address",
        "bad_flag",
      );
    }
  }
  const auditPath =
    optionalFlagValue(flags, "audit") ??
    process.env.NIGHTOWL_BTC_DESK_AUDIT_PATH ??
    `${statePath}.audit.jsonl`;
  const addressIndexPath =
    btcXpub !== ""
      ? optionalFlagValue(flags, "address-index") ??
        process.env.NIGHTOWL_BTC_DESK_BTC_ADDRESS_INDEX ??
        `${statePath}.addresses.json`
      : undefined;
  const monitorEnv = process.env.NIGHTOWL_BTC_DESK_MONITOR_INTERVAL_MS?.trim();
  const pauseEnv = process.env.NIGHTOWL_BTC_DESK_PAUSE_ON_REORG?.trim();
  const heartbeatUrl = optionalFlagValue(flags, "heartbeat-url");
  const heartbeatIntervalMs = optionalMsFlag(flags, "heartbeat-interval-ms");
  if (heartbeatIntervalMs !== undefined && heartbeatIntervalMs <= 0) {
    throw new ChainError("--heartbeat-interval-ms must be a positive whole number", "bad_flag");
  }
  const server = await startBtcDeskServer({
    host,
    port,
    env: process.env,
    priceSatsPerNightowl,
    maxSatsPerOrder,
    ...(priceMaxAgeMs === undefined ? {} : { priceMaxAgeMs }),
    watcher: createResilientBitcoinWatcher(process.env),
    ...addressConfig,
    smokeCheck,
    payout,
    statePath,
    auditPath,
    ...(addressIndexPath === undefined ? {} : { addressIndexPath }),
    monitorIntervalMs: monitorEnv === undefined ? 30_000 : undefined,
    pauseOnReorg: pauseEnv === undefined ? true : pauseEnv === "1",
    realPayout: payoutKey !== "",
    ...(treasuryBalance === undefined ? {} : { treasuryBalance }),
    ...(payoutBroadcastLookup === undefined ? {} : { payoutBroadcastLookup }),
    ...(payoutTransactionLookup === undefined ? {} : { payoutTransactionLookup }),
    ...(refundTransactionLookup === undefined ? {} : { refundTransactionLookup }),
    ...(maxPayoutUnitsPerWindow === undefined ? {} : { maxPayoutUnitsPerWindow }),
    ...(payoutWindowMs === undefined ? {} : { payoutWindowMs }),
    ...(allowedNightowlAddresses === undefined ? {} : { allowedNightowlAddresses }),
    ...(heartbeatUrl === undefined ? {} : { heartbeatUrl }),
    ...(heartbeatIntervalMs === undefined ? {} : { heartbeatIntervalMs }),
  });
  const log = loggerFor("cli");
  const addressLines =
    btcXpub !== ""
      ? [
          `btc xpub         ${btcXpub}`,
          "btc address      fresh native SegWit address per order (external chain /0/i)",
        ]
      : [`btc address      ${btcAddress}`, "btc address mode fixed address (one order only)"];

  process.stdout.write(
    [
      `btc desk server  http://${host}:${server.port}`,
      "watcher          read-only Electrum (no keys, no broadcasts)",
      ...(smokeCheck ? ["preflight        ok (read-only xpub smoke check, index 0)"] : []),
      payoutKey === ""
        ? "payout           mock (no real NIGHTOWL)"
        : "payout           real NIGHTOWL via wallet send",
      ...addressLines,
      "endpoints        POST /quote, GET /orders/:orderId, POST /orders/:orderId/payout",
      "                 POST /orders/:orderId/review, POST /orders/archive, POST /payouts/pause|resume",
      "                 GET /payouts/status, POST /reconciliation/run, GET /reconciliation",
      "                 GET /reconciliation/export, GET /price, POST /price, GET /status",
      `price            ${priceSatsPerNightowl} sats per NIGHTOWL${realPayout ? "" : " (mock)"}`,
      `max order        ${maxSatsPerOrder} sats`,
      ...(priceMaxAgeMs === undefined
        ? []
        : [`price max age    ${priceMaxAgeMs} ms`]),
      `state            ${statePath}`,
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

async function runBtcDeskOperator(
  flags: Map<string, string>,
  positional: string[],
): Promise<void> {
  const action = positional[0];
  const known = new Set([
    "payout",
    "review",
    "refund",
    "pause",
    "resume",
    "holds",
    "recover",
    "verify-audit",
    "price",
    "reconciliation",
    "reconciliation-run",
    "archive",
  ]);
  if (action === undefined || !known.has(action)) {
    throw new ChainError(
      "usage: btc-desk-operator payout|review|refund|pause|resume|holds|recover|verify-audit|price|reconciliation|reconciliation-run|archive ...",
      "bad_command",
    );
  }
  const secret = readOperatorSecret(process.env);
  const approverSecret = process.env.NIGHTOWL_BTC_DESK_APPROVER_SECRET?.trim() || undefined;
  const baseUrl = (
    optionalFlagValue(flags, "desk") ??
    process.env.NIGHTOWL_BTC_DESK_URL ??
    "http://127.0.0.1:8610"
  ).trim();
  const client = createBtcDeskOperatorClient({
    baseUrl,
    secret,
    ...(approverSecret === undefined ? {} : { approverSecret }),
  });
  let result: unknown;

  switch (action) {
    case "payout": {
      const orderId = requirePositional(positional[1], "order id");
      result = await client.payout(orderId);
      break;
    }
    case "review": {
      const orderId = requirePositional(positional[1], "order id");
      const reviewAction = requireFlag(flags, "action") as ReviewAction;
      const reason = requireFlag(flags, "reason");
      const txid = optionalFlagValue(flags, "txid");
      result = await client.review(orderId, {
        action: reviewAction,
        reason,
        ...(txid === undefined ? {} : { txid }),
      });
      break;
    }
    case "refund": {
      const orderId = requirePositional(positional[1], "order id");
      const reason = requireFlag(flags, "reason");
      const txid = requireFlag(flags, "txid");
      result = await client.refund(orderId, { reason, txid });
      break;
    }
    case "pause": {
      const reason = requireFlag(flags, "reason");
      result = await client.pause(reason);
      break;
    }
    case "resume":
      result = await client.resume();
      break;
    case "holds":
      result = await client.holds();
      break;
    case "verify-audit":
      result = await client.verifyAudit();
      break;
    case "price": {
      const sats = requireFlag(flags, "sats-per-nightowl");
      result = await client.updatePrice(sats);
      break;
    }
    case "reconciliation-run":
      result = await client.runReconciliation();
      break;
    case "archive": {
      const before = optionalMsFlag(flags, "before-ms");
      result = await client.archiveOrders(before);
      break;
    }
    case "recover": {
      const orderId = requirePositional(positional[1], "order id");
      const recoverAction = requireFlag(flags, "action");
      if (recoverAction !== "confirm_payout" && recoverAction !== "retry_payout") {
        throw new ChainError(
          "--action for recover must be confirm_payout or retry_payout",
          "bad_flag",
        );
      }
      const reason = requireFlag(flags, "reason");
      const txid = optionalFlagValue(flags, "txid");
      result = await client.review(orderId, {
        action: recoverAction,
        reason,
        ...(txid === undefined ? {} : { txid }),
      });
      break;
    }
    case "reconciliation": {
      const from = optionalMsFlag(flags, "from-ms");
      const to = optionalMsFlag(flags, "to-ms");
      const format = optionalFlagValue(flags, "format") ?? "json";
      if (format === "json") {
        result = await client.reconciliation({
          ...(from === undefined ? {} : { from }),
          ...(to === undefined ? {} : { to }),
        });
        break;
      }
      if (format !== "csv") {
        throw new ChainError("--format must be json or csv", "bad_flag");
      }
      const exported = await client.exportReconciliation({
        ...(from === undefined ? {} : { from }),
        ...(to === undefined ? {} : { to }),
      });
      const out = optionalFlagValue(flags, "out");
      if (out === undefined || out.trim() === "") {
        process.stdout.write(exported.csv);
        return;
      }
      await writeFile(out, exported.csv, "utf8");
      result = {
        file: out,
        filename: exported.filename,
        bytes: Buffer.byteLength(exported.csv, "utf8"),
      };
      break;
    }
  }
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

function optionalMsFlag(flags: Map<string, string>, name: string): number | undefined {
  const raw = optionalFlagValue(flags, name);
  if (raw === undefined) return undefined;
  const value = raw.trim();
  if (!/^\d+$/.test(value)) {
    throw new ChainError(`--${name} must be a non-negative whole number`, "bad_flag");
  }
  const number = Number(value);
  if (!Number.isSafeInteger(number)) {
    throw new ChainError(`--${name} is too large`, "bad_flag");
  }
  return number;
}

async function runBtcDeskSmoke(flags: Map<string, string>): Promise<void> {
  const rawXpub = optionalFlagValue(flags, "btc-xpub");
  const xpub = (rawXpub ?? process.env[WATCH_ONLY_XPUB_ENV] ?? "").trim();
  if (xpub === "") {
    throw new ChainError(
      "--btc-xpub or NIGHTOWL_BTC_DESK_BTC_XPUB is required for btc-desk-smoke",
      "missing_flag",
    );
  }
  const rawIndex = optionalFlagValue(flags, "index");
  let index = 0;
  if (rawIndex !== undefined) {
    const value = rawIndex.trim();
    if (!/^\d+$/.test(value)) {
      throw new ChainError("--index must be a non-negative integer", "bad_flag");
    }
    index = Number(value);
    if (!Number.isSafeInteger(index)) {
      throw new ChainError("--index must be a non-negative integer", "bad_flag");
    }
  }

  const endpoint = process.env.BITCOIN_RPC_URL ?? DEFAULT_BITCOIN_RPC_URL;
  const result = await checkWatchOnlyAddress({
    xpub,
    index,
    client: createWatchOnlySmokeClient(process.env),
  });
  process.stdout.write(
    [
      "btc desk smoke   ok (read-only; no keys, no broadcasts)",
      `endpoint         ${endpoint}`,
      `xpub index       ${result.index}`,
      `address          ${result.address}`,
      `scripthash       ${result.scripthash}`,
      `tip height       ${result.tipHeight}`,
      `utxos            ${result.utxoCount}`,
      `confirmed sats   ${result.confirmedSats}`,
      `unconfirmed sats ${result.unconfirmedSats}`,
      "",
    ].join("\n"),
  );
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
    case "dogecoin":
      await dogecoin(args.flags, args.positional);
      return;
    case "bitcoin":
      await bitcoin(args.flags, args.positional);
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
    case "btc-desk-server":
      await runBtcDeskServer(args.flags);
      return;
    case "btc-desk-smoke":
      await runBtcDeskSmoke(args.flags);
      return;
    case "btc-desk-operator":
      await runBtcDeskOperator(args.flags, args.positional);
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
