# Fee byte breakdown — 154 vB commit, 203 vB reveal

Byte-level derivation of the two transaction sizes the BUFFRUNE fee estimate rests on, so the implementation can be checked against it before anything is funded. This restates part 2's totals from first principles and names every assumption that fixes them.

Scope: the **bare-push** etch, where the tapscript is the 6-byte commitment push alone. The canonical `ord` envelope form is larger and is covered in §7.

## 0. Rules used

- **Weight (BIP141)** = `base_size × 4 + witness_bytes`, where `witness_bytes` includes the 2-byte marker/flag.
- **vsize** = `⌈weight ÷ 4⌉`. The ceiling matters: it hides 1–3 unused weight units.
- **CompactSize** count/len fields are 1 byte below 253, 3 bytes at 253–65,535.
- **P2TR output** = value 8 (LE) + script length 1 + `OP_1 <32-byte x-only key>` 34 = **43 bytes**.
- **Segwit marker/flag** = 2 bytes, counted in weight only, never in base size.
- **Taproot key-path witness** (commit spend) = 1 item, 64-byte Schnorr signature under `SIGHASH_DEFAULT` (no appended sighash byte).
- **Taproot script-path witness** (reveal spend) = 3 items: 64-byte signature, leaf script, control block. A single-leaf tree gives a 33-byte control block (1 parity/version byte + 32-byte internal key, depth 0).

## 1. Commit transaction — 137 base, weight 616, **154 vB**

One P2TR key-path input, two P2TR outputs (commitment + change).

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

Exact division, no rounding. **The commit sits on a weight boundary: one extra weight unit makes it 155 vB.**

## 2. Reveal transaction — 175 base, weight 809, **203 vB**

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
| runestone output: value 8 + len 1 + script 29 | 38 | 128 |
| change output (P2TR) | 43 | 171 |
| locktime | 4 | 175 |
| **base size** | | **175** |

| Witness part | Bytes |
|---|---|
| marker + flag | 2 |
| item count (3) | 1 |
| signature: length 1 + 64 | 65 |
| tapscript: length 1 + script 6 | 7 |
| control block: length 1 + 33 | 34 |
| **witness total** | **109** |

```
weight = 175 × 4 + 109 = 700 + 109 = 809
vsize  = ⌈809 / 4⌉ = ⌈202.25⌉ = 203
```

The ceiling is load-bearing: 809 weight is **202.25 vB**, and the fee is paid on 203.

## 3. The two sub-derivations inside the reveal

### 3a. Runestone script — 29 bytes

| Part | Bytes |
|---|---|
| `OP_RETURN` (0x6a) | 1 |
| `OP_PUSHNUM_13` (0x5d), the magic number | 1 |
| push prefix for a 26-byte payload (0x1a) | 1 |
| payload | 26 |
| **total** | **29** |

The 26-byte payload is seven tag/value pairs, each a varint tag then a LEB128 value:

| Tag | Field | Value | Bytes |
|---|---|---|---|
| 2 | Flags | 3 (etching + terms) | 2 |
| 4 | Rune | 22,625,212,692 | 6 |
| 1 | Divisibility | 0 | 2 |
| 5 | Symbol | 5,809 (`ⱱ`) | 3 |
| 6 | Premine | 999,999,999 | 6 |
| 10 | Amount | 9,000 | 3 |
| 8 | Cap | 1,000,000 | 4 |
| | | | **26** |

LEB128 costs `⌈bits ÷ 7⌉` bytes: rune 35 bits → 5, premine 30 → 5, cap 20 → 3, amount 14 → 2, symbol 13 → 2, plus one tag byte each. Tags 1, 3, 5 are ord's odd tags, which is why divisibility and symbol can appear out of numeric order.

### 3b. Leaf and control block

- Tapscript = `0x05` + `14 59 91 44 05` = **6 bytes** (a 5-byte data push, nothing else).
- Control block = **33 bytes**, because the tree has exactly one leaf (depth 0).

## 4. Arithmetic in one place

```
weight_commit = 4 × 137 + 2 + 66   = 616  → 154 vB
weight_reveal = 4 × 175 + 2 + 107  = 809  → 203 vB
total                                  = 357 vB

fee = fee_rate × 357
```

Cross-check against the fee table: 357 vB at 2 sat/vB = 714 sats, at 5 sat/vB = 1,785 sats, at 10 sat/vB = 3,570 sats.

## 5. Sensitivity — exactly what each change costs

| Change | Effect on weight | Effect on vB |
|---|---|---|
| One extra key-path P2TR input | +41 base (+164) + 66 witness = **+230** | +57 or +58 (rounding) |
| One extra P2TR output | +43 base = **+172** | **+43** |
| P2TR → P2WPKH on one output | −12 base = −48 | **−12** (commit at 125 base = 142 vB exactly) |
| Sighash byte appended (non-default) | +1 witness | commit **+1** (616 → 617 → 155 vB); reveal stays 203 (809 → 810) |
| Deeper taproot tree, per level | +32 witness | **+8** (809 → 841 → 211) |
| Runestone payload ±1 byte | ±4 | 0 or ±1 depending on where the ceiling falls |

Two of these are worth memorising: **the commit is one weight unit from 155**, and **every additional P2TR output costs a full 43 vB**, not the 12 vB a P2WPKH conversion saves.

## 6. Assumptions that fix the totals

If the implementation differs on any line, the total moves:

1. **Reveal has exactly three outputs** — premine, runestone, change. No separate inscription postage output.
2. **Premine > 0**, so the pointer and its output exist.
3. **Divisibility tag is written** even at `0` (2 payload bytes).
4. **No spacers tag**, so no `Spacers` pair in the payload.
5. **Flags = 3** — etching plus terms, no turbo bit.
6. **`SIGHASH_DEFAULT`** on both spends, so 64-byte signatures.
7. **Single-leaf tree**, so a 33-byte control block.
8. **P2TR change and P2TR premine destination**; a P2WPKH change is −12 vB.

## 7. The envelope form is a different number

| Variant | Tapscript | Witness | Weight | vB |
|---|---|---|---|---|
| Bare 6-byte push | 6 | 109 | 809 | **203** |
| `ord` envelope, 54-byte script | 54 | 157 | 857 | **215** |

The envelope adds 48 witness bytes (script 54 instead of 6, plus its length prefix), which is +12 vB. The 154 / 203 split is only valid for the bare-push leaf; anything using `Inscription::append_batch_reveal_script` must be re-measured against §2 rather than assumed.

## 8. How to validate before implementation

Run the batch in dry-run and compare three numbers per transaction, not just the total:

```
ord wallet batch --batch etch.yaml --dry-run
```

| Check | Commit | Reveal |
|---|---|---|
| base size | 137 | 175 |
| weight | 616 | 809 |
| vsize | 154 | 203 |

Assert **weight**, not vsize. The ceiling means two different constructions can both round to 203; 809 is the only number that proves the layout.

Diagnosis when the reveal does not read 203:

| Observed | Likely cause |
|---|---|
| 246 | a fourth P2TR output — an inscription postage output is present |
| 215 | the `ord` envelope tapscript was used instead of the bare push |
| 234 | fourth P2TR output with P2WPKH change (−12) |
| 203 but weight ≠ 809 | different payload or witness shape that happens to round the same |

The commit's own fee is not part of this total: it is priced from its 154 vB by `TransactionBuilder`, and it additionally carries the reveal fee, postage, and premine postage as its output value (`Target::Value`).

## 9. What this does not cover

- Wallet variance beyond the sensitivity table — a wallet adding inputs, using P2WPKH change, or a deeper tree will exceed 357 vB.
- The reveal's fee is estimated by `Plan::build_reveal_transaction` filling the commit input witness with a dummy 64-byte signature, the script, and the control block. The derivation above is that same shape, so the estimate and the final transaction should agree byte for byte. If they do not, the difference is in the witness, not in the fee rate.
