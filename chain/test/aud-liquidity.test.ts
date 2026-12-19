import assert from "node:assert/strict";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  AUD_STATE_FILE,
  AudLiquidityLedger,
  openAudLiquidityLedger,
  parseAudAmount,
  parseAudCents,
} from "../src/aud-liquidity.ts";

test("one AUD backs one reserve AUD and adds two billion liquidity units", async () => {
  const ledger = new AudLiquidityLedger();
  const empty = ledger.summary();
  assert.equal(empty.asset, "AUD");
  assert.equal(empty.external, true);
  assert.equal(empty.issued, false);
  assert.equal(empty.backing, "1:1");
  assert.equal(empty.audCents, "0");
  assert.equal(empty.reserveCents, "0");
  assert.equal(empty.liquidityUnits, "0");
  assert.equal(empty.liquidityUnitsPerAud, "2000000000");
  assert.equal(empty.moveQuote.assessmentOnly, true);
  assert.equal(empty.moveQuote.settled, false);
  assert.equal(empty.moveQuote.feeOnlyWithoutLiquidity, true);
  assert.equal(empty.moveQuote.requiresLiquidity, false);
  assert.equal(empty.moveQuote.requiresFee, true);
  assert.equal(empty.moveQuote.feeRateBps, "316.66");

  const first = await ledger.place(100n);
  assert.equal(first.placement.audCents, "100");
  assert.equal(first.placement.reserveCents, "100");
  assert.equal(first.placement.liquidityUnits, "2000000000");
  assert.equal(first.summary.audCents, "100");
  assert.equal(first.summary.reserveCents, "100");
  assert.equal(first.summary.liquidityUnits, "2000000000");
  assert.equal(first.summary.placements, 1);

  const second = await ledger.place("250");
  assert.equal(second.summary.audCents, "350");
  assert.equal(second.summary.reserveCents, "350");
  assert.equal(second.summary.liquidityUnits, "7000000000");
  assert.equal(second.summary.placements, 2);
});

test("move quotes assess liquidity and fee without moving funds", async () => {
  const ledger = new AudLiquidityLedger();
  const withoutLiquidity = ledger.quoteMove("aud", "btc", "100000000");
  assert.equal(withoutLiquidity.quote, true);
  assert.equal(withoutLiquidity.assessmentOnly, true);
  assert.equal(withoutLiquidity.settled, false);
  assert.equal(withoutLiquidity.basis, "fee-only");
  assert.equal(withoutLiquidity.requiresLiquidity, false);
  assert.equal(withoutLiquidity.requiresFee, true);
  assert.equal(withoutLiquidity.liquidityUnitsAvailable, "0");
  assert.equal(withoutLiquidity.fee.rateBps, "316.66");
  assert.equal(withoutLiquidity.fee.totalCents, "3166600");
  assert.equal(withoutLiquidity.fee.status, "assessed-not-collected");
  assert.equal(ledger.state.audCents, "0");
  assert.equal(ledger.state.placements, 0);

  await ledger.place(100n);
  const withLiquidity = ledger.quoteMove("BTC", "AUD", 100_000_000);
  assert.equal(withLiquidity.quote, true);
  assert.equal(withLiquidity.assessmentOnly, true);
  assert.equal(withLiquidity.settled, false);
  assert.equal(withLiquidity.basis, "liquidity-and-fee");
  assert.equal(withLiquidity.requiresLiquidity, false);
  assert.equal(withLiquidity.liquidityUnitsAvailable, "2000000000");
  assert.equal(withLiquidity.fee.totalCents, "3166600");
  assert.equal(ledger.state.audCents, "100");
  assert.equal(ledger.state.placements, 1);
});

test("AUD input parsers accept only non-negative cent amounts", () => {
  assert.equal(parseAudCents("123"), 123n);
  assert.equal(parseAudCents(5), 5n);
  assert.equal(parseAudCents(0n), 0n);
  assert.throws(() => parseAudCents(-1), /non-negative/);
  assert.throws(() => parseAudCents(1.5), /non-negative/);
  assert.throws(() => parseAudCents("1.00"), /non-negative/);

  assert.equal(parseAudAmount("1"), 100n);
  assert.equal(parseAudAmount("1.5"), 150n);
  assert.equal(parseAudAmount("0.01"), 1n);
  assert.equal(parseAudAmount("12.34"), 1234n);
  assert.throws(() => parseAudAmount("1.234"), /decimal string/);
  assert.throws(() => parseAudAmount("abc"), /decimal string/);
  assert.throws(() => parseAudAmount(1), /decimal string/);

  const ledger = new AudLiquidityLedger();
  assert.throws(() => ledger.quoteMove("", "BTC", 1), /asset code/);
  assert.throws(() => ledger.quoteMove("AUD", "BTC", -1), /non-negative/);
});

test("the AUD liquidity ledger persists across restarts and fails closed on damage", async () => {
  const dir = await mkdtemp(join(tmpdir(), "aud-liquidity-"));
  try {
    const ledger = await openAudLiquidityLedger(dir);
    await ledger.place(250n);
    const file = join(dir, AUD_STATE_FILE);
    assert.equal((await stat(file)).mode & 0o777, 0o600);

    const reopened = await openAudLiquidityLedger(dir);
    const summary = reopened.summary();
    assert.equal(summary.audCents, "250");
    assert.equal(summary.reserveCents, "250");
    assert.equal(summary.liquidityUnits, "5000000000");
    assert.equal(summary.placements, 1);

    await writeFile(file, "{not json\n", "utf8");
    await assert.rejects(
      openAudLiquidityLedger(dir),
      (error: unknown) => error instanceof Error && /AUD liquidity state/.test(error.message),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
