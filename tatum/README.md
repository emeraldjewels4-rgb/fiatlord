# Tatum wallet dispenser

Express + React app that generates and manages Tatum wallets.

## Setup

```bash
cd tatum
bun install
```

## Environment

Set these before running:

- `TATUM_API_KEY` — Tatum API key.
- `PORT` — server port (default 3000).
- `TATUM_AUTH_PASSWORD` — when set, all wallet routes require `Authorization: Bearer <token>` from `POST /auth/login`.
- `TATUM_WALLET_KEY` — required: 64-character hex string (32 bytes) used to encrypt private keys at rest in the wallet store. The server fails to start without it.

## Run

```bash
bun run dev
```

Server listens on `http://localhost:3000` with routes under `/api/tatum`.

## Address derivation

Addresses use real Ethereum derivation: secp256k1 public key, keccak256, last 20 bytes.
Verified against private key `0x...0001` -> `0x7E5F4552091A69125d5DfCb7b8C2659029395Bdf`.

## Test

```bash
bun test server/*.test.mjs
```
