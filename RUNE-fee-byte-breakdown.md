# Fee byte breakdown — the expected ~409 vB total (band 380–460)

Byte-level derivation of the two transaction sizes the BUFFRUNE fee estimate rests on, so a real build can be checked against it before anything is funded. This restates part 2's totals from first principles and names every assumption that fixes them.

**These are expected sizes, not gates, and none of them has been measured.** The commit is deterministic for the shape in §1; the reveal's size moves with the length of the tapscript leaf, which is why §2 gives a range. A correct etch that lands a few vB away is still correct; §8 says what to assert instead of equality.

Scope: the **canonical** etch, `ord wallet batch --batch etch.yaml`. That is not a hand-built commit/reveal, and its reveal carries **four** outputs, not three — §7 shows what the earlier three-output drafts got wrong and why it matters.

## 0. Rules used

- **Weight (BIP141)** = `base_size × 4 + witness_bytes`, where `witness_bytes` includes the 2-byte marker/flag.
- **vsize** = `⌈weight ÷ 4⌉`. The ceiling matters: it hides 1–3 unused weight units.
- **CompactSize** count/len fields are 1 byte below 253, 3 bytes at 253–65,535.
- **P2TR output** = value 8 (LE) + script length 1 + `OP_1 <32-byte x-only key>` 34 = **43 bytes**.
- **Segwit marker/flag** = 2 bytes, counted in weight only, never in base size.
- **Taproot key-path witness** (commit spend) = 1 item, 64-byte Schnorr signature under `SIGHASH_DEFAULT` (no appended sighash byte).
- **Taproot script-path witness** (reveal spend) = 3 items: 64-byte signature, leaf script, control block. A single-leaf tree gives a 33-byte control block (1 parity/version byte + 32-byte internal key, depth 0).

## 1. Commit transaction — expected 154 vB

One P2TR key-path input, two P2TR outputs (commitment + change). Independent of the payload: nothing in the commit knows how big the runestone is.

| Field | Bytes | Running |
|---|---|---|
| version | 4 | 4 |
| input count | 1 | 5 |
| txid | 32 | 37 |
| vout | 4 | 41 |
| scriptSig length (empty) | 1 | 42 |
| sequence | 4 | 46 |
| output count | 1 | 47 |
| commitment output: value 8 + len 1 + P2TR 34 | 43 | 90 |
| change output (P2TR) | 43 | 133 |
| locktime | 4 | 137 |
| **base size** | | **137** |

| Witness part | Bytes |
|---|---|
| marker + flag | 2 |
| item count | 1 |
| signature length prefix | 1 |
| Schnorr signature | 64 |
| **witness total** | **68** |

```
weight = 137 × 4 + 68 = 548 + 68 = 616
vsize  = 616 / 4 = 154.0  →  154
```

Exact division, no rounding. **The commit sits on a weight boundary: one extra weight unit makes it 155 vB.** In practice a wallet that adds an input or switches the change output to P2WPKH moves this to the band in §4; 154 is the nominal, not the only acceptable number.

Note that the commit has **two** `bc1p…` outputs in a taproot wallet: the commitment and the change. Only the one the reveal spends is the commitment.

## 2. Reveal transaction — expected ~255 vB for a 24-byte payload

Spends the commitment output by script path; carries the inscription postage output, the premine output, the runestone `OP_RETURN`, and change.

| Field | Bytes | Running |
|---|---|---|
| version | 4 | 4 |
| input count | 1 | 5 |
| txid | 32 | 37 |
| vout | 4 | 41 |
| scriptSig length (empty) | 1 | 42 |
| sequence (relative lock of 5) | 4 | 46 |
| output count | 1 | 47 |
| inscription postage output (P2TR) | 43 | 90 |
| premine output (P2TR, runestone pointer) | 43 | 133 |
| runestone output: value 8 + len 1 + script 27 | 36 | 169 |
| change output (P2TR) | 43 | 212 |
| locktime | 4 | 216 |
| **base size** | | **216** |

| Witness part | Bytes |
|---|---|
| marker + flag | 2 |
| item count (3) | 1 |
| signature: length 1 + 64 | 65 |
| tapscript: length 1 + `T` | 1 + T |
| control block: length 1 + 33 | 34 |
| **witness total** | **103 + T** |

```
weight = 216 × 4 + 103 + T = 967 + T
vsize  = ⌈(967 + T) / 4⌉

T = 6   → 973  → ⌈243.25⌉ = 244   (bare push — a floor, not the wallet's leaf)
T = 50  → 1017 → ⌈254.25⌉ = 255
T = 60  → 1027 → ⌈256.75⌉ = 257
```

**Four outputs, not three.** `create_batch_transactions` pushes a postage output for the empty inscription entry **before** the premine output, so the reveal is postage + premine + runestone + change. That is one more 43-byte P2TR output than the earlier drafts counted — **+43 vB** — and it is the shape the wallet actually ships.

The base is 216 bytes and fixed by that shape. The witness is 103 bytes plus the tapscript leaf, and the leaf is the one number that has to be measured: canonical batch wraps the commitment push in an inscription envelope, so `T` is roughly 50–60 bytes, not the 6 of a bare push (§7).

## 3. The two sub-derivations inside the reveal

### 3a. Runestone script — 27 bytes

| Part | Bytes |
|---|---|
| `OP_RETURN` (0x6a) | 1 |
| `OP_PUSHNUM_13` (0x5d), the magic number | 1 |
| push prefix for a 24-byte payload (0x18) | 1 |
| payload | 24 |
| **total** | **27** |

The 24-byte payload is **six** tag/value pairs, each a varint tag then a LEB128 value:

| Tag | Field | Value | Bytes |
|---|---|---|---|
| 2 | Flags | 3 (etching + terms) | 2 |
| 4 | Rune | 22,625,212,692 | 6 |
| 5 | Symbol | 5,809 (₿) | 3 |
| 6 | Premine | 999,999,999 | 6 |
| 10 | Amount | 9,000 | 3 |
| 8 | Cap | 1,000,000 | 4 |
| | | | **24** |

There is **no Divisibility pair**, because divisibility is 0. `src/wallet/batch/plan.rs` writes `divisibility: (etching.divisibility > 0).then_some(etching.divisibility)`, and the field is only encoded when it is `Some` — ord has done this since 0.10.0 ("Don't encode divisibility if zero", PR #2510). Building a 26-byte payload by writing the `01 00` pair double-counts two bytes that stock ord never emits.

LEB128 costs ⌈bits ÷ 7⌉ bytes: rune 35 bits → 5, premine 30 → 5, cap 20 → 3, amount 14 → 2, symbol 13 → 2, plus one tag byte each. Tags 1, 3, 5 are ord's odd tags, which is why symbol can appear out of numeric order.

### 3b. Leaf and control block

- Bare-push tapscript = `0x05` + `14 59 91 44 05` = **6 bytes** (a 5-byte data push, nothing else) — *a derivation floor only*.
- Canonical batch tapscript = the inscription envelope plus `rune.commitment()` plus a 32-byte internal-pubkey push and `OP_CHECKSIG`, ≈ **50–60 bytes**. This is the `T` in §2.
- Control block = **33 bytes**, because the tree has exactly one leaf (depth 0).

## 4. Arithmetic in one place

```
weight_commit = 4 × 137 + 2 + 66    = 616          → 154 vB
weight_reveal = 4 × 216 + 103 + T   = 967 + T      → 244–257 vB
total         = 154 + (244..257)    = 398..411 vB  → ~409 vB nominal
```

**Expected band, which is what the runbook should use:**

| Transaction | Nominal | Band |
|---|---|---|
| commit | 154 vB | 150–160 vB |
| reveal | ~255 vB (4 outputs, envelope leaf) | 240–280 vB |
| total | ~409 vB | 380–460 vB |

Fee at the band edges: at 2 sat/vB the nominal 409 vB costs ~818 sats and the band runs ~760–920 sats; at 5 sat/vB ~1,900–2,300; at 10 sat/vB ~3,800–4,600.

## 5. Sensitivity — exactly what each change costs

Measured against the 216-base / (103 + T)-witness reveal and the 137-base / 68-witness commit.

| Change | Effect on weight | Effect on vB |
|---|---|---|
| One extra key-path P2TR input | +41 base (+164) + 66 witness = **+230** | +57 or +58 (rounding) |
| One extra P2TR output | +43 base = **+172** | **+43** |
| Drop the inscription postage output (three-output reveal) | −43 base = −172 | **−43** (255 → 212) |
| P2TR → P2WPKH on one output | −12 base = −48 | **−12** (a 125-base commit is 142 vB exactly) |
| Sighash byte appended (non-default) | +1 witness | commit **+1** (616 → 617 → 155 vB); reveal usually stays put (1017 → 1018 → 255) |
| Deeper taproot tree, per level | +32 witness | **+8** (1017 → 1049 → 263) |
| Runestone payload ±1 byte | ±4 | 0 or ±1 depending on where the ceiling falls |

Two of these are worth memorising: **the commit is one weight unit from 155**, and **every P2TR output costs a full 43 vB** — the four-output reveal is 43 vB larger than the three-output one for exactly this reason.

## 6. Assumptions that fix the totals

If the implementation differs on any line, the number moves — which is why this is a band:

1. **Reveal has exactly four outputs** — inscription postage, premine, runestone, change. `create_batch_transactions` emits the postage output for the empty `inscriptions:` entry before the premine output.
2. **Premine > 0**, so the pointer and its output exist.
3. **Divisibility 0 is not encoded** — the tag pair is absent, so the payload is 24 bytes and the script 27. (Earlier drafts wrote `01 00` and counted 26.)
4. **No spacers tag**, so no `Spacers` pair in the payload.
5. **Flags = 3** — etching plus terms, no turbo bit.
6. **`SIGHASH_DEFAULT`** on both spends, so 64-byte signatures.
7. **Single-leaf tree**, so a 33-byte control block.
8. **P2TR change, postage and premine destinations**; a P2WPKH change is −12 vB.
9. **Envelope leaf `T` ≈ 50–60 bytes.** This is the only figure in the document that is an estimate rather than a derivation; everything else follows from the transaction shape.

## 7. Bare push vs. canonical `ord wallet batch`

The 6-byte leaf is real in ord's own unit tests — they spend a tapscript of exactly `Builder::new().push_slice(rune.commitment())` to prove the commitment. It is **not** what `ord wallet batch` puts in a reveal, and the four-output reveal is **not** what the earlier drafts described either. Both corrections move the number in the same direction:

| Variant | Outputs | Tapscript `T` | Witness | Weight | vB |
|---|---|---|---|---|---|
| Bare push (hand-built) | 3 | 6 | 109 | 801 | **201** |
| Envelope leaf, three outputs (earlier drafts) | 3 | 50–60 | 153–163 | 845–855 | **~212–214** |
| Bare push, four outputs (floor for the batch shape) | 4 | 6 | 109 | 973 | **244** |
| Canonical batch, envelope leaf | 4 | 50–60 | 153–163 | 1,017–1,027 | **~255–257** |

So both earlier figures were floors: the bare push and the missing postage output each removed about 43 vB. The 201 vB reveal is a derivation aid, not a budget; the shipping reveal is ~255 vB and the shipping total is ~409 vB.

## 8. How to validate — bands, not equality

Run the batch in dry-run and check these, all pass/fail:

```
ord --index-runes wallet batch --fee-rate <RATE> --batch etch.yaml --dry-run
```

**The dry run does not print a vsize.** It prints a JSON summary with both txids, both PSBTs, `total_fees` in sats, and `reveal_broadcast: false`. So the size check is arithmetic on `total_fees`, plus structure:

| Check | Pass condition |
|---|---|
| Two transactions | `commit` and `reveal` present, different txids |
| Both PSBTs | non-empty base64 in `commit_psbt` and `reveal_psbt` |
| Nothing sent | `reveal_broadcast` is `false` |
| Commitment output | the reveal's `vin[0]` outpoint exists and its address is `bc1p…` |
| Commit outputs | do **not** count `bc1p…` outputs — change is also taproot; the commit normally has two |
| Reveal outputs | 4: inscription postage, premine, runestone, change |
| Total implied size | `total_fees ÷ fee_rate` lands 380–460 vB (nominal ~409) |
| Fee ceiling | `300 × fee_rate ≤ total_fees ≤ 600 × fee_rate` |
| Payload | 24 bytes, `6a 5d 18 …`, no `01 00` pair |

If you want the per-transaction vsize before broadcasting, decode the two PSBTs (or read the transactions back after broadcast). Do not expect the number on screen, and do not gate on `weight == 801`, `vsize == 201`, or an exact `total_fees ÷ fee_rate`: a correct batch build fails all three.

Diagnosis when the total is outside the band:

| Observed | Likely cause |
|---|---|
| ~398 total, reveal ~244 | four outputs but a bare-push leaf — not `ord wallet batch` |
| ~355 total, reveal ~201 | three outputs **and** a bare leaf — the hand-built shape |
| ~366 total, reveal ~212 | three-output reveal — the postage output is missing |
| 26-byte payload in the hex | divisibility pair encoded by hand instead of left to ord |
| commit 142 | P2WPKH change instead of P2TR |
| commit 155 | an extra input or an appended sighash byte |
| commitment output not in `vin[0]` | a different wallet build; check the reveal's actual input list |

The commit's own fee is not part of this total: it is priced from its own vsize by `TransactionBuilder`, and it additionally carries the reveal fee, postage, and premine postage as its output value (`Target::Value`).

## 9. What this does not cover

- Wallet behaviour beyond the sensitivity table — extra inputs, P2WPKH change, a deeper tree, or a larger envelope all push past the band.
- The reveal's fee is estimated by `Plan::build_reveal_transaction` filling the commit input witness with a dummy 64-byte signature, the script, and the control block. The derivation above is that same shape, so the estimate and the final transaction should agree closely; if they do not, the difference is in the witness (script length), not in the fee rate.
- The exact envelope leaf length for this etch. It depends on the `inscriptions:` payload; measure it from `vin[0].txinwitness[1]` of the reveal rather than predicting it.
- Any measured number. Every figure here is derived from the transaction shape; a signet rehearsal is what turns it into an observation.
