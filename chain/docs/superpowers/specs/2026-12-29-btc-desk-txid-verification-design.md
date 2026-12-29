# BTC desk payout and refund transaction check — design

Date: 2026-12-29
Status: implemented in the working tree.

## Intent

Stop `confirm_payout` and `refund` from accepting a wrong, fake, unconfirmed or
unrelated transaction ID. Before the desk changes an order, it reads the
transaction from the chain node and checks the facts that tie it to the order.

This covers the first follow-up from the BTC desk hardening brainstorm:
"Check payout and refund transaction IDs on the node."

## Goals

- `confirm_payout` checks the NIGHTOWL transaction on the NIGHTOWL node.
  The check proves:
  - the ID is 64 hex characters and matches the transaction hash;
  - the transaction is in a block with at least one confirmation;
  - the transaction is native NIGHTOWL, not a genesis coin;
  - the destination is the order's `nightowlAddress`;
  - the amount is the order's exact `nightowlUnits`;
  - the memo is the exact expected payout memo for the order's payout attempt.
- `refund` checks the Bitcoin refund transaction through the read-only
  Electrum endpoint. The check proves:
  - the ID is 64 hex characters and matches the transaction ID;
  - the transaction is in a block with at least one confirmation;
  - the transaction spends the BTC payment output recorded for this order;
  - the transaction has at least one output that does not pay back to the
    order's own BTC address.
- A failed check leaves the order and state file unchanged. It adds one
  failure audit event.
- Mock and direct test desks without a lookup keep the current behavior.
- A server started in real payout mode refuses to start without both lookups.
- No secret, node URL or webhook URL is written to an error or audit event.

## Non-goals

- No proof that a refund output belongs to the buyer. The desk does not store a
  buyer refund address today. This design checks that the refund spends the
  order's payment and leaves the order address. Capturing a buyer refund
  address is a separate follow-up.
- No continuous monitoring of NIGHTOWL payout confirmations after
  `confirm_payout`. The check runs at the time of the action.
- No change to `approve_payment`, `retry_payout`, `reject`, payout execution
  or startup reconciliation.
- No new environment variable or CLI flag. Real payout mode enables the checks
  automatically.
- No new third-party service.

## Current state

- `BtcDesk.resolveReview` in `src/btc-desk.ts` checks that the supplied ID is
  not empty, then saves it. `confirm_payout` stores it as `payoutTxid` and
  `refund` stores it as `refundTxid`. Neither action reads a chain.
- The NIGHTOWL node REST API already serves `GET /api/tx/<txid>`. The reply has
  `hash`, `inChain`, `confirmations`, `height` when confirmed, and `tx` with
  `to`, `amount` (base units as a string), `memo`, `fee`, `from` and optional
  `coin`.
- Payout execution sends the memo `nightowl-btc-desk-payout:<attemptId>`.
  `payoutAttemptMemo` in `src/btc-desk-payout.ts` and
  `src/btc-desk-broadcast.ts` both hard-code the prefix today.
- The read-only Bitcoin watcher checks UTXOs with Electrum. Its client already
  has `transaction(txid)` and `transactionHex(txid)`, but the watcher interface
  only exposes payment observation.
- When a payment has the wrong amount, `checkPayment` puts the order in
  `review_required` and audits `observedSats`, but it does not save the
  observed payment txid or sats on the order. A refund check cannot link that
  payment to the order without that data.
- `BtcDeskServerOptions` has no transaction verifier. `confirm_payout` and
  `refund` are operator-signed review actions in `POST /orders/:id/review`.
- `startBtcDeskServer` already requires a payout broadcast lookup when
  `realPayout` is true. The CLI builds that lookup from `NIGHTOWL_RPC_URL`.

## Approaches

1. **Check in the desk with two read-only lookup hooks (chosen).** Add one
   lookup for NIGHTOWL payout transactions and one for Bitcoin refund
   transactions. The desk owns the matching rules and error codes. Adapters
   parse node and Electrum data into small fact objects. The server enforces
   the check for every signed request, not only for our operator client.
2. Check only in `btc-desk-operator` before it sends the request. This catches
   our CLI typos but any other signed caller can bypass it. Rejected.
3. Check only that the ID exists on the node. This is small, but it accepts a
   transaction to the wrong address, with the wrong amount or memo, or from the
   wrong asset. Rejected.
4. Use the existing full block scan lookup for payout verification. It proves
   coverage but is slow and still does not check destination, amount or memo.
   Rejected. Direct `GET /api/tx/<txid>` gives the fields we need.

## Design

### Lookup interfaces and facts

Add `src/btc-desk-tx-verify.ts` with the interfaces, matching helpers and the
two read-only adapters.

```ts
export interface PayoutTxFacts {
  txid: string;
  inChain: boolean;
  confirmations: number;
  coin: string | null;
  from: string | null;
  to: string | null;
  amount: string | null;
  memo: string | null;
}

export interface PayoutTransactionLookup {
  /** Returns null when the node says the transaction does not exist. */
  getTransaction(txid: string): Promise<PayoutTxFacts | null>;
}

export interface BitcoinTxInputFact {
  txid: string;
  vout: number;
  address: string | null;
  sats: bigint | null;
}

export interface BitcoinTxOutputFact {
  address: string | null;
  sats: bigint;
}

export interface RefundTxFacts {
  txid: string;
  confirmations: number;
  inputs: BitcoinTxInputFact[];
  outputs: BitcoinTxOutputFact[];
}

export interface RefundTransactionLookup {
  /** Returns null when the Bitcoin backend says the transaction does not exist. */
  getTransaction(txid: string): Promise<RefundTxFacts | null>;
}
```

The adapters turn missing or malformed data into a lookup error. The desk
treats any lookup error as "could not prove the transaction" and blocks the
action.

### NIGHTOWL payout lookup

`createRpcPayoutTransactionLookup(options)` accepts `rpcUrl`, optional
`fetchImpl` and `timeoutMs` (default 15 seconds). It uses the same URL checks
and timeout pattern as `src/btc-desk-broadcast.ts`.

It calls `GET <rpcUrl>/api/tx/<txid>` with `accept: application/json`.

- HTTP 404 means the transaction is not found and returns `null`.
- Any other HTTP error, network error, timeout or invalid JSON throws
  `transaction_lookup_failed`.
- A successful reply must have `hash` equal to the requested ID (case
  insensitive), a boolean `inChain`, an integer `confirmations` of 0 or more,
  and an object `tx`. Read `to`, `amount`, `memo` and `coin` as strings or
  `null`. Missing or non-string required fields give a lookup error.
- A transaction in the waiting pool has `inChain: false`. The desk rejects it
  as unconfirmed, not as a lookup error.

### NIGHTOWL payout matching

`confirm_payout` runs these checks in order after the operator signature and
current status checks pass and before any order field changes:

1. `txid` must match `^[0-9a-fA-F]{64}$`. Trim it first. Keep the ID in
   lowercase when it is stored, matching the transaction hash rule.
2. Call the payout lookup. `null` gives `transaction_verification_failed`
   with reason `not_found`. A thrown lookup error gives
   `transaction_lookup_failed` (HTTP 503).
3. `inChain` must be true and `confirmations` must be at least 1. Otherwise
   fail with reason `unconfirmed`.
4. `coin` must be `null`. A set coin means the transaction moved a genesis
   coin, not native NIGHTOWL. Fail with reason `wrong_asset`.
5. `to` must equal the order's `nightowlAddress`. Fail with reason
   `wrong_destination`.
6. `amount` must be a whole base-unit string and its BigInt value must equal
   `order.nightowlUnits`. Fail with reason `wrong_amount`.
7. `memo` must equal `payoutAttemptMemo(order.payoutAttempt.id)`. Fail with
   reason `wrong_memo`.

Use the same memo helper for sending, broadcast lookup and this check. Extract
the memo prefix and helper to one module if needed so the three places cannot
drift.

On success, set `payoutTxid` and the confirmed attempt fields as today, save
state once, then audit `review_resolved` with
`verification: { kind: "payout", confirmations }` and the existing fields.

When no payout lookup is configured, keep the current path unchanged. This
keeps mock desks and existing mock tests working.

### Bitcoin refund lookup

`createElectrumRefundTransactionLookup(options)` accepts the same environment
and endpoint list used by the watcher (`BITCOIN_RPC_URLS`, `BITCOIN_RPC_URL`,
default endpoint), optional `clientOptions`, `timeoutMs` and an injectable
client factory for tests. It tries each endpoint with the watcher timeout and
failover rules.

For a requested ID, it:

1. Calls `blockchain.transaction.get(txid, true)` to read the verbose
   transaction. It checks that the reply is an object with the requested
   `txid`, an integer `confirmations`, an array `vin` and an array `vout`.
2. Reads every output value as exact satoshis, not a floating BTC amount. Use
   a checked decimal conversion with at most 8 decimal places, or the raw
   transaction parser if exact conversion from the backend reply is not
   possible. A value that cannot be proven exact gives a lookup error.
3. Reads each output address from `scriptPubKey.address`, or
   `scriptPubKey.addresses`, or `address`. If no address can be read, keep the
   output with `address: null`; it cannot match an order address and cannot
   count as an external output.
4. For each input in `vin`, resolves the previous transaction with
   `blockchain.transaction.get(input.txid, true)` and reads
   `vout[input.vout]`. This gives the previous output address and satoshis
   used for the funding check. Repeat lookups for the same previous tx in one
   call can share a small local cache. If a previous transaction cannot be
   read or parsed, throw `transaction_lookup_failed`.

An Electrum "not found" error, timeout, broken JSON or missing field is a
lookup error. Return `null` only when the backend gives a clear not-found
answer. A transaction in the waiting pool with `confirmations: 0` returns
facts and fails matching as unconfirmed.

### Refund matching

`refund` runs these checks after the operator signature and current status
checks pass and before any order field changes:

1. `txid` must be 64 hex characters. Trim and lowercase it for storage and
   matching.
2. Find the payment to refund. Use `order.btcTxid` if it is set, otherwise the
   saved observed payment txid. Use `order.observedSats` if set, otherwise
   `order.sats`. If there is no payment txid, fail with
   `transaction_verification_failed` and reason `no_recorded_payment`.
3. Call the refund lookup. `null` gives reason `not_found`. A thrown lookup
   error gives `transaction_lookup_failed` (HTTP 503).
4. Confirmations must be at least 1. Otherwise fail with reason
   `unconfirmed`.
5. At least one input must spend the order's payment output:
   `input.txid` equals the recorded payment txid, the previous output address
   equals `order.btcAddress`, and the previous output satoshis equal the
   recorded payment sats. Fail with reason `wrong_payment_input`.
6. At least one output must have `sats > 0` and an address that is not
   `order.btcAddress`. Fail with reason `no_external_output`. This rejects a
   refund that only pays the desk back.

The desk cannot prove that the external output belongs to the buyer because it
never stores the buyer's refund address. The operator still chooses that
address when building the Bitcoin refund transaction. This limitation goes in
the runbook.

On success, set `refundTxid` and the order state as today, save state once,
then audit `review_resolved` with
`verification: { kind: "refund", confirmations }`.

When no refund lookup is configured, keep the current path unchanged.

### Saving observed BTC payments

To make refund matching work for wrong-amount and late payments, add two
optional fields to an order:

- `observedBtcTxid: string | null`
- `observedSats: number | null`

`checkPayment` saves them whenever it observes a positive BTC payment for the
order address with a non-empty txid, including the wrong-amount, duplicate,
late-payment and reorg review paths. Exact paid orders save the same values
that `btcTxid` and `sats` hold. Old state files load with both fields set to
`null`. The state version stays 1 because the new fields are optional and
older files remain valid. Include both fields in saved state and the order
view when present. Do not save them in the audit event payload except where
existing events already record an observed payment fact.

### Error handling and audit

Add two error codes:

- `transaction_lookup_failed` (HTTP 503): the node or Bitcoin backend could
  not be read, timed out or returned invalid data.
- `transaction_verification_failed` (HTTP 409): the backend answered and the
  transaction does not match the order.

For a verification failure, write one audit event
`transaction_verification_failed` with:

```json
{
  "action": "confirm_payout",
  "reason": "wrong_memo",
  "txid": "<valid 64-hex id when the format passed>"
}
```

Do not write the raw backend reply, node URL, secret or webhook URL. Do not
change order fields or call `saveState` on failure. The operator nonce is
already consumed by the signed request; a retry needs a new nonce.

When a payout or refund lookup is absent, the old error codes and messages stay
the same. Keep the existing status code switch in `src/btc-desk-server.ts` and
add the two new cases.

### Server and CLI wiring

`BtcDeskOptions` adds:

```ts
payoutTransactionLookup?: PayoutTransactionLookup;
refundTransactionLookup?: RefundTransactionLookup;
```

`BtcDeskServerOptions` exposes the same two options and passes them to
`BtcDesk`.

`startBtcDeskServer` checks that both lookups are present when `realPayout` is
true. If either is missing, startup fails with `bad_config` before listening,
matching the current payout broadcast lookup rule.

In `runBtcDeskServer`, when `payoutKey !== ""` (real payout mode), build both
lookups:

- payout lookup from `nightowlRpc`;
- refund lookup from the same Bitcoin environment used by the watcher.

When `payoutKey === ""` (mock mode), pass neither lookup. This keeps current
mock behavior and tests unchanged. No new CLI flag or environment variable is
needed.

## Tests

Add `test/btc-desk-tx-verify.test.ts` and update the real-payout server and
crash tests as needed.

- Payout lookup adapter: request path, 64-hex input, mempool reply, confirmed
  reply, 404, HTTP failure, timeout, bad JSON and missing fields.
- Payout matching: clean confirm, not found, unconfirmed, wrong asset, wrong
  destination, wrong amount, wrong memo, invalid ID, lookup failure. For each
  failure, check that state and the order view did not change and that the
  failure audit event exists.
- Refund lookup adapter: verbose Electrum reply, input previous-output
  resolution, exact satoshi conversion, not found, bad response and endpoint
  failover.
- Refund matching: clean refund, missing recorded payment, not found,
  unconfirmed, wrong payment input, wrong address, wrong sats, output only to
  the order address, lookup failure. Check that state did not change on each
  failure.
- Server: real payout startup fails without either lookup; HTTP 409 for
  verification failures; HTTP 503 for lookup failures; mock server without
  lookups still accepts old fake IDs.
- Regression: existing BTC desk tests, operator client/CLI tests, real payout
  crash recovery test with a fake payout verifier, and the full chain suite.

## Docs

Update `README.md` and `docs/btc-desk-operations.md` to state that:

- real payout mode checks payout and refund IDs before saving them;
- both need at least one confirmation;
- a node or backend failure blocks the action with HTTP 503;
- refund checks prove payment funding and an external output, but do not prove
  the buyer owns the destination address;
- mock mode skips the checks.

## Verification

Run `npm run typecheck` and
`node --test test/btc-desk-*.test.ts test/cli-btc-desk.test.ts`. Run the full
chain suite once after the focused tests pass.

## Calls made in this design

- The desk enforces the checks, not only the operator client.
- Payout and refund both require one confirmation. A transaction in the
  waiting pool is rejected; the operator retries after one block.
- Real payout server startup requires both lookups; mock desks skip them when
  no lookup is set.
- Observed BTC payment txid and sats are saved on the order so wrong-amount
  orders can still pass a refund funding check. State version stays 1 because
  the fields are optional.
- Buyer refund destination ownership is out of scope because the desk does not
  store a buyer refund address.
- The check runs directly against `GET /api/tx/<txid>` for NIGHTOWL and
  Electrum for Bitcoin. No block scan is added for these actions.
