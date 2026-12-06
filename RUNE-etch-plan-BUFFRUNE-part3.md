# RUNE etch plan — BUFFRUNE · part 3

Part 3 of 6: wallet variance, the fee table, postage, and the logo path. Previous is [part 2](RUNE-etch-plan-BUFFRUNE-part2.md); next is [part 4](RUNE-etch-plan-BUFFRUNE-part4.md).

**Where your wallet will differ.** The construction above is fixed; the variance is in how the wallet funds and addresses it.

- **Each extra key-path P2TR input:** 41 base + 66 witness = 230 weight ≈ **+57 vB**.
- **P2WPKH change instead of P2TR:** 22-byte script versus 34 ≈ **−12 vB** per output.
- **A non-default sighash in the reveal:** +1 witness byte.
- **A deeper taproot tree:** +32 bytes per control-block level, so +8 vB.
- **A missing inscription postage output:** −43 vB, and a three-output reveal instead of four. That is the shape the earlier drafts assumed; canonical `batch` always emits it, because the `inscriptions:` entry is mandatory and entry 0 carries the rune.
- **The tapscript leaf `T`:** the only large unknown. `T` ≈ 50–60 bytes gives a 255–257 vB reveal; a bare 6-byte push gives 244, which is a floor rather than something `batch` builds.

**Budget a ceiling, not a size.** The nominal total is ~409 vB — commit 154 plus reveal ~255 — inside a 380–460 band. Part 4 gates on the fee instead of the size: `300 × fee_rate ≤ total_fees ≤ 600 × fee_rate`, with the dry run's `total_fees ÷ fee_rate` expected to land in 380–460.

| Fee rate | Total fee at 409 vB | ≈ USD @ $59,500 |
|---|---|---|
| 1 sat/vB | 409 sats | $0.24 |
| 2 sat/vB | 818 sats | $0.49 |
| 3 sat/vB | 1,227 sats | $0.73 |
| 5 sat/vB | 2,045 sats | $1.22 |
| 10 sat/vB | 4,090 sats | $2.43 |
| 20 sat/vB | 8,180 sats | $4.87 |
| 50 sat/vB | 20,450 sats | $12.17 |

The network is quiet right now — median block fee rate around **0.12 sat/vB**, next-block inclusion around **2 sat/vB** — so this is a cheap window. 2–3 sat/vB gets confirmed promptly.

**Add postage, not fee:** the reveal has four outputs and two of them hold sats that stay yours. The inscription postage output takes `postage` from `etch.yaml` (1,000 here; P2TR dust is 330), and the premine output takes ord's 10,000-sat `TARGET_POSTAGE`. That is ~11,000 sats locked in your own addresses, not spent.

**Fund the wallet with ~20,000 sats** at 2 sat/vB: ~820 sats of fee plus ~11,000 of postage, with slack for an extra input.

## 5. The image is a separate transaction

Runes have **no metadata field** — no content, no image, no name-to-file link. An etch carries only name, symbol, divisibility, supply, and terms.

To get a logo showing on Ordiscan, you inscribe the image separately as a normal ordinals inscription, then submit that inscription ID through Ordiscan's rune logo / verification flow. It's off-protocol and they decide whether to display it. It does **not** change the rune and it does **not** make the image part of the token.

**Derived from the construction.** An inscription is also two transactions, and the reveal carries the file in its witness, where a byte costs 1 weight unit instead of 4. The "discount" is just that witness bytes escape the ×4, not a separate rule.

**The reveal script** is `<32-byte pubkey> OP_CHECKSIG` followed by the envelope, so 54 bytes exist before any content:

| Part | Bytes |
|---|---|
| `OP_FALSE` + `OP_IF` | 2 |
| push `"ord"` (0x03 + 3) | 4 |
| push tag `1`, the content-type field | 2 |
| push `"image/png"` (0x09 + 9) | 10 |
| empty push, ending the fields and starting the body | 1 |
| `OP_ENDIF` | 1 |
| **envelope overhead** | **20** |
| pubkey push + `OP_CHECKSIG` | 34 |
| **script before content** | **54** |

**Content pushes.** Taproot caps a data push at 520 bytes, so an N-byte body becomes ⌈N ÷ 520⌉ pushes carrying 3 bytes of length each (`0x4d` + 2-byte length); a final chunk of 76–255 bytes costs 2, and ≤75 costs 1. Content therefore occupies N + 3⌈N ÷ 520⌉ script bytes.

**The reveal transaction.** 137 base (P2TR recipient and change) + 2 marker/flag + witness, where witness = 1 (item count) + 65 (signature) + 3 (script-length varint) + 34 (control block) + script. Those figures assume recipient plus change only; inscribing through `ord wallet batch` adds the inscription's postage output, so add 43 vB to each row below.

| File | Script | Witness | Weight | Reveal vB | Total vB (+154 commit) | @ 2 sat/vB | ≈ USD |
|---|---|---|---|---|---|---|---|
| 10 KB (10,240 B) | 10,354 | 10,457 | 11,007 | 2,752 | 2,906 | 5,812 sats | $3.46 |
| 50 KB (51,200 B) | 51,550 | 51,653 | 52,203 | 13,051 | 13,205 | 26,410 sats | $15.71 |
| 200 KB (204,800 B) | 206,036 | 206,141 | 206,691 | 51,673 | 51,827 | 103,654 sats | $61.67 |

**The closed form**, if you'd rather not track the table:

```
total ≈ 0.25 × size + 331 + 0.75 × ⌈size / 520⌉
```

That is why the old `0.25 × fileSize + ~350` was close but consistently a few percent low: it dropped the per-chunk length bytes, which grow with the file. At 200 KB that omission was worth about 1,500 vB.

**P2TR versus P2WPKH destinations.** The commit output is always taproot — it has to be, since the reveal script lives in its tree. The recipient and change outputs can be either, and each P2WPKH output is a 22-byte script instead of 34:

- **−12 vB per output** converted from P2TR to P2WPKH. A 10 KB inscription with a P2WPKH recipient and P2WPKH change comes to 2,728 + 142 = **2,870 vB** rather than 2,906.
- The commit's own change output follows the same rule: 125 base bytes instead of 137, so **142 vB** instead of 154.

**Parent-child.** A child declares provenance with tag `3`, whose value is the parent's 36-byte inscription ID — 2 bytes of tag push plus 37 of value, so +39 script bytes, about **+10 vB**. The tag is the cheap half. For the claim to be valid the reveal must also spend the parent's UTXO and carry its sat onward:

| Part | Size effect |
|---|---|
| Parent tag and its 36-byte ID | +39 witness bytes ≈ +10 vB |
| Extra input spending the parent (P2TR key path) | +230 weight ≈ +57 vB |
| Extra output holding the parent sat (P2TR) | +43 base bytes ≈ +12 vB |
| **Total for a child inscription** | **≈ +94 vB** |

Keep the logo small — a 512×512 PNG under 20 KB reads fine on an explorer tile. At 20 KB the derived cost is about 5,480 vB, roughly $6.50 at 2 sat/vB; a 10 KB file halves that.
