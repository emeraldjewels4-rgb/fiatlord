# RUNE etch plan — BUFFRUNE

A concrete, signable etching plan for one Bitcoin Rune: exact parameters, the name-length check that decides whether the etch is even valid, fee estimates at several fee rates, and the logo path. Everything here is a plan — nothing was deployed, signed, or broadcast.

This is part 1 of 6: parameters and name rules. Continue with [part 2](RUNE-etch-plan-BUFFRUNE-part2.md) (supply designs, fee derivation), [part 3](RUNE-etch-plan-BUFFRUNE-part3.md) (wallet variance, fee table, logo), [part 4](RUNE-etch-plan-BUFFRUNE-part4.md) (runbook, steps 0–4), [part 5](RUNE-etch-plan-BUFFRUNE-part5.md) (runbook, steps 5–8), [part 6](RUNE-etch-plan-BUFFRUNE-part6.md) (failure modes, verification).

**Rehearse first:** the [BUFFTEST rehearsal runbook](RUNE-rehearsal-runbook-BUFFTEST.md) walks the signet etch end to end — the `ord wallet batch` command and its `etch.yaml`, the commitment tapscript `05b5b8914405`, and the four-output reveal that puts a correct build at ~409 vB total (band 380–460) — before any mainnet sats move.

**Check date:** 28 November 2026 · **Chain height:** 977,971 · **BTC:** ~$59,500

## 1. The parameters

| Field | Value | Notes |
|---|---|---|
| **Name** | `BUFFRUNE` (8 letters) | **`AVAILABLE`** — not etched at block 977,971; unlocked at block 926,303. See §2a. |
| **Symbol** | `ᚱ` (U+16B1, runic letter *raida*, "R") | Any single Unicode code point. Default if omitted is `¤`. |
| **Divisibility** | `0` | Whole units only. Also the default, so it costs zero extra bytes. Max is 38; **values above 38 are silently ignored and fall back to 0** rather than failing. |
| **Max supply** | `9,999,999,999` | Fixed forever at etch time. Immutable. |
| **Premine** | `999,999,999` | Minted to your address inside the etching transaction itself. |
| **Mint amount** | `9,000` per mint | |
| **Mint cap** | `1,000,000` mints | |
| **Mint window** | open immediately, no end height | Add an end height if you want scarcity pressure. |
| **Turbo** | off | Opt-in flag; costs extra bytes. Skip for v1. |

**Supply identity:** `999,999,999 + (9,000 × 1,000,000) = 9,999,999,999` ✓ — exactly your target, and exactly the one-million-holder shape you described.

## 2. Name length: what is actually allowed right now

This is the constraint most likely to waste your fee, so it comes first.

Runes activated at block 840,000. At launch only names of **13+ letters** were valid. Every **17,500 blocks** the minimum drops by one letter, and *within* each window the newly-eligible length unlocks gradually from the end of the alphabet backwards (ZZZZ… first, AAAA… last), about 26 names per block for four-letter names.

At block ~977,909 (28 Nov 2026) we are ~88% through the 5-letter window:

| Min length | First name unlocks (ZZZ...Z) | Fully open (AAA...A) | Approx. date | Status now |
|---|---|---|---|---|
| 13+ letters | 840,000 | 840,000 | Apr 2024 | Open |
| … 9 letters | 892,500 | 909,999 | Apr 2025 | Open |
| 8 letters | 910,000 | 927,499 | Aug 2025 | Open |
| 7 letters | 927,500 | 944,999 | Dec 2025 | Open |
| 6 letters | 945,000 | 962,499 | Apr 2026 | **Open — fully unlocked** |
| 5 letters | 962,500 | 979,999 | Aug 2026 | In progress — 10,522,825 of 11,881,376 open (88.6%); everything from `AAAAA` to `CZHRY` is locked, which is all A- and B-prefixed names plus C through `CZHRY` |
| 4 letters | 980,000 | 997,499 | ~12 Dec 2026 | Locked (first ones, ZZZA–ZZZZ, at 980,000) |
| 3 letters | 997,500 | 1,014,999 | Apr 2027 | Locked |
| 2 letters | 1,015,000 | 1,032,499 | Aug 2027 | Locked |
| 1 letter | 1,032,500 | 1,049,999 | Dec 2027 | Locked |

**So:** 6 letters or more is safe today. `BUFFRUNE` at 8 letters is comfortably valid. A 5-letter name is a gamble — it depends on where it falls in the alphabet, and a locked name means the etch is **disregarded and your fee is spent**.

Note that spacers (`•`) don't count toward the letter count but do cost bytes, and uniqueness ignores spacers entirely: if `BUFFRUNE` exists, `BUFF•RUNE` cannot be etched.

## 2a. Name availability — checked

Checked 28 Nov 2026 at block **977,971**. The authenticated Ordiscan call still wasn't possible from the session that produced this doc — it cannot send request headers — so the status below comes from the public index and the unlock height from a protocol computation. §8 has the one command that would confirm both against the authoritative endpoint.

**Ordiscan's `GET /v1/rune-name/{name}` could not be used.** That API is now **pay-per-request over x402**: an unauthenticated request returns `402 Payment Required` with a `Payment-Required` header, and you must sign an ERC-3009 `TransferWithAuthorization` and retry with a `Payment-Signature` header. I have no wallet to sign that, so the endpoint returned 402/403 with no status JSON. No `unlock_block_height` value was returned.

Instead I checked the names against **UniSat's public runes index** (`open-api.unisat.io/v1/indexer/runes/info-list?rune=…`), which needs no key and does *substring* matching on rune names.

| Name | Letters | Matches in index | Verdict |
|---|---|---|---|
| **BUFFRUNE** | 8 | 0 | **Not etched — available** |
| BUFFRUNES | 9 | 0 | Free — backup |
| FREEBUFF | 8 | 0 | Free — backup |

I validated the method against a rune that definitely exists: `UNCOMMONGOODS` returns 245,094 holders and every rune whose name contains that string, and `RUNEFORGE` correctly matched `RUNESTONE•AT•RUNEFORGEHQ`. So a zero is a real negative, not a broken query. And because the search is substring-based, zero is actually stronger than an exact-name check — no existing rune contains `BUFFRUNE` anywhere in its name.

**Unlock status: `AVAILABLE` — `BUFFRUNE` unlocked at block 926,303.**

8-letter names unlock across the window from block **910,000 to 927,499**. Within that window the protocol's minimum slides by one block at a time from the top of the 8-letter range to the bottom, so names open in descending value order — `ZZZZZZZZ` first, `AAAAAAAA` last.

**Two milestones per length, and the table above names the first.** Every row's block is the height at which the *largest* name of that length clears the floor; the *smallest* name of the same length follows exactly 17,499 blocks later. So 8 letters began at 910,000 with `ZZZZZZZZ` and completed at 927,499 with `AAAAAAAA`, and single letters both begin and end in the final interval (1,032,500 to 1,049,999), which is why that row's completion falls around April 2028.

`BUFFRUNE`'s 926,303 is a third quantity: neither a length's first name nor its last, but the height at which *this particular name* drops below the sliding floor, 1,196 blocks before the 8-letter set finishes. It lies inside 910,000 to 927,499, as it must.

The rehearsal runbook's §2a tabulates the *completion* heights instead, so its mainnet numbers (5 letters 979,999, 4 letters 997,499, 3 letters 1,014,999, 2 letters 1,032,499, 1 letter 1,049,999) sit one interval above this table. That is the convention difference, not a contradiction. What was genuinely wrong here were the 2-letter and 1-letter rows: both had drifted a full interval late, and are corrected above.

**Deriving the block from the schedule.** ord does not compute this from a fraction of a range. It uses a hard-coded table of step values plus two subtractions and one division, in `Rune::unlock_height`. `BUFFRUNE` encodes to `22,625,212,692` (§4 derives that).

**1 — find the band.** `STEPS[i]` is the value of `A` repeated `i + 1` times: the first name of each length. Take the first step above the name.

| i | First name of that length | Value |
|---|---|---|
| 7 | `AAAAAAAA` | 8,353,082,582 |
| **8** | `AAAAAAAAA` | **217,180,147,158** |

`22,625,212,692` is below `217,180,147,158` but not below `8,353,082,582`, so **`i = 8`**.

**2 — two subtractions.**

```
interval = STEPS[8] − STEPS[7] = 217,180,147,158 − 8,353,082,582 = 208,827,064,576
progress = STEPS[8] − value    = 217,180,147,158 − 22,625,212,692 = 194,554,934,466
```

That `interval` is exactly 26⁸ — the full width of the 8-letter band. Every 8-letter name sits somewhere in those 208,827,064,576 values, and the 17,500 blocks of the window are spread evenly across them.

**3 — the height.**

```
height = first_rune_height + (12 − i) × 17,500 + (progress × 17,500 − 1) / interval
       = 840,000 + 4 × 17,500 + (194,554,934,466 × 17,500 − 1) / 208,827,064,576
       = 840,000 + 70,000 + 3,404,711,353,154,999 / 208,827,064,576
       = 910,000 + 16,303
       = 926,303
```

Both divisions are integer division with truncation. The `− 1` matters: it makes a name available *at* the block where the protocol minimum reaches it, rather than one block later.

**4 — check the bracket.** An unlock height is defined by two facts, and both should hold:

| Height | Protocol minimum | `22,625,212,692` against it |
|---|---|---|
| 926,302 | 22,636,853,799 | below — still locked |
| **926,303** | **22,624,920,824** | **above — etchable** |

Those minima come from `minimum_at_height`, which interpolates the same interval the other way: `STEPS[8] − (STEPS[8] − STEPS[7]) × remainder / 17,500`, with `remainder = (height + 1 − 840,000) mod 17,500`. At 926,303 the remainder is 16,304, giving `217,180,147,158 − 194,555,226,334 = 22,624,920,824`.

**A check on the method, not just this name:** the same arithmetic puts `ZZZA` at the minimum on block 980,000 and `AAAA` at the minimum on 997,499 — the two 4-letter window endpoints, both asserted in ord's own test suite. The formula reproduces them without special-casing.

At a tip of 977,998 the name has been open for ~51,700 blocks, just under a year.

**How much to trust it.** That is ord's own `unlock_height` arithmetic followed step for step, and it is bracketed from both sides — the name is available at 926,303 and not at 926,302. So if Ordiscan disagrees, the likely cause is that I transcribed the formula, the step table, or the name value incorrectly, not that the method is approximate. `status` from Ordiscan is still the authoritative word on whether the name is taken.

**The caveat that actually matters:** "not etched" is not "nobody is racing for it." Indexers see confirmed state only. An etcher who has broadcast a commit but not yet revealed is invisible to every one of them. If someone commits to `BUFFRUNE` before you do, the protocol rejects your etch and you lose the fee. Decide, then broadcast the commit promptly.
