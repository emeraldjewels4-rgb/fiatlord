# loveriver-entangle

Four components share this repository:

| Path | What it is | Start here |
| --- | --- | --- |
| `chain/` | Self-contained proof-of-work blockchain node: consensus, P2P, HTTP API, explorer, wallet CLI and VPS deploy files | [`chain/README.md`](chain/README.md) |
| `database/` | Source-only MariaDB/Kafka sync and reconciliation scaffold across Windows, Linux and x10 nodes | [`database/README.md`](database/README.md) |
| `fusion/` | Dependency-free experimental language mixing Python-like and JavaScript-like syntax, with a lexer, parser, interpreter, CLI and tests | [`fusion/README.md`](fusion/README.md) |
| `build/`, `x10_*.py`, `RUNBOOK.md` | Dashboard build and worker, maintenance pipeline, and the Polygon sweep runbook | [`RUNBOOK.md`](RUNBOOK.md) |

The production-hub recovery evidence is kept in a separate, private archive;
this repository only points to it. See [`RECOVERY.md`](RECOVERY.md).

For what the project does and does not issue, see [`COINS.md`](COINS.md): LVR is
the native chain coin, BUFFRUNE is a planned Bitcoin Rune, LWC/AUD is a legacy
mirror label, and BTC, ETH, USDC and similar assets are external.

The chain has no runtime dependencies: Node.js 24 runs the TypeScript sources
directly, and it has its own README, tests and ignore rules. The database tree
needs MariaDB and Kafka Connect, has not been deployed, and keeps its own
README and ignore rules.
