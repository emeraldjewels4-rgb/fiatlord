import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { BtcDesk, MockBtcWatcher, OPERATOR_SECRET_ENV } from "../src/btc-desk.ts";
import {
  BtcDeskAuditLog,
  buildReconciliationExport,
  verifyAuditLog,
} from "../src/btc-desk-audit.ts";
import type { BtcDeskEvent, ReconciliationInputOrder } from "../src/btc-desk-audit.ts";
import { createBtcDeskOperatorClient } from "../src/btc-desk-operator.ts";
import { startBtcDeskServer } from "../src/btc-desk-server.ts";
import { generateKeyPair } from "../src/crypto.ts";
import { UNIT } from "../src/units.ts";
import { tempDir } from "./helpers.ts";

const execFileAsync = promisify(execFile);
const CHAIN_DIR = fileURLToPath(new URL("..", import.meta.url));
const PRICE = 100_000n;
const MAX_SATS = 150_000;
const START = 1_700_000_000_000;
const ZERO_MAC = "0".repeat(64);

test("audit log HMAC chain verifies, detects tamper, and accepts rotation and legacy prefix", async () => {
  const directory = await tempDir();
  const path = join(directory, "audit.jsonl");
  const secret = randomBytes(32).toString("hex");
  let now = 1000;
  const log = new BtcDeskAuditLog({ path, secret, now: () => now++ });
  log.record("order_created", "order-1", { sats: 100_000 });
  log.record("status_changed", "order-1", { from: "confirming", to: "paid" });
  log.record("payout_confirmed", "order-1", { txid: "nightowl-tx-1" });

  const verified = verifyAuditLog(path, { secret });
  assert.equal(verified.ok, true);
  assert.equal(verified.hashedEvents, 3);
  assert.equal(verified.events.length, 3);
  assert.deepEqual(log.head(), { ...verified.head, ok: true });
  assert.equal(verified.head.seq, 3);

  const key = createHmac("sha256", secret).update("nightowl-btc-desk/audit-key").digest("hex");
  const expectedFirst = createHmac("sha256", key)
    .update(
      JSON.stringify({
        prevMac: ZERO_MAC,
        seq: 1,
        at: 1000,
        type: "order_created",
        orderId: "order-1",
        details: { sats: 100_000 },
      }),
    )
    .digest("hex");
  assert.equal(verified.events[0]?.mac, expectedFirst);

  const wrong = verifyAuditLog(path, { secret: randomBytes(32).toString("hex") });
  assert.equal(wrong.ok, false);
  assert.match(wrong.error ?? "", /bad MAC/);
  assert.equal(wrong.head.seq, 0);

  const original = await readFile(path, "utf8");
  const lines = original.trim().split("\n");

  // Edit details of the first event.
  const edited = lines.map((line, index) =>
    index === 0 ? line.replace("100000", "999999") : line,
  );
  await writeFile(path, `${edited.join("\n")}\n`, "utf8");
  const tampered = verifyAuditLog(path, { secret });
  assert.equal(tampered.ok, false);
  assert.match(tampered.error ?? "", /bad MAC/);

  // Delete a middle event.
  await writeFile(path, `${[lines[0], lines[2]].join("\n")}\n`, "utf8");
  const gap = verifyAuditLog(path, { secret });
  assert.equal(gap.ok, false);
  assert.match(gap.error ?? "", /sequence expected 2, found 3/);

  // Delete the tail event: the chain verifies, but the head is the older event.
  await writeFile(path, `${[lines[0], lines[1]].join("\n")}\n`, "utf8");
  const shortened = verifyAuditLog(path, { secret });
  assert.equal(shortened.ok, true);
  assert.equal(shortened.head.seq, 2);
  assert.deepEqual(log.head(), { ...shortened.head, ok: true });

  // Append an unhashed event after the keyed chain.
  await writeFile(path, original, "utf8");
  const reordered = [lines[1], lines[0], lines[2]];
  await writeFile(path, `${reordered.join("\n")}\n`, "utf8");
  assert.equal(verifyAuditLog(path, { secret }).ok, false);
  await writeFile(
    path,
    `${original}${JSON.stringify({ at: 5000, type: "order_created", orderId: "late" })}\n`,
    "utf8",
  );
  const unhashed = verifyAuditLog(path, { secret });
  assert.equal(unhashed.ok, false);
  assert.match(unhashed.error ?? "", /no sequence or MAC/);

  // A malformed tail fails closed and reports the last valid head.
  await writeFile(path, `${original}{broken\n`, "utf8");
  const corrupt = verifyAuditLog(path, { secret });
  assert.equal(corrupt.ok, false);
  assert.equal(corrupt.head.seq, 3);
  const corruptHead = new BtcDeskAuditLog({ path, secret });
  assert.deepEqual(corruptHead.head(), { seq: 3, mac: verified.head.mac, ok: false });

  // Legacy unhashed prefix is accepted before the first keyed event.
  const legacyPath = join(directory, "legacy.jsonl");
  await writeFile(
    legacyPath,
    `${JSON.stringify({ at: 10, type: "order_created", orderId: "legacy-1" })}\n`,
    "utf8",
  );
  const legacyLog = new BtcDeskAuditLog({ path: legacyPath, secret, now: () => 20 });
  legacyLog.record("status_changed", "legacy-1", { from: "confirming", to: "paid" });
  const legacyVerified = verifyAuditLog(legacyPath, { secret });
  assert.equal(legacyVerified.ok, true);
  assert.equal(legacyVerified.events.length, 2);
  assert.equal(legacyVerified.hashedEvents, 1);
  assert.equal(legacyVerified.events[1]?.seq, 1);

  // Secret rotation: new events use the new key, old events verify with the previous secret.
  const rotatedPath = join(directory, "rotated.jsonl");
  const oldSecret = randomBytes(32).toString("hex");
  const newSecret = randomBytes(32).toString("hex");
  new BtcDeskAuditLog({ path: rotatedPath, secret: oldSecret, now: () => 30 }).record(
    "order_created",
    "rot-1",
  );
  const rotatedLog = new BtcDeskAuditLog({
    path: rotatedPath,
    secret: newSecret,
    previousSecrets: [oldSecret],
    now: () => 40,
  });
  rotatedLog.record("status_changed", "rot-1");
  const rotatedVerified = verifyAuditLog(rotatedPath, {
    secret: newSecret,
    previousSecrets: [oldSecret],
  });
  assert.equal(rotatedVerified.ok, true);
  assert.equal(rotatedVerified.hashedEvents, 2);
  assert.equal(verifyAuditLog(rotatedPath, { secret: newSecret }).ok, false);
  assert.equal(rotatedVerified.head.seq, 2);

  assert.throws(() => new BtcDeskAuditLog({ secret: "  " }), /audit secret is required/);
});

test("CSV export quotes fields, filters by time, and checks report totals", () => {
  const orders: ReconciliationInputOrder[] = [
    {
      orderId: "order,\"weird\"\n1",
      status: "paid_out",
      sats: 100_000,
      nightowlUnits: "100000000",
      btcTxid: "btc-1",
      payoutTxid: "pay-1",
      createdAt: 100,
      paidAt: 150,
    },
    {
      orderId: "order-2",
      status: "expired",
      sats: 25_000,
      nightowlUnits: "25000000",
      btcTxid: "btc-2",
      payoutTxid: null,
      refundTxid: "refund-2",
      createdAt: 200,
      paidAt: null,
    },
    {
      orderId: "order-3",
      status: "review_required",
      sats: 10_000,
      nightowlUnits: "10000000",
      btcTxid: null,
      payoutTxid: null,
      reorgHold: true,
      createdAt: 300,
    },
  ];

  const exported = buildReconciliationExport(orders);
  assert.equal(
    exported.csv.split("\n")[0],
    "orderId,status,createdAt,paidAt,btcTxid,sats,nightowlUnits,payoutTxid,refundTxid,reorgHold",
  );
  assert.ok(
    exported.csv.includes(
      "\"order,\"\"weird\"\"\n1\",paid_out,100,150,btc-1,100000,100000000,pay-1,,false",
    ),
  );
  assert.ok(exported.csv.includes("order-2,expired,200,,btc-2,25000,25000000,,refund-2,false"));
  assert.ok(exported.csv.includes("order-3,review_required,300,,,10000,10000000,,,true"));
  assert.deepEqual(exported.checks, { ok: true, mismatches: [] });

  const windowed = buildReconciliationExport(orders, [], { from: 200, to: 250 });
  assert.equal(windowed.report.orderCount, 1);
  assert.ok(windowed.csv.includes("order-2,expired"));
  assert.equal(windowed.csv.includes("order-1"), false);
  assert.equal(windowed.csv.includes("order-3"), false);
  assert.equal(windowed.checks.ok, true);

  const empty = buildReconciliationExport([], []);
  assert.equal(
    empty.csv,
    "orderId,status,createdAt,paidAt,btcTxid,sats,nightowlUnits,payoutTxid,refundTxid,reorgHold\n",
  );
  assert.equal(empty.checks.ok, true);

  // A refund event with no matching order row makes the report and rows disagree.
  const events: BtcDeskEvent[] = [{ at: 400, type: "refund_sent", orderId: null }];
  const mismatch = buildReconciliationExport(orders, events);
  assert.equal(mismatch.report.refunds, 2);
  assert.equal(mismatch.checks.ok, false);
  assert.match(mismatch.checks.mismatches.join("; "), /refunds report 2 rows 1/);
});

async function createPendingState(options: { statePath: string; auditPath: string }) {
  const secret = randomBytes(32).toString("hex");
  const watcher = new MockBtcWatcher();
  let orderCounter = 0;
  let addressCounter = 0;
  const desk = new BtcDesk({
    operatorSecret: secret,
    priceSatsPerNightowl: PRICE,
    maxSatsPerOrder: MAX_SATS,
    watcher,
    payout: async () => ({ txid: "unused" }),
    newOrderId: () => `pending-${++orderCounter}`,
    newBtcAddress: () => `mockbtc1qpending${++addressCounter}`,
    statePath: options.statePath,
    auditPath: options.auditPath,
    allowLegacyAuthForTests: true,
  });
  const address = generateKeyPair().address;
  const orderIds: string[] = [];
  for (const index of [1, 2]) {
    const order = desk.createOrder({
      nightowlAddress: address,
      nightowlUnits: UNIT,
    });
    orderIds.push(order.orderId);
    watcher.record({
      txid: `btc-pending-${index}`,
      address: order.btcAddress,
      sats: order.sats,
      confirmations: order.requiredConfirmations,
    });
    const paid = await desk.checkPayment(order.orderId);
    assert.equal(paid.status, "paid");
  }
  desk.close();

  const stored = JSON.parse(await readFile(options.statePath, "utf8")) as {
    orders: Array<Record<string, unknown>>;
  };
  for (const [index, orderId] of orderIds.entries()) {
    const saved = stored.orders.find((entry) => entry.orderId === orderId)!;
    saved.status = "review_required";
    saved.reorgHold = false;
    saved.paidAt = START;
    saved.payoutAttempt = {
      id: `attempt-${index + 1}`,
      startedAt: START,
      status: "pending",
      txid: null,
    };
  }
  await writeFile(options.statePath, `${JSON.stringify(stored, null, 2)}\n`, "utf8");
  return { secret, orderIds };
}

test("holds view and operator client verify audit, list holds, recover, and export CSV", async () => {
  const directory = await tempDir();
  const statePath = join(directory, "orders.json");
  const auditPath = join(directory, "audit.jsonl");
  const pending = await createPendingState({ statePath, auditPath });

  const watcher = new MockBtcWatcher();
  let nextOrder = 0;
  let nextAddress = 0;
  const server = await startBtcDeskServer({
    host: "127.0.0.1",
    port: 0,
    env: { [OPERATOR_SECRET_ENV]: pending.secret },
    priceSatsPerNightowl: PRICE,
    maxSatsPerOrder: MAX_SATS,
    minConfirmations: 3,
    watcher,
    payout: async (instruction) => ({ txid: `payout-${instruction.orderId}` }),
    newOrderId: () => `order-${++nextOrder}`,
    newBtcAddress: () => `mockbtc1q${++nextAddress}`,
    statePath,
    auditPath,
  });
  const base = `http://127.0.0.1:${server.port}`;
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    [OPERATOR_SECRET_ENV]: pending.secret,
    NIGHTOWL_BTC_DESK_URL: base,
  };
  const runCliRaw = async (...args: string[]) =>
    await execFileAsync(process.execPath, ["src/cli.ts", "btc-desk-operator", ...args], {
      cwd: CHAIN_DIR,
      env,
    });
  try {
    const client = createBtcDeskOperatorClient({ baseUrl: base, secret: pending.secret });

    const holds = await client.holds();
    const holdList = holds.holds as Array<Record<string, unknown>>;
    assert.equal(holdList.length, 2);
    const hold = holdList[0]!;
    assert.equal(hold.orderId, pending.orderIds[0]);
    assert.equal(hold.status, "review_required");
    assert.equal(hold.reorgHold, false);
    assert.equal(hold.btcTxid, "btc-pending-1");
    assert.equal(hold.payoutAttemptId, "attempt-1");
    assert.equal(hold.payoutAttemptStatus, "pending");
    assert.equal(hold.payoutAttemptStartedAt, START);
    assert.equal(hold.expectedPayoutMemo, "nightowl-btc-desk-payout:attempt-1");
    assert.deepEqual(hold.suggestedActions, [
      "confirm_payout",
      "retry_payout",
      "reject",
      "refund",
    ]);
    assert.equal(holdList[1]?.orderId, pending.orderIds[1]);
    assert.equal(holdList[1]?.payoutAttemptId, "attempt-2");
    assert.equal(holdList[1]?.expectedPayoutMemo, "nightowl-btc-desk-payout:attempt-2");

    const cliHolds = JSON.parse((await runCliRaw("holds")).stdout) as {
      holds: Array<Record<string, unknown>>;
    };
    assert.equal(cliHolds.holds.length, 2);

    const verified = await client.verifyAudit();
    assert.equal(verified.ok, true);
    assert.ok((verified.hashedEvents as number) > 0);
    assert.equal(verified.head && typeof verified.head === "object", true);
    const cliVerify = JSON.parse((await runCliRaw("verify-audit")).stdout) as {
      ok: boolean;
    };
    assert.equal(cliVerify.ok, true);

    // recover accepts only the two payout recovery actions.
    await assert.rejects(
      runCliRaw(
        "recover",
        pending.orderIds[0]!,
        "--action",
        "approve_payment",
        "--reason",
        "wrong action",
      ),
      (error: unknown) => {
        const rejected = error as { stderr?: string };
        assert.match(rejected.stderr ?? "", /confirm_payout or retry_payout/);
        return true;
      },
    );

    // recover retry_payout wraps review and moves the first pending attempt back to paid.
    const retried = JSON.parse(
      (
        await runCliRaw(
          "recover",
          pending.orderIds[0]!,
          "--action",
          "retry_payout",
          "--reason",
          "not broadcast",
        )
      ).stdout,
    ) as Record<string, unknown>;
    assert.equal(retried.status, "paid");
    assert.equal(retried.reviewResolution, "payout_retried");
    assert.equal(retried.payoutAttemptStatus, "failed");

    // recover confirm_payout wraps review and confirms the second pending attempt.
    const recovered = JSON.parse(
      (
        await runCliRaw(
          "recover",
          pending.orderIds[1]!,
          "--action",
          "confirm_payout",
          "--reason",
          "matched broadcast memo",
          "--txid",
          "nightowl-manual-tx-1",
        )
      ).stdout,
    ) as Record<string, unknown>;
    assert.equal(recovered.status, "paid_out");
    assert.equal(recovered.payoutTxid, "nightowl-manual-tx-1");
    assert.equal(recovered.payoutAttemptStatus, "confirmed");

    const afterRecover = await client.holds();
    assert.deepEqual(afterRecover.holds, []);
    const verifiedAfter = await client.verifyAudit();
    assert.equal(verifiedAfter.ok, true);
    assert.ok((verifiedAfter.head as { seq: number }).seq > (verified.head as { seq: number }).seq);

    // CSV export through the client and CLI.
    const exported = await client.exportReconciliation();
    assert.match(exported.filename, /\.csv$/);
    assert.match(exported.contentType, /text\/csv/);
    assert.ok(exported.csv.startsWith("orderId,status,createdAt,paidAt,btcTxid,sats,nightowlUnits,payoutTxid,refundTxid,reorgHold\n"));
    assert.ok(exported.csv.includes(`${pending.orderIds[0]},paid,`));
    assert.ok(exported.csv.includes(`${pending.orderIds[1]},paid_out`));

    const csvOut = join(directory, "reconciliation.csv");
    const cliExport = JSON.parse(
      (await runCliRaw("reconciliation", "--format", "csv", "--out", csvOut)).stdout,
    ) as Record<string, unknown>;
    assert.equal(cliExport.file, csvOut);
    assert.equal(await readFile(csvOut, "utf8"), exported.csv);

    const rawCsv = await runCliRaw("reconciliation", "--format", "csv");
    assert.equal(rawCsv.stdout, exported.csv);

    // A report/row mismatch returns HTTP 409 through the client.
    new BtcDeskAuditLog({ path: auditPath, secret: pending.secret }).record(
      "refund_sent",
      null,
    );
    await assert.rejects(
      client.exportReconciliation(),
      (error: unknown) => {
        const chainError = error as { code?: string };
        assert.equal(chainError.code, "reconciliation_mismatch");
        return true;
      },
    );
  } finally {
    await server.stop();
  }
});
