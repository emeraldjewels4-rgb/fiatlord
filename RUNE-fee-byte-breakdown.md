# Fee byte breakdown — the expected ~154 / ~201 vB band

Byte-level derivation of the two transaction sizes the BUFFRUNE fee estimate rests on, so a real build can be checked against it before anything is funded. This restates part 2's totals from first principles and names every assumption that fixes them.

**These are expected sizes, not gates.** The commit is deterministic for the shape in §1, but `ord wallet batch` is free to add an input, fall back to P2WPKH change, or build a longer reveal script. A correct etch that lands a few vB away is still correct; §8 says what to assert instead of equality.

Scope: the **canonical** etch, `ord wallet batch --batch etch.yaml`. That is *not* the hand-built "bare push" commit/reveal the earlier drafts assumed — §7 shows the difference and why it matters.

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

Exact division, no rounding. **The commit sits on a weight boundary: one extra weight unit makes it 155 vB.** In practice a wallet that adds an input or switches the change output to P2WPKH moves this to the band in §5; 154 is the nominal, not the only acceptable number.

## 2. Reveal transaction — expected 201 vB for a 24-byte payload

Spends the commitment output by script path; carries the premine output, the runestone `OP_RETURN`, and change.

| Field | Bytes | Running |
|---|---|---|
| version | 4 | 4 |
| input count | 1 | 5 |
| txid | 32 | 37 |
| vout | 4 | 41 |
| scriptSig length (empty) | 1 | 42 |
| sequence (relative lock of 5) | 4 | 46 |
| output count | 1 | 47 |
| premine output (P2TR, runestone pointer) | 43 | 90 |
| runestone output: value 8 + len 1 + script 27 | 36 | 126 |
| change output (P2TR) | 43 | 169 |
| locktime | 4 | 173 |
| **base size** | | **173** |

| Witness part | Bytes |
|---|---|
| marker + flag | 2 |
| item count (3) | 1 |
| signature: length 1 + 64 | 65 |
| tapscript: length 1 + script 6 | 7 |
| control block: length 1 + 33 | 34 |
| **witness total** | **109** |

```
weight = 173 × 4 + 109 = 692 + 109 = 801
vsize  = ⌈801 / 4⌉ = ⌈200.25⌉ = 201
```

170 of those 173 base bytes are fixed by the shape. The 109 witness bytes are the **smallest possible leaf** — a bare 6-byte push. Canonical `ord wallet batch` does not use that leaf (§7), so treat 201 as the floor for a 24-byte payload, not as what the wallet ships.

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

There is **no Divisibility pair**, because divisibility is 0. `src/wallet/batch/plan.rs` writes `divisibility: (etching.divisibility > 0).then_some(etching.divisibility)`, and the field is only encoded when it is `Some` — ord has done this since 0.10.0 ("Don't encode divisibility if zero", PR #2510). Buildings a 26-byte payload by writing the `01 00` pair double-counts two bytes that stock ord never emits.

LEB128 costs ⌈bits ÷ 7⌉ bytes: rune 35 bits → 5, premine 30 → 5, cap 20 → 3, amount 14 → 2, symbol 13 → 2, plus one tag byte each. Tags 1, 3, 5 are ord's odd tags, which is why symbol can appear out of numeric order.

### 3b. Leaf and control block

- Tapscript = `0x05` + `14 59 91 44 05` = **6 bytes** (a 5-byte data push, nothing else) — *for the bare-push form only*.
- Control block = **33 bytes**, because the tree has exactly one leaf (depth 0).

## 4. Arithmetic in one place

```
weight_commit = 4 × 137 + 2 + 66    = 616  → 154 vB
weight_reveal = 4 × 173 + 2 + 107   = 801  → 201 vB   (24-byte payload, 6-byte leaf)
total                                      = 355 vB
```

For an arbitrary leaf of `T` bytes, only the witness moves:

```
weight_reveal = 4 × 173 + 103 + T = 795 + T
vsize_reveal  = ⌈(795 + T) / 4⌉

T = 6   → 801 → 201
T = 50  → 845 → 212
T = 54  → 849 → 213
T = 60  → 855 → 214
```

**Expected band, which is what the runbook should use:**

| Transaction | Nominal | Band |
|---|---|---|
| commit | 154 vB | 150–160 vB |
| reveal | 201–214 vB | 200–225 vB |
| total | 355–368 vB | 350–390 vB |

Fee at the band edges: at 2 sat/vB the nominal 357 vB costs 714 sats and the band runs ~700–780 sats; at 5 sat/vB ~1,750–1,950; at 10 sat/vB ~3,500–3,900.

## 5. Sensitivity — exactly what each change costs

Measured against the 173-base / 109-witness reveal and the 137-base / 68-witness commit.

| Change | Effect on weight | Effect on vB |
|---|---|---|
| One extra key-path P2TR input | +41 base (+164) + 66 witness = **+230** | +57 or +58 (rounding) |
| One extra P2TR output | +43 base = **+172** | **+43** |
| P2TR → P2WPKH on one output | −12 base = −48 | **−12** (a 125-base commit is 142 vB exactly) |
| Sighash byte appended (non-default) | +1 witness | commit **+1** (616 → 617 → 155 vB); reveal usually stays put (801 → 802 → 201) |
| Deeper taproot tree, per level | +32 witness | **+8** (801 → 833 → 209) |
| Runestone payload ±1 byte | ±4 | 0 or ±1 depending on where the ceiling falls |

Two of these are worth memorising: **the commit is one weight unit from 155**, and **every additional P2TR output costs a full 43 vB**, not the 12 vB a P2WPKH conversion saves.

## 6. Assumptions that fix the totals

If the implementation differs on any line, the number moves — which is why this is a band:

1. **Reveal has exactly three outputs** — premine, runestone, change. No separate inscription postage output.
2. **Premine > 0**, so the pointer and its output exist.
3. **Divisibility 0 is not encoded** — the tag pair is absent, so the payload is 24 bytes and the script 27. (Earlier drafts wrote `01 00` and counted 26.)
4. **No spacers tag**, so no `Spacers` pair in the payload.
5. **Flags = 3** — etching plus terms, no turbo bit.
6. **`SIGHASH_DEFAULT`** on both spends, so 64-byte signatures.
7. **Single-leaf tree**, so a 33-byte control block.
8. **P2TR change and P2TR premine destination**; a P2WPKH change is −12 vB.

## 7. Bare push vs. canonical `ord wallet batch`

The 6-byte leaf is real in ord's own unit tests — they spend a tapscript of exactly `Builder::new().push_slice(rune.commitment())` to prove the commitment. It is **not** what `ord wallet batch` puts in a reveal. Canonical batch wraps the reveal in an inscription envelope (an `inscriptions:` entry is required, and is usually empty), so the leaf carries the envelope machinery plus the commitment push and is tens of bytes longer than a bare push.

| Variant | Tapscript | Witness | Weight | vB |
|---|---|---|---|---|
| Bare 6-byte push (hand-built) | 6 | 109 | 801 | **201** |
| Canonical batch, envelope leaf | ~50–60 | ~153–163 | ~845–855 | **~212–214** |

So the bare-push figures — 6-byte leaf, 201 vB reveal — are a **lower bound and a derivation aid**, not the shipping number. Any etch built by `Inscription::append_batch_reveal_script` must be measured, not assumed, and should land in the 205–225 band.

## 8. How to validate — bands, not equality

Run the batch in dry-run and check these, all pass/fail:

```
ord wallet batch --batch etch.yaml --dry-run
```

| Check | Pass condition |
|---|---|
| commit vsize | 150–160 vB (nominal 154) |
| commit outputs | exactly one `bc1p…` commitment output, at or above dust |
| reveal vsize | 205–225 vB (nominal ~213 for canonical batch) |
| reveal outputs | 3: premine, runestone, change |
| total | 350–390 vB |
| fee | ≤ 450 vB × your fee rate |
| payload | 24 bytes, `6a 5d 18 …`, no `01 00` pair |

Assert the **band**, and assert the **structure** — output count, script shape, commit address type. Do not assert `weight == 801` or `vsize == 201`: a correct etch with a 44-byte envelope leaf fails that while being entirely fine, and chasing two vB of "savings" is not worth a red check.

Diagnosis when the reveal is outside the band:

| Observed | Likely cause |
|---|---|
| ~246 | a fourth P2TR output — an inscription postage output is present |
| ~234 | fourth P2TR output with P2WPKH change (−12) |
| ~201 | bare-push leaf, not the batch envelope — probably not `ord wallet batch` at all |
| 26-byte payload in the hex | divisibility pair encoded by hand instead of left to ord |
| commit 142 | P2WPKH change instead of P2TR |
| commit 155 | an extra input or an appended sighash byte |

The commit's own fee is not part of this total: it is priced from its own vsize by `TransactionBuilder`, and it additionally carries the reveal fee, postage, and premine postage as its output value (`Target::Value`).

## 9. What this does not cover

- Wallet behaviour beyond the sensitivity table — extra inputs, P2WPKH change, a deeper tree, or a larger envelope all push past the band.
- The reveal's fee is estimated by `Plan::build_reveal_transaction` filling the commit input witness with a dummy 64-byte signature, the script, and the control block. The derivation above is that same shape, so the estimate and the final transaction should agree closely; if they do not, the difference is in the witness (script length), not in the fee rate.
- The exact envelope leaf length for this etch. It depends on the `inscriptions:` payload; measure it with `--dry-run` rather than predicting it.
