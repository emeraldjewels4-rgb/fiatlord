# RUNE etch plan — BUFFRUNE · part 2

Part 2 of 6: supply designs and the fee derivation. Back to [part 1](RUNE-etch-plan-BUFFRUNE.md); next is [part 3](RUNE-etch-plan-BUFFRUNE-part3.md).

## 3. Supply designs

Your original sketch — max supply 9,999,999,999, then fill 999,999 wallets each with the max supply — is arithmetically impossible, because rune supply is conserved and can never exceed what the etch declares (9,999,999,999 × 999,999 ≉ 1.0 × 10¹⁶). Here are three designs that do add up.

### A. Recommended — premine + open mint (the table in §1)
```
premine 999,999,999  +  9,000 × 1,000,000 mints  =  9,999,999,999
```
You keep ~10% immediately; the other 90% is claimable by anyone, one mint each, up to one million holders. **Minters pay their own fees**, so distribution costs you nothing beyond the etch. This is the closest feasible version of "999,999 wallets" — a million holders each paying ~$0.50 to mint.

### B. Premine everything, closed mint
```
premine 9,999,999,999,  no mint terms
```
You hold the entire supply at etch. Simple, but centralized-looking, and distributing it later is on you: one transfer per recipient is impossible at scale, so you'd batch with edicts at a few dozen recipients per transaction — roughly **40,000+ transactions**, ~0.2 BTC (~$12,000) in fees at 2 sat/vB, spread over days. Only pick this if you genuinely want to control every distribution.

### C. Fair launch, near-zero premine
```
premine 9,999  +  10,000 × 999,999 mints  =  9,999,999,999
```
No meaningful insider allocation. Best optics, worst position for you.

## 4. Fee estimate

An etch is **two transactions**: a commit (a pay-to-taproot output committing to the name) and, six blocks later, a reveal carrying the Runestone. The Runestone lives in an `OP_RETURN`, which gets **no witness discount** — every payload byte costs a full vbyte.

**Derived from the construction, not from field sizes.** Every byte below is attributed to the part that produces it. The commit is one P2TR key-path input and two P2TR outputs; the reveal spends the commitment output by script path and carries **four** outputs: an inscription postage output, the premine output, the runestone `OP_RETURN`, and change.

**These are expected sizes with a tolerance, not exact gates, and none has been measured.** `ord wallet batch` may add an input, use P2WPKH change, or build a different-length leaf. A correct etch a few vB off these numbers is still correct — assert the band in §4.3, never equality.

### 4.1 Commit — expected 154 vB

| Part | Bytes |
|---|---|
| version | 4 |
| input count | 1 |
| input: txid 32 + vout 4 + empty scriptSig 1 + sequence 4 | 41 |
| output count | 1 |
| commitment output: value 8 + script length 1 + P2TR script 34 | 43 |
| change output (P2TR) | 43 |
| locktime | 4 |
| **base size** | **137** |
| segwit marker + flag | 2 |
| witness: count 1 + length 1 + 64-byte Schnorr signature | 66 |
| **weight** = 137 × 4 + 68 | **616** |
| **vsize** = ⌈616 ÷ 4⌉ | **154** |

### 4.2 Reveal — expected ~255 vB for a 24-byte payload

| Part | Bytes |
|---|---|
| version | 4 |
| input count | 1 |
| input: txid 32 + vout 4 + empty scriptSig 1 + sequence 4 | 41 |
| output count | 1 |
| inscription postage output (P2TR) | 43 |
| premine output (P2TR) | 43 |
| runestone output: value 8 + script length 1 + 27-byte script | 36 |
| change output (P2TR) | 43 |
| locktime | 4 |
| **base size** | **216** |
| segwit marker + flag | 2 |
| witness: count 3 + signature 65 + tapscript (1 + `T`) + control block 34 | 103 + `T` |
| **weight** = 216 × 4 + 103 + `T` | **967 + `T`** |
| **vsize** for `T` = 50 → ⌈1,017 ÷ 4⌉ | **255** |

`T` is the tapscript leaf length. For a 50-byte leaf the weight is 1,017 and the reveal is 255 vB; at 60 bytes it is 1,027 → 257 vB. A 6-byte bare push gives 973 → 244, which is the floor, not the shipping number.

Two of those numbers come from ord rather than from Bitcoin's framing, so they are worth showing.

**Four outputs, not three.** `create_batch_transactions` pushes a postage output for the empty `inscriptions:` entry **before** the premine output, so the reveal is postage + premine + runestone + change. The earlier drafts counted three outputs — premine, runestone, change — and were 43 vB light for that reason alone. No separate "inscription postage" output exists on any other path: the `inscriptions:` list is mandatory even when it inscribes nothing, and entry 0 is what carries the rune commitment.

**The 24-byte payload, not 26.** The runestone `OP_RETURN` is `OP_RETURN` (1) + `OP_PUSHNUM_13`, the runestone magic number `0x5d` (1) + one push of a 24-byte payload (1 + 24) = 27 bytes. The payload is **six** tag/value pairs, and there is no Divisibility pair at all:

| Tag | Field | Value | Bytes |
|---|---|---|---|
| 2 | Flags | `3` (etching + terms) | 2 |
| 4 | Rune | 22,625,212,692 | 6 |
| 5 | Symbol | 5,809 (₿) | 3 |
| 6 | Premine | 999,999,999 | 6 |
| 10 | Amount | 9,000 | 3 |
| 8 | Cap | 1,000,000 | 4 |

Stock ord omits the tag when divisibility is 0: `src/wallet/batch/plan.rs` builds the etching with `divisibility: (etching.divisibility > 0).then_some(etching.divisibility)`, so `None` is never encoded, and this has been true since 0.10.0 ("Don't encode divisibility if zero", PR #2510). The earlier `01 00` pair cost 2 bytes that a stock etch does not carry — hence 24 bytes, 27-byte script, 36-byte output.

Values are LEB128, so a value costs ⌈bits ÷ 7⌉ bytes: the rune needs 35 bits → 5, the premine 30 → 5, the cap 20 → 3, the amount 14 → 2, the symbol 13 → 2. The tag numbers are ord's own, and `Divisibility`, `Spacers` and `Symbol` are odd tags (1, 3, 5) — which is why the runestone can carry fields out of numeric order.

**The tapscript is not a 6-byte bare push in a real batch.** ord's unit tests spend a leaf of `script::Builder::new().push_slice(rune.commitment())` — for `BUFFRUNE` that is `0x05` + `14 59 91 44 05`, six bytes. It is a useful floor and a clean way to derive the rest of the reveal, but canonical `ord wallet batch` wraps the reveal in an inscription envelope, so the real leaf also carries a 32-byte internal-pubkey push and `OP_CHECKSIG` and is tens of bytes longer: `T` ≈ 50–60 gives a witness of 153–163 and a reveal of **255–257 vB**. Measure it from `vin[0].txinwitness[1]` of the reveal rather than predicting it.

**Total: 154 + 255 ≈ 409 vB nominal, band 380–460 vB.** The earlier figures said 355 because they were short in two places at once: a 26-byte payload (two bytes too many, in the *other* direction) and then a three-output reveal with a bare-push leaf, which undercounts by ~86 vB.

### 4.3 What to assert

| Check | Pass condition |
|---|---|
| Two transactions | `commit` and `reveal` are both present, with different txids |
| Commit vsize | 150–160 vB (nominal 154) |
| Commitment output | the output the reveal spends (`vin[0]`) exists and is `bc1p…` |
| Commit output count | do **not** count `bc1p…` outputs — taproot change is also `bc1p…`, so the commit normally has two |
| Reveal vsize | 240–280 vB (nominal ~255) |
| Reveal outputs | 4 — inscription postage, premine, runestone, change |
| Total | 380–460 vB (nominal ~409) |
| Fee | `total_fees` between 300 × fee rate and 600 × fee rate |
| Payload | 24 bytes; no `01 00` Divisibility pair |

**The dry run prints no vsize**, so the size checks are arithmetic on `total_fees ÷ fee_rate` plus structure, and only `--dry-run` output is available before you broadcast. Do not gate on `201`, `weight == 801`, or an exact `total_fees ÷ fee_rate`: those describe a hand-built bare-push three-output reveal, and a correct `ord wallet batch` etch fails all three while being entirely correct. "Exactly one `bc1p…` output" is the same class of mistake — it fails a correct build because the wallet's change address is taproot too.

The byte-level derivation, the sensitivity table and the diagnosis table live in [RUNE-fee-byte-breakdown.md](RUNE-fee-byte-breakdown.md).
