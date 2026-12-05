# fiatlord

Four components share this repository:

| Path | What it is | Start here |
| --- | --- | --- |
| `chain/` | Self-contained proof-of-work blockchain node: consensus, P2P, HTTP API, explorer, wallet CLI and VPS deploy files | [`chain/README.md`](chain/README.md) |
| `database/` | Source-only MariaDB/Kafka sync and reconciliation scaffold across Windows, Linux and x10 nodes | [`database/README.md`](database/README.md) |
| `fusion/` | Dependency-free experimental language mixing Python-like and JavaScript-like syntax, with a lexer, parser, interpreter, CLI and tests | [`fusion/README.md`](fusion/README.md) |
| `build/`, `x10_*.py`, `RUNBOOK.md` | Dashboard build and worker, maintenance pipeline, and the Polygon sweep runbook | [`RUNBOOK.md`](RUNBOOK.md) |

## ZipChain

`zipchain.py` is a dependency-free packaging utility: a ZIP with a root
`zipchain.json` manifest and a verified unpack step. It is not part of the chain
or the dashboard.

The manifest contains `format` (`"zipchain"`), `version` (`1`), and `files`.
Each file entry has `path` (relative POSIX), `size` (exact bytes), and `sha256`
(64 lowercase hex characters). The manifest is not listed or checksummed.
Checksums prove integrity, not authenticity, so obtain archives from a source
you trust.

Limits are 10,000 files and a 1 MiB manifest when reading; `pack` also refuses
more than 10,000 source files. Paths must be relative, cannot contain `..` or
backslashes, and symlinks are rejected.

Packing is deterministic for the same input and Python/zlib build: files are
sorted by path, entries use a fixed 1980-01-01 timestamp and 0644 mode, and the
manifest is serialized with sorted keys. `unpack` checks every size and
SHA-256, extracts into a staging directory, and renames it into place only
after all checks pass.

```bash
python3 zipchain.py pack SOURCE --out ARCHIVE
python3 zipchain.py unpack ARCHIVE --out DIR
```

`--out` must not already exist. Exit status is 0 on success, 1 for an
archive/manifest/checksum error, and 2 for usage.

The production-hub recovery evidence is kept in a separate, private archive;
this repository only points to it. See [`RECOVERY.md`](RECOVERY.md).

For what the project does and does not issue, see [`COINS.md`](COINS.md): LVR is
the native chain coin, BUFFRUNE is a planned Bitcoin Rune, LWC/AUD is a legacy
mirror label, and BTC, ETH, USDC and similar assets are external.

The chain has no runtime dependencies: Node.js 24 runs the TypeScript sources
directly, and it has its own README, tests and ignore rules. The database tree
needs MariaDB and Kafka Connect, has not been deployed, and keeps its own
README and ignore rules.
