import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { OPERATOR_SECRET_ENV, MockBtcWatcher } from "../src/btc-desk.ts";
import { createBtcDeskOperatorClient } from "../src/btc-desk-operator.ts";
import { startBtcDeskServer } from "../src/btc-desk-server.ts";
import type { BtcDeskServerOptions } from "../src/btc-desk-server.ts";
import { generateKeyPair } from "../src/crypto.ts";
import { ChainError } from "../src/errors.ts";
import { UNIT } from "../src/units.ts";
import { tempDir } from "./helpers.ts";

const execFileAsync = promisify(execFile);
const CHAIN_DIR = fileURLToPath(new URL("..", import.meta.url));
const PRICE = 100_000n;
const MAX_SATS = 150_000;
const START = 1_700_000_000_000;

async function startDesk(options: { statePath?: string; auditPath?: string } = {}) {
  const secret = randomBytes(32).toString("hex");
  const watcher = new MockBtcWatcher();
  let nextOrder = 0;
  let nextAddress = 0;
  const serverOptions: BtcDeskServerOptions = {
    host: "127.0.0.1",
    port: 0,
    env: { [OPERATOR_SECRET_ENV]: secret },
    priceSatsPerNightowl: PRICE,
    maxSatsPerOrder: MAX_SATS,
    minConfirmations: 3,
    watcher,
    payout: async (instruction) => ({ txid: `payout-${instruction.orderId}` }),
    newOrderId: () => `order-${++nextOrder}`,
    newBtcAddress: () => `mockbtc1qop${++nextAddress}`,
    statePath: options.statePath,
    auditPath: options.auditPath,
  };
  const server = await startBtcDeskServer(serverOptions);
  const address = generateKeyPair().address;
  const base = `http://127.0.0.1:${server.port}`;
  const quote = async (): Promise<{ orderId: string; btcAddress: string; sats: number }> => {
    const response = await fetch(`${base}/quote`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ nightowlAddress: address, nightowlUnits: UNIT.toString() }),
    });
    assert.equal(response.status, 200);
    return (await response.json()) as { orderId: string; btcAddress: string; sats: number };
  };
  return { server, base, secret, watcher, quote };
}

function expectChainError(error: unknown, code: string, message: RegExp): true {
  assert.ok(error instanceof ChainError);
  assert.equal(error.code, code);
  assert.match(error.message, message);
  return true;
}

test("operator client signs payout, review, refund, pause, resume and reconciliation", async () => {
  const directory = await tempDir();
  const auditPath = join(directory, "audit.jsonl");
  const desk = await startDesk({ auditPath });
  try {
    const client = createBtcDeskOperatorClient({ baseUrl: desk.base, secret: desk.secret });

    // Payout a paid order.
    const paidQuote = await desk.quote();
    desk.watcher.record({
      txid: "btc-op-paid-1",
      address: paidQuote.btcAddress,
      sats: paidQuote.sats,
      confirmations: 3,
    });
    const paidOrder = await fetch(`${desk.base}/orders/${paidQuote.orderId}`);
    assert.equal(((await paidOrder.json()) as { status: string }).status, "paid");
    const payout = await client.payout(paidQuote.orderId);
    assert.equal(payout.status, "paid_out");
    assert.equal(payout.txid, `payout-${paidQuote.orderId}`);

    // Review a wrong-amount order and reject it.
    const wrongQuote = await desk.quote();
    desk.watcher.record({
      txid: "btc-op-wrong-1",
      address: wrongQuote.btcAddress,
      sats: wrongQuote.sats - 1,
      confirmations: 3,
    });
    const wrongOrder = await fetch(`${desk.base}/orders/${wrongQuote.orderId}`);
    assert.equal(((await wrongOrder.json()) as { status: string }).status, "review_required");
    const rejected = await client.review(wrongQuote.orderId, {
      action: "reject",
      reason: "buyer underpaid",
    });
    assert.equal(rejected.status, "expired");
    assert.equal(rejected.reviewResolution, "rejected");

    // Refund a paid order through the refund shortcut.
    const refundQuote = await desk.quote();
    desk.watcher.record({
      txid: "btc-op-refund-1",
      address: refundQuote.btcAddress,
      sats: refundQuote.sats + 1,
      confirmations: 3,
    });
    await fetch(`${desk.base}/orders/${refundQuote.orderId}`);
    const refunded = await client.refund(refundQuote.orderId, {
      reason: "buyer overpaid",
      txid: "btc-refund-op-1",
    });
    assert.equal(refunded.status, "expired");
    assert.equal(refunded.refundTxid, "btc-refund-op-1");
    assert.equal(refunded.reviewResolution, "refunded");

    // Pause, resume and reconciliation.
    const paused = await client.pause("maintenance window");
    assert.equal(paused.paused, true);
    assert.equal(paused.reason, "maintenance window");
    const resumed = await client.resume();
    assert.equal(resumed.paused, false);
    const report = await client.reconciliation();
    assert.equal(report.orderCount, 3);
    assert.equal(report.payouts, 1);
    assert.equal(report.refunds, 1);
    const windowed = await client.reconciliation({ from: START - 1, to: Date.now() + 60_000 });
    assert.equal(windowed.orderCount, 3);
    assert.equal(windowed.events, report.events);

    const auditText = await readFile(auditPath, "utf8");
    assert.equal(auditText.includes(desk.secret), false, "the secret must not be in the audit log");
    const events = desk.server.desk.readAuditEvents();
    assert.ok(events.some((event) => event.type === "payout_confirmed"));
    assert.ok(events.some((event) => event.type === "review_resolved"));
    assert.ok(events.some((event) => event.type === "payouts_paused"));
    assert.ok(events.some((event) => event.type === "payouts_resumed"));
  } finally {
    await desk.server.stop();
  }
});

test("btc-desk-operator CLI works end to end without hand-signed HTTP", async () => {
  const directory = await tempDir();
  const desk = await startDesk({ auditPath: join(directory, "cli-audit.jsonl") });
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    [OPERATOR_SECRET_ENV]: desk.secret,
    NIGHTOWL_BTC_DESK_URL: desk.base,
  };
  const runCli = async (...args: string[]) => {
    const result = await execFileAsync(process.execPath, ["src/cli.ts", "btc-desk-operator", ...args], {
      cwd: CHAIN_DIR,
      env,
    });
    assert.equal(result.stdout.includes(desk.secret), false, "the CLI must not print the secret");
    assert.equal(result.stderr.includes(desk.secret), false, "the CLI must not log the secret");
    return JSON.parse(result.stdout) as Record<string, unknown>;
  };
  try {
    const paidQuote = await desk.quote();
    desk.watcher.record({
      txid: "btc-cli-paid-1",
      address: paidQuote.btcAddress,
      sats: paidQuote.sats,
      confirmations: 3,
    });
    await fetch(`${desk.base}/orders/${paidQuote.orderId}`);
    const payout = await runCli("payout", paidQuote.orderId);
    assert.equal(payout.status, "paid_out");

    const reviewQuote = await desk.quote();
    desk.watcher.record({
      txid: "btc-cli-refund-1",
      address: reviewQuote.btcAddress,
      sats: 1,
      confirmations: 3,
    });
    await fetch(`${desk.base}/orders/${reviewQuote.orderId}`);
    const refunded = await runCli(
      "refund",
      reviewQuote.orderId,
      "--reason",
      "buyer underpaid",
      "--txid",
      "btc-cli-refund-tx",
    );
    assert.equal(refunded.status, "expired");
    assert.equal(refunded.refundTxid, "btc-cli-refund-tx");

    const paused = await runCli("pause", "--reason", "maintenance");
    assert.equal(paused.paused, true);
    const resumed = await runCli("resume");
    assert.equal(resumed.paused, false);

    const report = await runCli("reconciliation");
    assert.equal(report.orderCount, 2);
    assert.equal(report.payouts, 1);
    assert.equal(report.refunds, 1);

    const help = await execFileAsync(process.execPath, ["src/cli.ts", "--help"], { cwd: CHAIN_DIR, env });
    assert.match(help.stdout, /^  btc-desk-operator\s/m);
    assert.match(help.stdout, /btc-desk-operator payout <orderId>/);
    assert.match(help.stdout, /btc-desk-operator review <orderId> --action/);
  } finally {
    await desk.server.stop();
  }
});

test("operator client and CLI fail closed on missing or wrong values", async () => {
  const desk = await startDesk();
  try {
    const wrong = createBtcDeskOperatorClient({
      baseUrl: desk.base,
      secret: randomBytes(32).toString("hex"),
    });
    await assert.rejects(
      wrong.pause("test"),
      (error: unknown) => expectChainError(error, "invalid_operator_authorization", /operator/),
    );

    const client = createBtcDeskOperatorClient({ baseUrl: desk.base, secret: desk.secret });
    await assert.rejects(
      client.review("order-x", { action: "nope" as never, reason: "x" }),
      (error: unknown) => expectChainError(error, "bad_request", /unknown review action/),
    );
    await assert.rejects(
      client.review("order-x", { action: "reject", reason: "  " }),
      (error: unknown) => expectChainError(error, "bad_request", /review reason/),
    );
    await assert.rejects(
      client.refund("order-x", { reason: "x", txid: " " }),
      (error: unknown) => expectChainError(error, "bad_request", /refund transaction id/),
    );
    await assert.rejects(
      client.reconciliation({ from: -1 }),
      (error: unknown) => expectChainError(error, "bad_request", /from/),
    );
    assert.throws(
      () => createBtcDeskOperatorClient({ baseUrl: "ftp://desk", secret: desk.secret }),
      (error: unknown) => expectChainError(error, "bad_config", /http/),
    );

    const env: NodeJS.ProcessEnv = { ...process.env };
    delete env[OPERATOR_SECRET_ENV];
    await assert.rejects(
      execFileAsync(process.execPath, ["src/cli.ts", "btc-desk-operator", "payout", "order-1"], {
        cwd: CHAIN_DIR,
        env,
      }),
      (error: unknown) => {
        const rejected = error as { stderr?: string };
        assert.match(rejected.stderr ?? "", /NIGHTOWL_BTC_DESK_OPERATOR_SECRET is required/);
        return true;
      },
    );
  } finally {
    await desk.server.stop();
  }
});
