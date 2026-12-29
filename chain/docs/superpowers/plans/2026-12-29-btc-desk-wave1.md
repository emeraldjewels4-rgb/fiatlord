# BTC desk Wave 1 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Implement the Wave 1 money-safety items from the approved design.

**Architecture:** Add a broadcast-lookup interface plus a proof-checking node RPC implementation. Extend `BtcDesk` options, state, review flow and startup with fail-closed checks. Keep mock defaults unchanged unless an option is set.

**Tech Stack:** TypeScript, Node test runner, existing BTC desk modules.

**Spec:** `chain/docs/superpowers/specs/2026-12-29-btc-desk-safety-ops-design.md`

## Global Constraints

- Never store secrets, keys, signatures or webhook URLs in state, logs or errors.
- A failed or uncovered lookup must block retry and startup.
- Unrelated dirty files stay untouched.
- No commitments unless requested.

## Review Focus

- A scan that skips or misses a block must never count as clear.
- A retry on a pending attempt with no saved start height scans from height 0.
- Concurrent payouts must not bypass the window cap.
- A failed state write must not leave a false in-memory paid or pending state.
- A nonce file lock from another live process blocks startup.

## Tasks

- [ ] **Task 1: Broadcast lookup with proof.** Create `chain/src/btc-desk-broadcast.ts` with `PayoutBroadcastLookup`, scan result types and `createRpcPayoutBroadcastLookup`. Add tests for found-in-block, found-in-mempool, clear proof, missing block, broken parent hash, head mismatch and RPC failure.
- [ ] **Task 2: Desk retry and startup checks.** Add `startHeight` to payout attempts, lookup option, async `resolveReview`, pre-broadcast `headHeight`, retry scan, `reconcileStartup`, and treasury startup checks. Add tests for found, uncovered, clear retry, startup found and startup failures.
- [ ] **Task 3: Limits and allowlist.** Add `allowedNightowlAddresses`, `maxPayoutUnitsPerWindow`, `payoutWindowMs` to desk and server options, env and CLI help. Add tests for allowed, blocked address, cap, window reset and concurrent reservations.
- [ ] **Task 4: Nonce lock and clock rollback.** Lock `<nonceStatePath>.lock`, release it on close, write nonce file version 2 with `updatedAt`, accept version 1, reject clock rollback. Add tests for lock conflict, rollback and old file load.
- [ ] **Task 5: State writer seam and fault tests.** Add `stateWriter` seam and rollback on failed saves. Add crash tests for create, pause, pre-send, failed send, bad receipt, final paid-out save and confirm/retry saves. Update the real wallet-send crash test with a lookup. Update README and runbook.

**Verification:** `cd chain && npm run typecheck && node --test test/btc-desk-*.test.ts test/cli-btc-desk.test.ts`; then full suite once.
