import assert from "node:assert/strict";
import { test } from "node:test";
import { canonicalJson, compactObject } from "../src/encoding.ts";

test("canonical json sorts keys at every level", () => {
  const left = { b: 1, a: { d: [3, 2], c: "x" } };
  const right = { a: { c: "x", d: [3, 2] }, b: 1 };
  assert.equal(canonicalJson(left), canonicalJson(right));
  assert.equal(canonicalJson(left), '{"a":{"c":"x","d":[3,2]},"b":1}');
});

test("canonical json rejects numbers that cannot round trip", () => {
  assert.throws(() => canonicalJson(1.5));
  assert.throws(() => canonicalJson(Number.NaN));
  assert.throws(() => canonicalJson(Number.MAX_SAFE_INTEGER + 2));
});

test("canonical json keeps strings and nulls exact", () => {
  assert.equal(canonicalJson("a\"b"), '"a\\"b"');
  assert.equal(canonicalJson(null), "null");
  assert.equal(canonicalJson([null, true, false]), "[null,true,false]");
});

test("compact object drops undefined fields", () => {
  assert.deepEqual(compactObject({ a: 1, b: undefined }), { a: 1 });
});
