import { test, expect, beforeAll, afterAll } from 'bun:test'
import express from 'express'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const TEST_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'tatum-routes-'))
const TEST_FILE = path.join(TEST_DIR, 'wallets.json')

process.env.TATUM_WALLETS_FILE = TEST_FILE
process.env.TATUM_API_KEY = 'testkey123'
process.env.TATUM_WALLET_KEY = 'c'.repeat(64)
delete process.env.TATUM_AUTH_PASSWORD

const { default: router } = await import('./routes/tatum.mjs')

let server
let baseUrl

beforeAll(() => {
  const app = express()
  app.use(express.json())
  app.use('/api/tatum', router)
  server = app.listen(0)
  const port = server.address().port
  baseUrl = `http://127.0.0.1:${port}/api/tatum`
})

afterAll(() => {
  server.close()
  fs.rmSync(TEST_DIR, { recursive: true, force: true })
})

async function j(method, p, body, headers = {}) {
  const res = await fetch(baseUrl + p, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body ? JSON.stringify(body) : undefined,
  })
  let data = null
  try { data = await res.json() } catch {}
  return { status: res.status, data }
}

test('status is public and reports authRequired false in dev mode', async () => {
  const { status, data } = await j('GET', '/status')
  expect(status).toBe(200)
  expect(data.authRequired).toBe(false)
})

test('dev mode: generate and state work without token', async () => {
  const g = await j('POST', '/wallets/generate', { count: 1 })
  expect(g.status).toBe(200)
  expect(g.data.generated).toBe(1)
  const s = await j('GET', '/state')
  expect(s.status).toBe(200)
  expect(s.data.count).toBeGreaterThanOrEqual(1)
})

test('validation: invalid amount rejected', async () => {
  const r = await j('POST', '/wallets/topup', { address: '0x' + '1'.repeat(40), amount: 0 })
  expect(r.status).toBe(400)
})

test('validation: invalid address rejected', async () => {
  const r = await j('POST', '/wallets/topup', { address: 'not-an-address', amount: 1 })
  expect(r.status).toBe(400)
})

test('validation: topup unknown wallet returns 404', async () => {
  const r = await j('POST', '/wallets/topup', { address: '0x' + '2'.repeat(40), amount: 1 })
  expect(r.status).toBe(404)
})

test('validation: fill-sequence rejects bad amount and addresses', async () => {
  let r = await j('POST', '/wallets/fill-sequence', { addresses: [], amount: -5 })
  expect(r.status).toBe(400)
  r = await j('POST', '/wallets/fill-sequence', { addresses: ['bad'], amount: 1 })
  expect(r.status).toBe(400)
  r = await j('POST', '/wallets/fill-sequence', { addresses: new Array(1001).fill('0x' + '1'.repeat(40)), amount: 1 })
  expect(r.status).toBe(400)
})

test('validation: operator/refill rejects bad input', async () => {
  let r = await j('POST', '/operator/refill', { addresses: ['bad'], amount: 1 })
  expect(r.status).toBe(400)
  r = await j('POST', '/operator/refill', { addresses: [], amount: 1000 })
  expect(r.status).toBe(400)
})

test('reset clears wallets', async () => {
  await j('POST', '/wallets/reset')
  const s = await j('GET', '/state')
  expect(s.data.count).toBe(0)
})

test('auth mode: routes require token', async () => {
  process.env.TATUM_AUTH_PASSWORD = 'secret'
  let r = await j('POST', '/wallets/generate', { count: 1 })
  expect(r.status).toBe(401)
  r = await j('GET', '/state')
  expect(r.status).toBe(401)
  const st = await j('GET', '/status')
  expect(st.data.authRequired).toBe(true)

  let l = await j('POST', '/auth/login', { password: 'wrong' })
  expect(l.status).toBe(401)

  l = await j('POST', '/auth/login', { password: 'secret' })
  expect(l.status).toBe(200)
  const token = l.data.token
  expect(typeof token).toBe('string')

  r = await j('POST', '/wallets/generate', { count: 1 }, { Authorization: `Bearer ${token}` })
  expect(r.status).toBe(200)
  r = await j('GET', '/state', null, { Authorization: `Bearer ${token}` })
  expect(r.status).toBe(200)

  delete process.env.TATUM_AUTH_PASSWORD
})

test('two authenticated users cannot see each other wallets', async () => {
  process.env.TATUM_AUTH_PASSWORD = 'secret2'
  const la = await j('POST', '/auth/login', { password: 'secret2' })
  const lb = await j('POST', '/auth/login', { password: 'secret2' })
  const ta = la.data.token
  const tb = lb.data.token
  expect(ta).not.toBe(tb)

  // User A generates a wallet.
  const ga = await j('POST', '/wallets/generate', { count: 1 }, { Authorization: `Bearer ${ta}` })
  expect(ga.status).toBe(200)
  const addrA = ga.data.wallets[0].address

  // User B sees no wallets.
  const sb = await j('GET', '/state', null, { Authorization: `Bearer ${tb}` })
  expect(sb.status).toBe(200)
  expect(sb.data.count).toBe(0)
  expect(sb.data.wallets).toHaveLength(0)

  // User B cannot topup A's wallet.
  const top = await j('POST', '/wallets/topup', { address: addrA, amount: 1 }, { Authorization: `Bearer ${tb}` })
  expect(top.status).toBe(404)

  // User A still has the wallet with original balance.
  const sa = await j('GET', '/state', null, { Authorization: `Bearer ${ta}` })
  expect(sa.data.count).toBe(1)
  expect(sa.data.wallets[0].address).toBe(addrA)

  // Clean up.
  await j('POST', '/wallets/reset', null, { Authorization: `Bearer ${ta}` })
  await j('POST', '/wallets/reset', null, { Authorization: `Bearer ${tb}` })
  delete process.env.TATUM_AUTH_PASSWORD
})

test('private keys never appear in responses', async () => {
  delete process.env.TATUM_AUTH_PASSWORD
  const g = await j('POST', '/wallets/generate', { count: 2 })
  expect(g.status).toBe(200)
  const body = JSON.stringify(g.data)
  expect(body).not.toContain('privateKey')
  expect(body).not.toContain('private')

  const endpoints = [
    ['GET', '/status', null],
    ['GET', '/state', null],
    ['POST', '/wallets/topup', { address: g.data.wallets[0].address, amount: 1 }],
    ['POST', '/wallets/fill-sequence', { addresses: [g.data.wallets[0].address], amount: 1 }],
    ['POST', '/operator/refill', { addresses: [g.data.wallets[0].address], amount: 1 }],
    ['POST', '/wallets/reset', null],
  ]
  for (const [m, p, b] of endpoints) {
    const r = await j(m, p, b)
    const text = JSON.stringify(r.data)
    expect(text).not.toContain('privateKey')
    expect(text).not.toContain('private')
  }
})

test('auth tokens are stored hashed', async () => {
  process.env.TATUM_AUTH_PASSWORD = 'secret3'
  const l = await j('POST', '/auth/login', { password: 'secret3' })
  expect(l.status).toBe(200)
  const token = l.data.token
  const fs = await import('node:fs')
  const crypto = await import('node:crypto')
  const raw = fs.readFileSync(process.env.TATUM_WALLETS_FILE, 'utf8')
  const hash = crypto.createHash('sha256').update(token).digest('hex')
  expect(raw).toContain(hash)
  expect(raw).not.toContain(token)
  delete process.env.TATUM_AUTH_PASSWORD
})

test('rate limiting returns 429', async () => {
  delete process.env.TATUM_AUTH_PASSWORD
  let saw429 = false
  for (let i = 0; i < 70; i++) {
    const r = await j('GET', '/status')
    if (r.status === 429) saw429 = true
  }
  expect(saw429).toBe(true)
})