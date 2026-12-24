#!/bin/sh
# Daily distribution of NIGHTOWL to operator/user wallets.
# Run via cron: 0 0 * * * /home/administrator/fiatlord/chain/scripts/distribute-daily.sh
set -eu
cd "$(dirname "$0")/.."

# Ensure operator and user wallet files exist (generate on first run).
node --experimental-strip-types -e "
import { mkdirSync, readdirSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { createWallet } from './src/wallet.ts';
const base = 'keys/generated';
for (const kind of ['operators', 'users']) {
  const dir = join(base, kind);
  mkdirSync(dir, { recursive: true });
  const count = kind === 'operators' ? 9 : 999;
  const existing = existsSync(dir) ? readdirSync(dir).filter(f => f.endsWith('.json')).length : 0;
  for (let i = existing; i < count; i++) {
    const w = createWallet(kind + '-' + i);
    writeFileSync(join(dir, w.address + '.json'), JSON.stringify(w, null, 2));
  }
}
console.log('wallets ready');
" >/dev/null 2>&1 || true

node scripts/fill-wallets.mjs --per-wallet 0.1 --batch 50 --users 999 --admins 9
echo "daily distribution complete: $(date -u +%FT%TZ)"
