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

## Resolve a default-wallet conflict

If startup reports `Conflicting default wallet records`, migration stopped without changing the store. Do not start another server or edit the live file while it is running.

1. Stop every Tatum server that uses the store. Find the file from `TATUM_WALLETS_FILE`, or use `tatum/data/wallets.json` when that variable is unset.
2. Make a backup copy of the whole file in a protected location. Store a separate backup of its matching `TATUM_WALLET_KEY` securely. Keep both backups unchanged until recovery is verified. The file may also contain session tokens or older, unencrypted private keys; treat it as a secret.
3. Make a second copy for inspection. Keep both copies offline and access-controlled. Do not paste their contents, the wallet key, or private keys into chat, logs, screenshots, or online tools. Do not print or decrypt private keys to compare them.
4. On the inspection copy, locate the `__default__` object and the object whose key is the SHA-256 hash of `__default__`. You can calculate that hash offline with `printf '__default__' | openssl dgst -sha256`. In each object's `wallets` array, compare addresses without regard to letter case. Check each matching pair for differences in balance or other fields. Do not change an address to bypass the conflict.
5. **There is no supported safe tool to reconcile conflicting records.** Different encrypted private-key values alone do not prove the keys differ: encryption uses a new random value each time. Do not select, delete, merge, or edit either record based on a guess. The app cannot safely use two conflicting records for the same address.
6. Preserve the entire original store and its matching wallet key in the protected backups. Leave the live store unchanged and the server stopped. The backup retains both records; it does not restore access or complete recovery. A trusted wallet specialist must investigate offline with the matching key and independent records. Do not replace the live store until a safe reconciliation method is available and its result has been verified. If the key or a backup is missing, do not delete or overwrite any remaining copies.

## Run

```bash
bun run dev
```

Server listens on `http://localhost:3000` with routes under `/api/tatum`.

## Audit log

The server writes one JSON line to standard output for each login, generate, topup, fill-sequence, refill, and reset request. Each line includes the time, action, and HTTP status. It does not include user IDs, passwords, tokens, or private keys. Configure your server to collect and protect this output if you need to keep it.

## Address derivation

Addresses use real Ethereum derivation: secp256k1 public key, keccak256, last 20 bytes.
Verified against private key `0x...0001` -> `0x7E5F4552091A69125d5DfCb7b8C2659029395Bdf`.

## Test

```bash
bun test server/*.test.mjs
```
