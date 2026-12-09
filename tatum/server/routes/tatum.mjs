import fs from 'node:fs'
import path from 'node:path'
import express from 'express'
import crypto from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { deriveAddress, randomPrivateKey } from '../derive.mjs'
import { loadUsers, saveUsers } from '../wallet-store.mjs'
import { tatumFetch, MissingApiKeyError } from '../tatum-client.mjs'
import { openapi } from '../openapi.mjs'

const router = express.Router()

const AUDIT_LOG_KEY = process.env.TATUM_AUDIT_LOG_KEY
let AUDIT_LOG_FILE = process.env.TATUM_AUDIT_LOG_FILE || '/tmp/tatum-audit.log'
const MAX_LOG_SIZE = 1_000_000 // 1 MB
const ROTATE_INTERVAL_MS = 24 * 60 * 60 * 1000 // 1 day

function encryptLogEntry(entry) {
  if (!AUDIT_LOG_KEY) return JSON.stringify(entry)
  const iv = crypto.randomBytes(12)
  const cipher = crypto.createCipheriv('aes-256-gcm', Buffer.from(AUDIT_LOG_KEY, 'hex'), iv)
  let encrypted = cipher.update(JSON.stringify(entry), 'utf8', 'base64')
  encrypted += cipher.final('base64')
  const tag = cipher.getAuthTag().toString('hex')
  return JSON.stringify({ iv: iv.toString('hex'), data: encrypted, tag })
}

function rotateLogFile() {
  const now = Date.now()
  try {
    if (fs.existsSync(AUDIT_LOG_FILE)) {
      const stat = fs.statSync(AUDIT_LOG_FILE)
      if (stat.size >= MAX_LOG_SIZE) {
        const ts = now.toString(36)
        fs.renameSync(AUDIT_LOG_FILE, AUDIT_LOG_FILE + '.' + ts)
      }
    }
  } catch (_) {
    // ignore rotate errors
  }
}

function writeAuditLog(entry) {
  rotateLogFile()
  const logLine = encryptLogEntry(entry) + '\n'
  try {
    fs.appendFileSync(AUDIT_LOG_FILE, logLine, 'utf8')
  } catch (_) {
    // ignore write errors in tests
  }
  console.log(logLine) // also emit to stdout for backwards compat
}


function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex')
}

const MAX_AMOUNT = 200
const MAX_ADDRESSES = 1000
const ADDR_RE = /^0x[0-9a-fA-F]{40}$/

// Simple in-memory rate limiter: per key, sliding window of 60s.
const RATE_LIMIT = Number(process.env.TATUM_RATE_LIMIT || 1000)
const RATE_WINDOW_MS = 60_000
const rateBuckets = new Map()

function rateLimit(key) {
  const now = Date.now()
  let bucket = rateBuckets.get(key)
  if (!bucket) {
    bucket = []
    rateBuckets.set(key, bucket)
  }
  // drop old entries
  while (bucket.length && now - bucket[0] > RATE_WINDOW_MS) bucket.shift()
  if (bucket.length >= RATE_LIMIT) return false
  bucket.push(now)
  return true
}

// Clear the buckets. Tests use this so one test cannot exhaust another.
export function resetRateLimit() {
  rateBuckets.clear()
}

function rateLimitMiddleware(req, res, next) {
  let key = req.headers.authorization || req.ip || 'anon'
  if (key && key !== 'anon') {
    key = hashToken(key)
  }
  if (!rateLimit(key)) {
    return res.status(429).json({ error: 'too many requests' })
  }
  next()
}

const auditActions = {
  '/auth/login': 'login',
  '/wallets/generate': 'generate',
  '/wallets/topup': 'topup',
  '/wallets/fill-sequence': 'fill-sequence',
  '/operator/refill': 'refill',
  '/wallets/reset': 'reset',
}

router.use(rateLimitMiddleware)

router.use((req, res, next) => {
  const rid = crypto.randomUUID()
  const action = req.method === 'POST' ? auditActions[req.path] : null
  if (action) {
    res.on('finish', () => {
      const entry = { timestamp: new Date().toISOString(), action, status: res.statusCode, requestId: rid }
      writeAuditLog(entry)
    })
  }
  res.locals.requestId = rid
  next()
})


let lastWalletKeyFingerprint = ''

function operatorPrivateKey() {
  return process.env.TATUM_OPERATOR_PRIVATE_KEY || null
}

// Send a real top-up from the operator key. Returns { balance, txId }, or null
// when no key is set or the call fails, so callers use the simulated path.
async function sendTopup(address, amount) {
  const opKey = operatorPrivateKey()
  if (!opKey || !process.env.TATUM_API_KEY) return null
  try {
    const resp = await tatumFetch('/v3/ethereum/transaction', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fromPrivateKey: opKey,
        to: address,
        amount: String(amount),
        gasPrice: '20',
        gasLimit: '21000',
      }),
    })
    if (!resp.ok) return null
    const data = await resp.json()
    const balance = Number(data.balance)
    return {
      balance: Number.isNaN(balance) ? null : balance,
      txId: data.txId || data.transactionId || data.hash || data.id || null,
    }
  } catch {
    return null
  }
}

// Use the on-chain balance when Tatum returned one, else add the amount locally.
function applyTopup(wallet, sent, amount) {
  wallet.balance = sent && sent.balance !== null ? sent.balance : wallet.balance + amount
}

// Daily cap on real operator spending, in the same units as the API amounts.
const DAILY_TOPUP_CAP = Number(process.env.TATUM_DAILY_TOPUP_CAP || 1)

function spendsRealFunds() {
  return Boolean(operatorPrivateKey() && process.env.TATUM_API_KEY)
}

// Reserve `amount` from the user's daily budget. Returns an error text, or null
// when the spend is allowed. Simulated topups do not use the budget.
function reserveDailySpend(user, amount) {
  if (!spendsRealFunds()) return null
  if (!Number.isFinite(DAILY_TOPUP_CAP) || DAILY_TOPUP_CAP <= 0) return 'operator topups are disabled'
  const today = new Date().toISOString().slice(0, 10)
  if (!user.daily || user.daily.date !== today) user.daily = { date: today, spent: 0 }
  if (user.daily.spent + amount > DAILY_TOPUP_CAP) {
    return `daily operator topup limit of ${DAILY_TOPUP_CAP} reached`
  }
  user.daily.spent += amount
  return null
}

// Optional Idempotency-Key: a retried request returns the stored response
// instead of sending the same on-chain transaction again.
const MAX_IDEMPOTENCY_KEYS = 10
const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000

function readIdempotencyKey(req) {
  const raw = req.headers['idempotency-key']
  if (raw === undefined) return { key: null }
  const key = typeof raw === 'string' ? raw.trim() : ''
  if (!key || key.length > 128) return { error: 'Idempotency-Key must be 1-128 characters' }
  return { key }
}

function storedResponse(user, key) {
  if (!key || !user.idempotency) return null
  return user.idempotency[key] || null
}

function rememberResponse(user, key, status, body) {
  if (!key) return
  const now = Date.now()
  const map = { ...(user.idempotency || {}), [key]: { at: now, status, body } }
  const kept = Object.entries(map)
    .filter(([, entry]) => entry && now - entry.at < IDEMPOTENCY_TTL_MS)
    .sort((a, b) => a[1].at - b[1].at)
    .slice(-MAX_IDEMPOTENCY_KEYS)
  user.idempotency = Object.fromEntries(kept)
}

// Admin routes fail closed: no configured password means no access.
function requireAdmin(req, res) {
  const adminPassword = process.env.TATUM_ADMIN_PASSWORD
  if (!adminPassword) {
    res.status(503).json({ error: 'admin password is not configured' })
    return false
  }
  if (req.headers['x-admin-password'] !== adminPassword) {
    res.status(401).json({ error: 'unauthorized' })
    return false
  }
  return true
}

function walletKeyFingerprint() {
  const hex = process.env.TATUM_WALLET_KEY
  return hex ? hex.slice(0, 8) + '...' : 'none'
}

function logWalletKeyChange() {
  const fp = walletKeyFingerprint()
  if (fp !== lastWalletKeyFingerprint) {
    lastWalletKeyFingerprint = fp
    console.log('Wallet key change: ' + fp)
  }
}

logWalletKeyChange()

function validAmount(v) {
  const n = Number(v)
  return Number.isFinite(n) && n > 0 && n <= MAX_AMOUNT ? n : null
}

function validAddresses(v) {
  if (!Array.isArray(v)) return null
  if (v.length > MAX_ADDRESSES) return null
  const out = []
  for (const a of v) {
    if (typeof a !== 'string' || !ADDR_RE.test(a)) return null
    out.push(a)
  }
  return out
}

// User store: token -> { userId, wallets }. Loaded from disk on start; saved after every mutation.
const users = loadUsers()

// Migrate legacy plaintext token keys to hashed keys at rest.
{
  let migrated = false
  const oldDefaultKey = hashToken('__default__')
  if (users.has(oldDefaultKey)) {
    const oldUser = users.get(oldDefaultKey)
    const currentUser = users.get('__default__')
    if (currentUser) {
      const combined = []
      const byAddress = new Map()
      for (const wallet of [...currentUser.wallets, ...oldUser.wallets]) {
        const address = typeof wallet?.address === 'string' ? wallet.address.toLowerCase() : null
        if (address === null) throw new Error('Invalid default wallet address; resolve the wallet store before starting')
        if (byAddress.has(address)) {
          if (!isDeepStrictEqual(byAddress.get(address), wallet)) {
            throw new Error('Conflicting default wallet records; resolve the wallet store before starting')
          }
        } else {
          byAddress.set(address, wallet)
          combined.push(wallet)
        }
      }
      currentUser.wallets = combined
    } else {
      users.set('__default__', oldUser)
    }
    users.delete(oldDefaultKey)
    migrated = true
  }
  const entries = [...users.entries()]
  for (const [key, value] of entries) {
    if (key !== '__default__' && /^[0-9a-f]{64}$/.test(key) && hashToken(value.userId) === key) {
      value.userId = crypto.randomUUID()
      migrated = true
    } else if (key !== '__default__' && !/^[0-9a-f]{64}$/.test(key)) {
      const hashed = hashToken(key)
      if (users.has(hashed)) throw new Error('Conflicting session records in wallet store')
      if (value.userId === key) value.userId = crypto.randomUUID()
      users.delete(key)
      users.set(hashed, value)
      migrated = true
    }
  }
  if (migrated) saveUsers(users)
}

// Migrate legacy plaintext token keys to hashed keys at rest.
function migrateUsers(dryRun = false) {
  let changes = { wallets: [], userIds: [] }
  const oldDefaultKey = hashToken('__default__')
  if (users.has(oldDefaultKey)) {
    const oldUser = users.get(oldDefaultKey)
    const currentUser = users.get('__default__')
    if (currentUser) {
      const combined = []
      const byAddress = new Map()
      for (const wallet of [...currentUser.wallets, ...oldUser.wallets]) {
        const address = typeof wallet?.address === 'string' ? wallet.address.toLowerCase() : null
        if (address === null) throw new Error('Invalid default wallet address; resolve the wallet store before starting')
        if (byAddress.has(address)) {
          if (!isDeepStrictEqual(byAddress.get(address), wallet)) {
            throw new Error('Conflicting default wallet records; resolve the wallet store before starting')
          }
        } else {
          byAddress.set(address, wallet)
          combined.push(wallet)
        }
      }
      if (!dryRun) currentUser.wallets = combined
      changes.wallets.push({ from: 'legacy', to: combined.length, addresses: [...byAddress.keys()] })
    } else {
      if (!dryRun) users.set('__default__', oldUser)
      changes.wallets.push({ from: 'legacy', to: 1 })
    }
    users.delete(oldDefaultKey)
  }
  const entries = [...users.entries()]
  for (const [key, value] of entries) {
    if (key !== '__default__' && /^[0-9a-f]{64}$/.test(key) && hashToken(value.userId) === key) {
      if (!dryRun) value.userId = crypto.randomUUID()
      changes.userIds.push({ from: value.userId, to: 'hashed' })
    } else if (key !== '__default__' && !/^[0-9a-f]{64}$/.test(key)) {
      const hashed = hashToken(key)
      if (users.has(hashed)) throw new Error('Conflicting session records in wallet store')
      if (value.userId === key) value.userId = crypto.randomUUID()
      if (!dryRun) {
        users.delete(key)
        users.set(hashed, value)
      }
      changes.userIds.push({ from: key, to: hashed })
    }
  }
  return changes
}

// Route handlers and wallet writes are synchronous, so a failed write can
// restore the exact state that existed when the request began.
router.use((req, res, next) => {
  res.locals.walletSnapshot = structuredClone(users)
  next()
})

function persistUsers(res) {
  saveUsers(users)
  res.locals.walletSnapshot = structuredClone(users)
}

// Serialize wallet reads and writes per user. Without this, two requests can
// read the same balance, add their own amount, and let the last write win.
const userLocks = new Map()

function withUserLock(userId, task) {
  const key = String(userId)
  const previous = userLocks.get(key) || Promise.resolve()
  let release
  const held = new Promise((resolve) => { release = resolve })
  const tail = previous.then(() => held)
  userLocks.set(key, tail)
  return previous.then(async () => {
    try {
      return await task()
    } finally {
      release()
      if (userLocks.get(key) === tail) userLocks.delete(key)
    }
  })
}

// Get the user first, then hold that user's lock for the whole handler.
function locked(handler) {
  return async (req, res, next) => {
    let user
    try {
      user = getUser(req, res)
    } catch (err) {
      return res.status(500).json({ error: err.message })
    }
    if (!user) return
    try {
      return await withUserLock(user.userId, async () => {
        // Capture state after the lock is held so an error rollback does not
        // discard a change made by a request that finished earlier.
        res.locals.walletSnapshot = structuredClone(users)
        return handler(req, res, user)
      })
    } catch (err) {
      next(err)
    }
  }
}

// Dry-run mode for migration preview
router.post('/migration/dry-run', (req, res) => {
  try {
    const adminPassword = process.env.TATUM_ADMIN_PASSWORD
    const providedPassword = req.headers['x-admin-password'] || ''
    if (adminPassword && providedPassword !== adminPassword) {
      return res.status(401).json({ error: 'unauthorized' })
    }
    const changes = migrateUsers(true)
    res.json({ status: 'dry-run', changes })
  } catch (e) {
    res.status(500).json({ error: 'dry-run failed', cause: e.message })
  }
})

function getToken(req) {
  const h = req.headers.authorization || ''
  const m = h.match(/^Bearer\s+(.+)$/i)
  return m ? m[1].trim() : null
}

function getUser(req, res) {
  const expected = process.env.TATUM_AUTH_PASSWORD
  // Dev mode: no password configured -> shared default user, no auth required.
  if (!expected) {
    if (!users.has('__default__')) {
      const newUser = { userId: 'default', wallets: [] }
      users.set('__default__', newUser)
      try {
        persistUsers(res)
      } catch (e) {
        users.delete('__default__')
        throw e
      }
    }
    return users.get('__default__')
  }
  const token = getToken(req)
  if (!token || !users.has(hashToken(token))) {
    res.status(401).json({ error: 'unauthorized' })
    return null
  }
  const user = users.get(hashToken(token))
  return user
}

// Login: issue a non-guessable token bound to a user id.
router.post('/auth/login', (req, res) => {
  const { password } = req.body || {}
  const expected = process.env.TATUM_AUTH_PASSWORD
  if (!expected || password !== expected) {
    return res.status(401).json({ error: 'invalid credentials' })
  }
  const token = crypto.randomUUID()
  const userId = crypto.randomUUID()
  users.set(hashToken(token), { userId, wallets: [] })
  persistUsers(res)
  res.json({ token, userId })
})

// Status
router.get('/status', (_req, res) => {
  res.json({ status: 'ok', hasKey: Boolean(process.env.TATUM_API_KEY), authRequired: Boolean(process.env.TATUM_AUTH_PASSWORD) })
})

// OpenAPI description of this API.
router.get('/openapi.json', (_req, res) => {
  res.json(openapi)
})

// On-chain balances are cached per address for a short time. /state answers
// from this cache at once and refreshes stale entries in the background, so a
// slow Tatum call never delays the response.
const BALANCE_CACHE_MS = Number(process.env.TATUM_BALANCE_CACHE_MS || 30_000)
// Addresses that have not been seen for this long are dropped from the cache.
const BALANCE_CACHE_TTL_MS = Number(process.env.TATUM_BALANCE_CACHE_TTL_MS || 10 * 60 * 1000)
const MAX_BALANCE_CACHE_ENTRIES = 5000
const balanceCache = new Map()

function cachedBalance(address, fallback) {
  const entry = balanceCache.get(address)
  return entry && entry.balance !== null ? entry.balance : fallback
}

function pruneBalanceCache(now) {
  for (const [address, entry] of balanceCache) {
    if (now - entry.seen > BALANCE_CACHE_TTL_MS) balanceCache.delete(address)
  }
  if (balanceCache.size > MAX_BALANCE_CACHE_ENTRIES) {
    const oldest = [...balanceCache.entries()].sort((a, b) => a[1].seen - b[1].seen)
    for (const [address] of oldest.slice(0, balanceCache.size - MAX_BALANCE_CACHE_ENTRIES)) {
      balanceCache.delete(address)
    }
  }
}

// Size of the cache. Used by tests and operation checks.
export function balanceCacheSize() {
  return balanceCache.size
}

function refreshBalances(addresses) {
  if (!process.env.TATUM_API_KEY) return
  const now = Date.now()
  for (const address of addresses) {
    const entry = balanceCache.get(address)
    if (entry) entry.seen = now
    if (entry && (entry.refreshing || now - entry.at < BALANCE_CACHE_MS)) continue
    balanceCache.set(address, {
      balance: entry ? entry.balance : null,
      at: entry ? entry.at : 0,
      seen: now,
      refreshing: true,
    })
    tatumFetch(`/v4/data/blockchains/balance?chain=ethereum-mainnet&address=${address}`)
      .then(async (resp) => {
        if (!resp.ok) return
        const data = await resp.json()
        const value = Number.parseFloat(data.balance || '0')
        if (!Number.isNaN(value)) {
          const current = balanceCache.get(address)
          balanceCache.set(address, { balance: value, at: Date.now(), seen: current ? current.seen : Date.now(), refreshing: false })
        }
      })
      .catch(() => {})
      .finally(() => {
        const current = balanceCache.get(address)
        if (current && current.refreshing) balanceCache.set(address, { ...current, refreshing: false })
      })
  }
}

// State (private keys are never returned)
// Read handlers do not take the lock. They never change a balance, so a slow
// network fetch here must not block wallet writes.
router.get('/state', (req, res) => {
  let user
  try {
    user = getUser(req, res)
  } catch (err) {
    return res.status(500).json({ error: err.message })
  }
  if (!user) return
  const wallets = user.wallets.map((w) => ({
    address: w.address,
    label: w.label,
    balance: cachedBalance(w.address, w.balance),
  }))
  refreshBalances(user.wallets.map((w) => w.address))
  pruneBalanceCache(Date.now())
  res.json({ wallets, count: wallets.length })
})

// Check real on-chain balance for an address using Tatum API
const SUPPORTED_CHAINS = {
  ethereum: 'ethereum-mainnet',
  eth: 'ethereum-mainnet',
  polygon: 'polygon-mainnet',
  matic: 'polygon-mainnet',
  bsc: 'bsc-mainnet',
  binance: 'bsc-mainnet',
  avalanche: 'avax-mainnet',
  avax: 'avax-mainnet',
  arbitrum: 'arb-one-mainnet',
  arb: 'arb-one-mainnet',
  optimism: 'optimism-mainnet',
  op: 'optimism-mainnet',
  fantom: 'fantom-mainnet',
  ftm: 'fantom-mainnet',
  celo: 'celo-mainnet',
  klaytn: 'klaytn-mainnet',
  cronos: 'cronos-mainnet',
  harmony: 'harmony-mainnet',
  moonbeam: 'moonbeam-mainnet',
  moonriver: 'moonriver-mainnet',
  palm: 'palm-mainnet',
  chiliz: 'chiliz-mainnet',
  base: 'base-mainnet',
  linea: 'linea-mainnet',
  zksync: 'zksync-mainnet',
}

router.get('/wallets/onchain-balance', async (req, res) => {
  const user = getUser(req, res)
  if (!user) return
  const { address, chain = 'ethereum' } = req.query
  if (typeof address !== 'string' || !ADDR_RE.test(address)) {
    return res.status(400).json({ error: 'address must be a valid hex address' })
  }
  const normalizedChain = SUPPORTED_CHAINS[String(chain).toLowerCase()]
  if (!normalizedChain) {
    return res.status(400).json({ error: 'unsupported chain: ' + chain + '. Supported: ' + Object.keys(SUPPORTED_CHAINS).join(', ') })
  }
  // Verify the address belongs to this user
  const w = user.wallets.find((x) => x.address === address)
  if (!w) return res.status(404).json({ error: 'wallet not found' })
  try {
    const resp = await tatumFetch(`/v4/data/blockchains/balance?chain=${normalizedChain}&address=${address}`)
    if (!resp.ok) {
      const body = await resp.json().catch(() => ({}))
      return res.status(resp.status).json({ error: body.message || 'Tatum API error' })
    }
    const data = await resp.json()
    res.json({ address, chain: normalizedChain, onchainBalance: data.balance || '0', label: w.label })
  } catch (e) {
    if (e instanceof MissingApiKeyError) {
      return res.status(503).json({ error: 'Tatum API key not configured' })
    }
    res.status(502).json({ error: 'Failed to fetch on-chain balance: ' + e.message })
  }
})

// Export wallets in a standard format (JSON with address, label, balance - no private keys)
router.get('/wallets/export', (req, res) => {
  const user = getUser(req, res)
  if (!user) return
  const format = req.query.format || 'json'
  if (format === 'json') {
    const exported = user.wallets.map((w) => ({
      address: w.address,
      label: w.label,
      balance: w.balance,
    }))
    res.json({ exported: exported.length, wallets: exported, format: 'json' })
  } else if (format === 'csv') {
    const csvEscape = (val) => {
      const s = String(val)
      if (s.includes(',') || s.includes('"') || s.includes('\n') || s.includes('\r')) {
        return '"' + s.replace(/"/g, '""') + '"'
      }
      return s
    }
    const header = 'address,label,balance'
    const rows = user.wallets.map((w) => `${csvEscape(w.address)},${csvEscape(w.label)},${csvEscape(w.balance)}`)
    res.type('text/csv').send([header, ...rows].join('\n'))
  } else {
    res.status(400).json({ error: 'format must be json or csv' })
  }
})

// Generate wallet addresses (private keys stay server-side)
router.post('/wallets/generate', locked(async (req, res, user) => {
  const { count = 1 } = req.body || {}
  const n = Math.max(1, Math.min(100, Number(count) || 1))
  const { labels = [] } = req.body || {}
  // Validate labels: 1-64 chars, control characters rejected
  const validLabels = Array.isArray(labels) ? labels.map((l) => {
    if (typeof l !== 'string') return null
    const trimmed = l.trim()
    if (trimmed.length === 0 || trimmed.length > 64) return null
    // Reject control characters, but keep newlines.
    if (/[\u0000-\u0009\u000b\u000c\u000e-\u001f\u007f]/.test(trimmed)) return null
    return trimmed
  }) : []
  if (validLabels.some((l) => l === null)) {
    return res.status(400).json({ error: 'labels must be strings of 1-64 chars without control characters' })
  }
  const beforeWallets = structuredClone(user.wallets)
  const newWallets = []
  try {
    for (let i = 0; i < n; i++) {
      const label = i < validLabels.length ? validLabels[i] : `wallet-${i + 1}`
      // v4 has no wallet-creation endpoint that returns a private key; generate locally.
      const priv = randomPrivateKey()
      const addr = deriveAddress(priv)
      user.wallets.push({ address: addr, privateKey: priv, balance: 0, label })
      newWallets.push({ address: addr, balance: 0, label })
    }
    persistUsers(res)
    res.json({ generated: newWallets.length, wallets: newWallets })
  } catch (e) {
    // Restore previous state on failure
    user.wallets = beforeWallets
    if (e instanceof MissingApiKeyError) {
      return res.status(503).json({ error: 'Tatum API key not configured' })
    }
    res.status(500).json({ error: e.message })
  }
}))

// Fill sequence: top up a list of addresses
router.post('/wallets/fill-sequence', locked(async (req, res, user) => {
  const { addresses = [], amount = 0.01 } = req.body || {}
  const amt = validAmount(amount)
  if (amt === null) return res.status(400).json({ error: 'amount must be a positive number <= ' + MAX_AMOUNT })
  const list = validAddresses(addresses)
  if (list === null) return res.status(400).json({ error: 'addresses must be an array of up to ' + MAX_ADDRESSES + ' valid hex addresses' })
  const idem = readIdempotencyKey(req)
  if (idem.error) return res.status(400).json({ error: idem.error })
  const replay = storedResponse(user, idem.key)
  if (replay) return res.status(replay.status).json(replay.body)
  const owned = list.filter((addr) => user.wallets.some((w) => w.address === addr))
  const capError = reserveDailySpend(user, owned.length * amt)
  if (capError) return res.status(400).json({ error: capError })
  const beforeWallets = structuredClone(user.wallets)
  const results = []
  try {
    for (const addr of list) {
      const w = user.wallets.find((x) => x.address === addr)
      if (!w) {
        results.push({ address: addr, error: 'not found' })
        continue
      }
      const sent = await sendTopup(addr, amt)
      applyTopup(w, sent, amt)
      const entry = { address: addr, balance: w.balance, label: w.label }
      if (sent?.txId) entry.txId = sent.txId
      results.push(entry)
    }
    const body = { filled: results.length, results }
    rememberResponse(user, idem.key, 200, body)
    persistUsers(res)
    res.json(body)
  } catch (e) {
    user.wallets = beforeWallets
    if (e instanceof MissingApiKeyError) {
      return res.status(503).json({ error: 'Tatum API key not configured' })
    }
    res.status(500).json({ error: e.message })
  }
}))

// Topup a single wallet
router.post('/wallets/topup', locked(async (req, res, user) => {
  const { address, amount = 0.01 } = req.body || {}
  if (typeof address !== 'string' || !ADDR_RE.test(address)) {
    return res.status(400).json({ error: 'address must be a valid hex address' })
  }
  const amt = validAmount(amount)
  if (amt === null) return res.status(400).json({ error: 'amount must be a positive number <= ' + MAX_AMOUNT })
  const idem = readIdempotencyKey(req)
  if (idem.error) return res.status(400).json({ error: idem.error })
  const replay = storedResponse(user, idem.key)
  if (replay) return res.status(replay.status).json(replay.body)
  const w = user.wallets.find((x) => x.address === address)
  if (!w) return res.status(404).json({ error: 'wallet not found' })
  const capError = reserveDailySpend(user, amt)
  if (capError) return res.status(400).json({ error: capError })
  const beforeBalance = w.balance
  const beforeWallets = structuredClone(user.wallets)
  try {
    const sent = await sendTopup(address, amt)
    applyTopup(w, sent, amt)
    const response = { address, balance: w.balance, label: w.label }
    if (sent?.txId) response.txId = sent.txId
    rememberResponse(user, idem.key, 200, response)
    persistUsers(res)
    res.json(response)
  } catch (e) {
    w.balance = beforeBalance
    user.wallets = beforeWallets
    if (e instanceof MissingApiKeyError) {
      return res.status(503).json({ error: 'Tatum API key not configured' })
    }
    res.status(500).json({ error: e.message })
  }
}))

// Reset all wallets for this user
router.post('/wallets/reset', locked(async (req, res, user) => {
  user.wallets.length = 0
  persistUsers(res)
  res.json({ reset: true, count: 0 })
}))

// Operator refill (alias). Admin only, because it moves real funds.
router.post('/operator/refill', locked(async (req, res, user) => {
  if (!requireAdmin(req, res)) return
  const { addresses = [], amount = 0.01 } = req.body || {}
  const amt = validAmount(amount)
  if (amt === null) return res.status(400).json({ error: 'amount must be a positive number <= ' + MAX_AMOUNT })
  const list = validAddresses(addresses)
  if (list === null) return res.status(400).json({ error: 'addresses must be an array of up to ' + MAX_ADDRESSES + ' valid hex addresses' })
  const idem = readIdempotencyKey(req)
  if (idem.error) return res.status(400).json({ error: idem.error })
  const replay = storedResponse(user, idem.key)
  if (replay) return res.status(replay.status).json(replay.body)
  const owned = list.filter((addr) => user.wallets.some((w) => w.address === addr))
  const capError = reserveDailySpend(user, owned.length * amt)
  if (capError) return res.status(400).json({ error: capError })
  const beforeWallets = structuredClone(user.wallets)
  const results = []
  try {
    for (const addr of list) {
      const w = user.wallets.find((x) => x.address === addr)
      if (!w) continue
      const sent = await sendTopup(addr, amt)
      applyTopup(w, sent, amt)
      const entry = { address: addr, balance: w.balance }
      if (sent?.txId) entry.txId = sent.txId
      results.push(entry)
    }
    const body = { refilled: results.length, results }
    rememberResponse(user, idem.key, 200, body)
    persistUsers(res)
    res.json(body)
  } catch (e) {
    user.wallets = beforeWallets
    if (e instanceof MissingApiKeyError) {
      return res.status(503).json({ error: 'Tatum API key not configured' })
    }
    res.status(500).json({ error: e.message })
  }
}))

// Admin: copy the encrypted wallet store to a fixed backup file next to it.
router.post('/admin/backup', (req, res) => {
  try {
    const adminPassword = process.env.TATUM_ADMIN_PASSWORD
    const providedPassword = req.headers['x-admin-password'] || ''
    if (adminPassword && providedPassword !== adminPassword) {
      return res.status(401).json({ error: 'unauthorized' })
    }
    const walletsFile = process.env.TATUM_WALLETS_FILE || path.resolve(process.cwd(), 'data', 'wallets.json')
    if (!fs.existsSync(walletsFile)) {
      return res.status(404).json({ error: 'wallet store not found' })
    }
    // The store is already encrypted with TATUM_WALLET_KEY, so copy it as-is.
    // The backup path is fixed; a path from the request body is never used.
    const backupFile = walletsFile + '.bak'
    const raw = fs.readFileSync(walletsFile, 'utf8')
    const entries = Object.keys(JSON.parse(raw)).length
    const tmp = backupFile + '.tmp'
    const fd = fs.openSync(tmp, 'w')
    try {
      fs.writeSync(fd, raw)
      fs.fsyncSync(fd)
    } finally {
      fs.closeSync(fd)
    }
    fs.renameSync(tmp, backupFile)
    res.json({ status: 'ok', backupFile, entries })
  } catch (e) {
    res.status(500).json({ error: 'backup failed', cause: e.message })
  }
})

router.get('/healthz', (_req, res) => {
  res.json({ status: 'ok', walletsFile: process.env.TATUM_WALLETS_FILE, hasKey: Boolean(process.env.TATUM_WALLET_KEY) })
})

router.get('/readyz', (_req, res) => {
  const checks = { ready: true }
  // Check wallet store is accessible. The store is created on first write, so a
  // missing file is fine when its folder can be created and is writable.
  const walletsFile = process.env.TATUM_WALLETS_FILE
  checks.walletStoreAccessible = false
  if (walletsFile) {
    try {
      if (fs.existsSync(walletsFile)) {
        checks.walletStoreAccessible = true
      } else {
        const dir = path.dirname(walletsFile)
        fs.mkdirSync(dir, { recursive: true })
        fs.accessSync(dir, fs.constants.W_OK)
        checks.walletStoreAccessible = true
      }
    } catch {
      checks.walletStoreAccessible = false
    }
  }
  // Check wallet key is set
  checks.hasWalletKey = Boolean(process.env.TATUM_WALLET_KEY)
  // Check auth password is set (if configured)
  checks.hasAuthPassword = Boolean(process.env.TATUM_AUTH_PASSWORD)
  const allOk = checks.ready && checks.walletStoreAccessible && checks.hasWalletKey
  res.status(allOk ? 200 : 503).json(checks)
})

let errorCount = 0
let requestCount = 0

router.use((req, res, next) => {
  requestCount++
  res.on('finish', () => {
    if (res.statusCode >= 500) errorCount++
  })
  next()
})

router.get('/metrics', (_req, res) => {
  res.json({
    requestCount,
    errorCount,
    errorRate: requestCount > 0 ? (errorCount / requestCount).toFixed(4) : '0',
    uptime: process.uptime(),
    timestamp: new Date().toISOString(),
  })
})

router.use((err, req, res, next) => {
  const snapshot = res.locals.walletSnapshot
  if (snapshot) {
    users.clear()
    for (const [key, user] of snapshot) users.set(key, user)
  }
  next(err)
})

export default router
