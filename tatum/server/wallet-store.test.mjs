import { test, expect } from 'bun:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const TEST_DIR = path.join(os.tmpdir(), 'tatum-ws-test')
const TEST_FILE = path.join(TEST_DIR, 'wallets.json')
process.env.TATUM_WALLETS_FILE = TEST_FILE
process.env.TATUM_API_KEY = 'testkey123'
process.env.TATUM_WALLET_KEY = '0'.repeat(64)
delete process.env.TATUM_AUTH_PASSWORD

const { loadUsers, saveUsers } = await import('./wallet-store.mjs')

const FILE = TEST_FILE

function cleanup() {
  try { fs.rmSync(TEST_DIR, { recursive: true, force: true }) } catch {}
  try { fs.mkdirSync(TEST_DIR, { recursive: true }) } catch {}
}

test('loadUsers returns empty map when store file is missing', () => {
  cleanup()
  const users = loadUsers()
  expect(users instanceof Map).toBe(true)
  expect(users.size).toBe(0)
})

test('saveUsers + loadUsers round-trip users and wallets', () => {
  cleanup()
  const users = new Map()
  users.set('tok1', { userId: 'u1', wallets: [{ address: '0xabc', privateKey: 'secretkey123', balance: 5 }] })
  saveUsers(users)
  const loaded = loadUsers()
  expect(loaded.size).toBe(1)
  const u = loaded.get('tok1')
  expect(u.userId).toBe('u1')
  expect(u.wallets.length).toBe(1)
  expect(u.wallets[0].address).toBe('0xabc')
  expect(u.wallets[0].balance).toBe(5)
  expect(u.wallets[0].privateKey).toBe('secretkey123')
})

test('private keys are encrypted at rest', () => {
  cleanup()
  const users = new Map()
  users.set('tok2', { userId: 'u2', wallets: [{ address: '0xdef', privateKey: 'plaintext-secret', balance: 0 }] })
  saveUsers(users)
  const raw = fs.readFileSync(FILE, 'utf8')
  expect(raw).toContain('enc:v1:')
  expect(raw).not.toContain('plaintext-secret')
  cleanup()
})

test('atomic write leaves no temp file behind', () => {
  cleanup()
  const users = new Map()
  users.set('tok3', { userId: 'u3', wallets: [] })
  saveUsers(users)
  expect(fs.existsSync(FILE)).toBe(true)
  expect(fs.existsSync(FILE + '.tmp')).toBe(false)
  cleanup()
})

test('corrupt store file yields empty map', () => {
  cleanup()
  fs.writeFileSync(FILE, '{not json', 'utf8')
  const users = loadUsers()
  expect(users.size).toBe(0)
  cleanup()
})