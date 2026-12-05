# RUNE etch plan — BUFFRUNE · part 4

Part 4 of 6: the runbook, steps 0 through 4. Previous is [part 3](RUNE-etch-plan-BUFFRUNE-part3.md); next is [part 5](RUNE-etch-plan-BUFFRUNE-part5.md).

## 6. Runbook — ordered, one gate per step

**Execution path:** `ord wallet batch --batch etch.yaml` — ord's reference implementation, and the only subcommand that etches a rune. There is no `ord wallet etch`.

What `batch` does with an etching (`src/wallet/batch/plan.rs`, `Plan::inscribe`): it builds **both** transactions up front, signs both, imports a recovery descriptor for the commit output, broadcasts the **commit**, then calls `wait_for_maturation` — which waits for the commit to reach six confirmations and broadcasts the saved **reveal** itself. One command, two transactions, about an hour apart.

The `inscriptions:` list is **not** optional even though this etch inscribes nothing: `File::load` rejects an empty list ("batchfile must contain at least one inscription"), and the **first entry** is what carries the rune commitment — `inscriptions()` passes the rune to entry 0 only. One empty entry is enough, and it is the mechanism, not a workaround.

### The batchfile — `etch.yaml`

```yaml
mode: separate-outputs
postage: 1000

inscriptions:
  -

etching:
  rune: BUFFRUNE
  divisibility: 0
  premine: 999999999
  supply: 9999999999
  symbol: ᚱ
  terms:
    amount: 9000
    cap: 1000000
  turbo: false
```

| Key | Why this value |
|---|---|
| `mode` | Required. `separate-outputs` puts each inscription on its own postage-sized output; with a single entry `shared-output` behaves the same. |
| `postage` | Sats locked in the inscription output, which is your own change address. Recoverable, not a fee. Must clear dust (330 for P2TR); 1,000 is comfortable. Omit it and ord uses its 10,000 default. |
| `inscriptions: -` | One empty inscription. Required, and the rune commitment rides on entry 0. |
| `rune` | `BUFFRUNE`. Spacers are written as `•` (e.g. `THE•BEST•RUNE`); this name has none. |
| `divisibility` | `0`, so `premine` and `supply` are whole units. At 0 ord **omits the tag entirely** (`(divisibility > 0).then_some(...)`) — that is why the payload is 24 bytes, not 26. |
| `premine` | `999999999`, delivered to your change address by the reveal. |
| `supply` | `9999999999`. Must equal `premine + terms.cap × terms.amount`; ord enforces this and refuses otherwise. |
| `symbol` | `ᚱ` (U+16B1). Exactly one code point. |
| `terms.amount` / `terms.cap` | `9000` per mint, `1,000,000` mints. |
| `turbo` | `false`. Opting in is irreversible and not needed here. |

Command template (add `--dry-run` to build both transactions and print them without broadcasting):

```
ord --index-runes wallet batch --fee-rate <RATE> --batch etch.yaml --dry-run
```

`--index-runes` is a prerequisite, not decoration: `check_etching` refuses to etch unless the wallet has a rune index. On an index that was never built with it, the first run spends a while indexing — do that before the dry run, not during it.

If a gate fails, stop there. Every step after a failed gate spends more fee for nothing.

| Step | Action | Gate before you continue |
|---|---|---|
| 0 | Confirm the name is free | dry run does not refuse the rune |
| 1 | Lock the parameters in `etch.yaml` | supply identity = 9,999,999,999 exactly |
| 2 | Fund a taproot address | balance ≥ fee ceiling + ~11,000 sats of postage |
| 3 | Dry run, read the two transactions | two txids, both PSBTs, fee under the ceiling |
| 4 | Broadcast the **commit** | commit txid exists, commitment output is P2TR |
| 5 | **Wait 6 blocks** | commit shows 6 confirmations |
| 6 | Reveal broadcast | ord sends it itself; reveal spends the commit outpoint |
| 7 | Confirm the rune exists | explorer shows rune ID, premine, terms |
| 8 | Logo (separate transaction) | inscription confirmed, submission acknowledged |

### Step 0 — Confirm the name is still free

**Do:** the authoritative check is the dry run in Step 3, because ord implements the protocol rule inside `check_etching`. It refuses in three cases that matter here:

- `rune \`BUFFRUNE\` has already been etched` — `wallet.get_rune` found it.
- `rune \`BUFFRUNE\` is reserved` — `Rune::is_reserved`.
- `rune is less than minimum for next block` — `Rune::minimum_at_height(reveal_height)`. This is the real availability rule: short names unlock over time.

**Gate:** the dry run reaches Step 3's output instead of stopping on one of those lines.

A public indexer (`open-api.unisat.io/v1/indexer/runes/info-list?rune=BUFFRUNE`, no key) or Ordiscan is a cheap pre-check before you spend an hour indexing, but it is not the gate — it does not know about a competitor's broadcast-but-unrevealed commit. Nothing does, which is why the rule is expressed as a minimum value rather than a lock.

### Step 1 — Lock the parameters

**Do:** the values live in `etch.yaml` now, not on the command line. Write the file once, then read it back before every run.

| Field | Value |
|---|---|
| Name | `BUFFRUNE` |
| Symbol | `ᚱ` |
| Divisibility | `0` |
| Premine | `999999999` |
| Amount per mint | `9000` |
| Mint cap | `1000000` |
| Supply | `9999999999` |
| Mint start / end height | none / none |
| Turbo | `false` |

**Gate:** `999,999,999 + (9,000 × 1,000,000) = 9,999,999,999`. ord re-checks this and refuses with `\`supply\` not equal to \`premine\` + \`terms.cap\` * \`terms.amount\``, so a wrong number fails loudly rather than etching a wrong supply. Do not rely on that — read the file.

### Step 2 — Fund a taproot address

**Do:** send sats to a taproot (`bc1p…`) address in the wallet you will etch from. Use the same wallet for commit and reveal — the reveal has to spend the commit's output, and `batch` signs the reveal against the commit it just built.

**Gate:** confirmed balance ≥ the fee ceiling from Step 3 plus ~11,000 sats that end up locked in outputs rather than spent: 1,000 postage, 10,000 for the premine output (`TARGET_POSTAGE`). At 2 sat/vB that is ~12,000 sats; fund 20,000 and stop thinking about it.

**Stop if** the address starts `bc1q…` or is legacy. The commitment must be a pay-to-taproot output.

### Step 3 — Dry run, then read the two transactions

**Do:**

```
ord --index-runes wallet batch --fee-rate 2 --batch etch.yaml --dry-run
```

`--dry-run` builds the commit and the reveal, calls `wallet_process_psbt` on the commit, and returns without signing or broadcasting anything. It prints a JSON summary naming both transactions, carrying both PSBTs, a `total_fees` figure in sats, and `reveal_broadcast: false`.

**It does not print a vsize.** That is why the old 154 / 203 comparison was never actually available on this path — there is nothing in the output to compare against. The fee ceiling below is the replacement.

**What the dry run proves by itself:** before returning, `create_batch_transactions` runs `Runestone::decipher` on the reveal it built and asserts the result equals the etching you asked for. A dry run that succeeds is ord's own confirmation that the 24-byte payload encodes exactly the rune, premine, symbol and terms in the YAML. You do not have to check the hex by hand to trust the encoding.

**Gates — structural, all pass/fail:**

| Check | Pass condition |
|---|---|
| Two transactions | `commit` and `reveal` are both present and are **different** txids |
| Both PSBTs | `commit_psbt` and `reveal_psbt` are both non-empty base64 |
| Nothing sent | `reveal_broadcast` is `false`; neither txid appears in a mempool explorer |
| Reveal spends the commit | reveal input 0 is the commit outpoint — this is how you identify the commitment output |
| Commitment output type | that outpoint's address is `bc1p…` |
| Fee ceiling | `total_fees ≤ 600 × fee_rate`, and `≥ 300 × fee_rate` |
| Implied size | `total_fees ÷ fee_rate` lands ~380–460 vB for this etch |

**Do not count `bc1p…` outputs.** A taproot wallet's change address is also `bc1p…`, so the commit normally has **two**: the commitment and the change. The one that matters is the one the reveal spends (`vin[0]`), and its address is taproot. "Exactly one bc1p output" is the wrong test and will fail a correct build.

**Do not gate on `total_fees ÷ fee_rate` equalling a specific number either.** The canonical reveal carries **four** outputs, not three: the inscription postage output, the premine output, the runestone `OP_RETURN`, and change — `create_batch_transactions` pushes a postage output for the empty inscription before the premine output. That is ~43 vB more than a three-output reveal, and it is the shape the wallet ships. The ceiling catches a real mistake; an exact equality catches a correct build.

**Verify field by field before you sign** — the parameters ord will encode are the ones in the file, so this is a check on the file: name exactly `BUFFRUNE` with no spacers · symbol exactly one code point · divisibility `0` · premine `999999999` · amount `9000` · cap `1000000` · supply `9999999999` · turbo off · fee rate what you intended.

You should see **two** transactions named in the flow. A wallet offering a single-transaction etch is not doing the Runes commit protocol — stop.

### Step 4 — Broadcast the commit

**Do:** the same command without `--dry-run`:

```
ord --index-runes wallet batch --fee-rate 2 --batch etch.yaml
```

ord signs the commit and the reveal, imports a recovery descriptor for the commit output (skip with `--no-backup` at your peril — it is what lets you recover the commit output if the reveal never lands), broadcasts the **commit**, locks its output, saves the pending etching, and then waits. Leave the terminal open: it polls for the commit's six confirmations, then broadcasts the saved reveal and prints the rune's location.

**If you interrupt it (Ctrl-C), nothing is lost.** The etching is saved; resume with `ord wallet resume`. Do not re-run `batch` with the same file — `check_etching` will stop you with `rune \`BUFFRUNE\` has pending etching, resume with \`ord wallet resume\``, which is a feature.

**Verify:** you get a commit txid back and it appears in a mempool explorer · the output the reveal spends is `bc1p…` · note its `txid:vout`.

**The commitment payload — read the caveat before you rely on this.** The commitment must appear in the reveal's tapscript, as a data push of the name's value: the integer `22,625,212,692` encoded little-endian with trailing zero bytes trimmed. Applying that rule gives 5 bytes, `14 59 91 44 05`. `batch` gets it there by handing the rune to inscription entry 0, and `Inscription::append_batch_reveal_script` appends `rune.commitment()` to the leaf — which is also why the leaf is much longer than those five bytes: it carries the inscription envelope, a 32-byte internal pubkey push, and `OP_CHECKSIG` as well.

**The bytes are visible in exactly one place: `vin[0].txinwitness[1]` of the reveal.** Not in the commit transaction. If you go looking for them in the commit, you will not find them and you will think something is wrong.

**Separate the two claims that were tangled together here.** The *number* `22,625,212,692` is checked — the derivation below reproduces it from ord's own name encoding. The *bytes appearing in a real reveal* are still unobserved: nobody has inspected a wallet's tapscript for this name.
That second claim is about your wallet, not about the protocol. A mismatch is not evidence your wallet is wrong, and it is not a reason to abort a correct etch.

**What to check instead, ordered by how much it deserves your trust:**

- **Structural — rely on this.** The reveal's tapscript contains exactly one data push, between 1 and 26 bytes, that is not the pubkey push, inside a script-path spend of a `bc1p…` output. A correct wallet always produces that shape; it is what the protocol requires, and it is checkable without knowing the expected bytes.
- **Advisory — do not act on this alone.** The push equals `14 59 91 44 05`. If it differs, the two most likely causes are this document being wrong, or the name having been encoded from a typo. Rank them in that order.
- **Decisive.** Rehearse the full sequence on signet with a throwaway name. If the etch lands there, your wallet builds commitments correctly and neither my string nor my arithmetic is load-bearing. The rehearsal runbook alongside this plan has the throwaway name, the tapscript hex to expect, and the same correction: the commitment is not in the commit transaction, it is in the reveal's witness.

**How `BUFFRUNE` becomes `22,625,212,692`.** A rune's name and its integer value are the same object in two notations, so this is checkable arithmetic. The encoding is base-26 with `A`=0 … `Z`=25, plus one twist: **before each multiply, the running value is incremented by one.** ord's parser is four lines:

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

**Record:** commit txid, the exact P2TR outpoint, and the `total_fees` figure from the dry run. Step 5 onwards depends on the confirmations, and Step 6 on the outpoint.
