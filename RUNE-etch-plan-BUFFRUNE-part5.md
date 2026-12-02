# RUNE etch plan — BUFFRUNE · part 5

Part 5 of 6: the runbook, steps 5 through 8, plus tool notes. Previous is [part 4](RUNE-etch-plan-BUFFRUNE-part4.md); next is [part 6](RUNE-etch-plan-BUFFRUNE-part6.md).

### Step 5 — Wait six blocks

This is the step that decides whether the etch is valid at all.

**The rule:** the reveal's block must be **at least 6 blocks after** the commit's block. Waiting for the commit to show **6 confirmations** before you broadcast the reveal guarantees that, and takes about an hour.

**Do while waiting:**

- Do **not** RBF or fee-bump the commit. Replacing it changes the txid and orphans any reveal built on it.
- Do **not** spend that P2TR output from another wallet or another screen.
- Re-run step 0: confirm nobody has revealed `BUFFRUNE` in the meantime. If they have, stop — the reveal would be disregarded and you would lose that fee too.

**Stop if** the commit stalls below 6 confirmations because it was underpaid. A fee-bump breaks the plan; the clean move is to let it confirm as-is.

If you interrupted in Step 4, broadcast the reveal now with `ord wallet resume` (add `--dry-run` first to preview). ord waits for maturation and broadcasts the reveal when the commit has 6 confirmations.

Some wallets perform this wait for you and broadcast the reveal automatically. If yours does, verify it actually waited six blocks rather than trusting the progress bar.

### Step 6 — Broadcast the reveal

**Do:** if ord did not auto-reveal (interrupted or resumed later), broadcast the reveal now:

```
ord wallet resume
```

(Preview first with `ord wallet resume --dry-run`.) The reveal spends the commit outpoint recorded in Step 4 and carries the Runestone.

**Verify before signing:** the reveal's input is the `txid:vout` you recorded in step 4. Any other input means no valid commitment, and the etch will be disregarded.

**Verify after it mines:**

- the reveal contains an `OP_RETURN` output (the Runestone)
- the explorer shows a new rune whose **ID is `block:txindex`** of the reveal transaction — write it down, it is the permanent identifier for this rune
- the premine `999,999,999` sits on the address you nominated

**Stop if** the reveal is mined and no rune appears. That is a disregarded etch: a name race, an under-confirmed or malformed commitment, or a broken runestone. Both fees are spent; there is nothing to recover.

### Step 7 — Confirm the rune is what you asked for

**Verify on the explorer:** name `BUFFRUNE` · symbol `ᚱ` · divisibility `0` · total supply `9,999,999,999` · premine `999,999,999` · mintable, `9,000` per mint, cap `1,000,000`, no end height · the premine address holds the premine.

If any of that differs from §1, it cannot be fixed. Rune properties are immutable from the moment the reveal confirms — which is the entire reason step 3 exists.

### Step 8 — Logo, last and separate

**Do:** inscribe the image (§5), then submit the inscription ID to Ordiscan's rune logo / verification flow.

**Gate:** the inscription is confirmed and you hold its ID. This step cannot change the rune; it only affects what an explorer chooses to display under it.

### Tool notes

- **Execution path: `ord wallet etch`** (ord's reference implementation). The full command template is in the banner above. Commit, reveal, taproot, and signing are all handled by ord; no third-party etching service is used. If the commit/reveal stalls, recover with `ord wallet pending` and `ord wallet resume`.
- If your installed ord has no `etch` subcommand (canonical ordinals/ord uses `batch`), the equivalent is `ord wallet batch --batch buffrunes.yaml` with an `etching:` block carrying the same fields, then `ord wallet resume`.
- Other wallets (Xverse, UniSat, OrdinalsBot, Ordiscan) implement the same commit → wait → reveal protocol and can be used to *inspect* a commit/reveal, but they are not the execution path for this plan.
- Each returns a cost breakdown before you sign. Compare it to §4; a much higher figure usually means more inputs or a service fee, not a different etch.
