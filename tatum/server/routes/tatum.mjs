import express from 'express'
import { deriveAddress, randomPrivateKey } from '../derive.mjs'

const router = express.Router()

function parseCookies(req) {
  const out = {}
  const header = req.headers.cookie || ''
  for (const part of header.split(';')) {
    const [k, ...v] = part.trim().split('=')
    if (k) out[k] = decodeURIComponent(v.join('='))
  }
  return out
}

// Per-session wallet storage so users cannot read each other's wallets.
const sessions = new Map()

function getSession(req, res) {
  const cookies = parseCookies(req)
  let sid = cookies.tatum_sid
  if (!sid) {
    sid = crypto.randomUUID()
    res.cookie('tatum_sid', sid, { httpOnly: true, sameSite: 'lax', path: '/' })
  }
  if (!sessions.has(sid)) sessions.set(sid, [])
  return sessions.get(sid)
}

function publicWallet(w) {
  return { address: w.address, balance: w.balance }
}

// Status
router.get('/status', (_req, res) => {
  res.json({ status: 'ok', hasKey: Boolean(process.env.TATUM_API_KEY) })
})

// State (private keys are never returned)
router.get('/state', (req, res) => {
  const wallets = getSession(req, res)
  res.json({ wallets: wallets.map(publicWallet), count: wallets.length })
})

// Generate wallet addresses (private keys stay server-side)
router.post('/wallets/generate', (req, res) => {
  const { count = 1 } = req.body || {}
  const n = Math.max(1, Math.min(100, Number(count) || 1))
  const wallets = getSession(req, res)
  const newWallets = []
  for (let i = 0; i < n; i++) {
    const priv = randomPrivateKey()
    const addr = deriveAddress(priv)
    wallets.push({ address: addr, privateKey: priv, balance: 0 })
    newWallets.push({ address: addr, balance: 0 })
  }
  res.json({ generated: newWallets.length, wallets: newWallets })
})

// Fill sequence: top up a list of addresses
router.post('/wallets/fill-sequence', (req, res) => {
  const { addresses = [], amount = 0.01 } = req.body || {}
  const wallets = getSession(req, res)
  const amt = Number(amount)
  const safeAmt = Number.isFinite(amt) ? amt : 0.01
  const list = Array.isArray(addresses) ? addresses.slice(0, 1000) : []
  const results = []
  for (const addr of list) {
    const w = wallets.find((x) => x.address === addr)
    if (w) {
      w.balance += safeAmt
      results.push({ address: addr, balance: w.balance })
    } else {
      results.push({ address: addr, error: 'not found' })
    }
  }
  res.json({ filled: results.length, results })
})

// Topup a single wallet
router.post('/wallets/topup', (req, res) => {
  const { address, amount = 0.01 } = req.body || {}
  const wallets = getSession(req, res)
  const w = wallets.find((x) => x.address === address)
  if (!w) return res.status(404).json({ error: 'wallet not found' })
  const amt = Number(amount)
  w.balance += Number.isFinite(amt) ? amt : 0.01
  res.json({ address, balance: w.balance })
})

// Reset all wallets for this session
router.post('/wallets/reset', (req, res) => {
  const wallets = getSession(req, res)
  wallets.length = 0
  res.json({ reset: true, count: 0 })
})

// Operator refill (alias)
router.post('/operator/refill', (req, res) => {
  const { addresses = [], amount = 0.01 } = req.body || {}
  const wallets = getSession(req, res)
  const amt = Number(amount)
  const safeAmt = Number.isFinite(amt) ? amt : 0.01
  const list = Array.isArray(addresses) ? addresses.slice(0, 1000) : []
  const results = []
  for (const addr of list) {
    const w = wallets.find((x) => x.address === addr)
    if (w) {
      w.balance += safeAmt
      results.push({ address: addr, balance: w.balance })
    }
  }
  res.json({ refilled: results.length, results })
})

export default router
