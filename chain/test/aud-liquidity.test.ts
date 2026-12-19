import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  AUD_SETTLEMENT_HISTORY_LIMIT,
  AUD_SETTLEMENT_REFERENCE_INDEX_LIMIT,
  AUD_STATE_FILE,
  AudLiquidityLedger,
  openAudLiquidityLedger,
  parseAudAmount,
  parseAudCents,
} from "../src/aud-liquidity.ts";
import type {
  AudFeeSettlement,
  AudLiquidityState,
  AudSettlementReferenceRecord,
} from "../src/aud-liquidity.ts";

function storedSettlement(id: number, reference: string): AudFeeSettlement {
  return {
    settlementId: `aud-fee-${id}`,
    reference,
    settledAt: "2026-12-19T00:00:00.000Z",
    from: "BTC",
    to: "AUD",
    tradeCents: "100000000",
    basis: "fee-only",
    assessmentOnly: false,
    settled: true,
    fee: {
      status: "collected",
      currency: "AUD",
      basis: "input-market-value",
      rateBps: "316.66",
      tradeCents: "100000000",
      totalCents: "3166600",
      nightowlCents: "1583300",
      loveriverCents: "1583300",
      rounding: "floor-total-cents; odd-cent-to-loveriver",
    },
  };
}

function storedReference(id: number, reference: string): AudSettlementReferenceRecord {
  return {
    settlementId: `aud-fee-${id}`,
    reference,
    settledAt: "2026-12-19T00:00:00.000Z",
    from: "BTC",
    to: "AUD",
    tradeCents: "100000000",
    basis: "fee-only",
    feeTotalCents: "3166600",
    feeNightowlCents: "1583300",
    feeLoveriverCents: "1583300",
  };
}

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

test("move fee settlement collects AUD split buckets without changing backing", async () => {
  const dir = await mkdtemp(join(tmpdir(), "aud-fee-"));
  try {
    const ledger = await openAudLiquidityLedger(dir);
    const initial = ledger.summary();
    assert.deepEqual(initial.feesCollected, {
      currency: "AUD",
      collectedCents: "0",
      nightowlCents: "0",
      loveriverCents: "0",
      settlements: 0,
    });

    const feeOnly = await ledger.settleMoveFee("BTC", "AUD", 95n, "collect-ref-1");
    assert.equal(feeOnly.settlement.settlementId, "aud-fee-1");
    assert.equal(feeOnly.settlement.reference, "collect-ref-1");
    assert.equal(feeOnly.duplicate, false);
    assert.equal(feeOnly.settlement.settled, true);
    assert.equal(feeOnly.settlement.assessmentOnly, false);
    assert.equal(feeOnly.settlement.basis, "fee-only");
    assert.equal(feeOnly.settlement.fee.status, "collected");
    assert.equal(feeOnly.settlement.fee.totalCents, "3");
    assert.equal(feeOnly.settlement.fee.nightowlCents, "1");
    assert.equal(feeOnly.settlement.fee.loveriverCents, "2");
    assert.equal(feeOnly.feesCollected.collectedCents, "3");
    assert.equal(feeOnly.summary.audCents, "0");
    assert.equal(typeof feeOnly.settlement.settledAt, "string");

    await ledger.place(250n);
    const before = ledger.summary();
    const quote = ledger.quoteMove("BTC", "AUD", 100_000_000);
    assert.equal(quote.settled, false);
    assert.equal(quote.fee.status, "assessed-not-collected");
    assert.equal(ledger.summary().feesCollected.collectedCents, "3");

    const settled = await ledger.settleMoveFee("btc", "aud", "100000000", "collect-ref-2");
    assert.equal(settled.settlement.settlementId, "aud-fee-2");
    assert.equal(settled.settlement.reference, "collect-ref-2");
    assert.equal(settled.settlement.from, "BTC");
    assert.equal(settled.settlement.to, "AUD");
    assert.equal(settled.settlement.tradeCents, "100000000");
    assert.equal(settled.settlement.basis, "liquidity-and-fee");
    assert.equal(settled.settlement.fee.status, "collected");
    assert.equal(settled.settlement.fee.totalCents, "3166600");
    assert.equal(settled.settlement.fee.nightowlCents, "1583300");
    assert.equal(settled.settlement.fee.loveriverCents, "1583300");
    assert.deepEqual(settled.feesCollected, {
      currency: "AUD",
      collectedCents: "3166603",
      nightowlCents: "1583301",
      loveriverCents: "1583302",
      settlements: 2,
    });
    assert.equal(settled.summary.audCents, before.audCents);
    assert.equal(settled.summary.reserveCents, before.reserveCents);
    assert.equal(settled.summary.liquidityUnits, before.liquidityUnits);
    assert.equal(settled.summary.placements, before.placements);
    assert.equal(
      BigInt(settled.feesCollected.nightowlCents) + BigInt(settled.feesCollected.loveriverCents),
      BigInt(settled.feesCollected.collectedCents),
    );

    const reopened = await openAudLiquidityLedger(dir);
    assert.equal((await stat(join(dir, AUD_STATE_FILE))).mode & 0o777, 0o600);
    assert.equal(reopened.summary().feesCollected.collectedCents, "3166603");
    assert.equal(reopened.summary().feesCollected.settlements, 2);
    assert.equal(reopened.summary().audCents, "250");
    assert.equal(reopened.quoteMove("BTC", "AUD", 100_000_000).fee.status, "assessed-not-collected");
    assert.equal(reopened.summary().feesCollected.collectedCents, "3166603");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("move fee settlement references are idempotent and persisted in history", async () => {
  const dir = await mkdtemp(join(tmpdir(), "aud-fee-reference-"));
  try {
    const ledger = await openAudLiquidityLedger(dir);
    const first = await ledger.settleMoveFee("BTC", "AUD", "100000000", "bank-ref-001");
    assert.equal(first.duplicate, false);
    assert.equal(first.settlement.reference, "bank-ref-001");
    assert.equal(first.settlement.settlementId, "aud-fee-1");
    assert.equal(first.feesCollected.collectedCents, "3166600");
    assert.equal(first.feesCollected.settlements, 1);
    assert.equal(first.summary.feeSettlementHistory.length, 1);
    assert.equal(first.summary.feeSettlementHistory[0]!.reference, "bank-ref-001");

    const retry = await ledger.settleMoveFee("btc", "aud", 100_000_000, "  bank-ref-001  ");
    assert.equal(retry.duplicate, true);
    assert.deepEqual(retry.settlement, first.settlement);
    assert.equal(retry.feesCollected.collectedCents, "3166600");
    assert.equal(retry.feesCollected.settlements, 1);
    assert.equal(retry.summary.feeSettlementHistory.length, 1);

    await assert.rejects(
      ledger.settleMoveFee("BTC", "AUD", "200000000", "bank-ref-001"),
      (error: any) => error.code === "settlement_reference_conflict",
    );
    assert.equal(ledger.summary().feesCollected.collectedCents, "3166600");

    const concurrent = await Promise.all([
      ledger.settleMoveFee("BTC", "AUD", "100000000", "bank-ref-002"),
      ledger.settleMoveFee("BTC", "AUD", "100000000", "bank-ref-002"),
    ]);
    assert.deepEqual(concurrent.map((result) => result.duplicate), [false, true]);
    assert.equal(ledger.summary().feesCollected.settlements, 2);
    assert.equal(ledger.summary().feesCollected.collectedCents, "6333200");
    assert.equal(ledger.summary().feeSettlementHistory.length, 2);

    const reopened = await openAudLiquidityLedger(dir);
    const history = reopened.summary().feeSettlementHistory;
    assert.equal(history.length, 2);
    assert.equal(history[0]!.reference, "bank-ref-001");
    assert.equal(history[1]!.reference, "bank-ref-002");
    assert.equal(history[1]!.settlementId, "aud-fee-2");

    const retryAfterReopen = await reopened.settleMoveFee("BTC", "AUD", "100000000", "bank-ref-001");
    assert.equal(retryAfterReopen.duplicate, true);
    assert.equal(retryAfterReopen.settlement.settlementId, "aud-fee-1");
    assert.equal(reopened.summary().feesCollected.settlements, 2);
    assert.equal(reopened.summary().feesCollected.collectedCents, "6333200");
    assert.equal(reopened.summary().feeSettlementHistory.length, 2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("fee settlement history is bounded while trimmed references stay idempotent", async () => {
  const dir = await mkdtemp(join(tmpdir(), "aud-fee-bounded-"));
  try {
    const ledger = await openAudLiquidityLedger(dir);
    const total = AUD_SETTLEMENT_HISTORY_LIMIT + 3;
    let firstSettlement: Awaited<ReturnType<AudLiquidityLedger["settleMoveFee"]>>["settlement"] | null = null;
    for (let index = 1; index <= total; index += 1) {
      const result = await ledger.settleMoveFee("BTC", "AUD", "100000000", `bounded-ref-${index}`);
      assert.equal(result.duplicate, false);
      if (index === 1) firstSettlement = result.settlement;
    }
    assert.ok(firstSettlement !== null);

    const summary = ledger.summary();
    assert.equal(summary.feesCollected.settlements, total);
    assert.equal(summary.feeSettlementHistory.length, AUD_SETTLEMENT_HISTORY_LIMIT);
    assert.equal(
      summary.feeSettlementHistory[0]!.settlementId,
      `aud-fee-${total - AUD_SETTLEMENT_HISTORY_LIMIT + 1}`,
    );
    assert.equal(summary.feeSettlementHistory.at(-1)!.settlementId, `aud-fee-${total}`);
    assert.equal(
      summary.feeSettlementHistory.some((record) => record.reference === "bounded-ref-1"),
      false,
    );

    const state = ledger.state;
    assert.equal(state.feeSettlementRecords.length, AUD_SETTLEMENT_HISTORY_LIMIT);
    assert.equal(state.feeSettlementReferences?.length, total - AUD_SETTLEMENT_HISTORY_LIMIT);
    assert.ok(
      (state.feeSettlementReferences?.length ?? 0) <= AUD_SETTLEMENT_REFERENCE_INDEX_LIMIT,
    );
    const saved = JSON.parse(await readFile(join(dir, AUD_STATE_FILE), "utf8"));
    assert.equal(saved.feeSettlementRecords.length, AUD_SETTLEMENT_HISTORY_LIMIT);
    assert.equal(saved.feeSettlementReferences.length, total - AUD_SETTLEMENT_HISTORY_LIMIT);

    const retryEvicted = await ledger.settleMoveFee("btc", "aud", 100_000_000, "bounded-ref-1");
    assert.equal(retryEvicted.duplicate, true);
    assert.deepEqual(retryEvicted.settlement, firstSettlement);
    assert.equal(retryEvicted.feesCollected.settlements, total);
    assert.equal(retryEvicted.feesCollected.collectedCents, "326159800");
    await assert.rejects(
      ledger.settleMoveFee("BTC", "AUD", "200000000", "bounded-ref-1"),
      (error: any) => error.code === "settlement_reference_conflict",
    );
    const retryRetained = await ledger.settleMoveFee(
      "BTC",
      "AUD",
      "100000000",
      `bounded-ref-${total}`,
    );
    assert.equal(retryRetained.duplicate, true);
    assert.equal(retryRetained.settlement.settlementId, `aud-fee-${total}`);

    const reopened = await openAudLiquidityLedger(dir);
    assert.equal(reopened.summary().feeSettlementHistory.length, AUD_SETTLEMENT_HISTORY_LIMIT);
    const retryAfterReopen = await reopened.settleMoveFee("BTC", "AUD", "100000000", "bounded-ref-1");
    assert.equal(retryAfterReopen.duplicate, true);
    assert.deepEqual(retryAfterReopen.settlement, firstSettlement);
    assert.equal(reopened.summary().feesCollected.settlements, total);
    assert.equal(reopened.summary().feesCollected.collectedCents, "326159800");
    assert.equal((await stat(join(dir, AUD_STATE_FILE))).mode & 0o777, 0o600);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("settlement reference index rejects new settlements at the cap without losing old references", async () => {
  const records = Array.from({ length: AUD_SETTLEMENT_HISTORY_LIMIT }, (_, index) =>
    storedSettlement(index + 1, `record-ref-${index + 1}`),
  );
  const references = Array.from(
    { length: AUD_SETTLEMENT_REFERENCE_INDEX_LIMIT - 1 },
    (_, index) => storedReference(records.length + index + 1, `old-ref-${index + 1}`),
  );
  const initial: AudLiquidityState = {
    version: 1,
    audCents: "0",
    placements: 0,
    feeCollectedCents: "0",
    feeNightowlCents: "0",
    feeLoveriverCents: "0",
    feeSettlements: records.length + references.length,
    feeSettlementRecords: records,
    feeSettlementReferences: references,
  };
  const saved: AudLiquidityState[] = [];
  const ledger = new AudLiquidityLedger(initial, async (state) => {
    saved.push(state);
  });

  const accepted = await ledger.settleMoveFee("BTC", "AUD", "100000000", "cap-ref-accepted");
  assert.equal(accepted.duplicate, false);
  assert.equal(accepted.settlement.settlementId, `aud-fee-${records.length + references.length + 1}`);
  assert.equal(accepted.feesCollected.settlements, records.length + references.length + 1);
  assert.equal(accepted.feesCollected.collectedCents, "3166600");
  assert.equal(saved.length, 1);

  const atCap = ledger.state;
  assert.equal(atCap.feeSettlementRecords?.length, AUD_SETTLEMENT_HISTORY_LIMIT);
  assert.equal(atCap.feeSettlementReferences?.length, AUD_SETTLEMENT_REFERENCE_INDEX_LIMIT);
  assert.equal(atCap.feeSettlementReferences?.[0]?.reference, "old-ref-1");
  assert.equal(
    atCap.feeSettlementReferences?.some((record) => record.reference === "record-ref-1"),
    true,
  );
  assert.equal(
    atCap.feeSettlementRecords?.some((record) => record.reference === "cap-ref-accepted"),
    true,
  );
  assert.deepEqual(
    atCap.feeSettlementRecords?.map((record) => record.reference),
    [
      ...records.slice(1).map((record) => record.reference),
      "cap-ref-accepted",
    ],
  );

  await assert.rejects(
    ledger.settleMoveFee("BTC", "AUD", "100000000", "cap-ref-rejected"),
    (error: any) => error.code === "settlement_reference_index_full" && /full/.test(error.message),
  );
  assert.deepEqual(ledger.state, atCap);
  assert.equal(saved.length, 1);
  assert.equal(ledger.state.feeSettlements, records.length + references.length + 1);
  assert.equal(ledger.state.feeCollectedCents, "3166600");

  await assert.rejects(
    ledger.settleMoveFee("BTC", "AUD", "200000000", "record-ref-1"),
    (error: any) => error.code === "settlement_reference_conflict",
  );
  const replayOld = await ledger.settleMoveFee("BTC", "AUD", "100000000", "old-ref-1");
  assert.equal(replayOld.duplicate, true);
  assert.equal(replayOld.settlement.reference, "old-ref-1");
  assert.equal(ledger.state.feeSettlements, records.length + references.length + 1);
  assert.deepEqual(ledger.state, atCap);

  const oversized: AudLiquidityState = {
    ...initial,
    feeSettlements: records.length + AUD_SETTLEMENT_REFERENCE_INDEX_LIMIT + 1,
    feeSettlementReferences: [
      ...references,
      storedReference(records.length + references.length + 1, "extra-ref-1"),
      storedReference(records.length + references.length + 2, "extra-ref-2"),
    ],
  };
  assert.throws(
    () => new AudLiquidityLedger(oversized),
    (error: any) => error.code === "bad_liquidity_state" && /index exceeds/.test(error.message),
  );
});

test("move fee settlement rejects missing or invalid references and zero fees", async () => {
  const ledger = new AudLiquidityLedger();
  await assert.rejects(
    ledger.settleMoveFee("BTC", "AUD", 1n, "zero-ref"),
    (error: any) => error.code === "bad_request" && /zero/.test(error.message),
  );
  for (const reference of [undefined, null, "", "   "]) {
    await assert.rejects(
      ledger.settleMoveFee("BTC", "AUD", 100_000_000, reference),
      (error: any) => error.code === "bad_request" && /reference is required/.test(error.message),
    );
  }
  await assert.rejects(ledger.settleMoveFee("", "AUD", 100_000_000, "asset-ref"), /asset code/);
  await assert.rejects(ledger.settleMoveFee("BTC", "AUD", -1, "amount-ref"), /non-negative/);
  await assert.rejects(ledger.settleMoveFee("BTC", "AUD", 100_000_000, 123), /reference must be a string/);
  await assert.rejects(
    ledger.settleMoveFee("BTC", "AUD", 100_000_000, "x".repeat(201)),
    /200 characters or fewer/,
  );
  assert.equal(ledger.summary().feesCollected.collectedCents, "0");
  assert.equal(ledger.summary().feesCollected.settlements, 0);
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

test("a legacy ledger file loads with zero collected fees and damaged fee state fails closed", async () => {
  const dir = await mkdtemp(join(tmpdir(), "aud-fee-legacy-"));
  try {
    const file = join(dir, AUD_STATE_FILE);
    await writeFile(file, JSON.stringify({ version: 1, audCents: "5", placements: 1 }), "utf8");
    const ledger = await openAudLiquidityLedger(dir);
    assert.equal(ledger.summary().audCents, "5");
    assert.deepEqual(ledger.summary().feesCollected, {
      currency: "AUD",
      collectedCents: "0",
      nightowlCents: "0",
      loveriverCents: "0",
      settlements: 0,
    });
    assert.deepEqual(ledger.summary().feeSettlementHistory, []);

    await writeFile(
      file,
      JSON.stringify({
        version: 1,
        audCents: "5",
        placements: 1,
        feeCollectedCents: "5",
        feeNightowlCents: "2",
        feeLoveriverCents: "3",
        feeSettlements: 1,
      }),
      "utf8",
    );
    const feeLegacy = await openAudLiquidityLedger(dir);
    assert.equal(feeLegacy.summary().feesCollected.collectedCents, "5");
    assert.equal(feeLegacy.summary().feesCollected.settlements, 1);
    assert.deepEqual(feeLegacy.summary().feeSettlementHistory, []);

    await writeFile(
      file,
      JSON.stringify({
        version: 1,
        audCents: "5",
        placements: 1,
        feeCollectedCents: "5",
        feeNightowlCents: "1",
        feeLoveriverCents: "1",
        feeSettlements: 1,
      }),
      "utf8",
    );
    await assert.rejects(openAudLiquidityLedger(dir), /fee split/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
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
