# Fused stack: Loveriver Entangle + ZipChain + Fusion

This repository holds one merged stack:

- `chain/` — Loveriver Entangle (NIGHTOWL, native coin) node, API, explorer, wallet CLI and swap/quote tools.
- `zipchain/` — ZipChain Python node (ZPC) with bridge and mining.
- `zipchain-worker/` — ZipChain Worker (Cloudflare Workers) runtime and checks.
- `deploy/x10hosting/api/zipchain/` — ZipChain PHP node for shared hosting.
- `scripts/templates/` — PHP admin templates for allocate and audit.
- `fusion/` — Fusion language interpreter, ByteOS, tooling and the bridge examples.

The chains keep separate consensus and ledgers. Fusion is the common
programming layer: `fusion/fused_stack.py` reads status from both nodes and
evaluates `fusion/examples/fused_chains.fusion` with the values.

## Run

Loveriver Entangle (Node.js 24+):

```bash
cd chain
npm install        # optional: ethers for swap signing; tests also load it
node src/cli.ts node
curl -fsS http://127.0.0.1:8545/api/status
```

ZipChain Python node:

```bash
cd zipchain
python3 node.py --port 5000
curl -fsS http://127.0.0.1:5000/info
curl -fsS http://127.0.0.1:5000/price
```

Fused status (both nodes running):

```bash
python3 fusion/fused_stack.py
```

Offline smoke test without nodes:

```bash
python3 fusion/fused_stack.py --demo
```

Trading entry points stay in `chain/`: `node src/cli.ts quote`, `swap`, and the
quote server. ZipChain bridge endpoints stay in `zipchain/node.py` and
`zipchain-worker/`.

## Build and verify the local deploy bundle

```bash
python3 build/make_fused_stack_bundle.py
python3 build/check_fused_stack.py
```

Outputs:

- `build/fused-stack/` — staged tree
- `build/loveriver-fused-stack.tar.gz` — tarball with `loveriver-fused-stack/` at its root

The bundle build refuses a dirty stack worktree by default (files under
`fusion`, `chain`, `zipchain`, `zipchain-worker`, `deploy/x10hosting/api/zipchain`
and `scripts/templates`), so `BUILD.json` names a clean commit. Pass
`--allow-dirty` (or set `FUSED_STACK_ALLOW_DIRTY=1`) for a local build from
uncommitted changes; `BUILD.json` then records `"dirty": true`.

`check_fused_stack.py` extracts the tarball and runs the Fusion example, the
fused status demo, ZipChain Python tests, Worker checks, PHP lint on the shipped
PHP files, and selected chain tests from the extracted bundle. It accepts
`--allow-dirty` for local checks on a dirty worktree; CI builds from a clean
checkout.

PHP lint is optional for local checks: when `php` is not on PATH the lint is
skipped with a note. The automated release check requires PHP: the release
workflow installs the PHP CLI and runs the check with `--require-php`, so a
missing PHP CLI fails the check. When `CI` or `GITHUB_ACTIONS` is set, PHP is
required too. Set `PHP_BIN` to choose a specific PHP binary.
