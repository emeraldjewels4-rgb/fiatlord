import assert from "node:assert/strict";
import { test } from "node:test";
import { formatAmount, parseAmount, parseUnits } from "../src/units.ts";

test("parses decimal amounts into integer units", () => {
  assert.equal(parseAmount("1"), 100_000_000n);
  assert.equal(parseAmount("1.5"), 150_000_000n);
  assert.equal(parseAmount("0.00000001"), 1n);
  assert.equal(parseAmount(" 12.00000000 "), 1_200_000_000n);
});

test("rejects more precision than the chain stores", () => {
  assert.throws(() => parseAmount("1.123456789"));
  assert.throws(() => parseAmount("-1"));
  assert.throws(() => parseAmount("two"));
});

test("formats units back without trailing zeros", () => {
  assert.equal(formatAmount(150_000_000n), "1.5");
  assert.equal(formatAmount(1n), "0.00000001");
  assert.equal(formatAmount(100_000_000n), "1");
  assert.equal(formatAmount(0n), "0");
  assert.equal(formatAmount(parseAmount("42.1234")), "42.1234");
});

test("wire amounts must be canonical integer strings", () => {
  assert.equal(parseUnits("0"), 0n);
  assert.throws(() => parseUnits("01"));
  assert.throws(() => parseUnits("1.5"));
  assert.throws(() => parseUnits(5 as unknown as string));
});
