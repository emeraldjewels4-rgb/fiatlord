/**
 * The page served at `/`.
 *
 * One self-contained HTML document: no CDN, no build step, no framework, so it
 * works on a VPS behind any reverse proxy and keeps working offline. It reads
 * only the public JSON API the node already exposes.
 */

import type { NativeCoinConfig } from "./types.ts";
import type { ChainProfile } from "./chain-profiles.ts";
import { ENTANGLE_PROFILE, chainProfile } from "./chain-profiles.ts";

export interface ExplorerOptions {
  chainId: string;
  version: string;
  evmForkHeight: number;
  /** Optional native coin override; otherwise the chain profile supplies it. */
  nativeCoin?: NativeCoinConfig;
  /** Optional profile override for callers that already resolved the chain. */
  profile?: ChainProfile;
}

/** Explorer-only wallet chain metadata. Consensus values come from the profile. */
const EXPLORER_CHAIN_META: Record<string, { chainName: string; evmChainId: number }> = {
  entangle: { chainName: "Lover River Entangle", evmChainId: 7712 },
  ember: { chainName: "Lover River Ember", evmChainId: 7713 },
  tide: { chainName: "Lover River Tide", evmChainId: 7714 },
};

function jsString(value: string): string {
  return JSON.stringify(value).replace(/</g, "\\u003c");
}

/**
 * Pure browser-side helpers for the wallet flow. Kept as a separate string so
 * tests can evaluate them without a DOM or browser dependency.
 */
export const EXPLORER_HELPERS = `
  var BASE58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

  function rotr(value, bits) {
    return ((value >>> bits) | (value << (32 - bits))) >>> 0;
  }

  function sha256Bytes(bytes) {
    var K = [
      0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
      0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
      0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
      0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
      0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
      0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
      0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
      0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
    ];
    var H = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
    var length = bytes.length;
    var total = ((length + 9 + 63) >> 6) << 6;
    var data = new Uint8Array(total);
    data.set(bytes);
    data[length] = 0x80;
    var bits = length * 8;
    var hi = Math.floor(bits / 4294967296);
    var lo = bits >>> 0;
    data[total - 8] = (hi >>> 24) & 255;
    data[total - 7] = (hi >>> 16) & 255;
    data[total - 6] = (hi >>> 8) & 255;
    data[total - 5] = hi & 255;
    data[total - 4] = (lo >>> 24) & 255;
    data[total - 3] = (lo >>> 16) & 255;
    data[total - 2] = (lo >>> 8) & 255;
    data[total - 1] = lo & 255;
    var w = new Uint32Array(64);
    for (var offset = 0; offset < total; offset += 64) {
      for (var i = 0; i < 16; i += 1) {
        w[i] = ((data[offset + i * 4] << 24) | (data[offset + i * 4 + 1] << 16) | (data[offset + i * 4 + 2] << 8) | data[offset + i * 4 + 3]) >>> 0;
      }
      for (i = 16; i < 64; i += 1) {
        var s0 = (rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3)) >>> 0;
        var s1 = (rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10)) >>> 0;
        w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
      }
      var a = H[0], b = H[1], c = H[2], d = H[3], e = H[4], f = H[5], g = H[6], h = H[7];
      for (i = 0; i < 64; i += 1) {
        var S1 = (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) >>> 0;
        var ch = ((e & f) ^ ((~e) & g)) >>> 0;
        var t1 = (h + S1 + ch + K[i] + w[i]) >>> 0;
        var S0 = (rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) >>> 0;
        var maj = ((a & b) ^ (a & c) ^ (b & c)) >>> 0;
        var t2 = (S0 + maj) >>> 0;
        h = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0;
      }
      H[0] = (H[0] + a) >>> 0; H[1] = (H[1] + b) >>> 0; H[2] = (H[2] + c) >>> 0; H[3] = (H[3] + d) >>> 0;
      H[4] = (H[4] + e) >>> 0; H[5] = (H[5] + f) >>> 0; H[6] = (H[6] + g) >>> 0; H[7] = (H[7] + h) >>> 0;
    }
    var out = new Uint8Array(32);
    for (i = 0; i < 8; i += 1) {
      out[i * 4] = (H[i] >>> 24) & 255;
      out[i * 4 + 1] = (H[i] >>> 16) & 255;
      out[i * 4 + 2] = (H[i] >>> 8) & 255;
      out[i * 4 + 3] = H[i] & 255;
    }
    return out;
  }

  function flToEthAddress(value) {
    if (typeof value !== "string" || !/^fl[1-9A-HJ-NP-Za-km-z]+$/.test(value)) return null;
    var text = value.slice(2);
    var zeros = 0;
    while (zeros < text.length && text.charAt(zeros) === "1") zeros += 1;
    var num = 0n;
    for (var i = 0; i < text.length; i += 1) {
      var digit = BASE58.indexOf(text.charAt(i));
      if (digit < 0) return null;
      num = num * 58n + BigInt(digit);
    }
    var bytes = [];
    while (num > 0n) { bytes.unshift(Number(num % 256n)); num /= 256n; }
    var raw = [];
    for (i = 0; i < zeros; i += 1) raw.push(0);
    for (i = 0; i < bytes.length; i += 1) raw.push(bytes[i]);
    if (raw.length !== 25 || raw[0] !== 0x46) return null;
    var digest = sha256Bytes(new Uint8Array(raw.slice(0, 21)));
    for (i = 0; i < 4; i += 1) { if (digest[i] !== raw[21 + i]) return null; }
    var hex = "";
    for (i = 1; i < 21; i += 1) hex += (raw[i] < 16 ? "0" : "") + raw[i].toString(16);
    return "0x" + hex;
  }

  function resolveRecipient(value) {
    var text = String(value || "").trim();
    if (/^0x[0-9a-fA-F]{40}$/.test(text)) return text;
    var converted = flToEthAddress(text);
    if (converted) return converted;
    throw new Error("Recipient must be a 0x… EVM address or a valid fl… address.");
  }

  function parseAmountToWei(value, symbol) {
    var label = symbol || "native coin";
    var text = String(value || "").trim();
    if (!/^[0-9]+([.][0-9]{1,18})?$/.test(text)) {
      throw new Error("Amount must be a positive " + label + " number with at most 18 decimals.");
    }
    var parts = text.split(".");
    var whole = BigInt(parts[0] || "0");
    var frac = (parts[1] || "").padEnd(18, "0");
    var wei = whole * 1000000000000000000n + BigInt(frac);
    if (wei <= 0n) throw new Error("Amount must be greater than zero.");
    return wei;
  }

  function toHexQuantity(value) {
    return "0x" + value.toString(16);
  }

  function formatWei(wei) {
    var unit = 1000000000000000000n;
    var whole = wei / unit;
    var frac = (wei % unit).toString().padStart(18, "0").replace(/0+$/, "");
    return frac.length > 0 ? whole.toString() + "." + frac : whole.toString();
  }

  function evmRpcUrlFor(rpcBase, location) {
    if (rpcBase) return rpcBase;
    var host = location.hostname;
    if (host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]") {
      return location.protocol + "//" + host + ":8546";
    }
    return location.origin + "/evm-rpc";
  }
`;

export function renderExplorer(options: ExplorerOptions): string {
  const fallback = chainProfile(options.chainId) ?? ENTANGLE_PROFILE;
  const profile = options.profile ?? fallback;
  const nativeCoin = options.nativeCoin ?? profile.nativeCoin;
  const meta = EXPLORER_CHAIN_META[profile.key] ?? EXPLORER_CHAIN_META.entangle!;
  const walletSymbol = nativeCoin.symbol.length <= 6 ? nativeCoin.symbol : nativeCoin.symbol.slice(0, 5);
  const chainIdHex = `0x${meta.evmChainId.toString(16)}`;
  const forkHeight = Number.isSafeInteger(options.evmForkHeight) && options.evmForkHeight >= 0
    ? options.evmForkHeight
    : 0;
  const evmEnabled = profile.evmStartHeight !== null;
  const walletCss = evmEnabled
    ? `  #wallet-panel .body { padding: 16px 18px; display: flex; flex-direction: column; gap: 12px; }
  #wallet-panel .rpc-line { color: var(--muted); font-family: var(--mono); font-size: 12px; word-break: break-all; }
  #send-form { display: flex; gap: 10px; flex-wrap: wrap; }
  #send-form input {
    background: var(--panel-2); border: 1px solid var(--line); border-radius: 10px;
    color: var(--text); padding: 10px 12px; font-family: var(--mono); font-size: 13px; outline: none;
  }
  #send-form input:focus { border-color: #33415a; }
  #send-to { flex: 1; min-width: 240px; }
  #send-amount { width: 170px; }
  #send-form button {
    background: var(--accent); color: #16130a; border: 0; border-radius: 10px;
    padding: 10px 18px; font-weight: 650; cursor: pointer; font-size: 13px;
  }
  #send-form button:disabled { opacity: 0.5; cursor: default; }
  #send-status { font-family: var(--mono); font-size: 12px; color: var(--muted); word-break: break-all; }
  #send-status.error { color: var(--red); }
  #send-status.ok { color: var(--green); }
`
    : "";
  const walletHeader = evmEnabled
    ? `  <button id="add-network" style="display:none;background:var(--panel);color:var(--text);border:1px solid var(--line);border-radius:10px;padding:6px 14px;font-weight:650;cursor:pointer;font-size:13px;">Add / Switch Network</button>
  <button id="connect" style="background:var(--accent);color:#16130a;border:0;border-radius:10px;padding:6px 14px;font-weight:650;cursor:pointer;font-size:13px;">Connect Wallet</button>
  <span id="wallet" class="pill" style="display:none;"></span>
`
    : "";
  const walletPanel = evmEnabled
    ? `  <section id="wallet-panel" class="panel" style="display:none;margin-bottom:24px;">
    <h2>Send ${escapeHtml(nativeCoin.symbol)}</h2>
    <div class="body">
      <div class="rpc-line">RPC URL: <span id="wallet-rpc"></span></div>
      <form id="send-form">
        <input id="send-to" placeholder="Recipient 0x… or fl… address" autocomplete="off" spellcheck="false" />
        <input id="send-amount" placeholder="Amount ${escapeHtml(nativeCoin.symbol)}" inputmode="decimal" autocomplete="off" />
        <button type="submit">Send</button>
      </form>
      <div id="send-status"></div>
      <div class="muted" style="font-size:12px;">
        Click “Add / Switch Network” first. Chain ID ${meta.evmChainId} (${chainIdHex}). The wallet uses 18 decimals; the chain stores ${nativeCoin.decimals} decimals.
        Sends are accepted from block ${forkHeight} (version-3 fork).
      </div>
    </div>
  </section>

`
    : "";
  const evmScriptVars = evmEnabled
    ? `  var EXPLORER_CHAIN_NAME = ${jsString(meta.chainName)};
  var EXPLORER_EVM_CHAIN_ID = ${meta.evmChainId};
  var EXPLORER_EVM_CHAIN_ID_HEX = ${jsString(chainIdHex)};
${EXPLORER_HELPERS}
`
    : "";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="color-scheme" content="dark" />
<title>${escapeHtml(options.chainId)} explorer</title>
<style>
  :root {
    --bg: #0a0c10;
    --panel: #11151d;
    --panel-2: #161b25;
    --line: #212836;
    --text: #e7eaf0;
    --muted: #8a93a6;
    --accent: #f5b942;
    --green: #4ade80;
    --red: #f87171;
    --mono: ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, monospace;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    background: radial-gradient(1200px 600px at 20% -10%, #16202b 0%, var(--bg) 55%);
    color: var(--text);
    font: 15px/1.5 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
    min-height: 100vh;
  }
  header {
    display: flex; align-items: center; gap: 16px; flex-wrap: wrap;
    padding: 18px 28px; border-bottom: 1px solid var(--line);
    background: rgba(10, 12, 16, 0.8); position: sticky; top: 0; backdrop-filter: blur(8px); z-index: 5;
  }
  .brand { display: flex; align-items: baseline; gap: 10px; font-weight: 650; letter-spacing: 0.2px; }
  .brand span.dot { width: 9px; height: 9px; border-radius: 50%; background: var(--green); box-shadow: 0 0 10px var(--green); }
  .brand small { color: var(--muted); font-weight: 500; font-family: var(--mono); }
  .spacer { flex: 1; }
  .pill { border: 1px solid var(--line); border-radius: 999px; padding: 4px 12px; color: var(--muted); font-size: 12px; font-family: var(--mono); }
  main { max-width: 1180px; margin: 0 auto; padding: 26px 28px 60px; }
  .stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 14px; margin-bottom: 24px; }
  .stat { background: var(--panel); border: 1px solid var(--line); border-radius: 12px; padding: 14px 16px; }
  .stat .label { color: var(--muted); font-size: 12px; text-transform: uppercase; letter-spacing: 0.08em; }
  .stat .value { font-family: var(--mono); font-size: 22px; margin-top: 4px; color: var(--accent); }
  .search { display: flex; gap: 10px; margin-bottom: 24px; }
  .search input {
    flex: 1; background: var(--panel); border: 1px solid var(--line); border-radius: 10px;
    color: var(--text); padding: 12px 14px; font-family: var(--mono); font-size: 14px; outline: none;
  }
  .search input:focus { border-color: #33415a; }
  .search button {
    background: var(--accent); color: #16130a; border: 0; border-radius: 10px;
    padding: 0 20px; font-weight: 650; cursor: pointer; font-size: 14px;
  }
  .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 20px; }
  @media (max-width: 900px) { .grid { grid-template-columns: 1fr; } }
  .panel { background: var(--panel); border: 1px solid var(--line); border-radius: 14px; overflow: hidden; }
  .panel h2 { margin: 0; padding: 14px 18px; font-size: 13px; letter-spacing: 0.1em; text-transform: uppercase; color: var(--muted); border-bottom: 1px solid var(--line); }
  table { width: 100%; border-collapse: collapse; font-size: 13px; }
  th { text-align: left; color: var(--muted); font-weight: 500; padding: 8px 14px; font-size: 11px; text-transform: uppercase; letter-spacing: 0.06em; }
  td { padding: 9px 14px; border-top: 1px solid var(--line); font-family: var(--mono); white-space: nowrap; }
  tr:hover td { background: var(--panel-2); }
  a { color: var(--text); text-decoration: none; }
  a:hover { color: var(--accent); }
  .muted { color: var(--muted); }
  .truncate { max-width: 160px; overflow: hidden; text-overflow: ellipsis; }
  #detail { margin-bottom: 24px; }
  #detail .panel { padding: 18px; }
  #detail .panel h2 { white-space: normal; overflow-wrap: anywhere; word-break: break-word; }
  #detail pre { margin: 0; white-space: pre-wrap; word-break: break-all; font-family: var(--mono); font-size: 13px; color: var(--text); }
  #detail .error { color: var(--red); }
${walletCss}  footer { color: var(--muted); font-size: 12px; margin-top: 30px; font-family: var(--mono); }
</style>
</head>
<body>
<header>
  <div class="brand"><span class="dot"></span>${escapeHtml(options.chainId)}<small>explorer</small></div>
  <div class="spacer"></div>
  <span class="pill">v${escapeHtml(options.version)}</span>
  <span class="pill" id="peer-pill">peers 0</span>
  <input id="rpcinput" placeholder="RPC URL" style="background:var(--panel);border:1px solid var(--line);border-radius:8px;color:var(--text);padding:6px 10px;font-family:var(--mono);font-size:12px;width:180px;" />
${walletHeader}</header>

<main>
  <section class="stats" id="stats"></section>

  <form class="search" id="search">
    <input id="query" placeholder="Search block height, block hash, transaction hash or address" autocomplete="off" spellcheck="false" />
    <button type="submit">Look up</button>
  </form>

  <section id="detail" hidden></section>

${walletPanel}  <section class="grid">
    <div class="panel">
      <h2>Latest blocks</h2>
      <table>
        <thead><tr><th>Height</th><th>Hash</th><th>Age</th><th>Txs</th><th>Miner</th></tr></thead>
        <tbody id="blocks"><tr><td colspan="5" class="muted">Loading…</td></tr></tbody>
      </table>
    </div>
    <div class="panel">
      <h2>Latest transactions</h2>
      <table>
        <thead><tr><th>Hash</th><th>From</th><th>To</th><th>Amount</th></tr></thead>
        <tbody id="txs"><tr><td colspan="4" class="muted">Loading…</td></tr></tbody>
      </table>
    </div>
  </section>

  <footer id="foot">…</footer>
</main>

<script>
(function () {
  "use strict";

  var DECIMALS = ${nativeCoin.decimals};
  var NATIVE_SYMBOL = ${jsString(nativeCoin.symbol)};
  var NATIVE_NAME = ${jsString(nativeCoin.name)};
  var EXPLORER_BASE_PATH = ${jsString(profile.explorerBasePath)};
${evmScriptVars}  var lastKnownHeight = null;

  function short(value, head, tail) {
    if (!value) return "";
    if (value.length <= head + tail + 1) return value;
    return value.slice(0, head) + "…" + value.slice(-tail);
  }

  function amount(units, decimals) {
    var places = decimals === undefined ? DECIMALS : decimals;
    var value = BigInt(units || "0");
    if (places === 0) return value.toString();
    var unit = 1n;
    for (var i = 0; i < places; i += 1) unit *= 10n;
    var whole = value / unit;
    var fraction = (value % unit).toString().padStart(places, "0").replace(/0+$/, "");
    return fraction.length > 0 ? whole + "." + fraction : whole.toString();
  }

  function age(timestamp) {
    var seconds = Math.max(0, Math.floor((Date.now() - timestamp) / 1000));
    if (seconds < 60) return seconds + "s";
    if (seconds < 3600) return Math.floor(seconds / 60) + "m";
    if (seconds < 86400) return Math.floor(seconds / 3600) + "h";
    return Math.floor(seconds / 86400) + "d";
  }

  function cell(row, text, className) {
    var td = document.createElement("td");
    td.textContent = text;
    if (className) td.className = className;
    row.appendChild(td);
    return td;
  }

  function linkCell(row, text, href, className) {
    var td = cell(row, "", className);
    var a = document.createElement("a");
    a.href = href;
    a.textContent = text;
    a.title = text;
    td.appendChild(a);
    return td;
  }

  function getJson(path) {
    return fetch(path, { headers: { accept: "application/json" } }).then(function (response) {
      if (!response.ok) throw new Error("HTTP " + response.status);
      return response.json();
    });
  }

  function renderStats(status) {
    if (typeof status.height === "number") lastKnownHeight = status.height;
    var host = document.getElementById("stats");
    var items = [
      ["Height", status.height.toLocaleString()],
      ["Difficulty", Number(status.difficulty).toLocaleString()],
      ["Supply", amount(status.supply) + " " + NATIVE_SYMBOL]
    ];
    (status.coins || []).forEach(function (coin) {
      items.push(["Supply " + coin.symbol, amount(coin.supply, coin.decimals) + " " + coin.symbol]);
    });
    items.push(["Mempool", status.mempool]);
    items.push(["Accounts", status.accounts.toLocaleString()]);
    items.push(["Block time", Math.round(status.blockTimeMs / 1000) + "s"]);
    host.textContent = "";
    items.forEach(function (item) {
      var card = document.createElement("div");
      card.className = "stat";
      var label = document.createElement("div");
      label.className = "label";
      label.textContent = item[0];
      var value = document.createElement("div");
      value.className = "value";
      value.textContent = item[1];
      card.appendChild(label);
      card.appendChild(value);
      host.appendChild(card);
    });
    document.getElementById("peer-pill").textContent = "peers " + status.peers;
    document.getElementById("foot").textContent =
      "tip " + status.bestHash + " · work " + status.totalWork;
  }

  function renderBlocks(blocks) {
    var body = document.getElementById("blocks");
    body.textContent = "";
    if (blocks.length === 0) {
      var empty = document.createElement("tr");
      cell(empty, "No blocks yet", "muted");
      body.appendChild(empty);
      return;
    }
    blocks.forEach(function (block) {
      var row = document.createElement("tr");
      linkCell(row, String(block.height), "?block=" + block.height, "");
      linkCell(row, short(block.hash, 10, 6), "?block=" + block.hash, "truncate");
      cell(row, age(block.timestamp), "muted");
      cell(row, String(block.transactions));
      cell(row, short(block.miner, 6, 4), "muted truncate");
      body.appendChild(row);
    });
  }

  function renderTransactions(transactions, coins) {
    var body = document.getElementById("txs");
    body.textContent = "";
    if (transactions.length === 0) {
      var empty = document.createElement("tr");
      cell(empty, "No transactions yet", "muted");
      body.appendChild(empty);
      return;
    }
    transactions.forEach(function (entry) {
      var row = document.createElement("tr");
      var symbol = entry.tx.coin || NATIVE_SYMBOL;
      var meta = coins[symbol] || { decimals: DECIMALS };
      linkCell(row, short(entry.hash, 10, 6), "?tx=" + entry.hash, "truncate");
      linkCell(row, short(entry.tx.from, 6, 4), "?address=" + entry.tx.from, "truncate");
      linkCell(row, short(entry.tx.to, 6, 4), "?address=" + entry.tx.to, "truncate");
      cell(row, amount(entry.tx.amount, meta.decimals) + " " + symbol, "");
      body.appendChild(row);
    });
  }

  function showDetail(title, payload, isError) {
    var section = document.getElementById("detail");
    section.hidden = false;
    section.textContent = "";
    var panel = document.createElement("div");
    panel.className = "panel";
    var heading = document.createElement("h2");
    heading.textContent = title;
    panel.appendChild(heading);
    var pre = document.createElement("pre");
    if (isError) pre.className = "error";
    pre.textContent = typeof payload === "string" ? payload : JSON.stringify(payload, null, 2);
    panel.appendChild(pre);
    section.appendChild(panel);
  }

  function lookup(query) {
    var value = query.trim();
    if (!value) return;

    if (/^\\d+$/.test(value)) {
      getJson("api/block/" + value)
        .then(function (block) { showDetail("Block " + block.height, block); })
        .catch(function () { showDetail("Not found", "No block at height " + value, true); });
      return;
    }
    if (/^[0-9a-f]{64}$/.test(value)) {
      getJson("api/block/" + value)
        .then(function (block) { showDetail("Block " + block.height, block); })
        .catch(function () {
          return getJson("api/tx/" + value)
            .then(function (tx) { showDetail("Transaction", tx); })
            .catch(function () { showDetail("Not found", "No block or transaction " + value, true); });
        });
      return;
    }
    if (/^fl[1-9A-HJ-NP-Za-km-z]+$/.test(value) || /^0x[0-9a-fA-F]{40}$/.test(value)) {
      getJson("api/account/" + value)
        .then(function (account) { showDetail("Address " + account.address, account); })
        .catch(function () { showDetail("Not found", "No account " + value, true); });
      return;
    }
    showDetail("Unrecognised query", "Enter a height, a block or transaction hash, a fl… or 0x… address.", true);
  }

  function refresh() {
    Promise.all([
      getJson("api/status"),
      getJson("api/blocks?limit=10"),
      getJson("api/transactions?limit=10"),
      getJson("api/coins")
    ]).then(function (results) {
      var coinMeta = {};
      (results[3].coins || []).forEach(function (coin) {
        coinMeta[coin.symbol] = { decimals: coin.decimals };
      });
      renderStats(results[0]);
      renderBlocks(results[1].blocks);
      renderTransactions(results[2].transactions, coinMeta);
    }).catch(function (error) {
      document.getElementById("foot").textContent = "node unreachable: " + error.message;
    });
  }

  document.getElementById("search").addEventListener("submit", function (event) {
    event.preventDefault();
    lookup(document.getElementById("query").value);
  });

  var params = new URLSearchParams(window.location.search);
  var initial = params.get("block") || params.get("tx") || params.get("address");
  if (initial) {
    document.getElementById("query").value = initial;
    lookup(initial);
  }

  var rpcBase = (function () {
    var params = new URLSearchParams(window.location.search);
    var fromQuery = params.get("rpc");
    if (fromQuery) return fromQuery.endsWith("/") ? fromQuery.slice(0, -1) : fromQuery;
    try { var saved = localStorage.getItem("loveriver.rpc"); if (saved) return saved; } catch (e) {}
    return "";
  })();

${evmEnabled ? `  function evmRpcUrl() {
    return evmRpcUrlFor(rpcBase, window.location);
  }

  var connectedAddress = "";
  var reconnectAfterAdd = false;
  var EVM_FORK_HEIGHT = ${forkHeight};
  var lastKnownHeight = null;

  function errorCode(error) {
    if (!error) return undefined;
    if (error.code !== undefined) return error.code;
    if (error.data && error.data.originalError && error.data.originalError.code !== undefined) {
      return error.data.originalError.code;
    }
    return undefined;
  }

  function errorText(error) {
    if (!error) return "unknown error";
    var text = error.message || error.reason || String(error);
    var detail = "";
    if (error.data) {
      if (typeof error.data.message === "string") detail = error.data.message;
      else if (error.data.originalError) detail = error.data.originalError.message || error.data.originalError.reason || "";
    }
    if (!detail && error.cause && error.cause.message) detail = error.cause.message;
    if (detail && text.indexOf(detail) === -1) text += ": " + detail;
    var code = errorCode(error);
    if (code !== undefined && text.indexOf("(code " + code + ")") === -1) text += " (code " + code + ")";
    return text;
  }

  function setStatus(text, kind) {
    var node = document.getElementById("send-status");
    node.textContent = text;
    node.className = kind === "error" ? "error" : kind === "ok" ? "ok" : "";
  }

  function chainParams() {
    return {
      chainId: ${jsString(chainIdHex)},
      chainName: ${jsString(meta.chainName)},
      nativeCurrency: { name: ${jsString(nativeCoin.symbol)}, symbol: ${jsString(walletSymbol)}, decimals: 18 },
      rpcUrls: [evmRpcUrl()],
      blockExplorerUrls: [window.location.origin + ${jsString(profile.explorerBasePath)}]
    };
  }

  async function refreshBalance(address) {
    var label = document.getElementById("wallet");
    label.style.display = "";
    label.textContent = address.slice(0, 6) + "..." + address.slice(-4);
    try {
      var res = await fetch(evmRpcUrl(), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_getBalance", params: [address, "latest"] }),
      });
      var data = await res.json();
      if (data && data.result) {
        label.textContent = address.slice(0, 6) + "..." + address.slice(-4) + "  " + formatWei(BigInt(data.result)) + " " + NATIVE_SYMBOL;
      }
    } catch (error) {
      label.textContent = address.slice(0, 6) + "..." + address.slice(-4) + "  balance unavailable";
    }
  }

  function showWalletPanel(address) {
    connectedAddress = address;
    var panel = document.getElementById("wallet-panel");
    panel.style.display = "";
    document.getElementById("add-network").style.display = "";
    document.getElementById("wallet-rpc").textContent = evmRpcUrl();
  }

  async function connectWallet() {
    var button = document.getElementById("connect");
    var label = document.getElementById("wallet");
    if (!window.ethereum) {
      alert("No Web3 wallet found. Install MetaMask to connect.");
      return;
    }
    try {
      var accounts = await window.ethereum.request({ method: "eth_requestAccounts" });
      var address = accounts && accounts[0];
      if (!address) return;
      showWalletPanel(address);
      button.textContent = "Connected";
      await refreshBalance(address);
    } catch (error) {
      alert("Wallet connection failed: " + errorText(error));
    }
  }

  async function reconnectWallet() {
    try {
      await window.ethereum.request({ method: "wallet_revokePermissions", params: [{ eth_accounts: {} }] });
    } catch (error) {
      // Older wallets do not support wallet_revokePermissions; the reconnect below still runs.
    }
    var accounts = await window.ethereum.request({ method: "eth_requestAccounts" });
    var address = accounts && accounts[0];
    if (!address) throw new Error("Wallet returned no account after reconnecting.");
    showWalletPanel(address);
    document.getElementById("connect").textContent = "Connected";
    await refreshBalance(address);
    return address;
  }

  async function addOrSwitchNetwork() {
    if (!window.ethereum) {
      setStatus("No Web3 wallet found. Install MetaMask first.", "error");
      return;
    }
    var params = chainParams();
    try {
      await window.ethereum.request({ method: "wallet_switchEthereumChain", params: [{ chainId: params.chainId }] });
      setStatus("Network selected: " + params.chainName + " (" + EXPLORER_EVM_CHAIN_ID + ").", "ok");
    } catch (error) {
      var code = errorCode(error);
      if (code === 4902) {
        try {
          await window.ethereum.request({ method: "wallet_addEthereumChain", params: [params] });
          // MetaMask can drop this site's account permission after adding a chain (issue #47773).
          reconnectAfterAdd = true;
          setStatus("Network added: " + params.chainName + " (" + EXPLORER_EVM_CHAIN_ID + ").", "ok");
        } catch (addError) {
          setStatus("Could not add network: " + errorText(addError), "error");
        }
      } else {
        setStatus("Could not switch network: " + errorText(error), "error");
      }
    }
  }

  async function readChainHeight() {
    try {
      var res = await fetch(evmRpcUrl(), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_blockNumber", params: [] }),
      });
      var data = await res.json();
      if (data && typeof data.result === "string") {
        var height = parseInt(data.result, 16);
        if (!isNaN(height)) return height;
      }
    } catch (error) {}
    return lastKnownHeight;
  }

  async function forkGateMessage(error) {
    var text = errorText(error);
    var gateStart = text.match(/EVM transfers start at block [0-9]+/);
    var code = errorCode(error);
    if (!gateStart && code !== -32603 && code !== -32000) return "";
    var height = await readChainHeight();
    if (gateStart) {
      var nextBlock = text.match(/the next block is [0-9]+/);
      var detail = gateStart[0];
      if (nextBlock) detail += "; " + nextBlock[0];
      else if (height !== null) detail += "; the next block is " + (height + 1);
      return "Send rejected: " + detail + (height === null ? "." : ". Current chain height: " + height + ".");
    }
    if (height !== null && height + 1 < EVM_FORK_HEIGHT) {
      return "Send rejected: EVM transfers start at block " + EVM_FORK_HEIGHT + "; the next block is " + (height + 1) + ". Current chain height: " + height + ". Transfers are locked until block " + EVM_FORK_HEIGHT + ".";
    }
    return "";
  }

  async function waitForReceipt(hash, timeoutMs) {
    var deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await new Promise(function (resolve) { setTimeout(resolve, 2000); });
      try {
        var res = await fetch(evmRpcUrl(), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_getTransactionReceipt", params: [hash] }),
        });
        var data = await res.json();
        if (data && data.result) return data.result;
      } catch (error) {
        // Keep polling; the node may be briefly unreachable.
      }
    }
    return null;
  }

  async function sendTransaction(event) {
    event.preventDefault();
    if (!window.ethereum) {
      setStatus("No Web3 wallet found. Install MetaMask first.", "error");
      return;
    }
    if (!connectedAddress) {
      setStatus("Connect a wallet first.", "error");
      return;
    }
    var to;
    var value;
    try {
      to = resolveRecipient(document.getElementById("send-to").value);
      value = parseAmountToWei(document.getElementById("send-amount").value, NATIVE_SYMBOL);
    } catch (error) {
      setStatus(errorText(error), "error");
      return;
    }
    var submit = document.querySelector("#send-form button");
    submit.disabled = true;
    try {
      if (reconnectAfterAdd) {
        reconnectAfterAdd = false;
        setStatus("Reconnecting wallet after adding the network…", "");
        await reconnectWallet();
      }
      setStatus("Waiting for wallet signature…", "");
      var submitTransaction = function () {
        return window.ethereum.request({
          method: "eth_sendTransaction",
          params: [{ from: connectedAddress, to: to, value: toHexQuantity(value) }],
        });
      };
      var hash;
      try {
        hash = await submitTransaction();
      } catch (error) {
        if (errorCode(error) !== 4100) throw error;
        // MetaMask #47773: after adding a network, revoke and reconnect before sending again.
        setStatus("Reconnecting wallet after the network change…", "");
        await reconnectWallet();
        setStatus("Waiting for wallet signature…", "");
        hash = await submitTransaction();
      }
      setStatus("Transaction submitted: " + hash + " (waiting for a block)", "");
      var receipt = await waitForReceipt(hash, 40000);
      if (receipt) {
        var block = parseInt(receipt.blockNumber, 16);
        if (receipt.status === "0x0") setStatus("Transaction failed in block " + block + ": " + hash, "error");
        else setStatus("Transaction confirmed in block " + block + ": " + hash, "ok");
      } else {
        setStatus("Transaction submitted: " + hash + ". Not confirmed yet; check the explorer.", "");
      }
      await refreshBalance(connectedAddress);
    } catch (error) {
      var gate = await forkGateMessage(error);
      if (gate) setStatus(gate, "error");
      else setStatus("Send failed: " + errorText(error), "error");
    } finally {
      submit.disabled = false;
    }
  }

  document.getElementById("connect").addEventListener("click", function () {
    connectWallet();
  });

  document.getElementById("add-network").addEventListener("click", function () {
    addOrSwitchNetwork();
  });

  document.getElementById("send-form").addEventListener("submit", function (event) {
    sendTransaction(event);
  });

  if (window.ethereum && window.ethereum.on) {
    window.ethereum.on("accountsChanged", function (accounts) {
      if (accounts && accounts[0]) {
        showWalletPanel(accounts[0]);
        refreshBalance(accounts[0]);
      } else {
        connectedAddress = "";
        reconnectAfterAdd = false;
        document.getElementById("wallet").style.display = "none";
        document.getElementById("connect").textContent = "Connect Wallet";
        document.getElementById("wallet-panel").style.display = "none";
        document.getElementById("add-network").style.display = "none";
      }
    });
  }
` : ""}

  (function () {
    var input = document.getElementById("rpcinput");
    try {
      if (rpcBase) {
        input.value = rpcBase;
        try { localStorage.setItem("loveriver.rpc", rpcBase); } catch (e) {}
      } else {
        var saved = localStorage.getItem("loveriver.rpc");
        if (saved) input.value = saved;
      }
    } catch (e) {}
    input.addEventListener("change", function () {
      var value = input.value.trim();
      try {
        if (value) localStorage.setItem("loveriver.rpc", value);
        else localStorage.removeItem("loveriver.rpc");
      } catch (e) {}
      window.location.reload();
    });
  })();

  refresh();
  setInterval(refresh, 5000);
})();
</script>
</body>
</html>`;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}
