import express from 'express'
import { deriveAddress, randomPrivateKey } from '../derive.mjs'

const router = express.Router()

const MAX_AMOUNT = 1e6
const MAX_ADDRESSES = 1000
const ADDR_RE = /^0x[0-9a-fA-F]{40}$/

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

// In-memory user store: token -> { userId, wallets }
const users = new Map()

function getToken(req) {
  const h = req.headers.authorization || ''
  const m = h.match(/^Bearer\s+(.+)$/i)
  return m ? m[1].trim() : null
}

function getUser(req, res) {
  const token = getToken(req)
  if (!token || !users.has(token)) {
    res.status(401).json({ error: 'unauthorized' })
    return null
  }
  return users.get(token)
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
  users.set(token, { userId, wallets: [] })
  res.json({ token, userId })
})

// Status
router.get('/status', (_req, res) => {
  res.json({ status: 'ok', hasKey: Boolean(process.env.TATUM_API_KEY), authRequired: Boolean(process.env.TATUM_AUTH_PASSWORD) })
})

// State (private keys are never returned)
router.get('/state', (req, res) => {
  const user = getUser(req, res)
  if (!user) return
  res.json({ wallets: user.wallets.map((w) => ({ address: w.address, balance: w.balance })), count: user.wallets.length })
})

// Generate wallet addresses (private keys stay server-side)
router.post('/wallets/generate', (req, res) => {
  const user = getUser(req, res)
  if (!user) return
  const { count = 1 } = req.body || {}
  const n = Math.max(1, Math.min(100, Number(count) || 1))
  const newWallets = []
  for (let i = 0; i < n; i++) {
    const priv = randomPrivateKey()
    const addr = deriveAddress(priv)
    user.wallets.push({ address: addr, privateKey: priv, balance: 0 })
    newWallets.push({ address: addr, balance: 0 })
  }
  res.json({ generated: newWallets.length, wallets: newWallets })
})

// Fill sequence: top up a list of addresses
router.post('/wallets/fill-sequence', (req, res) => {
  const user = getUser(req, res)
  if (!user) return
  const { addresses = [], amount = 0.01 } = req.body || {}
  const amt = validAmount(amount)
  if (amt === null) return res.status(400).json({ error: 'amount must be a positive number <= ' + MAX_AMOUNT })
  const list = validAddresses(addresses)
  if (list === null) return res.status(400).json({ error: 'addresses must be an array of up to ' + MAX_ADDRESSES + ' valid hex addresses' })
  const results = []
  for (const addr of list) {
    const w = user.wallets.find((x) => x.address === addr)
    if (w) {
      w.balance += amt
      results.push({ address: addr, balance: w.balance })
    } else {
      results.push({ address: addr, error: 'not found' })
    }
  }
  res.json({ filled: results.length, results })
})

// Topup a single wallet
router.post('/wallets/topup', (req, res) => {
  const user = getUser(req, res)
  if (!user) return
  const { address, amount = 0.01 } = req.body || {}
  if (typeof address !== 'string' || !ADDR_RE.test(address)) {
    return res.status(400).json({ error: 'address must be a valid hex address' })
  }
  const amt = validAmount(amount)
  if (amt === null) return res.status(400).json({ error: 'amount must be a positive number <= ' + MAX_AMOUNT })
  const w = user.wallets.find((x) => x.address === address)
  if (!w) return res.status(404).json({ error: 'wallet not found' })
  w.balance += amt
  res.json({ address, balance: w.balance })
})

// Reset all wallets for this user
router.post('/wallets/reset', (req, res) => {
  const user = getUser(req, res)
  if (!user) return
  user.wallets.length = 0
  res.json({ reset: true, count: 0 })
})

// Operator refill (alias)
router.post('/operator/refill', (req, res) => {
  const user = getUser(req, res)
  if (!user) return
  const { addresses = [], amount = 0.01 } = req.body || {}
  const amt = validAmount(amount)
  if (amt === null) return res.status(400).json({ error: 'amount must be a positive number <= ' + MAX_AMOUNT })
  const list = validAddresses(addresses)
  if (list === null) return res.status(400).json({ error: 'addresses must be an array of up to ' + MAX_ADDRESSES + ' valid hex addresses' })
  const results = []
  for (const addr of list) {
    const w = user.wallets.find((x) => x.address === addr)
    if (w) {
      w.balance += amt
      results.push({ address: addr, balance: w.balance })
    }
  }
  res.json({ refilled: results.length, results })
})

export default router
