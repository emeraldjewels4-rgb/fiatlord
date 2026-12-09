import { test, expect } from 'bun:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawnSync } from 'node:child_process'

const ALG = 'aes-256-gcm'
const PREFIX = 'enc:v1:'

function encryptPrivateKey(plain, key) {
  if (typeof plain !== 'string' || plain.startsWith(PREFIX)) return plain
  const iv = crypto.randomBytes(12)
  const cipher = crypto.createCipheriv(ALG, key, iv)
  const ct = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return PREFIX + iv.toString('base64') + ':' + tag.toString('base64') + ':' + ct.toString('base64')
}

const KEY_HEX = 'c'.repeat(64)
const KEY_BUF = Buffer.from(KEY_HEX, 'hex')

function makeWalletFile(wallets) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'recon-test-'))
  const file = path.join(dir, 'wallets.json')
  const encKey = KEY_BUF
  const obj = {}
  for (const [k, v] of Object.entries(wallets)) {
    obj[k] = { wallets: v.map(w => ({
      address: w.address,
      privateKey: encryptPrivateKey(w.privateKey, encKey),
      label: w.label || '',
    })) }
  }
  fs.writeFileSync(file, JSON.stringify(obj, null, 2))
  return { dir, file }
}

function runScript(file, key, extraArgs = []) {
  const args = ['scripts/reconcile-wallets.mjs', file, key, ...extraArgs]
  return spawnSync('bun', args, {
    cwd: process.cwd(),
    env: { ...process.env, TATUM_WALLETS_FILE: undefined, TATUM_WALLET_KEY: undefined },
    encoding: 'utf8',
  })
}

function runScriptEnv(file, key, extraArgs = []) {
  const args = ['scripts/reconcile-wallets.mjs', ...extraArgs]
  return spawnSync('bun', args, {
    cwd: process.cwd(),
    env: { ...process.env, TATUM_WALLETS_FILE: file, TATUM_WALLET_KEY: key },
    encoding: 'utf8',
  })
}

test('reconcile: reads wallet file and compares records (CLI args)', () => {
  const { file, dir } = makeWalletFile({
    __default__: [
      { address: '0x1111111111111111111111111111111111111111', privateKey: 'pk1', label: 'w1' },
    ],
  })
  const defaultKeyHash = crypto.createHash('sha256').update('__default__').digest('hex')
  // add second record
  const obj = JSON.parse(fs.readFileSync(file, 'utf8'))
  obj[defaultKeyHash] = { wallets: [{ address: '0x2222222222222222222222222222222222222222', privateKey: encryptPrivateKey('pk2', KEY_BUF), label: 'w2' }] }
  fs.writeFileSync(file, JSON.stringify(obj, null, 2))

  const result = runScript(file, KEY_HEX)
  expect(result.status).toBe(0)
  expect(result.stdout).toContain('Record 1: key = "__default__"')
  expect(result.stdout).toContain('Record 2: key = SHA-256("__default__")')
  expect(result.stdout).toContain('0x1111111111111111111111111111111111111111')
  expect(result.stdout).toContain('0x2222222222222222222222222222222222222222')
  fs.rmSync(dir, { recursive: true, force: true })
})

test('reconcile: never prints private keys by default', () => {
  const { file, dir } = makeWalletFile({
    __default__: [
      { address: '0x1111111111111111111111111111111111111111', privateKey: 'secret-pk-123', label: 'w1' },
    ],
  })
  const result = runScript(file, KEY_HEX)
  expect(result.status).toBe(0)
  expect(result.stdout).not.toContain('secret-pk-123')
  expect(result.stdout).not.toContain('privateKey=')
  fs.rmSync(dir, { recursive: true, force: true })
})

test('reconcile: prints private keys with --print-keys flag', () => {
  const { file, dir } = makeWalletFile({
    __default__: [
      { address: '0x1111111111111111111111111111111111111111', privateKey: 'secret-pk-456', label: 'w1' },
    ],
  })
  const result = runScript(file, KEY_HEX, ['--print-keys'])
  expect(result.status).toBe(0)
  expect(result.stdout).toContain('secret-pk-456')
  expect(result.stdout).toContain('privateKey=')
  fs.rmSync(dir, { recursive: true, force: true })
})

test('reconcile: works with env vars', () => {
  const { file, dir } = makeWalletFile({
    __default__: [
      { address: '0x1111111111111111111111111111111111111111', privateKey: 'pk-env', label: 'w1' },
    ],
  })
  const result = runScriptEnv(file, KEY_HEX)
  expect(result.status).toBe(0)
  expect(result.stdout).toContain('0x1111111111111111111111111111111111111111')
  fs.rmSync(dir, { recursive: true, force: true })
})

test('reconcile: handles missing file gracefully', () => {
  const result = runScript('/tmp/nonexistent-wallets.json', KEY_HEX)
  expect(result.status).toBe(1)
  expect(result.stderr).toContain('could not read wallets file')
})

test('reconcile: handles missing key gracefully', () => {
  const { file, dir } = makeWalletFile({
    __default__: [],
  })
  const result = spawnSync('bun', ['scripts/reconcile-wallets.mjs', file], {
    cwd: process.cwd(),
    env: { ...process.env, TATUM_WALLETS_FILE: undefined, TATUM_WALLET_KEY: undefined },
    encoding: 'utf8',
  })
  expect(result.status).not.toBe(0)
  fs.rmSync(dir, { recursive: true, force: true })
})
test('reconcile: --online flag attempts API connectivity check without crashing', () => {
  const { file, dir } = makeWalletFile({
    __default__: [
      { address: '0x1111111111111111111111111111111111111111', privateKey: 'pk-online', label: 'w1' },
    ],
  })
  const result = runScript(file, KEY_HEX, ['--online'])
  expect(result.status).toBe(0)
  expect(result.stdout).toContain('Mode: online')
  expect(result.stdout).toContain('Online mode: checking Tatum API connectivity...')
  // Either the API responded or the check failed gracefully
  const hasResponse = result.stdout.includes('API response status:')
  const hasFailure = result.stdout.includes('API check failed')
  expect(hasResponse || hasFailure).toBe(true)
  fs.rmSync(dir, { recursive: true, force: true })
})
