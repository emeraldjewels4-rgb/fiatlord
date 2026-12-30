// Bridge relayer (single operator). Dry run unless CONFIRM_BRIDGE=1.
// Handles both directions:
//   Polygon -> Lover River: watches Bridge.Locked events, mints KLDA on Lover River.
//   Lover River -> Polygon: watches Lover River blocks for bridge burn txs, calls unlock on Polygon Bridge.
//
// Crash recovery: BRIDGE_STATE_FILE (default ./bridge-relayer-state.json) holds
// the persisted scan cursors, completed transfers and pending signed
// transactions. A transfer is written as pending before broadcast and marked
// processed only after confirmation. On restart pending entries are reconciled
// from the chain, and an unsent entry is re-broadcast with the exact same
// signed bytes, so a restart cannot mint or unlock twice or skip a transfer.
//
// Amounts are converted at the event boundary using the token's on-chain
// decimals: Polygon token base units -> KLDA base units (8 decimals) for
// Locked events, and the reverse for burn transactions. Chain addresses
// (fl...) are converted to 0x... for Polygon unlock calls, and 0x... to fl...
// for Lover River mints.
//
// Env:
//   POLYGON_RPC_URL, OPERATOR_PRIVATE_KEY (Polygon) or .secrets/operator.json
//   LOVERIVER_RPC_URL (Lover River node RPC, default http://127.0.0.1:8545)
//   BRIDGE_KEY_FILE (path to Lover River bridge wallet JSON)
//   BRIDGE_CONTRACT (Polygon bridge address)
//   TOKEN_ADDRESS (Polygon token address)
//   KLDA_COIN (Lover River coin symbol, default KLDA)
//   BRIDGE_STATE_FILE (checkpoint path, default ./bridge-relayer-state.json)
//   PROCESSED_FILE (legacy processed-burn list, migrated on first run)
//   POLYGON_HEAD_LAG (blocks below the reported tip to scan, default 5)
//
// Usage:
//   node scripts/bridge-relayer.js status
//   CONFIRM_BRIDGE=1 node scripts/bridge-relayer.js run

import fs from "node:fs";

import { ethers } from "ethers";

import { kladaToPolygonUnits, polygonToKladaUnits } from "./lib/bridge-convert.js";
import { BridgeRecovery } from "./lib/bridge-recovery.js";
import { waitForLoveriverApi } from "./lib/loveriver-api.js";
import { parseHeadLag, polygonPollRange, queryRangeWithRetry } from "./lib/polygon-logs.js";
import { chainAddressOfEthAddress, ethAddressOfChainAddress } from "../chain/src/evm-address.ts";
import { createTransaction, txHash as transactionHashOf } from "../chain/src/tx.ts";

const POLYGON_RPC = process.env.POLYGON_RPC_URL || "https://polygon-bor-rpc.publicnode.com";
const LOVERIVER_RPC = process.env.LOVERIVER_RPC_URL || "http://127.0.0.1:8545";
const BRIDGE_KEY_FILE = process.env.BRIDGE_KEY_FILE || "chain/keys/bridge.json";
const BRIDGE_CONTRACT = process.env.BRIDGE_CONTRACT;
const TOKEN_ADDRESS = process.env.TOKEN_ADDRESS;
const KLDA = process.env.KLDA_COIN || "KLDA";
const CONFIRM = process.env.CONFIRM_BRIDGE === "1";
const STATE_FILE = process.env.BRIDGE_STATE_FILE || "bridge-relayer-state.json";
const PROCESSED_FILE = process.env.PROCESSED_FILE || "bridge-processed.json";
// The public Polygon RPC load-balances each call across nodes, so eth_getLogs can
// reach a node behind the one that just answered eth_blockNumber. Stay a few
// blocks below the reported tip, and shrink the range if a node still objects.
const POLYGON_HEAD_LAG = parseHeadLag(process.env.POLYGON_HEAD_LAG, 5);
const POLYGON_RANGE_RETRIES = 5;

const bridgeWallet = JSON.parse(fs.readFileSync(BRIDGE_KEY_FILE, "utf8"));

let operatorKey = process.env.OPERATOR_PRIVATE_KEY;
if (!operatorKey) {
  try {
    operatorKey = JSON.parse(fs.readFileSync(".secrets/operator.json", "utf8")).privateKey;
  } catch (e) {
    // ignore; unlock direction disabled without key
  }
}

let cachedProvider = null;
function getProvider() {
  if (!cachedProvider) cachedProvider = new ethers.JsonRpcProvider(POLYGON_RPC);
  return cachedProvider;
}

// ---------- Polygon side ----------
const bridgeAbi = [
  "event Locked(address indexed user, uint256 amount, uint256 nonce)",
  "function unlock(address to, uint256 amount, uint256 n) external",
];
const bridgeInterface = new ethers.Interface(bridgeAbi);

async function polygonLockedEvents(fromBlock, toBlock) {
  const bridge = new ethers.Contract(BRIDGE_CONTRACT, bridgeAbi, getProvider());
  const filter = bridge.filters.Locked();
  // Public Polygon RPCs reject very large or "latest" ranges; cap the window.
  return queryRangeWithRetry(
    (start, end) => bridge.queryFilter(filter, start, end),
    fromBlock,
    toBlock,
    { maxRetries: POLYGON_RANGE_RETRIES },
  );
}

// ---------- Lover River side ----------
async function loveriverBlock(height) {
  const res = await fetch(`${LOVERIVER_RPC}/api/block/${height}`);
  if (!res.ok) throw new Error(`block fetch ${height}: ${res.status}`);
  return res.json();
}

async function loveriverTipHeight() {
  const res = await fetch(`${LOVERIVER_RPC}/api/status`);
  if (!res.ok) throw new Error(`status fetch: ${res.status}`);
  const j = await res.json();
  return Number(j.height ?? j.tipHeight ?? 0);
}

// ---------- durable handlers used by BridgeRecovery ----------
const recoveryHandlers = {
  async prepareMint(lock) {
    const accRes = await fetch(`${LOVERIVER_RPC}/api/account/${bridgeWallet.address}`);
    if (!accRes.ok) throw new Error(`account fetch failed: ${accRes.status}`);
    const acc = await accRes.json();
    const nonce = Number(acc.nonce || 0);
    const tx = createTransaction(
      {
        to: lock.user,
        amount: BigInt(lock.amount),
        fee: 0n,
        nonce,
        coin: KLDA,
        bridge: "mint",
        timestamp: Date.now(),
      },
      bridgeWallet.privateKey,
    );
    return { tx, txHash: transactionHashOf(tx) };
  },

  async sendMint(pending) {
    const res = await fetch(`${LOVERIVER_RPC}/api/tx`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(pending.tx),
    });
    let body = {};
    try {
      body = await res.json();
    } catch {
      // body may be empty on transport errors
    }
    if (!res.ok && body.code !== "duplicate_transaction") {
      throw new Error(`submit failed: ${res.status} ${JSON.stringify(body)}`);
    }
  },

  async checkMint(txHash) {
    const res = await fetch(`${LOVERIVER_RPC}/api/tx/${encodeURIComponent(txHash)}`);
    if (res.status === 404) return "missing";
    if (!res.ok) throw new Error(`tx fetch ${txHash}: ${res.status}`);
    const body = await res.json();
    return body.inChain ? "confirmed" : "pending";
  },

  async prepareUnlock(burn) {
    if (!operatorKey) throw new Error("no operator key; cannot unlock");
    const provider = getProvider();
    const wallet = new ethers.Wallet(operatorKey);
    const to = burn.to;
    const amount = BigInt(burn.amount);
    // Do not broadcast an unlock that must revert; leave the burn unprocessed
    // so the next poll retries automatically once the bridge is funded.
    const token = new ethers.Contract(
      TOKEN_ADDRESS,
      ["function balanceOf(address) view returns (uint256)"],
      provider,
    );
    const available = await token.balanceOf(BRIDGE_CONTRACT);
    if (available < amount) {
      throw new Error(
        `bridge has insufficient token balance for unlock of ${amount} base units to ${to}: ` +
          `have ${available}`,
      );
    }
    const data = bridgeInterface.encodeFunctionData("unlock", [to, amount, BigInt(burn.nonce)]);
    const nonce = await provider.getTransactionCount(wallet.address, "pending");
    const network = await provider.getNetwork();
    const fee = await provider.getFeeData();
    const request = {
      to: BRIDGE_CONTRACT,
      data,
      nonce,
      chainId: network.chainId,
      gasLimit: 200000n,
    };
    if (fee.maxFeePerGas != null) {
      request.type = 2;
      request.maxFeePerGas = fee.maxFeePerGas;
      request.maxPriorityFeePerGas = fee.maxPriorityFeePerGas ?? 0n;
    } else if (fee.gasPrice != null) {
      request.type = 0;
      request.gasPrice = fee.gasPrice;
    } else {
      throw new Error("no Polygon fee data");
    }
    const rawTx = await wallet.signTransaction(request);
    const txHash = ethers.Transaction.from(rawTx).hash;
    if (!txHash) throw new Error("signed unlock has no hash");
    return { rawTx, txHash, nonce };
  },

  async sendUnlock(pending) {
    try {
      await getProvider().broadcastTransaction(pending.rawTx);
    } catch (err) {
      const text = String(err?.message ?? err).toLowerCase();
      if (
        text.includes("already known") ||
        text.includes("alreadyknown") ||
        text.includes("known transaction") ||
        text.includes("already imported")
      ) {
        return;
      }
      throw err;
    }
  },

  async checkUnlock(pending) {
    const provider = getProvider();
    const receipt = await provider.getTransactionReceipt(pending.txHash);
    if (receipt) return Number(receipt.status) === 1 ? "confirmed" : "reverted";
    const known = await provider.getTransaction(pending.txHash).catch(() => null);
    if (known) return "pending";
    const wallet = new ethers.Wallet(operatorKey);
    const latest = await provider.getTransactionCount(wallet.address, "latest");
    const pendingNonce = await provider.getTransactionCount(wallet.address, "pending");
    if (latest > pending.nonce) return "conflict";
    if (pendingNonce > pending.nonce) return "pending";
    return "missing";
  },
};

// ---------- main ----------
async function status() {
  const recovery = new BridgeRecovery({
    file: STATE_FILE,
    legacyProcessedFile: PROCESSED_FILE,
    confirm: CONFIRM,
    handlers: recoveryHandlers,
    log: () => {},
  });
  const summary = recovery.summary();
  console.log("Bridge relayer status");
  console.log("Polygon RPC:", POLYGON_RPC);
  console.log("Lover River RPC:", LOVERIVER_RPC);
  console.log("Bridge contract:", BRIDGE_CONTRACT || "(unset)");
  console.log("Token:", TOKEN_ADDRESS || "(unset)");
  console.log("Bridge key:", bridgeWallet.address);
  console.log("Operator key:", operatorKey ? "set" : "(missing)");
  console.log("State file:", STATE_FILE);
  console.log("Polygon next block:", summary.polygonNextBlock ?? "(tip on start)");
  console.log("Lover River next height:", summary.loveriverNextHeight ?? "(tip on start)");
  console.log("Pending mints:", summary.pendingMints.length);
  console.log("Pending unlocks:", summary.pendingUnlocks.length);
  console.log("Processed mints:", summary.processedMints);
  console.log("Processed burns:", summary.processedBurns);
  console.log("CONFIRM_BRIDGE:", CONFIRM);
}

async function run() {
  if (!BRIDGE_CONTRACT || !TOKEN_ADDRESS) {
    console.error("Set BRIDGE_CONTRACT and TOKEN_ADDRESS");
    process.exit(2);
  }
  console.log("Starting relayer (polling both directions)...");
  // The chain node can still be loading its store after boot. Wait for its
  // status endpoint before the first fetch or poll loop so startup is clean.
  await waitForLoveriverApi({ url: LOVERIVER_RPC });

  const recovery = new BridgeRecovery({
    file: STATE_FILE,
    legacyProcessedFile: PROCESSED_FILE,
    confirm: CONFIRM,
    handlers: recoveryHandlers,
    log: console.log,
  });

  const provider = getProvider();
  const tokenDecimals = Number(
    await new ethers.Contract(
      TOKEN_ADDRESS,
      ["function decimals() view returns (uint8)"],
      provider,
    ).decimals(),
  );
  console.log(`[relayer] Polygon token ${TOKEN_ADDRESS} has ${tokenDecimals} decimals`);

  // Resume from the stored cursors; on a brand-new state start at the current tips.
  let lastBlock = recovery.polygonNextBlock;
  if (lastBlock === null) {
    lastBlock = await provider.getBlockNumber();
    if (CONFIRM) recovery.setPolygonNextBlock(lastBlock);
  }
  let lrHeight = recovery.loveriverNextHeight;
  if (lrHeight === null) {
    lrHeight = await loveriverTipHeight();
    if (CONFIRM) recovery.setLoveriverNextHeight(lrHeight);
  }

  if (CONFIRM) {
    const recovered = await recovery.reconcile();
    if (recovered.mints + recovered.unlocks > 0) {
      console.log(
        `[relayer] reconciled pending: mints=${recovered.mints} unlocks=${recovered.unlocks}`,
      );
    }
  } else {
    recovery.logCheckpoint("dry-run");
  }

  // Polygon -> Lover River
  const polyLoop = (async () => {
    while (true) {
      try {
        const cur = await provider.getBlockNumber();
        const range = polygonPollRange(lastBlock, cur, { headLag: POLYGON_HEAD_LAG });
        if (range !== null) {
          const { events, toBlock } = await polygonLockedEvents(lastBlock, range.toBlock);
          const locks = events.map((e) => ({
            key: `${e.transactionHash}:${e.index ?? e.logIndex ?? 0}`,
            user: chainAddressOfEthAddress(e.args.user),
            amount: polygonToKladaUnits(e.args.amount, tokenDecimals).toString(),
            nonce: e.args.nonce.toString(),
          }));
          const outcome = await recovery.processLocks(locks);
          if (outcome !== "pending") {
            lastBlock = toBlock + 1;
            if (CONFIRM) recovery.setPolygonNextBlock(lastBlock);
          }
        }
      } catch (err) {
        console.error("[relayer] Polygon poll error:", err.message);
      }
      await new Promise((r) => setTimeout(r, 15000));
    }
  })();

  // Lover River -> Polygon
  const lrLoop = (async () => {
    while (true) {
      try {
        const tip = await loveriverTipHeight();
        while (lrHeight <= tip) {
          const block = await loveriverBlock(lrHeight);
          const burns = [];
          for (const entry of block.transactions || []) {
            const tx = entry.tx || entry;
            if (!tx || tx.bridge !== "burn" || tx.coin !== KLDA) continue;
            burns.push({
              key: entry.hash || tx.hash,
              to: ethAddressOfChainAddress(tx.to),
              amount: kladaToPolygonUnits(tx.amount, tokenDecimals).toString(),
              nonce: tx.nonce,
            });
          }
          const outcome = await recovery.processBurns(burns);
          if (outcome === "pending") break;
          lrHeight++;
          if (CONFIRM) recovery.setLoveriverNextHeight(lrHeight);
        }
      } catch (err) {
        console.error("[relayer] Lover River poll error:", err.message);
      }
      await new Promise((r) => setTimeout(r, 15000));
    }
  })();

  await Promise.all([polyLoop, lrLoop]);
}

const cmd = process.argv[2];
if (cmd === "status") await status();
else if (cmd === "run") await run();
else {
  console.error("Commands: status | run");
  process.exit(2);
}
