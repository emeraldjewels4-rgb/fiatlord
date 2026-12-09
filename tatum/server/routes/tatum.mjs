import express from 'express'
import { tatumFetch } from '../tatum-client.mjs'
import { deriveAddress, randomPrivateKey } from '../derive.mjs'

const router = express.Router()

// Status
router.get('/status', (_req, res) => {
  res.json({ status: 'ok', hasKey: Boolean(process.env.TATUM_API_KEY) })
})

// In-memory wallet state
let wallets = []

// State
router.get('/state', (_req, res) => {
  res.json({ wallets, count: wallets.length })
})

// Generate wallet addresses
router.post('/wallets/generate', (req, res) => {
  const { count = 1 } = req.body || {}
  const n = Math.max(1, Math.min(100, Number(count) || 1))
  const newWallets = []
  for (let i = 0; i < n; i++) {
    const priv = randomPrivateKey()
    const addr = deriveAddress(priv)
    newWallets.push({ address: addr, privateKey: priv, balance: 0 })
  }
  wallets = wallets.concat(newWallets)
  res.json({ generated: newWallets.length, wallets: newWallets })
})

// Fill sequence: top up a list of addresses
router.post('/wallets/fill-sequence', async (req, res) => {
  const { addresses = [], amount = 0.01 } = req.body || {}
  const results = []
  for (const addr of addresses) {
    const w = wallets.find((x) => x.address === addr)
    if (w) {
      w.balance += amount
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
  const w = wallets.find((x) => x.address === address)
  if (!w) return res.status(404).json({ error: 'wallet not found' })
  w.balance += amount
  res.json({ address, balance: w.balance })
})

// Reset all wallets
router.post('/wallets/reset', (_req, res) => {
  wallets = []
  res.json({ reset: true, count: 0 })
})

// Operator refill (alias)
router.post('/operator/refill', (req, res) => {
  const { addresses = [], amount = 0.01 } = req.body || {}
  const results = []
  for (const addr of addresses) {
    const w = wallets.find((x) => x.address === addr)
    if (w) {
      w.balance += amount
      results.push({ address: addr, balance: w.balance })
    }
  }
  res.json({ refilled: results.length, results })
})

export default router
