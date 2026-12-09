# Changelog

## Solidarity glossary

- `fusion/data/solidarity.json` is now the single source of truth for the Solidarity glossary.
- `fusion/tools/generate_solidarity.py` generates `contracts/Solidarity.sol` and `fusion/examples/solidarity.fusion`.
- Removed the Solidarity upgrade manifest and policy; the chain planner keeps `fusion/examples/upgrade_policy.fusion`.
- Cleaned the glossary data: merged duplicate `bit` entries, removed repeated lexicon groups, fixed spelling (`octagon`, `octocylinder`), removed duplicate `harvest` group, added Lucy/Nightowl/Drugempire terms.
- Added validation that rejects duplicate unit names, repeated lexicon groups, and repeated terms across groups.
- Rebuilt `contracts/Solidarity.build.json` with solc 0.8.24.
- Added drift detection in CI (`generate_solidarity.py` and `build-solidarity.cjs --check`).
- Added tests: generated files match the data file, contract text matches bytecode output, no duplicate units or lexicon groups/terms.

## Fusion engine

- Added the FUS2 bytecode compiler, VM, lexer, parser, AST, and interpreter (`fusion/bytecode.py`, `fusion/vm.py`).
- Added bytecode fixture and tests.
- Added `fusion/examples/solidarity.fusion` generated example.
- Removed Fusion import support from the glossary path; kept it in the engine commit.

## Tatum wallet dispenser app

- New app under `tatum/` with Express server and keccak256 address derivation (secp256k1 + keccak256, verified against the known address for private key 1).
- Derivation test in `tatum/server/derive.test.mjs`.
- Private keys stripped from all responses and `/state`; wallets scoped per session.
- Token-based authentication via `POST /auth/login` with Bearer tokens.
- Validation of amount (positive, bounded) and addresses (max length, valid hex).
- Rate limiting (60 requests per minute per caller).
- Port read from `process.env`.
- Credential guard redacts private keys and API key.
- Per-session wallet scoping so users cannot read each other's wallets.
- Frontend updated with login screen and Authorization header.

## Chain

- Removed the connection pool clamp and hardcoded `localhost` fallback in `chain/src/bitcoin-db.ts`; server is now required.
- Updated `chain/test/bitcoin-db.test.ts` and `chain/test/cli-bitcoin-db.test.ts` for the required server.
- Updated wallet, electrs, CLI, and audit trade fee handling.

## CI

- Fusion suite runs via discovery with Bun installed.
- Solidarity glossary drift check job.
- Contracts CI runs hash checks and `npm test`.
- New job builds Fusion native C#, VB, and C++ projects.
- New job installs Tatum deps and runs the keccak256 derivation test.

## Other

- Added Husky pre-commit hooks (typecheck + targeted tests).
- Updated `.gitignore` whitelist for Tatum and native build artifacts.
- Added `contracts/README.md` and `tatum/README.md`.
