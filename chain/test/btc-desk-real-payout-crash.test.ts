import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { copyFileSync, readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { MockBtcWatcher, OPERATOR_SECRET_ENV } from "../src/btc-desk.ts";
import { signOperatorRequest } from "../src/btc-desk-auth.ts";
import { createCliNightowlPayout } from "../src/btc-desk-payout.ts";
import { startBtcDeskServer } from "../src/btc-desk-server.ts";
import type { BtcDeskServerOptions } from "../src/btc-desk-server.ts";
import { generateKeyPair } from "../src/crypto.ts";
import { NIGHTOWL_FORK_HEIGHT } from "../src/nightowl-fork.ts";
import { UNIT } from "../src/units.ts";
import { createWallet } from "../src/wallet.ts";
import { stubNode, type Broadcast } from "./stub-node.ts";

const START = 1_700_000_000_000;

function freshHeaders(
  secret: string,
  action: "payout" | "review" | "pause" | "resume" | "report",
  orderId: string,
  nonce: string,
): Record<string, string> {
  return {
    "x-operator-signature": signOperatorRequest(secret, action, orderId, START, nonce),
    "x-operator-timestamp": String(START),
    "x-operator-nonce": nonce,
  };
}

test("a crash after a real wallet-send broadcast can be confirmed from the memo on restart", async () => {
  const directory = await mkdtemp(join(tmpdir(), "nightowl-btc-desk-real-crash-"));
  const statePath = join(directory, "orders.json");
  const auditPath = join(directory, "audit.jsonl");
  const pendingSnapshotPath = join(directory, "orders.pending.json");
  const keyPath = join(directory, "treasury.json");
  await writeFile(keyPath, JSON.stringify(createWallet()));

  const broadcast: Broadcast[] = [];
  const node = await stubNode(NIGHTOWL_FORK_HEIGHT - 1, broadcast, undefined, undefined, () => {
    // At broadcast time the desk has already saved the pending attempt.
    copyFileSync(statePath, pendingSnapshotPath);
  });
  const secret = randomBytes(32).toString("hex");
  const watcher = new MockBtcWatcher();
  const lookup = {
    async headHeight(): Promise<number> {
      return 1;
    },
    async scan(_attemptId: string, fromHeight: number) {
      return {
        found: false as const,
        fromHeight,
        toHeight: 1,
        headHash: "ab".repeat(32),
      };
    },
  };

  const startDesk = async () => {
    const options: BtcDeskServerOptions = {
      host: "127.0.0.1",
      port: 0,
      env: { [OPERATOR_SECRET_ENV]: secret },
      priceSatsPerNightowl: 100_000n,
      maxSatsPerOrder: 150_000,
      minConfirmations: 3,
      watcher,
      payout: createCliNightowlPayout({ keyPath, rpcUrl: node.base }),
      realPayout: true,
      treasuryBalance: async () => UNIT,
      payoutBroadcastLookup: lookup,
      payoutTransactionLookup: {
        async getTransaction(txid: string) {
          const sent = broadcast[0];
          if (sent === undefined) return null;
          return {
            txid,
            inChain: true,
            confirmations: 1,
            coin: null,
            from: sent.from,
            to: sent.to,
            amount: sent.amount,
            memo: sent.memo ?? null,
          };
        },
      },
      refundTransactionLookup: {
        async getTransaction() {
          return null;
        },
      },
      newBtcAddress: () => "mockbtc1qcrash1",
      statePath,
      auditPath,
      now: () => START,
    };
    const server = await startBtcDeskServer(options);
    return { server, base: `http://127.0.0.1:${server.port}` };
  };

  let first: Awaited<ReturnType<typeof startDesk>> | undefined;
  let second: Awaited<ReturnType<typeof startDesk>> | undefined;
  try {
    first = await startDesk();
    const quoteResponse = await fetch(`${first.base}/quote`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        nightowlAddress: generateKeyPair().address,
        nightowlUnits: UNIT.toString(),
        buyerBtcRefundAddress: "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4",
      }),
    });
    assert.equal(quoteResponse.status, 200);
    const quote = (await quoteResponse.json()) as { orderId: string; btcAddress: string; sats: number };
    watcher.record({
      txid: "btc-real-crash-1",
      address: quote.btcAddress,
      sats: quote.sats,
      confirmations: 3,
    });
    const paidResponse = await fetch(`${first.base}/orders/${quote.orderId}`);
    assert.equal(((await paidResponse.json()) as { status: string }).status, "paid");

    const payoutResponse = await proxyPost(
      `${first.base}/orders/${quote.orderId}/payout`,
      freshHeaders(secret, "payout", quote.orderId, "crash-payout-nonce-1"),
    );
    assert.equal(payoutResponse.status, 200);
    const payout = (await payoutResponse.json()) as { status: string; txid: string };
    assert.equal(payout.status, "paid_out");
    assert.equal(broadcast.length, 1);

    const memo = broadcast[0]!.memo ?? "";
    assert.match(memo, /^nightowl-btc-desk-payout:/);
    const attemptId = memo.slice("nightowl-btc-desk-payout:".length);

    // The saved state at broadcast time has a pending attempt, as after a crash.
    const pendingState = JSON.parse(readFileSync(pendingSnapshotPath, "utf8")) as {
      orders: Array<Record<string, unknown>>;
    };
    const pendingOrder = pendingState.orders.find((entry) => entry.orderId === quote.orderId)!;
    assert.equal(pendingOrder.status, "paid");
    assert.deepEqual(pendingOrder.payoutAttempt, {
      id: attemptId,
      startedAt: START,
      status: "pending",
      txid: null,
      startHeight: 1,
    });

    await first.server.stop();
    first = undefined;

    // A crash after broadcast leaves the pending-attempt snapshot, not paid_out.
    copyFileSync(pendingSnapshotPath, statePath);
    second = await startDesk();
    const held = second.server.desk.getOrder(quote.orderId);
    assert.equal(held.status, "review_required");
    assert.equal(held.payoutAttemptId, attemptId);
    assert.equal(held.payoutAttemptStatus, "pending");
    assert.ok(
      second.server.desk
        .readAuditEvents()
        .some(
          (event) => event.type === "payout_hold_recovered" && event.orderId === quote.orderId,
        ),
    );

    const confirmResponse = await postJson(
      `${second.base}/orders/${quote.orderId}/review`,
      { action: "confirm_payout", reason: "matched broadcast memo", txid: payout.txid },
      freshHeaders(secret, "review", quote.orderId, "crash-confirm-nonce-1"),
    );
    assert.equal(confirmResponse.status, 200);
    const resolved = (await confirmResponse.json()) as {
      status: string;
      payoutTxid: string | null;
      payoutAttemptStatus: string | null;
    };
    assert.equal(resolved.status, "paid_out");
    assert.equal(resolved.payoutTxid, payout.txid);
    assert.equal(resolved.payoutAttemptStatus, "confirmed");
    assert.equal(broadcast.length, 1, "confirm_payout must not send a second NIGHTOWL payout");
  } finally {
    await first?.server.stop();
    await second?.server.stop();
    await node.close();
    await rm(directory, { recursive: true, force: true });
  }
});

async function postJson(
  url: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<Response> {
  return fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

async function proxyPost(url: string, headers: Record<string, string>): Promise<Response> {
  return fetch(url, { method: "POST", headers });
}
