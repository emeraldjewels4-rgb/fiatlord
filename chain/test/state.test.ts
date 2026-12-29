import assert from "node:assert/strict";
import { test } from "node:test";
import { generateKeyPair, sha256Hex } from "../src/crypto.ts";
import { canonicalJson } from "../src/encoding.ts";
import type { JsonValue } from "../src/encoding.ts";
import { State } from "../src/state.ts";
import { createTransaction } from "../src/tx.ts";
import type { Block } from "../src/types.ts";

const ZERO = "0".repeat(64);

function headerFor(miner: string, height = 1): Block["header"] {
  return {
    version: 1,
    chainId: "test",
    height,
    prevHash: ZERO,
    merkleRoot: ZERO,
    stateRoot: ZERO,
    timestamp: Date.now(),
    difficulty: 1,
    nonce: 0,
    miner,
  };
}

test("applies a transfer and pays the miner reward plus fees", () => {
  const sender = generateKeyPair();
  const recipient = generateKeyPair();
  const miner = generateKeyPair();

  const state = State.fromAllocations([{ address: sender.address, amount: "1000000" }]);
  const tx = createTransaction(
    { to: recipient.address, amount: 250_000n, fee: 10_000n, nonce: 0, timestamp: Date.now() },
    sender.privateKey,
  );

  const applied = state.applyBlock({ header: headerFor(miner.address), transactions: [tx] }, 5_000_000_000n);

  assert.equal(applied.fees, 10_000n);
  assert.equal(applied.state.balance(sender.address), 740_000n);
  assert.equal(applied.state.balance(recipient.address), 250_000n);
  assert.equal(applied.state.balance(miner.address), 5_000_010_000n);
  assert.equal(applied.state.nonce(sender.address), 1);
  assert.deepEqual(applied.state.get(sender.address), { balance: 740_000n, nonce: 1 });
  assert.equal(applied.state.totalSupply(), 5_001_000_000n);
  assert.equal(state.balance(sender.address), 1_000_000n, "the original state is untouched");
});

test("rejects a block whose transactions overspend", () => {
  const sender = generateKeyPair();
  const recipient = generateKeyPair();
  const miner = generateKeyPair();

  const state = State.fromAllocations([{ address: sender.address, amount: "1000" }]);
  const tx = createTransaction(
    { to: recipient.address, amount: 2_000n, fee: 0n, nonce: 0, timestamp: Date.now() },
    sender.privateKey,
  );

  assert.throws(
    () => state.applyBlock({ header: headerFor(miner.address), transactions: [tx] }, 1n),
    /insufficient funds/,
  );
});

test("state roots are deterministic and order independent", () => {
  const alice = generateKeyPair();
  const bob = generateKeyPair();

  const one = State.fromAllocations([
    { address: alice.address, amount: "100" },
    { address: bob.address, amount: "250" },
  ]);
  const two = State.fromAllocations([
    { address: bob.address, amount: "250" },
    { address: alice.address, amount: "100" },
  ]);

  assert.equal(one.root(), two.root());
  assert.match(one.root(), /^[0-9a-f]{64}$/);

  two.credit(alice.address, 1n);
  assert.notEqual(one.root(), two.root());
});

test("state root hashes the same canonical bytes as the legacy entry layout", () => {
  const alice = generateKeyPair();
  const bob = generateKeyPair();
  const coinOnly = generateKeyPair();

  const state = State.fromAllocations(
    [
      { address: alice.address, amount: "100" },
      { address: bob.address, amount: "0" },
    ],
    [
      {
        symbol: "ZPC",
        allocations: [
          { address: alice.address, amount: "5" },
          { address: bob.address, amount: "7" },
          { address: coinOnly.address, amount: "9" },
        ],
      },
      { symbol: "AAA", allocations: [{ address: bob.address, amount: "3" }] },
    ],
  );
  state.accounts.set(bob.address, { balance: 250n, nonce: 2 });

  const entries: { address: string; entry: JsonValue }[] = [
    { address: alice.address, entry: [alice.address, "100", 0, [["ZPC", "5"]]] },
    { address: bob.address, entry: [bob.address, "250", 2, [["AAA", "3"], ["ZPC", "7"]]] },
    { address: coinOnly.address, entry: [coinOnly.address, "0", 0, [["ZPC", "9"]]] },
  ];
  entries.sort((a, b) => (a.address < b.address ? -1 : a.address > b.address ? 1 : 0));
  const expected = sha256Hex(canonicalJson(entries.map(({ entry }) => entry)));
  assert.equal(state.root(), expected);
});

test("state root matches canonical JSON when coin symbols need escaping", () => {
  const address = "flEscapedCoinAddress";
  const state = State.fromAllocations(
    [{ address, amount: "42" }],
    [
      { symbol: 'Q"UOTE', allocations: [{ address, amount: "7" }] },
      { symbol: "BACK\\SLASH\nLINE", allocations: [{ address, amount: "8" }] },
      { symbol: "PLAIN", allocations: [{ address, amount: "9" }] },
    ],
  );

  const entries: JsonValue[] = [
    [
      address,
      "42",
      0,
      [
        ["BACK\\SLASH\nLINE", "8"],
        ["PLAIN", "9"],
        ['Q"UOTE', "7"],
      ],
    ],
  ];
  const canonical = canonicalJson(entries);
  assert.ok(canonical.includes('Q\\"UOTE'));
  assert.ok(canonical.includes("BACK\\\\SLASH\\nLINE"));
  assert.equal(state.root(), sha256Hex(canonical));
});

test("state root matches canonical JSON for coin-only accounts", () => {
  const before = "a-coin-only";
  const holder = "m-native-holder";
  const after = "z-coin-only";
  const state = State.fromAllocations(
    [{ address: holder, amount: "10" }],
    [
      {
        symbol: "ZPC",
        allocations: [
          { address: before, amount: "1" },
          { address: holder, amount: "2" },
          { address: after, amount: "3" },
        ],
      },
    ],
  );
  assert.equal(state.accounts.has(before), false);
  assert.equal(state.accounts.has(after), false);

  const entries: JsonValue[] = [
    [before, "0", 0, [["ZPC", "1"]]],
    [holder, "10", 0, [["ZPC", "2"]]],
    [after, "0", 0, [["ZPC", "3"]]],
  ];
  assert.equal(state.root(), sha256Hex(canonicalJson(entries)));
});

test("accounts are ranked by balance and zero balances are not listed as holders", () => {
  const alice = generateKeyPair();
  const bob = generateKeyPair();
  const state = State.fromAllocations([
    { address: alice.address, amount: "100" },
    { address: bob.address, amount: "900" },
  ]);

  const top = state.topAccounts(10);
  assert.equal(top.length, 2);
  assert.equal(top[0]!.address, bob.address);
  assert.equal(top[1]!.address, alice.address);
});

test("applyBlock in place matches copied apply", () => {
  const sender = generateKeyPair();
  const recipient = generateKeyPair();
  const miner = generateKeyPair();
  const makeState = () => State.fromAllocations([{ address: sender.address, amount: "1000000" }]);
  const tx = createTransaction(
    { to: recipient.address, amount: 250_000n, fee: 10_000n, nonce: 0, timestamp: Date.now() },
    sender.privateKey,
  );
  const block: Block = { header: headerFor(miner.address), transactions: [tx] };

  const copied = makeState();
  const copiedApplied = copied.applyBlock(block, 5_000_000_000n);
  const inPlace = makeState();
  const inPlaceApplied = inPlace.applyBlock(block, 5_000_000_000n, null, [], { inPlace: true });

  assert.equal(inPlaceApplied.state, inPlace);
  assert.equal(inPlace.root(), copiedApplied.state.root());
  assert.equal(inPlace.totalSupply(), copiedApplied.state.totalSupply());
  assert.deepEqual(inPlace.get(sender.address), copiedApplied.state.get(sender.address));
});

test("incremental state root cache matches a fresh state after mutations", () => {
  const alice = generateKeyPair();
  const bob = generateKeyPair();
  const coinOnly = generateKeyPair();
  const coinOnlyZ = generateKeyPair();
  const extra = generateKeyPair();
  const state = State.fromAllocations(
    [
      { address: alice.address, amount: "100" },
      { address: bob.address, amount: "50" },
    ],
    [
      {
        symbol: "ZPC",
        allocations: [
          { address: alice.address, amount: "5" },
          { address: bob.address, amount: "7" },
          { address: coinOnly.address, amount: "9" },
          { address: coinOnlyZ.address, amount: "9" },
        ],
      },
      {
        symbol: "AAA",
        allocations: [
          { address: bob.address, amount: "3" },
          { address: coinOnly.address, amount: "4" },
        ],
      },
    ],
  );
  const freshRoot = () => new State(state.accounts, state.coinBalances).root();
  assert.equal(state.root(), freshRoot());

  state.credit(alice.address, 25n);
  assert.equal(state.root(), freshRoot());
  state.creditCoin("ZPC", alice.address, 10n);
  assert.equal(state.root(), freshRoot());
  state.debitCoin("ZPC", coinOnlyZ.address, 9n);
  assert.equal(state.root(), freshRoot());
  state.accounts.set(extra.address, { balance: 11n, nonce: 1 });
  assert.equal(state.root(), freshRoot());
  state.creditCoin("AAA", extra.address, 4n);
  assert.equal(state.root(), freshRoot());
  state.accounts.set(extra.address, { balance: 0n, nonce: 0 });
  assert.equal(state.root(), freshRoot());
  state.accounts.delete(extra.address);
  assert.equal(state.root(), freshRoot());
  state.coinBalances.get("ZPC")!.clear();
  assert.equal(state.root(), freshRoot());
  state.coinBalances.set("NEW", new Map([[alice.address, 42n]]));
  assert.equal(state.root(), freshRoot());
  assert.equal(state.totalSupply(), 175n);

  const child = state.clone();
  child.credit(bob.address, 5n);
  assert.equal(state.root(), freshRoot());
  assert.equal(state.totalSupply(), 175n);
  assert.equal(child.root(), new State(child.accounts, child.coinBalances).root());
  assert.equal(child.totalSupply(), 180n);

  state.accounts.clear();
  assert.equal(state.totalSupply(), 0n);
  assert.equal(state.root(), freshRoot());
});
