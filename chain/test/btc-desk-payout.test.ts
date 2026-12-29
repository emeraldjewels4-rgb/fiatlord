import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  createCliNightowlPayout,
  createRpcTreasuryBalance,
  parseWalletSendTxid,
  payoutAttemptMemo,
} from "../src/btc-desk-payout.ts";
import { generateKeyPair } from "../src/crypto.ts";
import { ChainError } from "../src/errors.ts";
import { NIGHTOWL_FORK_HEIGHT } from "../src/nightowl-fork.ts";
import { UNIT } from "../src/units.ts";
import { createWallet } from "../src/wallet.ts";
import { stubNode, type Broadcast } from "./stub-node.ts";

const TXID = "a".repeat(64);

function expectChainError(error: unknown, code: string, message: RegExp): true {
  assert.ok(error instanceof ChainError);
  assert.equal(error.code, code);
  assert.match(error.message, message);
  return true;
}

test("CLI payout sends the exact decimal amount and parses the tx line", async () => {
  const calls: Array<{ command: string; args: string[]; cwd: string; timeoutMs: number }> = [];
  const payout = createCliNightowlPayout({
    keyPath: "/keys/treasury.json",
    rpcUrl: "http://127.0.0.1:8545/",
    configPath: "/etc/node.json",
    nodeBin: "/usr/bin/node",
    timeoutMs: 1234,
    runner: async (command, args, options) => {
      calls.push({ command, args, cwd: options.cwd, timeoutMs: options.timeoutMs });
      return {
        stdout: `from         flsender\nto           flbuyer\namount       1.5 NIGHTOWL\ntx           ${TXID}\nstatus       accepted\n`,
        stderr: "",
      };
    },
  });

  const receipt = await payout({ orderId: "order-1", to: "flbuyer", units: UNIT + UNIT / 2n }, { attemptId: "attempt-1" });
  assert.deepEqual(receipt, { txid: TXID });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.command, "/usr/bin/node");
  assert.ok(calls[0]!.args[0]!.endsWith("src/cli.ts"));
  assert.deepEqual(calls[0]!.args.slice(1, 4), ["wallet", "send", "--key"]);
  assert.ok(calls[0]!.args.includes("/keys/treasury.json"));
  assert.ok(calls[0]!.args.includes("--to"));
  assert.ok(calls[0]!.args.includes("flbuyer"));
  assert.ok(calls[0]!.args.includes("--amount"));
  assert.equal(calls[0]!.args[calls[0]!.args.indexOf("--amount") + 1], "1.5");
  assert.equal(calls[0]!.args[calls[0]!.args.indexOf("--rpc") + 1], "http://127.0.0.1:8545");
  assert.equal(calls[0]!.args[calls[0]!.args.indexOf("--memo") + 1], "nightowl-btc-desk-payout:attempt-1");
  assert.equal(calls[0]!.args[calls[0]!.args.indexOf("--config") + 1], "/etc/node.json");
  assert.equal(calls[0]!.args.includes("/keys/treasury.json"), true);
  assert.equal(calls[0]!.timeoutMs, 1234);
  assert.match(calls[0]!.cwd, /chain$/);
});

test("real CLI payout with --memo stores the attempt memo in the broadcast transaction", async () => {
  const directory = await mkdtemp(join(tmpdir(), "nightowl-btc-desk-payout-"));
  const broadcast: Broadcast[] = [];
  const node = await stubNode(NIGHTOWL_FORK_HEIGHT - 1, broadcast);
  try {
    const keyPath = join(directory, "treasury.json");
    await writeFile(keyPath, JSON.stringify(createWallet()));
    const recipient = generateKeyPair().address;
    // No fake runner: this runs the real `wallet send` command against the stub node.
    const payout = createCliNightowlPayout({ keyPath, rpcUrl: node.base });
    const attemptId = "attempt-real-cli-1";
    const receipt = await payout(
      { orderId: "order-real-cli-1", to: recipient, units: UNIT },
      { attemptId },
    );

    assert.equal(broadcast.length, 1);
    const tx = broadcast[0]!;
    assert.equal(tx.to, recipient);
    assert.equal(tx.amount, UNIT.toString());
    assert.equal(tx.memo, `nightowl-btc-desk-payout:${attemptId}`);
    assert.equal(receipt.txid, "ab".repeat(32));
  } finally {
    await node.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("CLI payout omits the memo without an attempt id and rejects invalid or oversized ids", async () => {
  const calls: string[][] = [];
  const payout = createCliNightowlPayout({
    keyPath: "/keys/treasury.json",
    rpcUrl: "http://127.0.0.1:8545",
    runner: async (_command, args) => {
      calls.push(args);
      return { stdout: `tx ${TXID}\n`, stderr: "" };
    },
  });
  await payout({ orderId: "order-1", to: "flbuyer", units: UNIT });
  assert.equal(calls[0]!.includes("--memo"), false);

  const longId = "a".repeat(250);
  assert.throws(
    () => payoutAttemptMemo(longId),
    (error: unknown) => expectChainError(error, "bad_config", /256 bytes/),
  );
  await assert.rejects(
    payout({ orderId: "order-1", to: "flbuyer", units: UNIT }, { attemptId: longId }),
    (error: unknown) => expectChainError(error, "bad_config", /256 bytes/),
  );
  await assert.rejects(
    payout({ orderId: "order-1", to: "flbuyer", units: UNIT }, { attemptId: "   " }),
    (error: unknown) => expectChainError(error, "bad_config", /attemptId/),
  );
  assert.equal(calls.length, 1, "an invalid attempt id must not call wallet send");
});

test("CLI payout refuses bad amounts and reports runner failures without key contents", async () => {
  const runnerError = async () => {
    throw new ChainError("NIGHTOWL wallet send failed: insufficient funds", "payout_failed");
  };
  const payout = createCliNightowlPayout({
    keyPath: "wallet.json",
    rpcUrl: "http://127.0.0.1:8545",
    runner: runnerError,
  });
  await assert.rejects(
    payout({ orderId: "order-1", to: "flbuyer", units: 0n }),
    (error: unknown) => expectChainError(error, "bad_amount", /greater than zero/),
  );
  await assert.rejects(
    payout({ orderId: "order-1", to: "flbuyer", units: UNIT }),
    (error: unknown) => expectChainError(error, "payout_failed", /insufficient funds/),
  );
  assert.throws(
    () => createCliNightowlPayout({ keyPath: "", rpcUrl: "http://127.0.0.1:8545" }),
    (error: unknown) => expectChainError(error, "bad_config", /keyPath/),
  );
});

test("wallet send txid parser reads the tx line and rejects missing output", () => {
  assert.equal(parseWalletSendTxid(`tx           ${TXID}\n`), TXID);
  assert.equal(parseWalletSendTxid(`from flsender\ntx ${TXID.toUpperCase()}\n`), TXID);
  assert.throws(
    () => parseWalletSendTxid("no hash here"),
    (error: unknown) => expectChainError(error, "bad_payout_receipt", /transaction id/),
  );
  assert.throws(
    () => parseWalletSendTxid("   "),
    (error: unknown) => expectChainError(error, "bad_payout_receipt", /no output/),
  );
});

test("treasury balance reads the exact address account from RPC", async () => {
  const urls: string[] = [];
  const fetchImpl = (async (input: string | URL | Request) => {
    urls.push(String(input));
    return new Response(JSON.stringify({ balance: "123456789012345" }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  const balance = createRpcTreasuryBalance({
    rpcUrl: "http://127.0.0.1:8545/",
    address: "fltreasury",
    fetchImpl,
  });
  assert.equal(await balance(), 123456789012345n);
  assert.deepEqual(urls, ["http://127.0.0.1:8545/api/account/fltreasury"]);
});

test("treasury balance fails closed on HTTP, JSON and bad balance data", async () => {
  const cases: Array<{ status: number; body: string; message: RegExp }> = [
    { status: 500, body: "{}", message: /HTTP 500/ },
    { status: 200, body: "not json", message: /not JSON/ },
    { status: 200, body: JSON.stringify({ balance: "-1" }), message: /base-unit string/ },
    { status: 200, body: JSON.stringify({}), message: /base-unit string/ },
  ];
  for (const entry of cases) {
    const balance = createRpcTreasuryBalance({
      rpcUrl: "http://127.0.0.1:8545",
      address: "fltreasury",
      fetchImpl: (async () =>
        new Response(entry.body, {
          status: entry.status,
          headers: { "content-type": "application/json" },
        })) as typeof fetch,
    });
    await assert.rejects(
      balance(),
      (error: unknown) => expectChainError(error, "treasury_balance_failed", entry.message),
    );
  }
  const down = createRpcTreasuryBalance({
    rpcUrl: "http://127.0.0.1:8545",
    address: "fltreasury",
    fetchImpl: (async () => {
      throw new Error("connection refused");
    }) as typeof fetch,
  });
  await assert.rejects(
    down(),
    (error: unknown) => expectChainError(error, "treasury_balance_failed", /connection refused/),
  );
});
