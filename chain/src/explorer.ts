/**
 * The page served at `/`.
 *
 * One self-contained HTML document: no CDN, no build step, no framework, so it
 * works on a VPS behind any reverse proxy and keeps working offline. It reads
 * only the public JSON API the node already exposes.
 */

export interface ExplorerOptions {
  chainId: string;
  version: string;
}

export function renderExplorer(options: ExplorerOptions): string {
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
  #detail pre { margin: 0; white-space: pre-wrap; word-break: break-all; font-family: var(--mono); font-size: 13px; color: var(--text); }
  #detail .error { color: var(--red); }
  footer { color: var(--muted); font-size: 12px; margin-top: 30px; font-family: var(--mono); }
</style>
</head>
<body>
<header>
  <div class="brand"><span class="dot"></span>${escapeHtml(options.chainId)}<small>explorer</small></div>
  <div class="spacer"></div>
  <span class="pill">v${escapeHtml(options.version)}</span>
  <span class="pill" id="peer-pill">peers 0</span>
  <input id="rpcinput" placeholder="RPC URL" style="background:var(--panel);border:1px solid var(--line);border-radius:8px;color:var(--text);padding:6px 10px;font-family:var(--mono);font-size:12px;width:180px;" />
  <button id="connect" style="background:var(--accent);color:#16130a;border:0;border-radius:10px;padding:6px 14px;font-weight:650;cursor:pointer;font-size:13px;">Connect Wallet</button>
  <span id="wallet" class="pill" style="display:none;"></span>
</header>

<main>
  <section class="stats" id="stats"></section>

  <form class="search" id="search">
    <input id="query" placeholder="Search block height, block hash, transaction hash or address" autocomplete="off" spellcheck="false" />
    <button type="submit">Look up</button>
  </form>

  <section id="detail" hidden></section>

  <section class="grid">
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

  var DECIMALS = 8;
  var UNIT = 100000000n;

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
    var host = document.getElementById("stats");
    var items = [
      ["Height", status.height.toLocaleString()],
      ["Difficulty", Number(status.difficulty).toLocaleString()],
      ["Supply", amount(status.supply) + " NIGHTOWL"]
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
      linkCell(row, String(block.height), "/?block=" + block.height, "");
      linkCell(row, short(block.hash, 10, 6), "/?block=" + block.hash, "truncate");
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
      var symbol = entry.tx.coin || "NIGHTOWL";
      var meta = coins[symbol] || { decimals: DECIMALS };
      linkCell(row, short(entry.hash, 10, 6), "/?tx=" + entry.hash, "truncate");
      linkCell(row, short(entry.tx.from, 6, 4), "/?address=" + entry.tx.from, "truncate");
      linkCell(row, short(entry.tx.to, 6, 4), "/?address=" + entry.tx.to, "truncate");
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
      getJson("/api/block/" + value)
        .then(function (block) { showDetail("Block " + block.height, block); })
        .catch(function () { showDetail("Not found", "No block at height " + value, true); });
      return;
    }
    if (/^[0-9a-f]{64}$/.test(value)) {
      getJson("/api/block/" + value)
        .then(function (block) { showDetail("Block " + block.height, block); })
        .catch(function () {
          return getJson("/api/tx/" + value)
            .then(function (tx) { showDetail("Transaction", tx); })
            .catch(function () { showDetail("Not found", "No block or transaction " + value, true); });
        });
      return;
    }
    if (/^fl[1-9A-HJ-NP-Za-km-z]+$/.test(value) || /^0x[0-9a-fA-F]{40}$/.test(value)) {
      getJson("/api/account/" + value)
        .then(function (account) { showDetail("Address " + account.address, account); })
        .catch(function () { showDetail("Not found", "No account " + value, true); });
      return;
    }
    showDetail("Unrecognised query", "Enter a height, a block or transaction hash, a fl… or 0x… address.", true);
  }

  function refresh() {
    Promise.all([
      getJson("/api/status"),
      getJson("/api/blocks?limit=10"),
      getJson("/api/transactions?limit=10"),
      getJson("/api/coins")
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

  function evmRpcUrl() {
    // Default to same host on port 8546 (EVM JSON-RPC).
    if (rpcBase) return rpcBase;
    return window.location.protocol + "//" + window.location.hostname + ":8546";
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
      label.style.display = "";
      label.textContent = address.slice(0, 6) + "..." + address.slice(-4);
      button.textContent = "Connected";
      // Fetch balance via EVM RPC.
      var res = await fetch(evmRpcUrl(), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_getBalance", params: [address, "latest"] }),
      });
      var data = await res.json();
      if (data && data.result) {
        var wei = BigInt(data.result);
        var nightowl = (wei / 10000000000n).toString();
        label.textContent = address.slice(0, 6) + "..." + address.slice(-4) + "  " + nightowl + " NIGHTOWL";
      }
    } catch (error) {
      alert("Wallet connection failed: " + (error && error.message ? error.message : error));
    }
  }

  document.getElementById("connect").addEventListener("click", function () {
    connectWallet();
  });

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
