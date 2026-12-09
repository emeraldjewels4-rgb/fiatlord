import { test, expect, beforeAll, afterAll, beforeEach } from 'bun:test'
import express from 'express'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import net from 'node:net'
import { spawn } from 'node:child_process'
import { once } from 'node:events'

const TEST_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'tatum-routes-'))
const TEST_FILE = path.join(TEST_DIR, 'wallets.json')

process.env.TATUM_WALLETS_FILE = TEST_FILE
process.env.TATUM_API_KEY = 'testkey123'
process.env.TATUM_WALLET_KEY = 'c'.repeat(64)
delete process.env.TATUM_AUTH_PASSWORD
// Keep the operator daily cap out of the way for the shared router. The cap
// test sets its own value before importing a fresh copy.
process.env.TATUM_DAILY_TOPUP_CAP = '1000'
// Admin routes need this; the tests that call them send ADMIN_HEADERS.
process.env.TATUM_ADMIN_PASSWORD = 'test-admin-password'

const { default: router, resetRateLimit } = await import('./routes/tatum.mjs')
const { openapi } = await import('./openapi.mjs')
const ADMIN_HEADERS = { 'x-admin-password': 'test-admin-password' }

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

// Start every test with empty rate buckets, so test order cannot cause a 429.
beforeEach(resetRateLimit)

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

test('openapi.json is served', async () => {
  const { status, data } = await j('GET', '/openapi.json')
  expect(status).toBe(200)
  expect(data.openapi).toBe('3.0.3')
  expect(data.paths['/wallets/topup']).toBeDefined()
})

test('openapi document stays in sync with the real routes', async () => {
  const specMethods = ['get', 'post', 'put', 'patch', 'delete']
  const realRoutes = router.stack
    .filter((layer) => layer.route)
    .flatMap((layer) => Object.keys(layer.route.methods)
      .map((method) => `${method.toUpperCase()} ${layer.route.path}`))
  const specRoutes = Object.entries(openapi.paths)
    .flatMap(([path, item]) => Object.keys(item)
      .filter((method) => specMethods.includes(method))
      .map((method) => `${method.toUpperCase()} ${path}`))
  expect(specRoutes.sort()).toEqual(realRoutes.sort())

  // Every operation must have a summary, a known tag, and a 2xx response with
  // a schema. Every $ref must resolve. Report all problems at once.
  const problems = []
  const tagNames = new Set(openapi.tags.map((tag) => tag.name))
  const resolveRef = (ref) => {
    let node = openapi
    for (const part of ref.replace('#/', '').split('/')) node = node && node[part]
    return node
  }
  for (const [path, item] of Object.entries(openapi.paths)) {
    for (const [method, operation] of Object.entries(item)) {
      if (!specMethods.includes(method)) continue
      const where = `${method.toUpperCase()} ${path}`
      if (!operation.summary) problems.push(`${where}: no summary`)
      for (const tag of operation.tags || []) {
        if (!tagNames.has(tag)) problems.push(`${where}: unknown tag ${tag}`)
      }
      const success = Object.entries(operation.responses || {})
        .filter(([code]) => code.startsWith('2'))
      if (success.length === 0) problems.push(`${where}: no 2xx response`)
      for (const [code, response] of success) {
        const content = response.content || {}
        if (Object.keys(content).length === 0) problems.push(`${where} ${code}: no content`)
        for (const media of Object.values(content)) {
          if (!media.schema) problems.push(`${where} ${code}: no schema`)
        }
      }
    }
  }
  const collectRefs = (value) => {
    if (Array.isArray(value)) return value.forEach(collectRefs)
    if (!value || typeof value !== 'object') return
    for (const [key, child] of Object.entries(value)) {
      if (key === '$ref' && !resolveRef(child)) problems.push(`dangling $ref ${child}`)
      else collectRefs(child)
    }
  }
  collectRefs(openapi)
  expect(problems).toEqual([])
})

test('read route responses match their documented schemas', async () => {
  const resolveRef = (ref) => {
    let node = openapi
    for (const part of ref.replace('#/', '').split('/')) node = node && node[part]
    return node
  }
  const problems = []

  // Compare real response values with the schema: every field must be known
  // and have the documented type. Arrays and nested objects are checked too.
  const check = (label, value, schema) => {
    if (!schema) {
      problems.push(`${label}: no schema`)
      return
    }
    if (schema.$ref) {
      check(label, value, resolveRef(schema.$ref))
      return
    }
    if (value === null || value === undefined) return
    if (Array.isArray(value)) {
      if (schema.type && schema.type !== 'array') problems.push(`${label}: expected ${schema.type}`)
      value.forEach((item, index) => check(`${label}[${index}]`, item, schema.items))
      return
    }
    if (typeof value === 'object') {
      if (!schema.properties) return
      for (const key of schema.required || []) {
        if (!(key in value)) problems.push(`${label}.${key}: required field is missing`)
      }
      for (const [key, child] of Object.entries(value)) {
        if (!(key in schema.properties)) problems.push(`${label}.${key}: field is not documented`)
        else check(`${label}.${key}`, child, schema.properties[key])
      }
      return
    }
    const expected = schema.type
    const actual = typeof value === 'number' && Number.isInteger(value) ? 'integer' : typeof value
    const ok = expected === 'number' ? actual === 'number' || actual === 'integer' : expected === actual
    if (expected && !ok) problems.push(`${label}: expected ${expected}, got ${actual}`)
  }

  const checkRoute = async (path) => {
    const result = await j('GET', path)
    const responses = openapi.paths[path].get.responses
    const response = responses[result.status] || responses['200']
    if (!responses[result.status]) problems.push(`${path}: status ${result.status} is not documented`)
    check(path, result.data, response?.content?.['application/json']?.schema)
    return result
  }

  // A fresh deploy has no wallet store file yet. Readiness must still pass,
  // because the app creates the store on first write.
  const freshFile = path.join(TEST_DIR, 'fresh-deploy', 'wallets.json')
  const previousFile = process.env.TATUM_WALLETS_FILE
  process.env.TATUM_WALLETS_FILE = freshFile
  try {
    const ready = await j('GET', '/readyz')
    expect(ready.status).toBe(200)
    expect(ready.data.ready).toBe(true)
    expect(ready.data.walletStoreAccessible).toBe(true)
  } finally {
    process.env.TATUM_WALLETS_FILE = previousFile
  }

  for (const path of ['/status', '/healthz', '/readyz', '/metrics', '/wallets/export', '/state']) {
    const result = await checkRoute(path)
    // A ready process must answer 200, not just any documented status.
    if (path === '/readyz') {
      expect(result.status).toBe(200)
      expect(result.data.ready).toBe(true)
    }
  }
  expect(problems).toEqual([])
})

test('/readyz answers 200 with its checks, and 503 when a check fails', async () => {
  const previousFile = process.env.TATUM_WALLETS_FILE
  const previousKey = process.env.TATUM_WALLET_KEY
  const previousAuth = process.env.TATUM_AUTH_PASSWORD
  const okFile = path.join(TEST_DIR, 'readyz-ok', 'wallets.json')
  process.env.TATUM_WALLETS_FILE = okFile
  delete process.env.TATUM_AUTH_PASSWORD
  try {
    const ok = await j('GET', '/readyz')
    expect(ok.status).toBe(200)
    expect(ok.data.ready).toBe(true)
    expect(ok.data.walletStoreAccessible).toBe(true)
    expect(ok.data.hasWalletKey).toBe(true)
    expect(ok.data.hasAuthPassword).toBe(false)

    // A store path that cannot be created makes readiness fail.
    const blocker = path.join(TEST_DIR, 'readyz-blocker')
    fs.writeFileSync(blocker, 'not a directory')
    process.env.TATUM_WALLETS_FILE = path.join(blocker, 'wallets.json')
    const blocked = await j('GET', '/readyz')
    expect(blocked.status).toBe(503)
    expect(blocked.data.ready).toBe(true)
    expect(blocked.data.walletStoreAccessible).toBe(false)
    expect(blocked.data.hasWalletKey).toBe(true)

    // No wallet key means the server cannot encrypt, so it is not ready.
    process.env.TATUM_WALLETS_FILE = okFile
    process.env.TATUM_WALLET_KEY = ''
    const noKey = await j('GET', '/readyz')
    expect(noKey.status).toBe(503)
    expect(noKey.data.ready).toBe(true)
    expect(noKey.data.walletStoreAccessible).toBe(true)
    expect(noKey.data.hasWalletKey).toBe(false)
  } finally {
    process.env.TATUM_WALLETS_FILE = previousFile
    process.env.TATUM_WALLET_KEY = previousKey
    if (previousAuth === undefined) delete process.env.TATUM_AUTH_PASSWORD
    else process.env.TATUM_AUTH_PASSWORD = previousAuth
  }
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
  let r = await j('POST', '/operator/refill', { addresses: ['bad'], amount: 1 }, ADMIN_HEADERS)
  expect(r.status).toBe(400)
  r = await j('POST', '/operator/refill', { addresses: [], amount: 1000 }, ADMIN_HEADERS)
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

test('audit logs actions and outcomes without secrets', async () => {
  const logs = []
  const originalLog = console.log
  console.log = (line) => logs.push(line)
  process.env.TATUM_AUTH_PASSWORD = 'audit-password'
  try {
    expect((await j('POST', '/auth/login', { password: 'wrong-password' })).status).toBe(401)
    const login = await j('POST', '/auth/login', { password: 'audit-password' })
    const headers = { Authorization: `Bearer ${login.data.token}` }
    const generated = await j('POST', '/wallets/generate', { count: 1 }, headers)
    const address = generated.data.wallets[0].address
    await j('POST', '/wallets/topup', { address, amount: 1 }, headers)
    await j('POST', '/wallets/fill-sequence', { addresses: [address], amount: 1 }, headers)
    await j('POST', '/operator/refill', { addresses: [address], amount: 1 }, { ...headers, ...ADMIN_HEADERS })
    await j('POST', '/wallets/reset', null, headers)
    const entries = logs.map((line) => JSON.parse(line))
    expect(entries.map(({ action, status }) => [action, status])).toEqual([
      ['login', 401], ['login', 200], ['generate', 200], ['topup', 200],
      ['fill-sequence', 200], ['refill', 200], ['reset', 200],
    ])
    expect(entries[2].userId).toBeUndefined()
    expect(entries.every((entry) => !Number.isNaN(Date.parse(entry.timestamp)))).toBe(true)
    const text = logs.join('\n')
    for (const secret of ['audit-password', 'wrong-password', login.data.token, 'privateKey', process.env.TATUM_WALLET_KEY, process.env.TATUM_API_KEY]) {
      expect(text).not.toContain(secret)
    }
  } finally {
    console.log = originalLog
    delete process.env.TATUM_AUTH_PASSWORD
  }
})

test('audit logs do not expose legacy or malformed user IDs', async () => {
  const file = path.join(TEST_DIR, 'audit-legacy.json')
  const previousFile = process.env.TATUM_WALLETS_FILE
  const previousPassword = process.env.TATUM_AUTH_PASSWORD
  const originalLog = console.log
  const logs = []
  const token = 'legacy-audit-token'
  const malformedId = `prefix-${token}-suffix`
  process.env.TATUM_WALLETS_FILE = file
  process.env.TATUM_AUTH_PASSWORD = 'audit-secret'
  try {
    fs.writeFileSync(file, JSON.stringify({ [token]: { userId: malformedId, wallets: [] } }))
    const { default: auditRouter } = await import('./routes/tatum.mjs?audit-legacy')
    const app = express()
    app.use(express.json())
    app.use(auditRouter)
    const listener = app.listen(0, '127.0.0.1')
    console.log = (line) => logs.push(line)
    try {
      const response = await fetch(`http://127.0.0.1:${listener.address().port}/wallets/reset`, {
        method: 'POST', headers: { Authorization: `Bearer ${token}` },
      })
      expect(response.status).toBe(200)
      expect(logs).toHaveLength(1)
      expect(JSON.parse(logs[0]).userId).toBeUndefined()
      expect(logs.join('')).not.toContain(token)
      expect(logs.join('')).not.toContain(malformedId)
    } finally {
      listener.close()
    }
  } finally {
    console.log = originalLog
    process.env.TATUM_WALLETS_FILE = previousFile
    if (previousPassword === undefined) delete process.env.TATUM_AUTH_PASSWORD
    else process.env.TATUM_AUTH_PASSWORD = previousPassword
  }
})

test('migration preserves legacy sessions and the default user across restarts', async () => {
  const migrationFile = path.join(TEST_DIR, 'migration.json')
  const originalFile = process.env.TATUM_WALLETS_FILE
  const originalPassword = process.env.TATUM_AUTH_PASSWORD
  process.env.TATUM_WALLETS_FILE = migrationFile
  try {
    const { saveUsers } = await import('./wallet-store.mjs')
    const wallet = { address: '0x' + '1'.repeat(40), privateKey: 'legacy-private-key', balance: 4 }
    saveUsers(new Map([
      ['legacy-token', { userId: 'legacy-user', wallets: [wallet] }],
      ['__default__', { userId: 'default', wallets: [wallet] }],
    ]))
    process.env.TATUM_AUTH_PASSWORD = 'migration-password'
    const { default: migratedRouter } = await import('./routes/tatum.mjs?migration-first')
    const app = express()
    app.use(express.json())
    app.use(migratedRouter)
    const migrationServer = app.listen(0, '127.0.0.1')
    try {
      const url = `http://127.0.0.1:${migrationServer.address().port}/state`
      const response = await fetch(url, { headers: { Authorization: 'Bearer legacy-token' } })
      expect(response.status).toBe(200)
      expect((await response.json()).wallets[0].balance).toBe(4)
      const raw = fs.readFileSync(migrationFile, 'utf8')
      expect(raw).not.toContain('legacy-token')
      const stored = JSON.parse(raw)
      const tokenHash = crypto.createHash('sha256').update('legacy-token').digest('hex')
      expect(Object.keys(stored).sort()).toEqual(['__default__', tokenHash].sort())
      expect(stored[tokenHash].userId).toBe('legacy-user')
      expect(raw).not.toContain('legacy-private-key')
      delete process.env.TATUM_AUTH_PASSWORD
      const defaultResponse = await fetch(url)
      expect((await defaultResponse.json()).wallets[0].balance).toBe(4)
    } finally {
      migrationServer.close()
    }
    const { default: restartedRouter } = await import('./routes/tatum.mjs?migration-restart')
    const restartedApp = express()
    restartedApp.use(restartedRouter)
    const restartedServer = restartedApp.listen(0, '127.0.0.1')
    try {
      const response = await fetch(`http://127.0.0.1:${restartedServer.address().port}/state`)
      expect((await response.json()).wallets[0].balance).toBe(4)
    } finally {
      restartedServer.close()
    }
  } finally {
    process.env.TATUM_WALLETS_FILE = originalFile
    if (originalPassword === undefined) delete process.env.TATUM_AUTH_PASSWORD
    else process.env.TATUM_AUTH_PASSWORD = originalPassword
  }
})

test('migration keeps wallets from both default user entries across restarts', async () => {
  const file = path.join(TEST_DIR, 'migration-conflict.json')
  const previousFile = process.env.TATUM_WALLETS_FILE
  process.env.TATUM_WALLETS_FILE = file
  try {
    const { saveUsers } = await import('./wallet-store.mjs')
    const hash = crypto.createHash('sha256').update('__default__').digest('hex')
    saveUsers(new Map([
      ['__default__', { userId: 'default', wallets: [{ address: 'new', privateKey: 'new-key', balance: 2 }] }],
      [hash, { userId: 'default', wallets: [{ address: 'old', privateKey: 'old-key', balance: 4 }] }],
    ]))
    delete process.env.TATUM_AUTH_PASSWORD
    for (const suffix of ['first', 'restart']) {
      const { default: loadedRouter } = await import(`./routes/tatum.mjs?default-both-${suffix}`)
      const app = express()
      app.use(loadedRouter)
      const listener = app.listen(0, '127.0.0.1')
      try {
        const response = await fetch(`http://127.0.0.1:${listener.address().port}/state`)
        expect(response.status).toBe(200)
        const { wallets } = await response.json()
        expect(wallets.map((w) => w.address).sort()).toEqual(['new', 'old'])
      } finally {
        listener.close()
      }
    }
    const { loadUsers } = await import('./wallet-store.mjs')
    const wallets = loadUsers().get('__default__').wallets
    expect(wallets.map((w) => w.privateKey).sort()).toEqual(['new-key', 'old-key'])
  } finally {
    process.env.TATUM_WALLETS_FILE = previousFile
  }
})

test('migration rejects conflicting duplicate default wallets without changing the store', async () => {
  const file = path.join(TEST_DIR, 'migration-duplicate-conflict.json')
  const previousFile = process.env.TATUM_WALLETS_FILE
  process.env.TATUM_WALLETS_FILE = file
  try {
    const { saveUsers } = await import('./wallet-store.mjs')
    const hash = crypto.createHash('sha256').update('__default__').digest('hex')
    saveUsers(new Map([
      ['__default__', { userId: 'default', wallets: [{ address: '0xABC', privateKey: 'key-one', balance: 2 }] }],
      [hash, { userId: 'default', wallets: [{ address: '0xabc', privateKey: 'key-two', balance: 4 }] }],
    ]))
    const before = fs.readFileSync(file, 'utf8')
    await expect(import('./routes/tatum.mjs?default-duplicate-conflict')).rejects.toThrow('Conflicting default wallet')
    expect(fs.readFileSync(file, 'utf8')).toBe(before)
  } finally {
    process.env.TATUM_WALLETS_FILE = previousFile
  }
})

test('migration keeps one copy of identical default wallets', async () => {
  const file = path.join(TEST_DIR, 'migration-duplicate-identical.json')
  const previousFile = process.env.TATUM_WALLETS_FILE
  process.env.TATUM_WALLETS_FILE = file
  try {
    const { saveUsers, loadUsers } = await import('./wallet-store.mjs')
    const hash = crypto.createHash('sha256').update('__default__').digest('hex')
    const wallet = { address: '0xabc', privateKey: 'same-key', balance: 2 }
    saveUsers(new Map([
      ['__default__', { userId: 'default', wallets: [wallet] }],
      [hash, { userId: 'default', wallets: [{ ...wallet }] }],
    ]))
    await import('./routes/tatum.mjs?default-duplicate-identical')
    expect(loadUsers().get('__default__').wallets).toEqual([wallet])
  } finally {
    process.env.TATUM_WALLETS_FILE = previousFile
  }
})

test('migration removes legacy tokens from missing or token-valued user IDs', async () => {
  const file = path.join(TEST_DIR, 'migration-identities.json')
  const previousFile = process.env.TATUM_WALLETS_FILE
  const previousPassword = process.env.TATUM_AUTH_PASSWORD
  process.env.TATUM_WALLETS_FILE = file
  process.env.TATUM_AUTH_PASSWORD = 'migration-password'
  const missing = 'legacy-missing-id-token'
  const matching = 'legacy-matching-id-token'
  const previouslyMigrated = 'previously-migrated-token'
  try {
    fs.writeFileSync(file, JSON.stringify({
      [missing]: { wallets: [] },
      [matching]: { userId: matching, wallets: [] },
      [crypto.createHash('sha256').update(previouslyMigrated).digest('hex')]: { userId: previouslyMigrated, wallets: [] },
    }))
    const { default: migratedRouter } = await import('./routes/tatum.mjs?migration-identities')
    const app = express()
    app.use(migratedRouter)
    const listener = app.listen(0, '127.0.0.1')
    try {
      for (const token of [missing, matching, previouslyMigrated]) {
        const response = await fetch(`http://127.0.0.1:${listener.address().port}/state`, {
          headers: { Authorization: `Bearer ${token}` },
        })
        expect(response.status).toBe(200)
      }
      const raw = fs.readFileSync(file, 'utf8')
      const stored = JSON.parse(raw)
      for (const token of [missing, matching, previouslyMigrated]) {
        const hash = crypto.createHash('sha256').update(token).digest('hex')
        expect(raw).not.toContain(token)
        expect(typeof stored[hash].userId).toBe('string')
        expect(stored[hash].userId.length).toBeGreaterThan(0)
      }
    } finally {
      listener.close()
    }
  } finally {
    process.env.TATUM_WALLETS_FILE = previousFile
    if (previousPassword === undefined) delete process.env.TATUM_AUTH_PASSWORD
    else process.env.TATUM_AUTH_PASSWORD = previousPassword
  }
})

test('migration write failure prevents startup and preserves the original store', async () => {
  const file = path.join(TEST_DIR, 'migration-unwritable.json')
  const previousFile = process.env.TATUM_WALLETS_FILE
  process.env.TATUM_WALLETS_FILE = file
  try {
    const before = JSON.stringify({ 'legacy-write-token': { userId: 'user', wallets: [] } })
    fs.writeFileSync(file, before)
    // Block the store's temporary output path without relying on file permissions.
    fs.mkdirSync(file + '.tmp')
    await expect(import('./routes/tatum.mjs?migration-write-failure')).rejects.toThrow()
    expect(fs.readFileSync(file, 'utf8')).toBe(before)
  } finally {
    process.env.TATUM_WALLETS_FILE = previousFile
  }
})

test('actual server binds only 127.0.0.1 and migrates a legacy token', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tatum-server-migration-'))
  const file = path.join(dir, 'wallets.json')
  const token = 'legacy-server-token'
  const hash = crypto.createHash('sha256').update(token).digest('hex')
  fs.writeFileSync(file, JSON.stringify({ [token]: { userId: token, wallets: [{ address: 'legacy-address', balance: 4 }] } }))
  const reservation = net.createServer()
  await new Promise((resolve, reject) => reservation.once('error', reject).listen(0, '127.0.0.1', resolve))
  const port = reservation.address().port
  await new Promise((resolve, reject) => reservation.close((err) => err ? reject(err) : resolve()))
  const child = spawn(process.execPath, [path.join(import.meta.dir, 'index.mjs')], {
    cwd: path.join(import.meta.dir, '..'),
    env: { ...process.env, PORT: String(port), TATUM_WALLETS_FILE: file, TATUM_WALLET_KEY: 'd'.repeat(64), TATUM_AUTH_PASSWORD: 'server-test-password', TATUM_API_KEY: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let output = ''
  child.stdout.on('data', (chunk) => { output += chunk })
  child.stderr.on('data', (chunk) => { output += chunk })
  try {
    const deadline = Date.now() + 15000
    while (!output.includes(`Dev server running on http://127.0.0.1:${port}`)) {
      if (child.exitCode !== null || child.signalCode !== null) throw new Error(`Server exited: ${output}`)
      if (Date.now() > deadline) throw new Error(`Server did not start: ${output}`)
      await Bun.sleep(50)
    }
    // A wildcard listener would prevent a separate listener on 127.0.0.2.
    // Bind a second loopback address rather than relying on network interfaces.
    const probe = net.createServer()
    try {
      await new Promise((resolve, reject) => probe.once('error', reject).listen(port, '127.0.0.2', resolve))
      expect(probe.address().address).toBe('127.0.0.2')
    } finally {
      if (probe.listening) await new Promise((resolve, reject) => probe.close((err) => err ? reject(err) : resolve()))
    }
    const response = await fetch(`http://127.0.0.1:${port}/api/tatum/state`, {
      headers: { Authorization: `Bearer ${token}` },
    })
    expect(response.status).toBe(200)
    expect((await response.json()).wallets).toEqual([{ address: 'legacy-address', balance: 4 }])
    const spec = await fetch(`http://127.0.0.1:${port}/openapi.json`)
    expect(spec.status).toBe(200)
    expect((await spec.json()).openapi).toBe('3.0.3')
    const raw = fs.readFileSync(file, 'utf8')
    expect(raw).not.toContain(token)
    const stored = JSON.parse(raw)
    expect(Object.keys(stored)).toEqual([hash])
    expect(stored[hash].userId).not.toBe(token)
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit')
      child.kill()
      await exited
    }
    fs.rmSync(dir, { recursive: true, force: true })
  }
}, 20000)

test('failed saves do not retain login or wallet changes in memory', async () => {
  const file = path.join(TEST_DIR, 'rollback-wallets.json')
  const previousFile = process.env.TATUM_WALLETS_FILE
  const previousPassword = process.env.TATUM_AUTH_PASSWORD
  process.env.TATUM_WALLETS_FILE = file
  process.env.TATUM_AUTH_PASSWORD = 'rollback-password'
  const { default: rollbackRouter } = await import('./routes/tatum.mjs?rollback-wallets')
  const app = express()
  app.use(express.json())
  app.use(rollbackRouter)
  const listener = app.listen(0, '127.0.0.1')
  const base = `http://127.0.0.1:${listener.address().port}`
  const request = async (route, body, token) => {
    const response = await fetch(base + route, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'Content-Type': 'application/json', ...ADMIN_HEADERS, ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    return response
  }
  try {
    fs.mkdirSync(file + '.tmp')
    expect((await request('/auth/login', { password: 'rollback-password' })).status).toBe(500)
    fs.rmdirSync(file + '.tmp')
    const login = await request('/auth/login', { password: 'rollback-password' })
    expect(login.status).toBe(200)
    const { token } = await login.json()
    expect(Object.keys(JSON.parse(fs.readFileSync(file, 'utf8')))).toHaveLength(1)
    const generated = await request('/wallets/generate', { count: 1 }, token)
    const address = (await generated.json()).wallets[0].address
    const before = await (await request('/state', undefined, token)).json()
    const diskBefore = fs.readFileSync(file, 'utf8')
    for (const [route, body] of [
      ['/wallets/generate', { count: 1 }],
      ['/wallets/topup', { address, amount: 1 }],
      ['/wallets/fill-sequence', { addresses: [address], amount: 1 }],
      ['/operator/refill', { addresses: [address], amount: 1 }],
      ['/wallets/reset', {}],
    ]) {
      fs.mkdirSync(file + '.tmp')
      try {
        expect((await request(route, body, token)).status).toBe(500)
        expect(await (await request('/state', undefined, token)).json()).toEqual(before)
        expect(fs.readFileSync(file, 'utf8')).toBe(diskBefore)
      } finally {
        fs.rmdirSync(file + '.tmp')
      }
    }
    expect((await request('/wallets/topup', { address, amount: 1 }, token)).status).toBe(200)
    expect((await (await request('/state', undefined, token)).json()).wallets[0].balance).toBe(1)
  } finally {
    listener.close()
    process.env.TATUM_WALLETS_FILE = previousFile
    if (previousPassword === undefined) delete process.env.TATUM_AUTH_PASSWORD
    else process.env.TATUM_AUTH_PASSWORD = previousPassword
  }
})

test('failed wallet save after default creation keeps disk and memory in sync', async () => {
  const file = path.join(TEST_DIR, 'rollback-default-second-save.json')
  const previousFile = process.env.TATUM_WALLETS_FILE
  const previousPassword = process.env.TATUM_AUTH_PASSWORD
  process.env.TATUM_WALLETS_FILE = file
  delete process.env.TATUM_AUTH_PASSWORD
  const { default: rollbackRouter } = await import('./routes/tatum.mjs?rollback-default-second-save')
  const app = express()
  app.use(express.json())
  app.use(rollbackRouter)
  app.use((err, req, res, next) => res.status(500).end())
  const listener = app.listen(0, '127.0.0.1')
  const base = `http://127.0.0.1:${listener.address().port}`
  const originalRename = fs.renameSync
  let writes = 0
  try {
    fs.renameSync = (...args) => {
      if (++writes === 2) throw new Error('second save failed')
      return originalRename(...args)
    }
    const response = await fetch(`${base}/wallets/generate`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ count: 1 }) })
    expect(response.status).toBe(500)
    expect(writes).toBe(2)
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).__default__.wallets).toEqual([])
    const disk = fs.readFileSync(file, 'utf8')
    const state = await fetch(`${base}/state`)
    expect(await state.json()).toEqual({ wallets: [], count: 0 })
    expect(fs.readFileSync(file, 'utf8')).toBe(disk)
  } finally {
    fs.renameSync = originalRename
    listener.close()
    process.env.TATUM_WALLETS_FILE = previousFile
    if (previousPassword === undefined) delete process.env.TATUM_AUTH_PASSWORD
    else process.env.TATUM_AUTH_PASSWORD = previousPassword
  }
})

test('failed default user creation is retried before serving state', async () => {
  const file = path.join(TEST_DIR, 'rollback-default.json')
  const previousFile = process.env.TATUM_WALLETS_FILE
  const previousPassword = process.env.TATUM_AUTH_PASSWORD
  process.env.TATUM_WALLETS_FILE = file
  delete process.env.TATUM_AUTH_PASSWORD
  const { default: rollbackRouter } = await import('./routes/tatum.mjs?rollback-default')
  const app = express()
  app.use(rollbackRouter)
  const listener = app.listen(0, '127.0.0.1')
  const url = `http://127.0.0.1:${listener.address().port}/state`
  try {
    fs.mkdirSync(file + '.tmp')
    expect((await fetch(url)).status).toBe(500)
    expect((await fetch(url)).status).toBe(500)
    expect(fs.existsSync(file)).toBe(false)
    fs.rmdirSync(file + '.tmp')
    expect((await fetch(url)).status).toBe(200)
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).__default__).toBeDefined()
  } finally {
    listener.close()
    process.env.TATUM_WALLETS_FILE = previousFile
    if (previousPassword === undefined) delete process.env.TATUM_AUTH_PASSWORD
    else process.env.TATUM_AUTH_PASSWORD = previousPassword
  }
})

test('rate limiting returns 429', async () => {
  const previousLimit = process.env.TATUM_RATE_LIMIT
  process.env.TATUM_RATE_LIMIT = '2'
  const { default: limitedRouter } = await import('./routes/tatum.mjs?rate-limit')
  const app = express()
  app.use(limitedRouter)
  const listener = app.listen(0, '127.0.0.1')
  const url = `http://127.0.0.1:${listener.address().port}/status`
  try {
    expect((await fetch(url)).status).toBe(200)
    expect((await fetch(url)).status).toBe(200)
    expect((await fetch(url)).status).toBe(429)
  } finally {
    listener.close()
    if (previousLimit === undefined) delete process.env.TATUM_RATE_LIMIT
    else process.env.TATUM_RATE_LIMIT = previousLimit
  }
})

test('CSV export properly escapes labels with commas, quotes, and newlines', async () => {
  // Use a unique auth header to avoid rate limiting from other tests
  const headers = { Authorization: 'Bearer csv-export-test-token' }
  // Generate a wallet with a label containing special characters
  const g = await j('POST', '/wallets/generate', { count: 1, labels: ['a,b"c\nd'] }, headers)
  expect(g.status).toBe(200)
  const address = g.data.wallets[0].address

  // Fetch CSV export
  const res = await fetch(baseUrl + '/wallets/export?format=csv', { headers: { Authorization: 'Bearer csv-export-test-token' } })
  expect(res.status).toBe(200)
  const csv = await res.text()

  // Verify header
  expect(csv).toContain('address,label,balance')

  // Verify the label is properly escaped per RFC 4180
  // A field containing comma, quote, or newline must be wrapped in double quotes
  // and any internal double quotes must be doubled
  const expectedLabel = '"a,b""c\nd"'
  expect(csv).toContain(expectedLabel)
})

test('onchain-balance accepts supported chains and rejects unknown ones', async () => {
  const headers = { Authorization: 'Bearer onchain-balance-test-token' }
  // Generate a wallet to use
  const g = await j('POST', '/wallets/generate', { count: 1 }, headers)
  expect(g.status).toBe(200)
  const address = g.data.wallets[0].address

  // Supported chains should not return 400 for chain validation
  for (const chain of ['ethereum', 'polygon', 'bsc', 'avalanche', 'arbitrum']) {
    const res = await fetch(baseUrl + `/wallets/onchain-balance?address=${address}&chain=${chain}`, { headers })
    // With a fake API key the call may fail, but it should not be a 400 chain error
    expect(res.status).not.toBe(400)
  }

  // Unknown chain should return 400
  const unknown = await fetch(baseUrl + `/wallets/onchain-balance?address=${address}&chain=unknownchain`, { headers })
  expect(unknown.status).toBe(400)
  const body = await unknown.json()
  expect(body.error).toContain('unsupported chain')

  // Default chain (no chain param) should work
  const def = await fetch(baseUrl + `/wallets/onchain-balance?address=${address}`, { headers })
  expect(def.status).not.toBe(400)
})

test('operator key sends real topups and falls back when unset', async () => {
  const headers = { Authorization: 'Bearer operator-test-token' }
  const g = await j('POST', '/wallets/generate', { count: 1 }, headers)
  expect(g.status).toBe(200)
  const address = g.data.wallets[0].address
  const operatorKey = '0x' + 'e'.repeat(64)
  const previousOp = process.env.TATUM_OPERATOR_PRIVATE_KEY
  const previousAdmin = process.env.TATUM_ADMIN_PASSWORD
  const originalFetch = global.fetch
  let seenFrom = null

  // Mock only the Tatum transaction call, and record which key it used.
  const callWithMock = async (path, body, extraHeaders = {}) => {
    seenFrom = null
    global.fetch = async (url, init) => {
      if (String(url).includes('/v3/ethereum/transaction')) {
        seenFrom = JSON.parse(init.body).fromPrivateKey
        return new Response(JSON.stringify({ txId: '0xoptx', balance: 2 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      return originalFetch(url, init)
    }
    try {
      return await j('POST', path, body, { ...headers, ...extraHeaders })
    } finally {
      global.fetch = originalFetch
    }
  }

  try {
    process.env.TATUM_OPERATOR_PRIVATE_KEY = operatorKey
    process.env.TATUM_ADMIN_PASSWORD = 'operator-test-password'

    const topup = await callWithMock('/wallets/topup', { address, amount: 1 })
    expect(topup.status).toBe(200)
    expect(topup.data.txId).toBe('0xoptx')
    expect(seenFrom).toBe(operatorKey)

    const fill = await callWithMock('/wallets/fill-sequence', { addresses: [address], amount: 1 })
    expect(fill.status).toBe(200)
    expect(fill.data.results[0].txId).toBe('0xoptx')
    expect(seenFrom).toBe(operatorKey)

    const refill = await callWithMock('/operator/refill', { addresses: [address], amount: 1 }, { 'x-admin-password': 'operator-test-password' })
    expect(refill.status).toBe(200)
    expect(refill.data.refilled).toBe(1)
    expect(refill.data.results[0].txId).toBe('0xoptx')
    expect(seenFrom).toBe(operatorKey)

    // Without the operator key, no transaction is sent and no txId is returned.
    delete process.env.TATUM_OPERATOR_PRIVATE_KEY
    const plain = await j('POST', '/wallets/topup', { address, amount: 1 }, headers)
    expect(plain.status).toBe(200)
    expect(plain.data.txId).toBeUndefined()
  } finally {
    global.fetch = originalFetch
    if (previousOp === undefined) delete process.env.TATUM_OPERATOR_PRIVATE_KEY
    else process.env.TATUM_OPERATOR_PRIVATE_KEY = previousOp
    if (previousAdmin === undefined) delete process.env.TATUM_ADMIN_PASSWORD
    else process.env.TATUM_ADMIN_PASSWORD = previousAdmin
  }
})

test('a login writes one audit line', async () => {
  const auditFile = path.join(TEST_DIR, 'audit-one-line.log')
  const storeFile = path.join(TEST_DIR, 'audit-one-line.json')
  const previousAudit = process.env.TATUM_AUDIT_LOG_FILE
  const previousAuth = process.env.TATUM_AUTH_PASSWORD
  const previousFile = process.env.TATUM_WALLETS_FILE
  process.env.TATUM_AUDIT_LOG_FILE = auditFile
  process.env.TATUM_AUTH_PASSWORD = 'audit-one-line-password'
  process.env.TATUM_WALLETS_FILE = storeFile

  // A fresh import picks up the audit file path and has its own rate limit.
  const { default: auditRouter } = await import('./routes/tatum.mjs?audit-one-line')
  const app = express()
  app.use(express.json())
  app.use('/api/tatum', auditRouter)
  const listener = app.listen(0, '127.0.0.1')
  const base = `http://127.0.0.1:${listener.address().port}/api/tatum`

  try {
    const res = await fetch(base + '/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'audit-one-line-password' }),
    })
    expect(res.status).toBe(200)

    // The line is written when the response finishes. Wait a moment for it.
    let lines = []
    for (let i = 0; i < 50 && lines.length === 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10))
      if (fs.existsSync(auditFile)) {
        lines = fs.readFileSync(auditFile, 'utf8').split('\n').filter(Boolean)
      }
    }
    expect(lines.length).toBe(1)
    const entry = JSON.parse(lines[0])
    expect(entry.action).toBe('login')
    expect(entry.status).toBe(200)
    expect(lines[0]).not.toContain('audit-one-line-password')
  } finally {
    listener.close()
    if (previousAudit === undefined) delete process.env.TATUM_AUDIT_LOG_FILE
    else process.env.TATUM_AUDIT_LOG_FILE = previousAudit
    process.env.TATUM_WALLETS_FILE = previousFile
    if (previousAuth === undefined) delete process.env.TATUM_AUTH_PASSWORD
    else process.env.TATUM_AUTH_PASSWORD = previousAuth
  }
})

test('the routes module does not depend on require', () => {
  // Bun defines require, Node does not do so in an ES module. A require call
  // would pass here in Bun and crash the server under Node.
  const source = fs.readFileSync(new URL('./routes/tatum.mjs', import.meta.url), 'utf8')
  expect(source).toContain("import fs from 'node:fs'")
  expect(source).not.toMatch(/\brequire\s*\(/)
})

test('operator refill requires the admin password', async () => {
  const file = path.join(TEST_DIR, 'refill-admin.json')
  const previousFile = process.env.TATUM_WALLETS_FILE
  const previousAdmin = process.env.TATUM_ADMIN_PASSWORD
  const previousAuth = process.env.TATUM_AUTH_PASSWORD
  const previousApiKey = process.env.TATUM_API_KEY
  process.env.TATUM_WALLETS_FILE = file
  delete process.env.TATUM_AUTH_PASSWORD
  delete process.env.TATUM_ADMIN_PASSWORD
  // No API key, so nothing is sent; this test is about the admin gate.
  process.env.TATUM_API_KEY = ''

  const { default: refillRouter } = await import('./routes/tatum.mjs?refill-admin')
  const app = express()
  app.use(express.json())
  app.use('/api/tatum', refillRouter)
  const listener = app.listen(0, '127.0.0.1')
  const base = `http://127.0.0.1:${listener.address().port}/api/tatum`
  const call = async (route, body, headers = {}) => {
    const res = await fetch(base + route, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
    })
    let data = null
    try { data = await res.json() } catch {}
    return { status: res.status, data }
  }

  try {
    const gen = await call('/wallets/generate', { count: 1 })
    expect(gen.status).toBe(200)
    const address = gen.data.wallets[0].address

    // No configured password means no access at all.
    const open = await call('/operator/refill', { addresses: [address], amount: 1 })
    expect(open.status).toBe(503)

    process.env.TATUM_ADMIN_PASSWORD = 'refill-admin-password'
    const denied = await call('/operator/refill', { addresses: [address], amount: 1 })
    expect(denied.status).toBe(401)

    const ok = await call('/operator/refill', { addresses: [address], amount: 1 }, { 'x-admin-password': 'refill-admin-password' })
    expect(ok.status).toBe(200)
    expect(ok.data.refilled).toBe(1)
  } finally {
    listener.close()
    process.env.TATUM_WALLETS_FILE = previousFile
    process.env.TATUM_API_KEY = previousApiKey ?? 'testkey123'
    if (previousAdmin === undefined) delete process.env.TATUM_ADMIN_PASSWORD
    else process.env.TATUM_ADMIN_PASSWORD = previousAdmin
    if (previousAuth === undefined) delete process.env.TATUM_AUTH_PASSWORD
    else process.env.TATUM_AUTH_PASSWORD = previousAuth
  }
})

test('daily operator topup cap is per user', async () => {
  const file = path.join(TEST_DIR, 'daily-cap.json')
  const previousFile = process.env.TATUM_WALLETS_FILE
  const previousAuth = process.env.TATUM_AUTH_PASSWORD
  const previousOp = process.env.TATUM_OPERATOR_PRIVATE_KEY
  const previousApiKey = process.env.TATUM_API_KEY
  const previousCap = process.env.TATUM_DAILY_TOPUP_CAP
  process.env.TATUM_WALLETS_FILE = file
  process.env.TATUM_AUTH_PASSWORD = 'daily-cap-password'
  process.env.TATUM_OPERATOR_PRIVATE_KEY = '0x' + 'a'.repeat(64)
  process.env.TATUM_API_KEY = 'testkey123'
  process.env.TATUM_DAILY_TOPUP_CAP = '2'

  const { default: capRouter } = await import('./routes/tatum.mjs?daily-cap')
  const app = express()
  app.use(express.json())
  app.use('/api/tatum', capRouter)
  const listener = app.listen(0, '127.0.0.1')
  const base = `http://127.0.0.1:${listener.address().port}/api/tatum`
  const call = async (route, body, token) => {
    const res = await fetch(base + route, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body),
    })
    let data = null
    try { data = await res.json() } catch {}
    return { status: res.status, data }
  }
  const originalFetch = global.fetch
  global.fetch = async (url, init) => {
    if (String(url).includes('/v3/ethereum/transaction')) {
      return new Response(JSON.stringify({ txId: '0xcap', balance: 0.5 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }
    return originalFetch(url, init)
  }

  try {
    const loginA = (await call('/auth/login', { password: 'daily-cap-password' })).data
    const loginB = (await call('/auth/login', { password: 'daily-cap-password' })).data
    const walletA = (await call('/wallets/generate', { count: 1 }, loginA.token)).data.wallets[0].address
    const walletB = (await call('/wallets/generate', { count: 1 }, loginB.token)).data.wallets[0].address

    const first = await call('/wallets/topup', { address: walletA, amount: 1.5 }, loginA.token)
    expect(first.status).toBe(200)

    const over = await call('/wallets/topup', { address: walletA, amount: 1 }, loginA.token)
    expect(over.status).toBe(400)
    expect(over.data.error).toContain('daily operator topup limit')

    // Another user has a separate budget.
    const other = await call('/wallets/topup', { address: walletB, amount: 1.5 }, loginB.token)
    expect(other.status).toBe(200)

    // A batch counts every owned address, and is rejected before any send.
    const batch = await call('/wallets/fill-sequence', { addresses: [walletA], amount: 0.6 }, loginA.token)
    expect(batch.status).toBe(400)

    const stored = JSON.parse(fs.readFileSync(file, 'utf8'))
    const spends = Object.values(stored).map((u) => u.daily && u.daily.spent).filter((v) => typeof v === 'number')
    expect(spends).toContain(1.5)
  } finally {
    global.fetch = originalFetch
    listener.close()
    process.env.TATUM_WALLETS_FILE = previousFile
    if (previousAuth === undefined) delete process.env.TATUM_AUTH_PASSWORD
    else process.env.TATUM_AUTH_PASSWORD = previousAuth
    if (previousOp === undefined) delete process.env.TATUM_OPERATOR_PRIVATE_KEY
    else process.env.TATUM_OPERATOR_PRIVATE_KEY = previousOp
    if (previousApiKey === undefined) delete process.env.TATUM_API_KEY
    else process.env.TATUM_API_KEY = previousApiKey
    if (previousCap === undefined) delete process.env.TATUM_DAILY_TOPUP_CAP
    else process.env.TATUM_DAILY_TOPUP_CAP = previousCap
  }
})

test('/state answers before the balance refresh finishes', async () => {
  const file = path.join(TEST_DIR, 'state-cache.json')
  const previousFile = process.env.TATUM_WALLETS_FILE
  const previousAuth = process.env.TATUM_AUTH_PASSWORD
  const previousApiKey = process.env.TATUM_API_KEY
  const previousCacheMs = process.env.TATUM_BALANCE_CACHE_MS
  process.env.TATUM_WALLETS_FILE = file
  delete process.env.TATUM_AUTH_PASSWORD
  process.env.TATUM_API_KEY = 'testkey123'
  process.env.TATUM_BALANCE_CACHE_MS = '50'

  const { default: stateRouter } = await import('./routes/tatum.mjs?state-cache')
  const app = express()
  app.use(express.json())
  app.use('/api/tatum', stateRouter)
  const listener = app.listen(0, '127.0.0.1')
  const base = `http://127.0.0.1:${listener.address().port}/api/tatum`
  const getState = async () => (await fetch(base + '/state')).json()
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

  const originalFetch = global.fetch
  let balanceCalls = 0
  let releaseBalance
  const balanceGate = new Promise((resolve) => { releaseBalance = resolve })
  global.fetch = async (url, init) => {
    if (String(url).includes('/v4/data/blockchains/balance')) {
      balanceCalls += 1
      await balanceGate
      return new Response(JSON.stringify({ balance: '5' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }
    return originalFetch(url, init)
  }

  try {
    const gen = await fetch(base + '/wallets/generate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ count: 1 }),
    })
    expect(gen.status).toBe(200)

    // The response must not wait for the slow balance call.
    const startedAt = Date.now()
    const first = await getState()
    expect(Date.now() - startedAt).toBeLessThan(1000)
    expect(first.wallets[0].balance).toBe(0)
    expect(balanceCalls).toBe(1)

    releaseBalance()
    let refreshed = first
    for (let i = 0; i < 100 && refreshed.wallets[0].balance !== 5; i++) {
      await sleep(10)
      refreshed = await getState()
    }
    expect(refreshed.wallets[0].balance).toBe(5)

    // Inside the cache window the cached value is served without a new call.
    expect((await getState()).wallets[0].balance).toBe(5)
    expect(balanceCalls).toBe(1)

    // After the cache window a new background refresh starts.
    await sleep(70)
    expect((await getState()).wallets[0].balance).toBe(5)
    for (let i = 0; i < 100 && balanceCalls < 2; i++) await sleep(10)
    expect(balanceCalls).toBe(2)
  } finally {
    releaseBalance()
    global.fetch = originalFetch
    listener.close()
    process.env.TATUM_WALLETS_FILE = previousFile
    if (previousAuth === undefined) delete process.env.TATUM_AUTH_PASSWORD
    else process.env.TATUM_AUTH_PASSWORD = previousAuth
    if (previousApiKey === undefined) delete process.env.TATUM_API_KEY
    else process.env.TATUM_API_KEY = previousApiKey
    if (previousCacheMs === undefined) delete process.env.TATUM_BALANCE_CACHE_MS
    else process.env.TATUM_BALANCE_CACHE_MS = previousCacheMs
  }
})

test('operator routes repeat the stored response for one idempotency key', async () => {
  const file = path.join(TEST_DIR, 'idempotency.json')
  const previousFile = process.env.TATUM_WALLETS_FILE
  const previousAuth = process.env.TATUM_AUTH_PASSWORD
  const previousOp = process.env.TATUM_OPERATOR_PRIVATE_KEY
  const previousApiKey = process.env.TATUM_API_KEY
  process.env.TATUM_WALLETS_FILE = file
  delete process.env.TATUM_AUTH_PASSWORD
  process.env.TATUM_OPERATOR_PRIVATE_KEY = '0x' + 'b'.repeat(64)
  process.env.TATUM_API_KEY = 'testkey123'

  const { default: idemRouter } = await import('./routes/tatum.mjs?idempotency')
  const app = express()
  app.use(express.json())
  app.use('/api/tatum', idemRouter)
  const listener = app.listen(0, '127.0.0.1')
  const base = `http://127.0.0.1:${listener.address().port}/api/tatum`
  const call = async (route, body, headers = {}) => {
    const res = await fetch(base + route, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
    })
    let data = null
    try { data = await res.json() } catch {}
    return { status: res.status, data }
  }

  const originalFetch = global.fetch
  let transactionCalls = 0
  global.fetch = async (url, init) => {
    if (String(url).includes('/v3/ethereum/transaction')) {
      transactionCalls += 1
      return new Response(JSON.stringify({ txId: '0xidem', balance: 1 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }
    return originalFetch(url, init)
  }

  try {
    const gen = await call('/wallets/generate', { count: 1 })
    const address = gen.data.wallets[0].address

    const first = await call('/wallets/topup', { address, amount: 1 }, { 'Idempotency-Key': 'retry-1' })
    expect(first.status).toBe(200)
    expect(first.data.txId).toBe('0xidem')
    expect(transactionCalls).toBe(1)

    // The same key returns the first body and sends nothing again.
    const retry = await call('/wallets/topup', { address, amount: 1 }, { 'Idempotency-Key': 'retry-1' })
    expect(retry.status).toBe(200)
    expect(retry.data).toEqual(first.data)
    expect(transactionCalls).toBe(1)

    // A new key is a new send.
    const other = await call('/wallets/topup', { address, amount: 1 }, { 'Idempotency-Key': 'retry-2' })
    expect(other.status).toBe(200)
    expect(transactionCalls).toBe(2)

    // fill-sequence repeats too.
    const fillFirst = await call('/wallets/fill-sequence', { addresses: [address], amount: 1 }, { 'Idempotency-Key': 'fill-1' })
    expect(fillFirst.status).toBe(200)
    expect(transactionCalls).toBe(3)
    const fillRetry = await call('/wallets/fill-sequence', { addresses: [address], amount: 1 }, { 'Idempotency-Key': 'fill-1' })
    expect(fillRetry.data).toEqual(fillFirst.data)
    expect(transactionCalls).toBe(3)

    // refill repeats too.
    const admin = { 'x-admin-password': 'test-admin-password' }
    const refillFirst = await call('/operator/refill', { addresses: [address], amount: 1 }, { ...admin, 'Idempotency-Key': 'refill-1' })
    expect(refillFirst.status).toBe(200)
    expect(transactionCalls).toBe(4)
    const refillRetry = await call('/operator/refill', { addresses: [address], amount: 1 }, { ...admin, 'Idempotency-Key': 'refill-1' })
    expect(refillRetry.data).toEqual(refillFirst.data)
    expect(transactionCalls).toBe(4)

    const stored = JSON.parse(fs.readFileSync(file, 'utf8'))
    const keys = Object.values(stored).flatMap((u) => Object.keys(u.idempotency || {}))
    expect(keys.sort()).toEqual(['fill-1', 'refill-1', 'retry-1', 'retry-2'])
  } finally {
    global.fetch = originalFetch
    listener.close()
    process.env.TATUM_WALLETS_FILE = previousFile
    if (previousAuth === undefined) delete process.env.TATUM_AUTH_PASSWORD
    else process.env.TATUM_AUTH_PASSWORD = previousAuth
    if (previousOp === undefined) delete process.env.TATUM_OPERATOR_PRIVATE_KEY
    else process.env.TATUM_OPERATOR_PRIVATE_KEY = previousOp
    if (previousApiKey === undefined) delete process.env.TATUM_API_KEY
    else process.env.TATUM_API_KEY = previousApiKey
  }
})

test('balance cache drops addresses that are no longer seen', async () => {
  const file = path.join(TEST_DIR, 'state-evict.json')
  const previousFile = process.env.TATUM_WALLETS_FILE
  const previousAuth = process.env.TATUM_AUTH_PASSWORD
  const previousApiKey = process.env.TATUM_API_KEY
  const previousCacheMs = process.env.TATUM_BALANCE_CACHE_MS
  const previousTtlMs = process.env.TATUM_BALANCE_CACHE_TTL_MS
  process.env.TATUM_WALLETS_FILE = file
  delete process.env.TATUM_AUTH_PASSWORD
  process.env.TATUM_API_KEY = 'testkey123'
  process.env.TATUM_BALANCE_CACHE_MS = '1000'
  process.env.TATUM_BALANCE_CACHE_TTL_MS = '50'

  const { default: evictRouter, balanceCacheSize } = await import('./routes/tatum.mjs?state-evict')
  const app = express()
  app.use(express.json())
  app.use('/api/tatum', evictRouter)
  const listener = app.listen(0, '127.0.0.1')
  const base = `http://127.0.0.1:${listener.address().port}/api/tatum`
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

  const originalFetch = global.fetch
  global.fetch = async (url, init) => {
    if (String(url).includes('/v4/data/blockchains/balance')) {
      return new Response(JSON.stringify({ balance: '4' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }
    return originalFetch(url, init)
  }

  try {
    const gen = await fetch(base + '/wallets/generate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ count: 1 }),
    })
    expect(gen.status).toBe(200)
    await fetch(base + '/state')
    for (let i = 0; i < 100 && balanceCacheSize() === 0; i++) await sleep(10)
    expect(balanceCacheSize()).toBe(1)

    // The wallet is gone, so after the TTL the entry is dropped.
    const reset = await fetch(base + '/wallets/reset', { method: 'POST' })
    expect(reset.status).toBe(200)
    await sleep(70)
    await fetch(base + '/state')
    expect(balanceCacheSize()).toBe(0)
  } finally {
    global.fetch = originalFetch
    listener.close()
    process.env.TATUM_WALLETS_FILE = previousFile
    if (previousAuth === undefined) delete process.env.TATUM_AUTH_PASSWORD
    else process.env.TATUM_AUTH_PASSWORD = previousAuth
    if (previousApiKey === undefined) delete process.env.TATUM_API_KEY
    else process.env.TATUM_API_KEY = previousApiKey
    if (previousCacheMs === undefined) delete process.env.TATUM_BALANCE_CACHE_MS
    else process.env.TATUM_BALANCE_CACHE_MS = previousCacheMs
    if (previousTtlMs === undefined) delete process.env.TATUM_BALANCE_CACHE_TTL_MS
    else process.env.TATUM_BALANCE_CACHE_TTL_MS = previousTtlMs
  }
})

test('balance cache drops the oldest entries above its size limit', async () => {
  const file = path.join(TEST_DIR, 'state-cap.json')
  const previousFile = process.env.TATUM_WALLETS_FILE
  const previousAuth = process.env.TATUM_AUTH_PASSWORD
  const previousApiKey = process.env.TATUM_API_KEY
  const previousMax = process.env.TATUM_BALANCE_CACHE_MAX
  process.env.TATUM_WALLETS_FILE = file
  delete process.env.TATUM_AUTH_PASSWORD
  process.env.TATUM_API_KEY = 'testkey123'
  process.env.TATUM_BALANCE_CACHE_MAX = '2'

  const { default: capRouter, balanceCacheSize } = await import('./routes/tatum.mjs?state-cap')
  const app = express()
  app.use(express.json())
  app.use('/api/tatum', capRouter)
  const listener = app.listen(0, '127.0.0.1')
  const base = `http://127.0.0.1:${listener.address().port}/api/tatum`
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

  const originalFetch = global.fetch
  global.fetch = async (url, init) => {
    if (String(url).includes('/v4/data/blockchains/balance')) {
      return new Response(JSON.stringify({ balance: '1' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }
    return originalFetch(url, init)
  }

  try {
    await fetch(base + '/wallets/generate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ count: 1 }),
    })
    await fetch(base + '/state')
    for (let i = 0; i < 100 && balanceCacheSize() === 0; i++) await sleep(10)
    expect(balanceCacheSize()).toBe(1)

    // Three served addresses with a limit of two: the oldest entry goes.
    await fetch(base + '/wallets/generate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ count: 2 }),
    })
    await fetch(base + '/state')
    expect(balanceCacheSize()).toBe(2)
  } finally {
    global.fetch = originalFetch
    listener.close()
    process.env.TATUM_WALLETS_FILE = previousFile
    if (previousAuth === undefined) delete process.env.TATUM_AUTH_PASSWORD
    else process.env.TATUM_AUTH_PASSWORD = previousAuth
    if (previousApiKey === undefined) delete process.env.TATUM_API_KEY
    else process.env.TATUM_API_KEY = previousApiKey
    if (previousMax === undefined) delete process.env.TATUM_BALANCE_CACHE_MAX
    else process.env.TATUM_BALANCE_CACHE_MAX = previousMax
  }
})

test('admin backup copies the encrypted store and ignores a path from the body', async () => {
  const file = path.join(TEST_DIR, 'backup-store.json')
  const hostile = path.join(TEST_DIR, 'escape.json')
  const previousFile = process.env.TATUM_WALLETS_FILE
  const previousAdmin = process.env.TATUM_ADMIN_PASSWORD
  const previousAuth = process.env.TATUM_AUTH_PASSWORD
  process.env.TATUM_WALLETS_FILE = file
  process.env.TATUM_ADMIN_PASSWORD = 'backup-password'
  delete process.env.TATUM_AUTH_PASSWORD

  // A fresh import gets its own rate limit and its own copy of the store.
  const { default: backupRouter } = await import('./routes/tatum.mjs?admin-backup')
  const app = express()
  app.use(express.json())
  app.use('/api/tatum', backupRouter)
  const listener = app.listen(0, '127.0.0.1')
  const base = `http://127.0.0.1:${listener.address().port}/api/tatum`
  const call = async (route, body, headers = {}) => {
    const res = await fetch(base + route, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
    })
    let data = null
    try { data = await res.json() } catch {}
    return { status: res.status, data }
  }

  try {
    const gen = await call('/wallets/generate', { count: 1 })
    expect(gen.status).toBe(200)
    const store = fs.readFileSync(file, 'utf8')
    expect(store).toContain('enc:v1:')

    // A path in the body must not change where the backup is written.
    const backup = await call('/admin/backup', { backupFile: hostile }, { 'x-admin-password': 'backup-password' })
    expect(backup.status).toBe(200)
    expect(backup.data.backupFile).toBe(file + '.bak')
    expect(fs.existsSync(hostile)).toBe(false)
    expect(fs.readFileSync(file + '.bak', 'utf8')).toBe(store)

    const denied = await call('/admin/backup', {}, { 'x-admin-password': 'wrong' })
    expect(denied.status).toBe(401)

    // With no configured password both admin routes refuse everyone.
    delete process.env.TATUM_ADMIN_PASSWORD
    const backupClosed = await call('/admin/backup', {}, { 'x-admin-password': 'backup-password' })
    expect(backupClosed.status).toBe(503)
    const dryRunClosed = await call('/migration/dry-run', {})
    expect(dryRunClosed.status).toBe(503)

    process.env.TATUM_ADMIN_PASSWORD = 'backup-password'
    const dryRunDenied = await call('/migration/dry-run', {}, { 'x-admin-password': 'wrong' })
    expect(dryRunDenied.status).toBe(401)
    const dryRun = await call('/migration/dry-run', {}, { 'x-admin-password': 'backup-password' })
    expect(dryRun.status).toBe(200)
    expect(dryRun.data.status).toBe('dry-run')

    process.env.TATUM_WALLETS_FILE = path.join(TEST_DIR, 'no-store.json')
    const missing = await call('/admin/backup', {}, { 'x-admin-password': 'backup-password' })
    expect(missing.status).toBe(404)
  } finally {
    listener.close()
    process.env.TATUM_WALLETS_FILE = previousFile
    if (previousAdmin === undefined) delete process.env.TATUM_ADMIN_PASSWORD
    else process.env.TATUM_ADMIN_PASSWORD = previousAdmin
    if (previousAuth === undefined) delete process.env.TATUM_AUTH_PASSWORD
    else process.env.TATUM_AUTH_PASSWORD = previousAuth
  }
})

test('concurrent topups for one user do not lose balance changes', async () => {
  const file = path.join(TEST_DIR, 'lock-concurrent.json')
  const previousFile = process.env.TATUM_WALLETS_FILE
  const previousPassword = process.env.TATUM_AUTH_PASSWORD
  const previousOp = process.env.TATUM_OPERATOR_PRIVATE_KEY
  const previousApiKey = process.env.TATUM_API_KEY
  process.env.TATUM_WALLETS_FILE = file
  delete process.env.TATUM_AUTH_PASSWORD
  delete process.env.TATUM_OPERATOR_PRIVATE_KEY
  // Skip the network balance lookup so the final state check stays fast.
  process.env.TATUM_API_KEY = ''

  const { default: lockRouter } = await import('./routes/tatum.mjs?user-lock')
  const app = express()
  app.use(express.json())
  app.use('/api/tatum', lockRouter)
  const listener = app.listen(0, '127.0.0.1')
  const base = `http://127.0.0.1:${listener.address().port}/api/tatum`
  const post = (p, body) => fetch(base + p, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  try {
    const generated = await (await post('/wallets/generate', { count: 1 })).json()
    const address = generated.wallets[0].address
    const parallel = 20
    const responses = await Promise.all(
      Array.from({ length: parallel }, () => post('/wallets/topup', { address, amount: 1 })),
    )
    expect(responses.every((response) => response.status === 200)).toBe(true)

    const state = await (await fetch(`${base}/state`)).json()
    expect(state.wallets).toHaveLength(1)
    expect(state.wallets[0].balance).toBe(parallel)
  } finally {
    listener.close()
    process.env.TATUM_WALLETS_FILE = previousFile
    if (previousPassword === undefined) delete process.env.TATUM_AUTH_PASSWORD
    else process.env.TATUM_AUTH_PASSWORD = previousPassword
    if (previousOp === undefined) delete process.env.TATUM_OPERATOR_PRIVATE_KEY
    else process.env.TATUM_OPERATOR_PRIVATE_KEY = previousOp
    if (previousApiKey === undefined) delete process.env.TATUM_API_KEY
    else process.env.TATUM_API_KEY = previousApiKey
  }
})

test('per-user lock lets another user proceed while one request is slow', async () => {
  const file = path.join(TEST_DIR, 'lock-isolation.json')
  const previousFile = process.env.TATUM_WALLETS_FILE
  const previousPassword = process.env.TATUM_AUTH_PASSWORD
  const previousOp = process.env.TATUM_OPERATOR_PRIVATE_KEY
  const previousApiKey = process.env.TATUM_API_KEY
  process.env.TATUM_WALLETS_FILE = file
  process.env.TATUM_AUTH_PASSWORD = 'lock-isolation-password'
  process.env.TATUM_API_KEY = 'testkey123'
  process.env.TATUM_OPERATOR_PRIVATE_KEY = '0x' + 'a'.repeat(64)

  const { default: lockRouter } = await import('./routes/tatum.mjs?lock-isolation')
  const app = express()
  app.use(express.json())
  app.use('/api/tatum', lockRouter)
  const listener = app.listen(0, '127.0.0.1')
  const base = `http://127.0.0.1:${listener.address().port}/api/tatum`
  const request = (p, body, token) => fetch(base + p, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  })

  const originalFetch = global.fetch
  let releaseSlow
  const slowGate = new Promise((resolve) => { releaseSlow = resolve })
  let signalSlowStarted
  const slowStarted = new Promise((resolve) => { signalSlowStarted = resolve })
  let transactionCalls = 0
  global.fetch = async (url, init) => {
    if (String(url).includes('/v3/ethereum/transaction')) {
      transactionCalls += 1
      if (transactionCalls === 1) {
        signalSlowStarted()
        await slowGate
      }
      return new Response(JSON.stringify({ txId: '0xtxlock', balance: 1 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }
    return originalFetch(url, init)
  }

  try {
    const loginA = await (await request('/auth/login', { password: 'lock-isolation-password' })).json()
    const loginB = await (await request('/auth/login', { password: 'lock-isolation-password' })).json()
    const tokenA = loginA.token
    const tokenB = loginB.token
    const walletA = (await (await request('/wallets/generate', { count: 1 }, tokenA)).json()).wallets[0].address
    const walletB = (await (await request('/wallets/generate', { count: 1 }, tokenB)).json()).wallets[0].address

    let aSettled = false
    const aRequest = request('/wallets/topup', { address: walletA, amount: 1 }, tokenA)
      .then((response) => { aSettled = true; return response })
    // Wait until user A is inside the slow network fetch and holds A's lock.
    await slowStarted

    const startedAt = Date.now()
    const bResponse = await request('/wallets/topup', { address: walletB, amount: 1 }, tokenB)
    const elapsed = Date.now() - startedAt
    expect(bResponse.status).toBe(200)
    expect(aSettled).toBe(false)
    expect(elapsed).toBeLessThan(1000)

    releaseSlow()
    expect((await aRequest).status).toBe(200)
  } finally {
    releaseSlow()
    global.fetch = originalFetch
    listener.close()
    process.env.TATUM_WALLETS_FILE = previousFile
    if (previousPassword === undefined) delete process.env.TATUM_AUTH_PASSWORD
    else process.env.TATUM_AUTH_PASSWORD = previousPassword
    if (previousOp === undefined) delete process.env.TATUM_OPERATOR_PRIVATE_KEY
    else process.env.TATUM_OPERATOR_PRIVATE_KEY = previousOp
    if (previousApiKey === undefined) delete process.env.TATUM_API_KEY
    else process.env.TATUM_API_KEY = previousApiKey
  }
}, 15000)

test('per-user lock releases after a failed write', async () => {
  const file = path.join(TEST_DIR, 'lock-release-after-error.json')
  const previousFile = process.env.TATUM_WALLETS_FILE
  const previousPassword = process.env.TATUM_AUTH_PASSWORD
  const previousOp = process.env.TATUM_OPERATOR_PRIVATE_KEY
  const previousApiKey = process.env.TATUM_API_KEY
  process.env.TATUM_WALLETS_FILE = file
  process.env.TATUM_AUTH_PASSWORD = 'lock-release-password'
  process.env.TATUM_API_KEY = ''
  delete process.env.TATUM_OPERATOR_PRIVATE_KEY

  const { default: lockRouter } = await import('./routes/tatum.mjs?lock-release-after-error')
  const app = express()
  app.use(express.json())
  app.use('/api/tatum', lockRouter)
  const listener = app.listen(0, '127.0.0.1')
  const base = `http://127.0.0.1:${listener.address().port}/api/tatum`
  const request = (p, body, token) => fetch(base + p, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  })
  const tmpDir = file + '.tmp'

  try {
    const login = await (await request('/auth/login', { password: 'lock-release-password' })).json()
    const token = login.token
    const wallet = (await (await request('/wallets/generate', { count: 1 }, token)).json()).wallets[0].address

    // Force the store save to fail: the temporary output path is a directory.
    fs.mkdirSync(tmpDir)
    const failed = await request('/wallets/topup', { address: wallet, amount: 1 }, token)
    expect(failed.status).toBe(500)
    fs.rmdirSync(tmpDir)

    // The lock must be free now, so this request must not wait forever.
    let timer
    const later = await Promise.race([
      request('/wallets/topup', { address: wallet, amount: 1 }, token),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('lock stayed held after an error')), 2000)
      }),
    ])
    clearTimeout(timer)
    expect(later.status).toBe(200)
  } finally {
    try { fs.rmdirSync(tmpDir) } catch {}
    listener.close()
    process.env.TATUM_WALLETS_FILE = previousFile
    if (previousPassword === undefined) delete process.env.TATUM_AUTH_PASSWORD
    else process.env.TATUM_AUTH_PASSWORD = previousPassword
    if (previousOp === undefined) delete process.env.TATUM_OPERATOR_PRIVATE_KEY
    else process.env.TATUM_OPERATOR_PRIVATE_KEY = previousOp
    if (previousApiKey === undefined) delete process.env.TATUM_API_KEY
    else process.env.TATUM_API_KEY = previousApiKey
  }
}, 15000)

test('a failed write for one user does not block another user', async () => {
  const file = path.join(TEST_DIR, 'lock-failing-isolation.json')
  const previousFile = process.env.TATUM_WALLETS_FILE
  const previousPassword = process.env.TATUM_AUTH_PASSWORD
  const previousOp = process.env.TATUM_OPERATOR_PRIVATE_KEY
  const previousApiKey = process.env.TATUM_API_KEY
  const previousAudit = process.env.TATUM_AUDIT_LOG_FILE
  process.env.TATUM_WALLETS_FILE = file
  process.env.TATUM_AUTH_PASSWORD = 'lock-failing-password'
  process.env.TATUM_API_KEY = ''
  process.env.TATUM_AUDIT_LOG_FILE = path.join(TEST_DIR, 'lock-failing-audit.log')
  delete process.env.TATUM_OPERATOR_PRIVATE_KEY

  const { default: lockRouter } = await import('./routes/tatum.mjs?lock-failing-isolation')
  const app = express()
  app.use(express.json())
  app.use('/api/tatum', lockRouter)
  const listener = app.listen(0, '127.0.0.1')
  const base = `http://127.0.0.1:${listener.address().port}/api/tatum`
  const request = (p, body, token) => fetch(base + p, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  })
  const originalRename = fs.renameSync

  try {
    const loginA = await (await request('/auth/login', { password: 'lock-failing-password' })).json()
    const loginB = await (await request('/auth/login', { password: 'lock-failing-password' })).json()
    const tokenA = loginA.token
    const tokenB = loginB.token
    const walletA = (await (await request('/wallets/generate', { count: 1 }, tokenA)).json()).wallets[0].address
    const walletB = (await (await request('/wallets/generate', { count: 1 }, tokenB)).json()).wallets[0].address

    // Fail exactly one store save. The next save, for user B, must succeed.
    let remainingFailures = 1
    fs.renameSync = (...args) => {
      if (remainingFailures > 0) {
        remainingFailures -= 1
        throw new Error('forced save failure')
      }
      return originalRename(...args)
    }

    const failed = await request('/wallets/topup', { address: walletA, amount: 1 }, tokenA)
    expect(failed.status).toBe(500)

    const startedAt = Date.now()
    const bResponse = await request('/wallets/topup', { address: walletB, amount: 1 }, tokenB)
    const elapsed = Date.now() - startedAt
    expect(bResponse.status).toBe(200)
    expect(elapsed).toBeLessThan(1000)
  } finally {
    fs.renameSync = originalRename
    listener.close()
    process.env.TATUM_WALLETS_FILE = previousFile
    if (previousPassword === undefined) delete process.env.TATUM_AUTH_PASSWORD
    else process.env.TATUM_AUTH_PASSWORD = previousPassword
    if (previousOp === undefined) delete process.env.TATUM_OPERATOR_PRIVATE_KEY
    else process.env.TATUM_OPERATOR_PRIVATE_KEY = previousOp
    if (previousApiKey === undefined) delete process.env.TATUM_API_KEY
    else process.env.TATUM_API_KEY = previousApiKey
    if (previousAudit === undefined) delete process.env.TATUM_AUDIT_LOG_FILE
    else process.env.TATUM_AUDIT_LOG_FILE = previousAudit
  }
}, 15000)


test('/state completes while a write holds the per-user lock', async () => {
  const file = path.join(TEST_DIR, 'state-during-held-lock.json')
  const previousFile = process.env.TATUM_WALLETS_FILE
  const previousApiKey = process.env.TATUM_API_KEY
  const previousOp = process.env.TATUM_OPERATOR_PRIVATE_KEY
  process.env.TATUM_WALLETS_FILE = file
  delete process.env.TATUM_AUTH_PASSWORD
  process.env.TATUM_API_KEY = 'testkey123'
  process.env.TATUM_OPERATOR_PRIVATE_KEY = '0x' + 'c'.repeat(64)

  const { default: lockRouter } = await import('./routes/tatum.mjs?state-during-held-lock')
  const app = express()
  app.use(express.json())

  // Observe the second write reaching the server, before it waits on the lock.
  let topupRequests = 0
  let signalSecondWrite
  const secondWriteArrived = new Promise((resolve) => { signalSecondWrite = resolve })
  app.use('/api/tatum', (req, _res, next) => {
    if (req.method === 'POST' && req.path === '/wallets/topup') {
      topupRequests += 1
      if (topupRequests === 2) signalSecondWrite()
    }
    next()
  })
  app.use('/api/tatum', lockRouter)

  const listener = app.listen(0, '127.0.0.1')
  const base = `http://127.0.0.1:${listener.address().port}/api/tatum`
  const post = (p, body) => fetch(base + p, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })

  const originalFetch = global.fetch
  let releaseSlow
  const slowGate = new Promise((resolve) => { releaseSlow = resolve })
  let signalSlowStarted
  const slowStarted = new Promise((resolve) => { signalSlowStarted = resolve })
  let transactionCalls = 0
  global.fetch = async (url, init) => {
    const target = String(url)
    if (target.includes('/v3/ethereum/transaction')) {
      transactionCalls += 1
      if (transactionCalls === 1) {
        signalSlowStarted()
        await slowGate
      }
      return new Response(JSON.stringify({ txId: '0xheld', balance: 1 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }
    if (target.includes('/v4/data/blockchains/balance')) {
      return new Response(JSON.stringify({ balance: '1' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }
    return originalFetch(url, init)
  }

  try {
    const generated = await (await post('/wallets/generate', { count: 1 })).json()
    const address = generated.wallets[0].address

    let firstSettled = false
    const first = post('/wallets/topup', { address, amount: 1 })
      .then((response) => { firstSettled = true; return response })
    await slowStarted
    // The first write now holds the per-user lock and waits on the network.

    let secondSettled = false
    const second = post('/wallets/topup', { address, amount: 1 })
      .then((response) => { secondSettled = true; return response })
    await secondWriteArrived
    await new Promise((resolve) => setTimeout(resolve, 50))

    // The second write is queued, so only the first fetch has started.
    expect(transactionCalls).toBe(1)
    expect(secondSettled).toBe(false)

    let timer
    const startedAt = Date.now()
    const state = await Promise.race([
      fetch(`${base}/state`),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('state was blocked by the held lock')), 2000)
      }),
    ])
    clearTimeout(timer)
    const elapsed = Date.now() - startedAt

    expect(state.status).toBe(200)
    expect(firstSettled).toBe(false)
    expect(elapsed).toBeLessThan(1000)
    expect((await state.json()).wallets).toHaveLength(1)

    releaseSlow()
    expect((await first).status).toBe(200)
    expect((await second).status).toBe(200)
    expect(transactionCalls).toBe(2)
  } finally {
    releaseSlow()
    global.fetch = originalFetch
    listener.close()
    process.env.TATUM_WALLETS_FILE = previousFile
    if (previousApiKey === undefined) delete process.env.TATUM_API_KEY
    else process.env.TATUM_API_KEY = previousApiKey
    if (previousOp === undefined) delete process.env.TATUM_OPERATOR_PRIVATE_KEY
    else process.env.TATUM_OPERATOR_PRIVATE_KEY = previousOp
  }
}, 15000)
