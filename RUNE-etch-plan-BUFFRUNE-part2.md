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

**Derived from the construction, not from field sizes.** Every byte below is attributed to the part that produces it. The commit is one P2TR key-path input and two P2TR outputs; the reveal spends the commitment output by script path and carries three outputs.

**These are expected sizes with a tolerance, not exact gates.** `ord wallet batch` may add an input, use P2WPKH change, or build a longer reveal script. A correct etch a few vB off these numbers is still correct — assert the band in §4.3, never equality.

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

### 4.2 Reveal — expected 201 vB for a 24-byte payload

| Part | Bytes |
|---|---|
| version | 4 |
| input count | 1 |
| input: txid 32 + vout 4 + empty scriptSig 1 + sequence 4 | 41 |
| output count | 1 |
| premine output (P2TR) | 43 |
| runestone output: value 8 + script length 1 + 27-byte script | 36 |
| change output (P2TR) | 43 |
| locktime | 4 |
| **base size** | **173** |
| segwit marker + flag | 2 |
| witness: count 3 + signature 65 + tapscript 7 + control block 34 | 107 |
| **weight** = 173 × 4 + 109 | **801** |
| **vsize** = ⌈801 ÷ 4⌉ | **201** |

Two of those numbers come from ord rather than from Bitcoin's framing, so they are worth showing.

**The 24-byte payload, not 26.** The runestone `OP_RETURN` is `OP_RETURN` (1) + `OP_PUSHNUM_13`, the runestone magic number `0x5d` (1) + one push of a 24-byte payload (1 + 24) = 27 bytes. The payload is **six** tag/value pairs, and there is no Divisibility pair at all:

| Tag | Field | Value | Bytes |
|---|---|---|---|
| 2 | Flags | `3` (etching + terms) | 2 |
| 4 | Rune | 22,625,212,692 | 6 |
| 5 | Symbol | 5,809 (₿) | 3 |
| 6 | Premine | 999,999,999 | 6 |
| 10 | Amount | 9,000 | 3 |
| 8 | Cap | 1,000,000 | 4 |

Stock ord omits the tag when divisibility is 0: `src/wallet/batch/plan.rs` builds the etching with `divisibility: (etching.divisibility > 0).then_some(etching.divisibility)`, so `None` is never encoded, and this has been true since 0.10.0 ("Don't encode divisibility if zero", PR #2510). The earlier `01 00` pair cost 2 bytes that a stock etch does not carry — hence 24 bytes, 27-byte script, 36-byte output, 173-byte base.

Values are LEB128, so a value costs ⌈bits ÷ 7⌉ bytes: the rune needs 35 bits → 5, the premine 30 → 5, the cap 20 → 3, the amount 14 → 2, the symbol 13 → 2. The tag numbers are ord's own, and `Divisibility`, `Spacers` and `Symbol` are odd tags (1, 3, 5) — which is why the runestone can carry fields out of numeric order.

**The tapscript is not a 6-byte bare push in a real batch.** ord's unit-test leverage a leaf of `script::Builder::new().push_slice(rune.commitment())` — for `BUFFRUNE` that is `0x05` + `14 59 91 44 05`, six bytes. It is a useful floor and a clean way to derive the rest of the reveal, but canonical `ord wallet batch` wraps the reveal in an inscription envelope (the `inscriptions:` entry is required, usually empty), so the real leaf is tens of bytes longer and the reveal lands nearer 212–214 vB. Measure it with `--dry-run`.

**Total: 154 + 201 = 355 vB nominal**, band ~350–390 vB. The earlier figures said 385–390 because they padded the reveal twice: a ~70-byte payload in one draft, then 26 bytes plus a leaf that batch does not build.

### 4.3 What to assert

| Check | Pass condition |
|---|---|
| commit vsize | 150–160 vB |
| reveal vsize | 205–225 vB |
| total | 350–390 vB |
| reveal outputs | 3 — premine, runestone, change |
| payload | 24 bytes; no `01 00` Divisibility pair |

Do not gate on `201` or `weight == 801`. Those describe a hand-built bare-push reveal; a correct `ord wallet batch` etch with a slightly larger envelope leaf would fail such a gate while being entirely correct. The byte-level derivation and the sensitivity table live in [RUNE-fee-byte-breakdown.md](RUNE-fee-byte-breakdown.md).
