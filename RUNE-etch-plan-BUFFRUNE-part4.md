# RUNE etch plan — BUFFRUNE · part 4

Part 4 of 6: the runbook, steps 0 through 4. Previous is [part 3](RUNE-etch-plan-BUFFRUNE-part3.md); next is [part 5](RUNE-etch-plan-BUFFRUNE-part5.md).

## 6. Runbook — ordered, one gate per step

**Execution path:** `ord wallet etch` (ord's reference implementation). Every step below assumes ord; no third-party etching service is used. The parameters, fees, and byte figures are unchanged.

Command template (add `--dry-run` to build and review without broadcasting):

```
ord wallet etch --fee-rate <RATE> --chain main \
  --rune BUFFRUNE --symbol ᚱ --divisibility 0 \
  --premine 999999999 --supply 9999999999 \
  --amount 9000 --cap 1000000
```

If a gate fails, stop there. Every step after a failed gate spends more fee for nothing.

| Step | Action | Gate before you continue |
|---|---|---|
| 0 | Confirm the name is free | indexer returns 0 matches for `BUFFRUNE` |
| 1 | Lock the parameters | supply identity = 9,999,999,999 exactly |
| 2 | Fund a taproot address | balance ≥ etch fee + ~1,000 sats postage |
| 3 | Build the etch, read the review screen | every field matches §1 |
| 4 | Sign + broadcast the **commit** | commit txid exists, commitment output is P2TR |
| 5 | **Wait 6 blocks** | commit shows 6 confirmations |
| 6 | Broadcast the **reveal** | reveal spends the commit outpoint and is mined |
| 7 | Confirm the rune exists | explorer shows rune ID, premine, terms |
| 8 | Logo (separate transaction) | inscription confirmed, submission acknowledged |

### Step 0 — Confirm the name is still free

**Do:** query the public indexer (`open-api.unisat.io/v1/indexer/runes/info-list?rune=BUFFRUNE`, no key needed), your wallet's rune-name screen, or Ordiscan's checker.

**Gate:** zero results. Anything else means the name is taken — stop and switch to `BUFFRUNES` or `FREEBUFF`.

**Why this one expires:** a commit broadcast against a name someone else revealed first is a wasted fee. The check also cannot see a competitor's broadcast-but-unrevealed commit, so it only tells you the name was free as of the last confirmed block.

### Step 1 — Lock the parameters

**Do:** these are the values you will pass as flags to `ord wallet etch` in Step 3. Write them down before you start.

| Field | Value |
|---|---|
| Name | `BUFFRUNE` |
| Symbol | `ᚱ` |
| Divisibility | `0` |
| Premine | `999999999` |
| Amount per mint | `9000` |
| Mint cap | `1000000` |
| Mint start / end height | none / none |
| Turbo | off |

**Gate:** `999,999,999 + (9,000 × 1,000,000) = 9,999,999,999`. If the wallet displays a different total supply, a field is wrong. Fixing it now is free; after the reveal it is permanent.

### Step 2 — Fund a taproot address

**Do:** send ~3,000 sats to a taproot (`bc1p…`) address in the wallet you will etch from. Use the same wallet for commit and reveal — the reveal has to spend the commit's output.

**Gate:** confirmed balance ≥ your chosen fee rate from §4 plus ~1,000 sats postage.

**Stop if** the address starts `bc1q…` or is legacy. The commitment must be a pay-to-taproot output; a non-taproot funding address cannot produce one.

### Step 3 — Build the etch, then read the review screen

**Do:** build and review without broadcasting (dry run):

```
ord wallet etch --dry-run --fee-rate 2 --chain main \
  --rune BUFFRUNE --symbol ᚱ --divisibility 0 \
  --premine 999999999 --supply 9999999999 \
  --amount 9000 --cap 1000000
```

(Use `--commit-fee-rate` too if you want the commit at a different rate; default is the same as `--fee-rate`.) ord prints the commit and reveal PSBTs, the fee, and the vsize — compare to §4 (154 / 203 vB). Do not sign yet.

**Verify field by field:** name exactly `BUFFRUNE` with no spacers · symbol exactly one code point · divisibility `0` · premine `999999999` · amount `9000` · cap `1000000` · total supply `9999999999` · fee rate what you intended, fee at the rate you intended times roughly 357 vB, with 400–450 vB the sane upper bound from §4.

You should see **two** transactions named in the flow: a commit and a reveal. A wallet offering a single-transaction etch is not doing the Runes commit protocol — stop.

### Step 4 — Sign and broadcast the commit

**Do:** sign and broadcast the commit (ord then waits 6 blocks and broadcasts the reveal automatically):

```
ord wallet etch --fee-rate 2 --chain main \
  --rune BUFFRUNE --symbol ᚱ --divisibility 0 \
  --premine 999999999 --supply 9999999999 \
  --amount 9000 --cap 1000000
```

ord signs with the wallet, broadcasts the commit, records the pending etching, and prints the commit txid. Keep the terminal open. To gate manually after the commit, interrupt (Ctrl-C) — the pending etching is saved; resume later with `ord wallet resume`.

**Verify:** you get a txid back and it appears in a mempool explorer · exactly one output is `bc1p…` (that is the commitment output) · note its `txid:vout`.

**The commitment payload — read the caveat before you rely on this.** The commit's taproot leaf must carry a data push of the name's value: the integer `22,625,212,692` encoded little-endian, with trailing zero bytes trimmed. Applying that rule gives 5 bytes, `14 59 91 44 05`. Both halves of the rule are ord's own code rather than my paraphrase: `Rune::commitment()` serialises the value with `to_le_bytes()`, strips trailing zero bytes, and returns what remains.

**Separate the two claims that were tangled together here.** The *number* `22,625,212,692` is now checked — the derivation below reproduces it from ord's own name encoding, so it is arithmetic you can redo rather than a figure to accept. The *bytes appearing in a real commit transaction* are still unobserved: nobody has inspected a wallet's tapscript for this name. That second claim is about your wallet, not about the protocol. A mismatch is not evidence your wallet is wrong, and it is not a reason to abort a correct etch.

**What to check instead, ordered by how much it deserves your trust:**

- **Structural — rely on this.** The commitment tapscript contains exactly one data push, between 1 and 26 bytes, inside a `bc1p…` output, and the reveal spends that outpoint. A correct wallet always produces that shape; it is what the protocol requires, and it is checkable without knowing the expected bytes.
- **Advisory — do not act on this alone.** The push equals `14 59 91 44 05`. If it differs, the two most likely causes are this document being wrong, or the name having been encoded from a typo. Rank them in that order.
- **Decisive.** Rehearse the full sequence on signet or testnet with a throwaway name. If the etch lands there, your wallet builds commitments correctly and neither my string nor my arithmetic is load-bearing. The rehearsal runbook alongside this plan has the throwaway name to use, the tapscript hex to expect, and one correction: the commitment is not visible in the commit transaction at all — it appears only in the *reveal's* witness, as `vin[0].txinwitness[1]`.

**If you want the byte string confirmed before mainnet,** derive it independently rather than trusting this doc. Here is everything you need to do that.

**How `BUFFRUNE` becomes `22,625,212,692`.** A rune's name and its integer value are the same object in two notations, so this is checkable arithmetic. The encoding is base-26 with `A`=0 … `Z`=25, plus one twist that is easy to miss: **before each multiply, the running value is incremented by one.** ord's parser is four lines:

```
x = 0
for i, c in name:
    if i > 0: x += 1
    x = x * 26 + (c - 'A')
```

The `x += 1` is what makes fixed-length names map onto contiguous integers with no gaps. Worked through for `BUFFRUNE`:

| # | Letter | Index | Start | +1 | × 26 | + index | Running |
|---|---|---|---|---|---|---|---|
| 1 | `B` | 1 | 0 | — | 0 | +1 | 1 |
| 2 | `U` | 20 | 1 | 2 | 52 | +20 | 72 |
| 3 | `F` | 5 | 72 | 73 | 1,898 | +5 | 1,903 |
| 4 | `F` | 5 | 1,903 | 1,904 | 49,504 | +5 | 49,509 |
| 5 | `R` | 17 | 49,509 | 49,510 | 1,287,260 | +17 | 1,287,277 |
| 6 | `U` | 20 | 1,287,277 | 1,287,278 | 33,469,228 | +20 | 33,469,248 |
| 7 | `N` | 13 | 33,469,248 | 33,469,249 | 870,200,474 | +13 | 870,200,487 |
| 8 | `E` | 4 | 870,200,487 | 870,200,488 | 22,625,212,688 | +4 | **22,625,212,692** |

Then to bytes. `22,625,212,692` is `0x0544915914` — five bytes, most significant `05`. Little-endian reverses them to `14 59 91 44 05`, and the highest byte is non-zero so there is nothing to trim. A value ending in `00` bytes would yield a shorter push, which is exactly what the trimming in `Rune::commitment()` is for.

**Closed form, as a cross-check on the table.** For an n-letter name with letter indices d₀…dₙ₋₁:

```
value = Σ dᵢ · 26^(n−1−i)  +  (26ⁿ − 26) / 25
```

For `BUFFRUNE` the first term is `14,272,130,110` and the second — a constant every 8-letter name shares, equal to the value of `AAAAAAAA` — is `8,353,082,582`. Sum: `22,625,212,692`. Two routes, one answer.

**Pin your implementation on these six before trusting it:** `A`→0, `B`→1, `Z`→25, `AA`→26, `AB`→27, `BA`→52. They are printed in the Runes handbook and they fix the scheme. Code that reproduces all six will reproduce `BUFFRUNE`.

**The mistake that looks right.** Drop the `+1` and use plain base-26, and `BUFFRUNE` comes out as `14,272,130,110` — a plausible number that encodes a different name. If your own derivation yields exactly that, you have omitted the carry. Nothing is wrong with the etch.

**Record:** commit txid, and the exact P2TR outpoint. Steps 5 and 6 both depend on it.
