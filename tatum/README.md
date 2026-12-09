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

Generate a key and store it in your environment (do not commit it):

```bash
# Linux/macOS
openssl rand -hex 32
# or, with Node/Bun
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

Then export it before starting the server:

```bash
export TATUM_WALLET_KEY=<generated 64-hex value>
```

## Key rotation and recovery

Private keys are encrypted at rest with `TATUM_WALLET_KEY`. If that key is lost, the stored wallets cannot be recovered: back up the key (and the store file) in a safe place.

To rotate the key without losing wallets, run:

```bash
cd tatum
TATUM_WALLETS_FILE=/path/to/wallets.json \
TATUM_OLD_WALLET_KEY=<old 64-hex> \
TATUM_NEW_WALLET_KEY=<new 64-hex> \
bun scripts/rotate-wallet-key.mjs
```

The script decrypts with the old key and re-encrypts with the new key. Update `TATUM_WALLET_KEY` to the new value before restarting the server.

To recover after a key change, keep a copy of the old key until rotation completes.

## Run

```bash
bun run dev
```

Server listens on `http://localhost:3000` with routes under `/api/tatum`.

## Audit log

The server writes one JSON line to standard output for each login, generate, topup, fill-sequence, refill, and reset request. Each line includes the time, action, HTTP status, and user ID when known. It does not include passwords, tokens, or private keys. Configure your server to collect and protect this output if you need to keep it.

## Address derivation

Addresses use real Ethereum derivation: secp256k1 public key, keccak256, last 20 bytes.
Verified against private key `0x...0001` -> `0x7E5F4552091A69125d5DfCb7b8C2659029395Bdf`.

## Test

```bash
bun test server/*.test.mjs
```
