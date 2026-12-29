# BTC desk safety and operations pack — design

Date: 2026-12-29
Status: waiting for operator approval

## Intent

Make the hardened BTC desk safer to operate with real funds and easier to
audit after an incident. The work covers the nine repo follow-ups from the
ranked list. The VPS deploy item stays out until SSH access and real wallet,
RPC and treasury values exist.

## Goals

- Stop a retry from paying twice when the node already has a broadcast.
- Check saved holds and treasury balance before the desk starts work.
- Limit payout loss if the operator secret or treasury key leaks.
- Protect the nonce cache from a second process and from a clock rollback.
- Prove that the audit log was not changed.
- Show open holds and give the operator a safe recovery command.
- Let an outside monitor detect when the desk is down.
- Export reconciliation data for accounting with total checks.
- Cover every state save and broadcast crash point with tests.

## Non-goals

- No VPS deploy, real wallet key, real RPC credential or real payout.
- No new third-party service or hosted database.
- No automatic confirmation of a found broadcast. The operator still confirms.
- No TLS or mTLS work on the HTTP listener.
- No shared nonce cache between two different desk state files.

## Anti-goals

- A failed safety check must not allow a payout to continue. A scan without
  proven block coverage must block retry.
- Logs, state files, errors and heartbeats must not contain secrets, keys,
  signatures or webhook URLs.
- A new option must not change old mock test behavior unless it is configured.

## Approaches

1. **Three testable waves (chosen).** Build a safety pack in three waves:
   money safety, records and recovery, then monitoring. Add small injectable
   seams for node lookup, state writes and timers so tests stay fast.
2. One feature at a time. Safer to review but much slower and repeats edits to
   the same files.
3. Crash safety only. Faster, but leaves out audit integrity, operator
   recovery, velocity limits, CSV export and monitoring.

## Design by item

### 1. Pre-retry broadcast check with proven coverage

A scan of recent transactions is not enough. An old broadcast can fall out of
that window and allow a second payout. The lookup must prove that it covered
every block from the pending attempt start to the current head.

Replace the simple lookup with a small interface in `BtcDeskOptions` and
`BtcDeskServerOptions`:

- `headHeight(): Promise<number>` reads the current node height.
- `scan(attemptId, fromHeight)` reads every block from `fromHeight` through
the current height, checks the parent hash links and checks the mempool. It
  returns either `{ found: true, txid }` or `{ found: false, fromHeight,
  toHeight, headHash }`.

Before saving a pending attempt, `payout` stores `startHeight` from
`headHeight()`. If that fails, it does not send. `scan` starts at the saved
`startHeight`. An old attempt with no `startHeight` starts at height 0. The
RPC builder `createRpcPayoutBroadcastLookup({ rpcUrl, blockBatchSize?,
  fetchImpl? })` uses `GET /api/status`, `GET /api/blocks?from=...&limit=...`
and `GET /api/block/<height>`, plus `GET /api/mempool`. It matches the exact
memo `nightowl-btc-desk-payout:<attemptId>`.

Coverage is proven only when every height from `fromHeight` to `toHeight` is
present, parent hashes link, `toHeight` is at least the current head, and the
head hash matches the node. A missing block, skipped height, short page,
invalid link, RPC error or timeout gives no proof. There is no fixed
"recent" limit that can pass as full coverage.

`resolveReview("retry_payout")` calls `scan` when the order has a pending
attempt:

- Found txid: throw `payout_broadcast_found` (HTTP 409) and name the txid so
  the operator can use `confirm_payout`.
- No proof of coverage: throw `payout_lookup_uncovered` (HTTP 503). Retry stays
  blocked.
- Proven clear: allow the retry.

An audit event `payout_retry_blocked` records the reason and txid. Default:
real payout server startup requires a lookup, either passed in or built by
the CLI from `NIGHTOWL_RPC_URL`. Mock desks keep the old retry path when no
lookup is set. The real crash test passes a lookup and covers both found and
uncovered scan results.

### 2. Startup reconciliation

After state loads, `BtcDesk` runs configured startup checks before the server
listens:

- For each recovered pending attempt, call `payoutBroadcastLookup.scan` from
  its saved `startHeight` (or 0 for an old attempt). If it finds a txid, save
  it on the pending attempt and audit `startup_broadcast_found`. If coverage
  is not proven, throw `startup_reconciliation_failed`.
- If `treasuryBalance` is set, read it. If the read fails, throw
  `startup_treasury_failed`. If the balance is below the sum of NIGHTOWL units
  in pending holds, throw `startup_treasury_short`.

Startup fails closed on these errors. No check runs when the related option
is not configured.

### 3. Payout velocity limits and destination allowlist

Add optional options:

- `allowedNightowlAddresses?: string[]`: every address is validated at startup.
  When set, `createOrder` rejects other addresses with `address_not_allowed`
  (HTTP 400), and `payout` checks again (HTTP 409). An empty list is a config
  error.
- `maxPayoutUnitsPerWindow?: bigint` and `payoutWindowMs?: number`: the window
  defaults to 24 hours. Sum NIGHTOWL units for orders with a pending or
  confirmed attempt started inside the window, plus in-memory reserved units.
  If the new payout would exceed the cap, throw `payout_limit_exceeded`
  (HTTP 409) before saving a pending attempt.

Server env and CLI flags mirror these options. No limit applies when they are
unset.

### 4. Nonce cache lock and clock rollback

`OperatorAuth` locks `<nonceStatePath>.lock` with `acquireStateLock` when the
nonce file is set, and `BtcDesk.close()` releases it. A live other process
fails startup with `state_locked`.

The nonce file moves to version 2 with an `updatedAt` field. Version 1 files
are still read. Writes keep `{ version: 2, updatedAt, nonces }`. On load, if
the current clock is earlier than `updatedAt`, throw `clock_rollback`. The
existing atomic write and in-memory rollback on write failure stay.

### 5. Tamper-evident audit log

A plain hash chain is not enough: anyone with file access could edit an event
and recompute the hashes. Use the operator secret as an HMAC key so a person
with only file access cannot rebuild a valid log.

Derive a separate audit key with
`HMAC-SHA256(operatorSecret, "nightowl-btc-desk/audit-key")`. This keeps audit
entries from being used as operator request signatures. New audit events add
`seq` and `mac`. The MAC is `HMAC-SHA256(auditKey, canonical)` over a fixed
JSON object with the previous `mac`, `seq`, `at`, `type`, `orderId` and
`details`. The first keyed event uses `seq: 1` and a 64-zero previous MAC.
The secret and derived key are never written to the log.

`BtcDeskAuditLog` takes the operator secret and optional previous secrets. On
key rotation, verification accepts the current secret or any previous secret,
using a constant-time compare. The old unhashed prefix is accepted before
the first keyed event. `verifyAuditLog(path, { secret, previousSecrets })`
reads the raw file and returns `{ ok, events, hashedEvents, error? }`. It
fails on a wrong MAC, wrong sequence, missing MAC after the chain starts, or
a malformed line after the chain starts. Anyone without the secret gets a
failed check after any edit, reorder, deletion or appended event.

Tail truncation is covered by the outside anchor in item 7. The anchor is
the `{ seq, mac }` pair stored by an outside monitor, not a file on the desk
host. An attacker with host file access can shorten the local log but cannot
make that match the head the monitor already pinned.

Add `BtcDeskAuditLog.head()` that reads the log and returns `{ seq, mac, ok }`
for the latest keyed event. With no keyed event it returns
`{ seq: 0, mac: "0...0", ok: true }`. If the file is unreadable or the last
line is malformed, `head()` returns the last valid head with `ok: false`.
That lets an outside monitor see a deleted tail on the next heartbeat.

Add operator-only `GET /audit/verify` signed with action `report`, id
`audit-log`; it returns `{ ok, events, hashedEvents, error?, head }` where
`head` is `{ seq, mac }`. Operator client method `verifyAudit()`; CLI command
`btc-desk-operator verify-audit`. Existing `readAuditEvents` still skips bad
lines and returns valid events. A monitor can anchor the head from this
response or from the heartbeat in item 7.

### 6. Holds view and recovery command

`BtcDesk.listHolds()` returns orders in `review_required` or with a reorg
hold, with order id, status, reorg flag, BTC txid, payout txid, attempt id,
attempt status, attempt started time, attempt txid, expected payout memo,
review resolution and suggested actions (`confirm_payout`, `retry_payout`,
`approve_payment`, `reject`, `refund` when allowed).

Add operator-only `GET /holds` signed with action `report`, id `holds`.
Operator client adds `holds()`. CLI adds:

- `btc-desk-operator holds`
- `btc-desk-operator recover <orderId> --action confirm_payout|retry_payout
  --reason <text> [--txid <txid>]`

`recover` wraps the existing review call and rejects actions other than those
two. It does not bypass the retry lookup.

### 7. Dead-man heartbeat and audit head anchor

Add optional `heartbeatUrl`, `heartbeatIntervalMs` (default 30000) and
`heartbeatFetch` to the server. Env names are
`NIGHTOWL_BTC_DESK_HEARTBEAT_URL` and
`NIGHTOWL_BTC_DESK_HEARTBEAT_INTERVAL_MS`. When the URL is set, the server
POSTs JSON on the interval:

```json
{
  "service": "nightowl-btc-desk",
  "status": "ok",
  "at": 1700000000000,
  "paused": false,
  "openHolds": 1,
  "audit": { "seq": 42, "mac": "..." },
  "auditOk": true
}
```

`audit` and `auditOk` come from `BtcDeskAuditLog.head()`. If the log is
corrupt or cannot be read, the heartbeat sends `auditOk: false` and the last
valid head. The payload uses no order addresses or secrets and never logs the
URL.

This heartbeat pin is the outside anchor. The outside monitor stores the last
valid `{ seq, mac }` in its own storage, away from the desk host. It accepts
the first pin only after a valid `GET /audit/verify` result or operator
confirmation; otherwise an already truncated log would become the new
baseline. On each later heartbeat it must alert when heartbeats stop, when
`seq` goes down, when the same `seq` has a different `mac`, or when `auditOk`
is false. That detects a deleted tail event even if the local log still
verifies as a shorter valid chain.

A send failure records audit event `heartbeat_failed` with a generic message.
The timer is unref'ed and stops with the server.

### 8. Reconciliation CSV export

Add `buildReconciliationExport(orders, events, options)` in
`btc-desk-audit.ts`. It returns the existing report, a CSV string and checks.
CSV columns: `orderId`, `status`, `createdAt`, `paidAt`, `btcTxid`, `sats`,
`nightowlUnits`, `payoutTxid`, `refundTxid`, `reorgHold`. Fields with commas,
quotes or newlines are quoted.

Checks recompute sats paid out, NIGHTOWL units paid out, payout count and
refund count from rows, then compare with the report. A mismatch returns
`ok: false` with named mismatches.

Add operator-only `GET /reconciliation/export?format=csv` with `from` and `to`
support. It returns `text/csv` and an attachment filename. If checks fail, it
returns `reconciliation_mismatch` (HTTP 409). Operator client adds
`exportReconciliation(query)`; CLI adds `reconciliation --format csv
[--out <file>]`.

### 9. Crash fault-injection tests

Add an optional `stateWriter` seam to `BtcDeskOptions`, defaulting to
`writeJsonStateFile`. Add tests that make the writer fail at each save point:
order create, pause, pending before send, failed payout save, bad receipt
save, final `paid_out` save, confirm/retry save. Each test checks the saved
state, the in-memory view and the restart result. Keep the real wallet-send
crash test and add a pre-broadcast crash case.

## Rollout waves

1. Money safety: items 1, 2, 3, 4 and 9. This includes state fields for
   attempt txid and version 2 nonce files.
2. Records and recovery: items 5, 6 and 8. This includes audit hash fields and
   new operator routes and commands.
3. Monitoring: item 7.

Docs and CLI help update in each wave. Each wave gets focused tests, then one
full chain suite run before the next wave.

## Calls made by the builder

- Real payouts require a broadcast lookup with proven coverage; mock desks do
  not.
- A scan without proven coverage blocks retry and startup, not only an RPC
  error.
- Startup checks fail closed only when configured.
- Audit chain accepts an old unhashed prefix.
- Velocity cap and allowlist are optional and off by default.
- Audit integrity uses an HMAC key derived from the operator secret, not a
  plain hash. The heartbeat carries the latest audit sequence and MAC as an
  outside anchor, stored by the monitor, so tail truncation is detected.
- Heartbeat sends counts and the audit head only, never order data.
- CSV mismatch returns 409, not a partial file.
