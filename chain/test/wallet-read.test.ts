import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createWallet, readWallet } from "../src/wallet.ts";

test("wallet errors omit malformed JSON content", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "wallet-json-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "wallet.json");
  writeFileSync(path, 'SECRET_TEST_MARKER {"privateKey":', { mode: 0o600 });
  assert.throws(() => readWallet(path), { code: "wallet_unreadable", message: `cannot read wallet ${path} as JSON` });
});

test("stored public key must match when present", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "wallet-key-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "wallet.json");
  const wallet = createWallet();
  for (const publicKey of [createWallet().publicKey, null, "", 42]) {
    writeFileSync(path, JSON.stringify({ ...wallet, publicKey }), { mode: 0o600 });
    assert.throws(() => readWallet(path), { code: "wallet_invalid" });
  }
  for (const publicKey of [undefined, wallet.publicKey, wallet.publicKey.toUpperCase()]) {
    writeFileSync(path, JSON.stringify({ ...wallet, publicKey }), { mode: 0o600 });
    assert.equal(readWallet(path).publicKey, wallet.publicKey);
  }
});
