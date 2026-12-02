# RUNE etch plan — BUFFRUNE · part 2

Part 2 of 6: supply designs and the fee derivation. Back to [part 1](RUNE-etch-plan-BUFFRUNE.md); next is [part 3](RUNE-etch-plan-BUFFRUNE-part3.md).

## 3. Supply designs

Your original sketch — max supply 9,999,999,999, then fill 999,999 wallets each with the max supply — is arithmetically impossible, because rune supply is conserved and can never exceed what the etch declares (9,999,999,999 × 999,999 ≈ 1.0 × 10¹⁹). Here are three designs that do add up.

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

**Derived from the construction, not from field sizes.** Every byte below is attributed to the part that produces it. The commit is one P2TR key-path input and two P2TR outputs; the reveal spends the commitment output by script path and carries three outputs. Both totals are hand-computed from Bitcoin's serialization rules plus ord's own encoders, which are quoted where they decide a size.

**Commit — 154 vB**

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

**Reveal — 203 vB**

| Part | Bytes |
|---|---|
| version | 4 |
| input count | 1 |
| input: txid 32 + vout 4 + empty scriptSig 1 + sequence 4 | 41 |
| output count | 1 |
| premine output (P2TR) | 43 |
| runestone output: value 8 + script length 1 + 29-byte script | 38 |
| change output (P2TR) | 43 |
| locktime | 4 |
| **base size** | **175** |
| segwit marker + flag | 2 |
| witness: count 3 + signature 65 + tapscript 7 + control block 34 | 107 |
| **weight** = 175 × 4 + 109 | **809** |
| **vsize** = ⌈809 ÷ 4⌉ | **203** |

Two of those numbers come from ord rather than from Bitcoin's framing, so they are worth showing.

**The 6-byte commitment tapscript.** ord builds that leaf with `script::Builder::new().push_slice(rune.commitment())`, and its runes tests spend exactly that script. For `BUFFRUNE` the commitment is `14 59 91 44 05`, so the leaf is the push opcode `0x05` followed by those five bytes — 6 bytes, carried in the witness with a 1-byte length prefix. The control block is 33 bytes plus 1 length byte, because the tree has a single leaf.

**The 29-byte OP_RETURN.** `OP_RETURN` (1) + `OP_PUSHNUM_13`, the runestone magic number `0x5d` (1) + one push of a 26-byte payload (1 + 26). The payload is seven tag/value pairs, each a varint tag then a varint value, in the order `encipher()` writes them:

| Tag | Field | Value | Bytes |
|---|---|---|---|
| 2 | Flags | `3` (etching + terms) | 2 |
| 4 | Rune | 22,625,212,692 | 6 |
| 1 | Divisibility | `0` | 2 |
| 5 | Symbol | 5,809 (`ᚱ`) | 3 |
| 6 | Premine | 999,999,999 | 6 |
| 10 | Amount | 9,000 | 3 |
| 8 | Cap | 1,000,000 | 4 |

Values are LEB128, so a value costs ⌈bits ÷ 7⌉ bytes: the rune needs 35 bits → 5, the premine 30 → 5, the cap 20 → 3, the amount 14 → 2, the symbol 13 → 2. The tag numbers are ord's own, and `Divisibility`, `Spacers` and `Symbol` are odd tags (1, 3, 5) — which is why the runestone can carry fields out of numeric order.

**Total: 154 + 203 = 357 vB.** The earlier figures said 385–390 because they padded the reveal: the payload was assumed to be ~70 bytes when the real one is 26.
