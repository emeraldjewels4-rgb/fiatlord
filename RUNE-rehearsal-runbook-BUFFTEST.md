# Rehearsal runbook — dry-run BUFFRUNE etch on signet or testnet

Purpose: prove two things before any mainnet sat moves — that your wallet builds the commitment tapscript the way ord does (verified by decoding the reveal on chain), and that the on-chain commit and reveal sizes land in the **150–160 / 240–280 vB** bands derived in the main etch plan, ~409 vB total inside a 380–460 band. The rehearsal drives the etch with **`ord wallet batch`** rather than a hand-built signer: ord owns commit/reveal construction, taproot, and signing; you own verification. Nothing here touches mainnet, and the rune you etch is meant to be abandoned.

`rehearse-bufftest-signet.sh` in this repo automates the whole sequence, including the measurements; this document is the manual version and the reasoning behind it.

Part of the [BUFFRUNE etch plan](RUNE-etch-plan-BUFFRUNE.md).

## 1. The thing that changes your verification

You cannot inspect the commitment in the commit transaction. The commit's output is just a P2TR `scriptPubKey` — 34 bytes naming a tweaked key. The script tree is not revealed by spending it; it is revealed by spending it **by script path**, which happens in the *reveal*.

So the sequence is:

- after the commit: verify shape only (txid, one P2TR output spent by the reveal, outpoint recorded)
- after the reveal: the tapscript finally appears, as `vin[0].txinwitness[1]`

Earlier steps in the main plan said "if your wallet lets you inspect the tapscript." This is where it actually becomes inspectable, and it is the only place. If a wallet claims to show you a "commitment" before the reveal, it is showing you its own reconstruction, not chain data.

## 2. Pick a network

The name-length rule is per-network in ord's `first_rune_height`, and it decides whether your throwaway name is even legal. The heights below are the chain tips on 28 November 2026, read from mempool.space's per-network `/api/blocks/tip/height`, and the "minimum" column is `Rune::minimum_at_height` evaluated at each one. As of the tips above, this is what you can etch today — with every remaining unlock pinned in §2a. The minimum only ever falls toward `A`, so a name that is legal now stays legal.

| Network | Height now | ord's window | Minimum today | Etchable lengths | Wallet support |
|---|---|---|---|---|---|
| **Signet** | 313,652 | opens 0, closes 210,000 — **closed** | `A` | **any length, from 1 letter up** | `ord` only, realistically |
| **Testnet3** | 5,196,822 | opens 2,520,000, closes 2,730,000 — **closed** | `A` | **any length, from 1 letter up** | `ord`, some testnet tools |
| **Testnet4** | 163,867 | opens 0, closes 210,000 — **still open** | `QOB` | **4+ letters, and 3-letter from `QOB` up** | limited |
| **Mainnet** (dry run) | 977,998 | opens 840,000, closes 1,050,000 | `CZHRZ` | **6+ letters, and 5-letter from `CZHRZ` up** | every rune wallet |

### 2a. When each length unlocks

`minimum_at_height` walks a `length` counter from 12 downward as `progress / 17,500` climbs, where `progress = height + 1 − first_rune_height` and `17,500 = SUBSIDY_HALVING_INTERVAL / 12`. A length is **complete** — its smallest name, all `A`s, becomes etchable — at:

```
height(n) = first_rune_height + (13 − n) × 17,500 − 1
```

The `− 1` is there because `progress` counts from `height + 1`. For `n = 1` the expression lands on `start + 209,999`, which is precisely the height where `offset >= end` takes over and returns `Rune(0)` — so the formula and the window's end clause agree, and one line covers all twelve lengths.

| Network | Unlock | Height | Blocks away |
|---|---|---|---|
| **Mainnet** | 5-letter complete (`AAAAA`) | 979,999 | 2,001 |
| | 4-letter complete | 997,499 | 19,501 |
| | 3-letter complete | 1,014,999 | 37,001 |
| | 2-letter complete (`AA`) | 1,032,499 | 54,501 |
| | 1-letter (`A`) — window ends | 1,049,999 | 72,001 |
| **Signet** | none left; all lengths already open | last was 209,999 | past by 103,653 |
| **Testnet3** | none left; all lengths already open | last was 2,729,999 | past by 2,466,823 |
| **Testnet4** | 3-letter complete (`AAA`) | 174,999 | 11,132 |
| | 2-letter complete (`AA`) | 192,499 | 28,632 |
| | 1-letter (`A`) — reaches the 210,000 boundary | 209,999 | 46,132 |

Two independent checks against ord's own test vectors: its `unlock_height` tests give `AAA` -> 1,014,999 and `ZZZ` -> 997,500 on mainnet, and both fall out of the formula above.

**Completion is only half the story.** A length first appears at the top of its range (`ZZZ…Z`) and completes here at its smallest name, exactly 17,499 blocks later. So these mainnet rows sit one interval above the main plan's §2a table, which lists first-name unlocks (5 letters 962,500, 4 letters 980,000, 3 letters 997,500, 2 letters 1,015,000, 1 letter 1,032,500). Neither table is wrong; they answer different questions.

The main plan's `BUFFRUNE` height of 926,303 is a third kind of number again: one specific name clearing the sliding floor inside the 8-letter window, which ran from 910,000 (`ZZZZZZZZ`) to 927,499 (`AAAAAAAA`). All three sets of figures come from the same two branches of `minimum_at_height` and agree.

Between milestones a length unlocks **backwards, one name at a time**. Through each 17,500-block interval the floor slides from the largest name of the next-lower length down to its smallest, so single letters arrive `Z`, `Y`, ... `B` roughly every 673 blocks (17,500 / 26), with `A` landing on the interval's final block. That sliding floor is also why testnet4 sits at `QOB` rather than `AAA` — it is 6,368 blocks into its third interval, not at its start.

One estimate, clearly marked as such: 17,500 mainnet blocks is about 121.5 days at a ten-minute target, so the 5-letter set completes in roughly two weeks from now, and the single letters at the window's end are around 500 days out. No test network block is fast enough to change the rehearsal's timing materially.

Three consequences worth stating plainly:

- **Nothing in that table needs 13+ letters today**, so the size warning that used to sit here does not apply to your rehearsal. It bites only below a network's start height, where the floor is `STEPS[12]` — the value of thirteen `A`s — and a long name's rune field grows to 9 bytes with the commitment push to 8. That is 4 extra base bytes and 3 extra witness bytes, about +5 vB on the reveal (~260 rather than ~255) and nothing at all on the commit.
- **Testnet4 is not testnet3.** ord's `first_rune_height` is `SUBSIDY_HALVING_INTERVAL * match network { Network::Testnet => 12, _ => 0 }` — i.e. `210,000 × 12 = 2,520,000` for testnet3 and `0` for everything else, `Testnet4` included. So testnet4's window opened at block 0 and closes at 210,000, and at 163,867 it is still inside it: a 3-letter floor, not the 13 letters an earlier draft of this table claimed. Being mid-window also means 3 letters currently unlock roughly one every 17,500 blocks, so `QOB` drifts earlier over time.
- **Most consumer rune wallets are mainnet-only.** If yours is one of them, signet cannot test it, and the honest fallback is a mainnet dry run in §7.

## 3. The throwaway name: `BUFFTEST`

Eight letters, so it is legal everywhere the plan's name is; and chosen so the rehearsal is **byte-identical** to the real etch. Its rune value needs 5 LEB128 bytes and its commitment is 5 bytes — the same two lengths that size the commit and the reveal below, so the two builds differ only in the leaf's contents, not in their shape.

Derived with the method in the main plan's §4:

| Letter | `B` | `U` | `F` | `F` | `T` | `E` | `S` | `T` |
|---|---|---|---|---|---|---|---|---|
| Index | 1 | 20 | 5 | 5 | 19 | 4 | 18 | 19 |
| Running | 1 | 72 | 1,903 | 49,509 | 1,287,279 | 33,469,284 | 870,201,428 | **22,625,237,173** |

`22,625,237,173` = `0x054491B8B5`, so little-endian it is **`b5 b8 91 44 05`** — five bytes, no trailing zeros to trim.

In a bare-push leaf those bytes would be prefixed by the push opcode, giving:

```
05b5b8914405
```

Note the contrast with the real name: `BUFFRUNE` commits to `14 59 91 44 05`. Only the last two bytes differ, which is a useful thing to see — the tapscript is derived per name, so a rehearsal can confirm the *method* but never the mainnet bytes themselves.

## 4. Steps

**Step 0 — Wallet and batchfile.** Use a throwaway wallet and a throwaway seed, and run the etch through **`ord wallet batch`** (ord's reference implementation) rather than a hand-built signer. Do not rehearse with the key you intend to etch mainnet from; the two networks share key formats, and there is no upside to reusing it.

The parameters live in an `etch.yaml`, exactly as in part 4. Only the rune name changes:

```yaml
mode: separate-outputs
postage: 1000

inscriptions:
  -

etching:
  rune: BUFFTEST
  divisibility: 0
  premine: 999999999
  supply: 9999999999
  symbol: ᚱ
  terms:
    amount: 9000
    cap: 1000000
  turbo: false
```

The empty `inscriptions:` entry is required, and it is what carries the rune: `inscriptions()` passes the rune to entry 0 only, and that entry is also why the reveal has a postage output. `--index-runes` is a prerequisite for etching, not decoration.

**Step 3 — Build both transactions with `--dry-run`.** Keep every byte-relevant field the same as the real etch, changing only the name. This matters: the runestone payload's 24 bytes come from the symbol, premine, amount and cap, and divisibility 0 emits no tag at all. A different symbol or a missing premine changes the payload length, and the reveal will not land in the band.

```
ord --chain signet --index-runes --datadir /tmp/bufftest-signet \
  wallet batch --fee-rate 1 --batch etch.yaml --dry-run
```

| Field | Value |
|---|---|
| Name | `BUFFTEST` |
| Symbol | `ᚱ` |
| Divisibility | `0` |
| Premine | `999999999` |
| Amount per mint | `9000` |
| Mint cap | `1000000` |
| Start / end height | none / none |
| Turbo | off |

**Gate:** the dry run prints **no vsize**, so gate on structure and on the fee: two txids that differ, `commit_psbt` and `reveal_psbt` both non-empty, `reveal_broadcast` false, `total_fees` between 300 × and 600 × your rate, and `total_fees ÷ fee_rate` inside **380–460 vB**. Write down `total_fees` and both txids. A tool offering a single-transaction etch is not implementing the Runes commit protocol — stop.

**Step 4 — Read the commit.** `ord wallet batch` has already broadcast it. Record its `txid:vout` and measure it while it sits in the mempool:

```
bitcoin-cli -signet getrawtransaction <commit-txid> true
```

**Gate:** `.vsize` is **150–160** (nominal 154), `.weight` about 616, and the transaction has **two** outputs. Do not count `bc1p…` outputs — a taproot wallet's change is also `bc1p…`, so the commitment is not "the only taproot output". It is the output the reveal spends. An extra input is +57 vB; a P2WPKH change is −12.

**Step 5 — Wait six blocks.** The same six-confirmation rule applies on every network. `batch` does the waiting itself and broadcasts the saved reveal. Do not RBF the commit; a replacement changes the txid and orphans the reveal.

**Step 6 — Decode the reveal's witness.** This is the step the rehearsal exists for. Measure it in the mempool, where the transaction already exists, or keep the hex before it confirms:

```
bitcoin-cli -signet getrawtransaction <reveal-txid> true
```

Read `.vin[0]`:

| What | Where | Expect |
|---|---|---|
| Spent outpoint | `.vin[0].txid` + `.vout` | the commit's `txid:vout` exactly |
| Witness item count | `len(.vin[0].txinwitness)` | **3**: signature, script, control block |
| Signature | `txinwitness[0]` | 64 or 65 bytes |
| **Tapscript** | `txinwitness[1]` | 100–120 hex characters (50–60 bytes), **containing** `b5b8914405` |
| Control block | `txinwitness[2]` | 66 hex characters, starting `c0` or `c1` |
| **vsize** | `.vsize` | **240–280** (nominal ~255) |
| **outputs** | `.vout` | **4**: inscription postage, premine, runestone, change |

**The leaf is not `05b5b8914405`.** That string is ord's bare-push unit-test leaf, six bytes long, and it is not what `batch` ships. Canonical batch hands the rune to inscription entry 0 and `Inscription::append_batch_reveal_script` appends `rune.commitment()` to a leaf that already carries the `ord` envelope, a 32-byte internal-pubkey push and `OP_CHECKSIG`. So assert that `txinwitness[1]` **contains** `b5b8914405` and is tens of bytes long. An exact 12-character match means you are looking at a hand-built reveal, not this wallet.

**Step 7 — Confirm the rune.** The reveal should produce a rune with ID `block:txindex`, carrying `BUFFTEST`, premine `999,999,999`, mintable at `9,000` per mint with cap `1,000,000`. Then leave it — it is a throwaway on a test chain.

## 5. Pass / fail

| Result | Meaning |
|---|---|
| Tapscript contains `b5b8914405`, commit 150–160 vB, reveal 240–280 vB | **Pass.** Your wallet builds commitments the way ord does, and the plan's bands are right for it. |
| Tapscript contains the push, sizes match, reveal has 4 outputs | **Pass**, and the four-output shape is confirmed on chain. |
| Tapscript differs, sizes match | The wallet encoded a different name, or you typo'd it. Your mainnet etch would be disregarded. Find the typo before spending. |
| Tapscript contains the push, size off by 57 or −12 | Correct commitment, different funding shape. Re-budget using the variance table in part 3; nothing is wrong. |
| Tapscript is exactly `05b5b8914405`, reveal ~244 vB | A hand-built bare-push reveal, not `ord wallet batch`. The commitment is right; the shape is not the shipping one. |
| No tapscript at all (2 witness items) | Your wallet spends the commitment by key path. That cannot carry the commitment and the etch will be disregarded. **Do not use this wallet for mainnet.** |
| Rune never appears, reveal confirmed | Disregarded etch: wrong push, or fewer than six confirmations. Both fees spent. |

## 6. What this cannot tell you

- **The mainnet tapscript.** `BUFFRUNE` commits to `14 59 91 44 05`, not the rehearsal's bytes. The rehearsal proves the derivation and the wallet's behaviour, not the specific bytes.
- **Your mainnet wallet**, if it does not support signet or testnet. Then use §7 instead.
- **Mainnet fee conditions.** Test networks are quiet and priced at 1 sat/vB; the variance table, not the absolute fee, is what transfers.

## 7. Fallback — a mainnet dry run

**Mainnet execution path:** `ord wallet batch` (ord's reference implementation), the same path used in this rehearsal. No third-party etching service is used. The parameters, fees, and byte figures are unchanged.

If your wallet is mainnet-only, rehearse on mainnet with a throwaway eight-letter name instead. Same steps, same parameters, same 150–160 / 240–280 expectations and the same witness decode in step 6. Total cost is one etch at mainnet rates: about 409 vB of fee — roughly 1,230 sats or $0.73 at 3 sat/vB — plus ~11,000 sats of postage you keep. The name is burned, which is the entire point: you are buying certainty for about a dollar before committing to the name you actually care about.

The chain heights in §2 were read from mempool.space's public API on 28 November 2026, and the minimums were computed by hand from `Rune::minimum_at_height` in `ord/crates/ordinals/src/rune.rs`. `/api/blocks/tip/height` needs no key, so you can re-run the same four numbers yourself and re-derive the table. The etch itself runs through `ord wallet batch`, so the only things that remain hand-derived are the name-unlock table and the 380–460 vB band, which you verify against ord's actual broadcast.
