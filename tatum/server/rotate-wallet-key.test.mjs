import { test, expect } from 'bun:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'

const KEYA = 'a'.repeat(64)
const KEYB = 'b'.repeat(64)

test('rotate-wallet-key re-encrypts store from old key to new key', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tatum-rot-'))
  const file = path.join(dir, 'wallets.json')
  const script = path.join(import.meta.dir, '..', 'scripts', 'rotate-wallet-key.mjs')

  // Create a store encrypted with KEYA.
  const prev = { ...process.env }
  process.env.TATUM_WALLETS_FILE = file
  process.env.TATUM_API_KEY = 'x'
  process.env.TATUM_WALLET_KEY = KEYA
  const { saveUsers } = await import('./wallet-store.mjs')
  const users = new Map()
  users.set('t', { userId: 'u', wallets: [{ address: '0xabc', privateKey: 'secret123', balance: 7 }] })
  saveUsers(users)

  const rawBefore = fs.readFileSync(file, 'utf8')
  expect(rawBefore).toContain('enc:v1:')
  expect(rawBefore).not.toContain('secret123')

  // Run the rotation script.
  execFileSync(process.execPath, [script], {
    env: { ...process.env, TATUM_WALLETS_FILE: file, TATUM_OLD_WALLET_KEY: KEYA, TATUM_NEW_WALLET_KEY: KEYB },
    stdio: 'pipe',
  })

  const rawAfter = fs.readFileSync(file, 'utf8')
  expect(rawAfter).toContain('enc:v1:')
  expect(rawAfter).not.toContain('secret123')

  // Load with KEYB and verify plaintext + address.
  process.env.TATUM_WALLET_KEY = KEYB
  // Re-import is cached; use a child process to load instead.
  const out = execFileSync(process.execPath, ['-e', `
    process.env.TATUM_WALLETS_FILE = ${JSON.stringify(file)};
    process.env.TATUM_WALLET_KEY = ${JSON.stringify(KEYB)};
    const { loadUsers } = await import(${JSON.stringify(path.join(import.meta.dir, 'wallet-store.mjs'))});
    const u = loadUsers().get('t');
    console.log(JSON.stringify(u.wallets));
    process.exit(0);
  `], { env: { ...process.env, TATUM_WALLETS_FILE: file, TATUM_WALLET_KEY: KEYB }, stdio: 'pipe', timeout: 10000 }).toString()
  const wallets = JSON.parse(out.trim())
  expect(wallets.length).toBe(1)
  expect(wallets[0].privateKey).toBe('secret123')
  expect(wallets[0].balance).toBe(7)

  fs.rmSync(dir, { recursive: true, force: true })
})