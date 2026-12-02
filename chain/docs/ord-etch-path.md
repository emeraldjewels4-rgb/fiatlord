# ord etch path — source map

What `ord` actually calls to turn a Rune etching into a Bitcoin commit and reveal. Read from `ordinals/ord` `master` on 2 December 2026; line numbers drift, function names are the stable thing.

## 1. Call chain

```
ord wallet batch --batch etch.yaml
  └─ batch::File::load                     parse YAML (etching + inscriptions)
  └─ batch::File::inscriptions             attach rune commitment to entry 0
  └─ batch::Plan::inscribe                 orchestrate
       ├─ Plan::create_batch_transactions  build both txs
       │    ├─ Inscription::append_batch_reveal_script   tapscript
       │    ├─ TaprootBuilder / control_block            commit address
       │    ├─ Runestone::encipher                       OP_RETURN payload
       │    ├─ Plan::build_reveal_transaction            reveal tx + fee
       │    └─ TransactionBuilder::build_transaction     commit tx funding
       ├─ sign_raw_transaction_with_wallet  (bitcoind signs, ord holds no keys)
       ├─ wallet.save_etching               persist commit/reveal for recovery
       └─ wallet.wait_for_maturation        wait 6 confirmations, then reveal
```

## 2. Runestone payload — `crates/ordinals/src/runestone.rs`

| Item | What it does |
|---|---|
| `Runestone { edicts, etching, mint, pointer }` | In-memory form of the payload |
| `Runestone::encipher(&self) -> ScriptBuf` | Serializes to `OP_RETURN OP_PUSHNUM_13 <payload>`. Writes `Flags` (etching/terms/turbo bits), then `Rune`, `Divisibility`, `Spacers`, `Symbol`, `Premine`; if terms: `Amount`, `Cap`, `HeightStart/End`, `OffsetStart/End`; then `Mint` (block, tx), `Pointer`, and delta-encoded `Body` edicts |
| `Runestone::decipher(&Transaction) -> Option<Artifact>` | Inverse. Returns `Artifact::Runestone` or `Artifact::Cenotaph` with a `Flaw` |
| `Runestone::payload` | Finds the output beginning `OP_RETURN OP_PUSHNUM_13` and concatenates its data pushes |
| `Runestone::integers` | Decodes the LEB128 varint stream |
| `MAGIC_NUMBER` | `OP_PUSHNUM_13` (the `13` in `OP_RETURN 13`) |
| `COMMIT_CONFIRMATIONS` | `6` |

The etch-specific fields are not written by the CLI. `Plan::create_batch_transactions` assembles an `ordinals::Etching`, puts it in a `Runestone`, and calls `encipher()`.

## 3. Rune name and commitment — `crates/ordinals/src/rune.rs`

| Function | What it does |
|---|---|
| `Rune::commitment(self) -> Vec<u8>` | `u128` value as little-endian bytes, trailing zeros stripped. This is the exact byte string committed to in the tapscript |
| `Rune::minimum_at_height(network, height)` | The sliding minimum name; walks `UNLOCKED = 12` down as `progress / 17,500` rises |
| `Rune::unlock_height(self, network)` | Inverse of the above, per name |
| `Rune::first_rune_height(network)` | Mainnet `210,000 × 4` (840,000), testnet `× 12` (2,520,000), signet/testnet4/regtest `0` |
| `Rune::reserved(block, tx)` / `is_reserved` | Reserved rune range above `RESERVED` |
| `UNLOCK_INTERVAL` | `SUBSIDY_HALVING_INTERVAL / 12 = 17,500` |

## 4. Etch parameters — two `Etching` types

- `src/wallet/batch/etching.rs` — the YAML input: `rune: SpacedRune`, `symbol: char`, `divisibility: u8`, `supply: Decimal`, `premine: Decimal`, `terms: Option<batch::Terms>`, `turbo: bool`.
- `crates/ordinals/src/etching.rs` — the protocol form: all fields `Option`, plus `MAX_DIVISIBILITY = 38`, `MAX_SPACERS`, and `supply() = premine + cap × amount` (checked; `None` on overflow, which becomes `Flaw::SupplyOverflow`).

`File::load` requires at least one inscription entry, so an etch always rides along with an (often empty) inscription. The first entry receives the rune: `File::inscriptions` calls `Inscription::new(..., rune: self.etching.and_then(|e| (i == 0).then_some(e.rune.rune)))`.

## 5. Commit and reveal — `src/wallet/batch/plan.rs`

`Plan` holds `commit_fee_rate`, `reveal_fee_rate`, `etching`, `inscriptions`, `destinations`, `postages`, `mode`, `satpoint`, `dry_run`. Defaults: 1 sat/vB, 10,000 sat postage.

### `Plan::inscribe`

1. Calls `create_batch_transactions`.
2. If `dry_run`: strips witnesses, builds commit and reveal PSBTs, returns them without broadcasting.
3. Otherwise signs both with `sign_raw_transaction_with_wallet` (the wallet, not ord, holds the key).
4. Backs up the commit recovery key as a `rawtr(...)` descriptor unless `no_backup`.
5. Broadcasts the commit.
6. If etching: locks the commit outpoint, calls `save_etching`, then `wait_for_maturation` (reveal after 6 confirmations). If not etching: broadcasts the reveal immediately.

### `Plan::create_batch_transactions`

1. Pick a cardinal `satpoint` (skipping inscribed, locked and runic UTXOs).
2. Fresh random `UntweakedKeypair`; base script `<pubkey> OP_CHECKSIG`.
3. `Inscription::append_batch_reveal_script(&inscriptions, base)` builds the tapscript. Each inscription contributes `OP_FALSE OP_IF "ord" <tags> OP_ENDIF`; the rune entry contributes a `Rune` tag whose value is `rune.commitment()`.
4. `TaprootBuilder::new().add_leaf(0, reveal_script).finalize(...)`, then `control_block(...)` and `Address::p2tr_tweaked(output_key)` give the commit output address.
5. Build reveal outputs. If `premine > 0`, append a `TARGET_POSTAGE` output to the change address and set the runestone `pointer` to it.
6. Assemble `ordinals::Etching`, wrap in `Runestone { etching, pointer }`, call `encipher()`. Reject if the script exceeds `MAX_STANDARD_OP_RETURN_SIZE`. Append as a zero-value output.
7. Call `build_reveal_transaction` once to price the reveal.
8. `TransactionBuilder::new(..., Target::Value(reveal_fee + postage + premine_postage), ...).build_transaction()` builds the unsigned commit. Locate the vout paying the commit address.
9. Rebuild the reveal with the real commit outpoint, compute the taproot script-spend sighash, sign Schnorr, and set `witness = [signature, reveal_script, control_block]`.
10. Derive `recovery_key_pair = key_pair.tap_tweak(...)`, assert the commit address matches, check `MAX_STANDARD_TX_WEIGHT`, compute total fees, and assert `Runestone::decipher(&reveal_tx)` equals the expected runestone.

### `Plan::build_reveal_transaction`

- For an etching, the commit input gets `Sequence::from_height(COMMIT_CONFIRMATIONS - 1)` (relative lock of 5 blocks, i.e. spendable at 6 confirmations) instead of RBF.
- Fee is estimated by filling the commit input witness with a dummy 64-byte signature, the script, and the control block.

Other helpers: `remove_witnesses`, `calculate_fee`, `backup_recovery_key`.

## 6. Commit funding — `src/wallet/transaction_builder.rs`

`TransactionBuilder::new(...)` then `build_transaction()`, which runs:

```
select_outgoing -> align_outgoing -> add_value -> strip_value -> deduct_fee -> build
```

- `Target::Value(n)` forces the recipient output to exactly `n`, with change to the wallet.
- Inputs are `Sequence::ENABLE_RBF_NO_LOCKTIME`; fee is `fee_rate × vsize` plus a signature allowance.
- Ordinal-aware: the outgoing sat is kept at offset 0 of the recipient output, inscribed/locked/runic UTXOs are excluded.

## 7. Commitment verification — `src/index/updater/rune_updater.rs`

`RuneUpdater::tx_commits_to_rune(tx, rune)` is the gate the etch must pass:

1. `commitment = rune.commitment()`.
2. For each input, extract the tapscript with `unversioned_leaf_script_from_witness`.
3. Walk every instruction; for every data push equal to `commitment`, continue.
4. Load the spent output and require `script_pubkey.is_p2tr()`.
5. Require `confirmations >= Runestone::COMMIT_CONFIRMATIONS` (6).
6. Any input satisfying all of the above returns `true`.

`etched()` also rejects the rune if it is below `minimum`, reserved, or already etched.

**Important:** the check is "some push in the tapscript equals the commitment", not "the tapscript equals the commitment". Canonical `batch` puts it inside the `ord` envelope as a `Rune` tag; a fork's `etch` may push it bare. Both are accepted, but the on-chain script differs.

## 8. Carried between build and broadcast

- `src/wallet/batch/transactions.rs`: `Transactions { rune, commit_tx, commit_vout, recovery_key_pair, reveal_tx, total_fees }`.
- `src/wallet/batch.rs`: `Output { commit, commit_psbt, reveal, reveal_broadcast, reveal_psbt, rune, total_fees, ... }`, `RuneInfo { destination, location, rune }`.
- A batch file needs `etching:` plus at least one `inscriptions:` entry; `mode`, `postage`, `satpoint` are optional.

## 9. What the path does not call

- No hand-rolled taproot or control block; it uses rust-bitcoin `TaprootBuilder`.
- No custom sighash; it uses `taproot_script_spend_signature_hash`.
- No local key storage; signing is delegated to bitcoind.
- No external indexer; `RuneUpdater` is in-process.

## 10. Consequence for the BUFFRUNE rehearsal gate

`BUFFRUNE` commits to the 5 bytes `14 59 91 44 05` (`BUFFTEST`: `b5 b8 91 44 05`). Because the indexer scans pushes rather than requiring an exact script, the rehearsal should assert that the reveal tapscript **contains** that 5-byte push, not that the whole tapscript equals `05...`. Under canonical `batch`, the tapscript is an `ord` envelope around the `Rune` tag and is longer than the bare 6-byte push; a fork's `etch` may produce the bare form. The 154 / 203 vB split therefore holds for the bare-push variant and should be re-measured if the envelope form is used.
