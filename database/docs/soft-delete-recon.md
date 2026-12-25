# Reconciliation with soft-deleted rows

Design note for the soft-delete work, kept for the reasoning behind a comparison
that now exists. The obligation is `deploy/DEPOSIT.md` step 7, the implementation
is `scripts/recon_check.py`, and the operator-facing summary is
`docs/runbook.md`, "Recon Checker"; those three are the contract, and this note
does not restate them. Neither table's column list nor key set is recorded in
this repository, and this note does not invent them.

Soft delete is `sql/soft-delete.sql`: one nullable `deleted_at DATETIME NULL
DEFAULT NULL` plus one index per table, `NULL` meaning live, and a removal
becoming an ordinary `UPDATE`.

## The failure this comparison must avoid

A soft delete replicates as an ordinary `UPDATE`, so between the origin's write
and the replica's apply there is a window in which the row is live on one node
and `deleted_at`-set on the other. Any comparison that looks at row existence
without the live-row filter reports that as **missing on the replica** — phantom
drift produced by ordinary replication lag, not by anything being wrong.

The same mistake has a permanent form: filtering on one side only. Then every
soft-deleted row is drift forever, on every run, on the node that did not filter.
That is why the filter is per node and inside the read, and why it is not
optional on the node under report (`RECON_NODE` names the subject, not the
filtered side).

The row itself still exists everywhere and still replicates: a read-time
predicate hides rows, it never stops them arriving. So the filter is a read
concern only. Outside recon, `sql/soft-delete.sql` records the other half — no
`deleted_at` predicate in the capture path, and `deleted_at` stays out of
`IMMUTABLE_COLUMNS` in `scripts/apply_consumer.py`.

## Why keys and digests, not rows or counts

A deleted row contributes no key, no value, no hash and no count to the drift
decision, so `SELECT COUNT(*)` without the predicate is meaningless here: it
counts rows that are deliberately hidden. What is compared is the set of live
keys on each node plus a digest per key over the columns that are supposed to
agree — `deleted_at` is `NULL` on both sides under the filter, and
`created_at`/`updated_at`/`origin_node` are properties of the write rather than
of the live value. That exclusion list is `DIGEST_EXCLUDED` in the checker.

Key identity comes from each node's actual `PRIMARY KEY`
(`sql/verify-keys.sql` prints it), because `sink-<node>-mutable.json` uses
`pk.mode: record_key` — the Kafka record key *is* that primary key — and because
neither table's DDL is in this repository. A checker that guesses a key column
compares the wrong rows, so a table with no primary key fails closed as
`3 BLOCKED`, naming it — `<host>: <table> has no primary key; the live key set
cannot be compared` — rather than reporting "no drift".

## Reporting deleted keys

The set of keys with `deleted_at IS NOT NULL` on each node is informational, not
drift: a key deleted on one node and still live on another already shows up as a
live key on one side only. It is **not implemented** — the checker reads only
the live set — and it would be useful for saying *which* rows are hidden and for
spotting a revival (a delete undone) that only some nodes applied.

## Exit codes

The shared convention, as `scripts/recon_check.py` implements it and
`docs/runbook.md` states it, one code only:

- `0` PASS — every node read; live key sets and digests agree.
- `1` FAIL — live key sets or digests disagree (see "Transience" below for the
  lag case this currently reports).
- `2` HARNESS ERROR — the check could not start or compare: no
  `RECON_HOST`/`RECON_TOKEN`, no `mysql`/`mariadb` client, unexpected output.
- `3` BLOCKED — a node could not be read: rejected credential (`1045`),
  unreachable endpoint, a captured table without `deleted_at` (`1054`), or no
  primary key.
- `4` NOT RUN — nothing to compare yet: one node only, or the table absent.
- `64` usage — an argument was passed; the checker takes environment only.

Never `0` for a node that was not read, and never `0` because the filtered sets
happened to be empty.

## Transience: designed, not implemented

Reads on different nodes happen at different instants, so a soft delete in
flight is legitimate, temporary divergence. The design allowed for a bounded
window with a grace period keyed on the replicated update timestamp: a key live
on one node and newly deleted on another **inside** the window would not be
`FAIL`, while the same pair **outside** it would be real drift.

`scripts/recon_check.py` has no grace period. It compares the live snapshots as
it reads them, so a delete that is mid-replication reports `1 FAIL` for the run
that straddles it and disappears on the next run. That is a known false
positive, bounded by the interval between the two reads — a `FAIL` naming a key
deleted moments earlier is lag first, so re-run before acting on it. A delete
that never arrived is the permanent case and stays a live key on the lagging
node, and by the code alone the two are indistinguishable.

Implementing it would need the grace interval and the update timestamp to key it
on, both of which belong to the working project's schema, plus a report of which
live/deleted pairs fall inside the window.

## Not decided here

- The two tables' columns and keys: unknown until `sql/verify-keys.sql` is run
  and the real DDL is recorded. Until then the excluded-column list in the
  checker is the contract, and the compared columns are "every column except
  those".
- Whether the deleted-key set should ever be `FAIL`, rather than reported — it
  is not reported at all today.
- The grace interval, and the update timestamp to key it on.
