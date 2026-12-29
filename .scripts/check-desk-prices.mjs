#!/usr/bin/env node
// Read-only check for the Base desks and Polygon's shared AUD float.
//
// It reads the ten Base desk prices with deskOf(address), compares each one
// with CoinSpot's public AUD ticker, and reads deskAud() on the Polygon market.
// The script sends only eth_chainId and eth_call requests. It does not load a
// wallet, read a private key, or send a transaction.
//
// Run:
//   node .scripts/check-desk-prices.mjs
//   BASE_RPC_URL=https://... POLYGON_RPC_URL=https://... \
//     node .scripts/check-desk-prices.mjs
//
// Exit codes: 0 every read answered, 1 a read or feed failed, 2 usage error.

import { hash } from "node:crypto";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const BASE_CHAIN_ID = 0x2105;
const POLYGON_CHAIN_ID = 0x89;
export const BASE_MARKET = "0xf1121c592017a4e558a5700e52a6464cf8485351";
export const POLYGON_MARKET = "0xd6456eaa804a9207c0f04ea1604c85026b87c191";

const DEFAULT_BASE_RPC = "https://mainnet.base.org";
const DEFAULT_POLYGON_RPC = "https://polygon-bor-rpc.publicnode.com";
const DEFAULT_COINSPOT_URLS = Object.freeze([
  "https://www.coinspot.com.au/pubapi/v2/latest",
  "https://www.coinspot.com.au/pubapi/latest",
]);

export const BASE_COINS = Object.freeze([
  { symbol: "BTC", id: "btc", address: "0x5dd1cbada3938c53d20a210bfea23722cec94e0d" },
  { symbol: "ETH", id: "eth", address: "0x2b9147af380d8b7431e428f76535326a0e4c1a6c" },
  { symbol: "SOL", id: "sol", address: "0x7529ae266e7af698e06b4424678527e655a40bac" },
  { symbol: "BNB", id: "bnb", address: "0x39ecb074731f5e6b73818bd6f3e0bf58be095661" },
  { symbol: "XRP", id: "xrp", address: "0x25209b291f9be5dfe7c3b4c6f9dedaa4c1630588" },
  { symbol: "ADA", id: "ada", address: "0x81d81e9f03c3eec220c01f406fe68211b0468477" },
  { symbol: "DOGE", id: "doge", address: "0xc14817c8f2ca3e040cc25bd9927a31339be93fbe" },
  { symbol: "DOT", id: "dot", address: "0x115747df1c28979d23a5c57ca175537588454f1c" },
  { symbol: "AVAX", id: "avax", address: "0x2c07f1651c0c0a54e68b60cd874bddcafa8f02fc" },
  { symbol: "LTC", id: "ltc", address: "0xa8f0bfcbd64bb64e0b740f2fcfce8aabfdfbb13e" },
]);

const UNIT = 10n ** 18n;
const DISPLAY_DECIMALS = 8;
const STALE_BPS = 50n; // 0.50%, same limit as the dashboard drift card.
const RPC_TIMEOUT_MS = 15_000;
const FEED_TIMEOUT_MS = 12_000;
const RPC_GAP_MS = 120;

const USAGE = `Usage: node .scripts/check-desk-prices.mjs [options]

Reads the ten Base desks with eth_call and compares each price with the
CoinSpot AUD ticker. It also reads the Polygon market's shared AUD float.
No private key, wallet or transaction is used.

Options:
  --base-rpc <url>      Base JSON-RPC endpoint (env: BASE_RPC_URL)
  --polygon-rpc <url>   Polygon JSON-RPC endpoint (env: POLYGON_RPC_URL)
  --coinspot-url <url>  CoinSpot public ticker (env: COINSPOT_PRICES_URL)
  --help, -h            Show this text

Defaults:
  Base RPC:     ${DEFAULT_BASE_RPC}
  Polygon RPC:  ${DEFAULT_POLYGON_RPC}
  CoinSpot:     /pubapi/v2/latest, then /pubapi/latest

Exit codes: 0 all reads answered, 1 a read or feed failed, 2 usage error.`;

class UsageError extends Error {}
class ReadError extends Error {}

function sleep(ms) {
  return new Promise((done) => setTimeout(done, ms));
}

function scrub(text) {
  return String(text)
    .replace(/https?:\/\/[^\s"'<>)]+/gi, "<endpoint>")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 180);
}

function describeError(error) {
  if (error instanceof ReadError || error instanceof UsageError) return error.message;
  if (error && typeof error === "object" && typeof error.message === "string") {
    return scrub(error.message) || "request failed";
  }
  return "request failed";
}

function validateHttpUrl(value, label) {
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new UsageError(`${label} must be an http(s) URL`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new UsageError(`${label} must be an http(s) URL`);
  }
  return value;
}

function parseArgs(argv = [], env = {}) {
  const fromEnv = (name) =>
    typeof env[name] === "string" && env[name].trim() !== "" ? env[name].trim() : "";
  const options = {
    help: false,
    baseRpc: fromEnv("BASE_RPC_URL") || DEFAULT_BASE_RPC,
    polygonRpc: fromEnv("POLYGON_RPC_URL") || DEFAULT_POLYGON_RPC,
    coinspotUrl: fromEnv("COINSPOT_PRICES_URL") || "",
  };
  const valueFlags = new Map([
    ["--base-rpc", "baseRpc"],
    ["--polygon-rpc", "polygonRpc"],
    ["--coinspot-url", "coinspotUrl"],
  ]);

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--help" || arg === "-h") {
      options.help = true;
      continue;
    }
    if (valueFlags.has(arg)) {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("--")) {
        throw new UsageError(`${arg} needs a URL`);
      }
      options[valueFlags.get(arg)] = value;
      index += 1;
      continue;
    }
    if (arg.startsWith("-")) throw new UsageError(`unknown option ${arg}`);
    throw new UsageError(`unexpected argument ${arg}`);
  }

  if (!options.help) {
    validateHttpUrl(options.baseRpc, "Base RPC URL");
    validateHttpUrl(options.polygonRpc, "Polygon RPC URL");
    if (options.coinspotUrl !== "") validateHttpUrl(options.coinspotUrl, "CoinSpot URL");
  }
  options.coinspotUrls = options.coinspotUrl === "" ? DEFAULT_COINSPOT_URLS : [options.coinspotUrl];
  return options;
}

function selector(signature) {
  return `0x${hash("keccak-256", Buffer.from(signature), "hex").slice(0, 8)}`;
}

const DESK_OF_SELECTOR = selector("deskOf(address)");
const DESK_AUD_SELECTOR = selector("deskAud()");

function addressWord(address) {
  return address.toLowerCase().replace(/^0x/, "").padStart(64, "0");
}

async function readJson(url, { method = "GET", body, timeoutMs }) {
  let response;
  try {
    response = await fetch(url, {
      method,
      headers: body === undefined ? {} : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    const timedOut =
      error && (error.name === "TimeoutError" || error.name === "AbortError");
    throw new ReadError(timedOut ? "request timed out" : "network error");
  }

  let text;
  try {
    text = await response.text();
  } catch (error) {
    const timedOut =
      error && (error.name === "TimeoutError" || error.name === "AbortError");
    throw new ReadError(
      timedOut ? "request timed out" : `HTTP ${response.status} with an unreadable response`,
    );
  }
  if (!response.ok) throw new ReadError(`HTTP ${response.status}`);
  try {
    return JSON.parse(text);
  } catch {
    throw new ReadError("answer is not valid JSON");
  }
}

async function rpc(url, method, params) {
  const reply = await readJson(url, {
    method: "POST",
    body: { jsonrpc: "2.0", id: 1, method, params },
    timeoutMs: RPC_TIMEOUT_MS,
  });
  if (!reply || typeof reply !== "object" || Array.isArray(reply)) {
    throw new ReadError("RPC answer is not an object");
  }
  if (reply.error !== undefined && reply.error !== null) {
    const code = Number.isInteger(reply.error?.code) ? ` ${reply.error.code}` : "";
    const message =
      typeof reply.error?.message === "string" && reply.error.message.trim() !== ""
        ? `: ${scrub(reply.error.message)}`
        : "";
    throw new ReadError(`RPC error${code}${message}`);
  }
  if (!Object.prototype.hasOwnProperty.call(reply, "result")) {
    throw new ReadError("RPC answer has no result");
  }
  return reply.result;
}

async function readChainId(url) {
  const raw = await rpc(url, "eth_chainId", []);
  if (typeof raw !== "string" || !/^0x[0-9a-fA-F]+$/.test(raw)) {
    throw new ReadError("eth_chainId returned no chain id");
  }
  const chainId = Number.parseInt(raw, 16);
  if (!Number.isSafeInteger(chainId)) {
    throw new ReadError("eth_chainId returned a chain id that is too large");
  }
  return chainId;
}

async function ethCall(url, to, data) {
  const raw = await rpc(url, "eth_call", [{ to, data }, "latest"]);
  if (typeof raw !== "string" || !/^0x[0-9a-fA-F]*$/.test(raw)) {
    throw new ReadError("eth_call returned malformed data");
  }
  return raw;
}

function readWord(raw, wordIndex = 0) {
  if (typeof raw !== "string" || !/^0x[0-9a-fA-F]*$/.test(raw)) {
    throw new ReadError("eth_call returned malformed data");
  }
  const data = raw.slice(2);
  if (data.length === 0 || data.length % 64 !== 0) {
    throw new ReadError("eth_call returned malformed data");
  }
  const start = wordIndex * 64;
  if (data.length < start + 64) {
    throw new ReadError("eth_call returned too little data");
  }
  return BigInt(`0x${data.slice(start, start + 64)}`);
}

async function readBaseDesk(url, coin) {
  const raw = await ethCall(url, BASE_MARKET, DESK_OF_SELECTOR + addressWord(coin.address));
  readWord(raw, 1); // deskOf returns (price, inventory); require both words.
  return readWord(raw, 0);
}

async function readPolygonFloat(url) {
  const raw = await ethCall(url, POLYGON_MARKET, DESK_AUD_SELECTOR);
  return readWord(raw, 0);
}

function parsePositiveUnits(raw) {
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw <= 0) return null;
    raw = raw.toFixed(18);
  }
  if (typeof raw !== "string") return null;
  const text = raw.trim();
  const match = /^(\d+)(?:\.(\d+))?$/.exec(text);
  if (!match) return null;
  const fraction = `${match[2] ?? ""}${"0".repeat(18)}`.slice(0, 18);
  const units = BigInt(match[1]) * UNIT + BigInt(fraction);
  return units > 0n ? units : null;
}

function normaliseFeed(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new ReadError("answer is not an object");
  }
  if (payload.status !== "ok") throw new ReadError("status is not ok");
  if (!payload.prices || typeof payload.prices !== "object" || Array.isArray(payload.prices)) {
    throw new ReadError("answer has no prices object");
  }
  const quotes = new Map();
  for (const [rawCode, rawQuote] of Object.entries(payload.prices)) {
    const code = rawCode.trim().toLowerCase();
    if (code === "" || code.includes("_")) continue; // Non-AUD pairs use an underscore.
    if (!rawQuote || typeof rawQuote !== "object") continue;
    let price = parsePositiveUnits(rawQuote.last);
    if (price === null) {
      const bid = parsePositiveUnits(rawQuote.bid);
      const ask = parsePositiveUnits(rawQuote.ask);
      if (bid !== null && ask !== null && ask >= bid) price = (bid + ask) / 2n;
    }
    if (price !== null) quotes.set(code, price);
  }
  if (quotes.size === 0) throw new ReadError("answer has no usable AUD quotes");
  return quotes;
}

export async function fetchCoinSpot(urls) {
  const failures = [];
  for (const url of urls) {
    try {
      const payload = await readJson(url, { timeoutMs: FEED_TIMEOUT_MS });
      return normaliseFeed(payload);
    } catch (error) {
      failures.push(describeError(error));
    }
  }
  throw new ReadError(
    failures.length === 1 ? failures[0] : failures.map((text, i) => `feed ${i + 1}: ${text}`).join("; "),
  );
}

function formatUnits(value, minDecimals = 2, maxDecimals = DISPLAY_DECIMALS) {
  if (typeof value !== "bigint") throw new TypeError("formatUnits needs a bigint");
  const negative = value < 0n;
  const abs = negative ? -value : value;
  const scale = 10n ** BigInt(18 - maxDecimals);
  const rounded = scale === 1n ? abs : (abs + scale / 2n) / scale;
  const base = 10n ** BigInt(maxDecimals);
  const whole = rounded / base;
  const fraction = (rounded % base)
    .toString()
    .padStart(maxDecimals, "0")
    .replace(/0+$/, "");
  const shownFraction = fraction.padEnd(minDecimals, "0");
  const wholeText = whole.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${negative ? "-" : ""}${wholeText}${shownFraction === "" ? "" : `.${shownFraction}`}`;
}

function formatAud(value) {
  return `A$${formatUnits(value)}`;
}

function percentDifference(desk, feed) {
  const diff = desk - feed;
  const negative = diff < 0n;
  const abs = negative ? -diff : diff;
  const bps = (abs * 20000n + feed) / (feed * 2n);
  return negative ? -bps : bps;
}

function formatPercent(bps) {
  const negative = bps < 0n;
  const abs = negative ? -bps : bps;
  const sign = negative ? "-" : bps > 0n ? "+" : "";
  return `${sign}${abs / 100n}.${String(abs % 100n).padStart(2, "0")}%`;
}

function isStale(bps) {
  return (bps < 0n ? -bps : bps) > STALE_BPS;
}

export function buildReport({ rows, feedAvailable, polygonFloat, errors }) {
  const lines = [
    "Read-only desk check: Base prices vs CoinSpot, Polygon shared AUD float",
    `Base market ${BASE_MARKET}  Polygon market ${POLYGON_MARKET}`,
    "",
  ];
  const table = [["Coin", "Base desk", "CoinSpot", "Diff", "Status"]];
  for (const row of rows) {
    const deskText = row.desk !== null ? formatAud(row.desk) : "error";
    let feedText;
    let diffText;
    let status;
    if (!feedAvailable) {
      feedText = "unavailable";
      diffText = "-";
      status = row.desk === null ? "error" : "feed error";
    } else if (row.feed === null) {
      feedText = "no quote";
      diffText = "-";
      status = row.desk === null ? "error" : "no quote";
    } else {
      feedText = formatAud(row.feed);
      if (row.desk === null) {
        diffText = "-";
        status = "error";
      } else {
        const bps = percentDifference(row.desk, row.feed);
        diffText = formatPercent(bps);
        status = isStale(bps) ? "stale" : "ok";
      }
    }
    table.push([row.symbol, deskText, feedText, diffText, status]);
  }
  const widths = table[0].map((_, column) =>
    Math.max(...table.map((row) => row[column].length)),
  );
  for (const row of table) {
    lines.push(
      row.map((cell, column) => (column === row.length - 1 ? cell : cell.padEnd(widths[column]))).join("  "),
    );
  }
  lines.push(
    "",
    polygonFloat !== null
      ? `Polygon shared AUD float: ${formatAud(polygonFloat)}`
      : "Polygon shared AUD float: unavailable",
    "",
    "CoinSpot uses the ticker last price, or the bid/ask midpoint when last is missing.",
    "stale = more than 0.50% from CoinSpot. no quote = CoinSpot has no AUD price.",
    "Read-only: eth_call only; no wallet, private key, or transaction.",
  );
  if (errors.length > 0) {
    lines.push("", "Errors:");
    for (const error of errors) lines.push(`- ${error}`);
  }
  return lines.join("\n");
}

async function main(argv = process.argv.slice(2), env = process.env, io = console) {
  const options = parseArgs(argv, env);
  if (options.help) {
    io.log(USAGE);
    return 0;
  }

  const errors = [];
  let quotes = null;
  try {
    quotes = await fetchCoinSpot(options.coinspotUrls);
  } catch (error) {
    errors.push(`CoinSpot: ${describeError(error)}`);
  }

  let baseReady = false;
  try {
    const chainId = await readChainId(options.baseRpc);
    if (chainId !== BASE_CHAIN_ID) {
      throw new ReadError(
        `chain id is 0x${chainId.toString(16)}, expected 0x2105 (Base)`,
      );
    }
    baseReady = true;
  } catch (error) {
    errors.push(`Base RPC: ${describeError(error)}`);
  }

  let polygonReady = false;
  try {
    const chainId = await readChainId(options.polygonRpc);
    if (chainId !== POLYGON_CHAIN_ID) {
      throw new ReadError(
        `chain id is 0x${chainId.toString(16)}, expected 0x89 (Polygon)`,
      );
    }
    polygonReady = true;
  } catch (error) {
    errors.push(`Polygon RPC: ${describeError(error)}`);
  }

  const rows = [];
  for (let index = 0; index < BASE_COINS.length; index += 1) {
    const coin = BASE_COINS[index];
    const feed = quotes === null ? null : (quotes.get(coin.id) ?? null);
    if (!baseReady) {
      rows.push({ symbol: coin.symbol, desk: null, feed });
      continue;
    }
    try {
      const desk = await readBaseDesk(options.baseRpc, coin);
      rows.push({ symbol: coin.symbol, desk, feed });
    } catch (error) {
      errors.push(`${coin.symbol} desk: ${describeError(error)}`);
      rows.push({ symbol: coin.symbol, desk: null, feed });
    }
    if (index < BASE_COINS.length - 1) await sleep(RPC_GAP_MS);
  }

  let polygonFloat = null;
  if (polygonReady) {
    try {
      polygonFloat = await readPolygonFloat(options.polygonRpc);
    } catch (error) {
      errors.push(`Polygon shared AUD float: ${describeError(error)}`);
    }
  }

  io.log(
    buildReport({
      rows,
      feedAvailable: quotes !== null,
      polygonFloat,
      errors,
    }),
  );
  return errors.length > 0 ? 1 : 0;
}

const invokedPath = process.argv[1]
  ? pathToFileURL(resolve(process.argv[1])).href
  : "";
if (import.meta.url === invokedPath) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      if (error instanceof UsageError) {
        console.error(`Error: ${error.message}`);
        console.error("Run with --help for usage.");
        process.exitCode = 2;
      } else {
        console.error(`Error: ${describeError(error)}`);
        process.exitCode = 1;
      }
    });
}
