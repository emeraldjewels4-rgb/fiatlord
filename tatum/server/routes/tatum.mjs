import express from 'express'
import { deriveAddress, randomPrivateKey } from '../derive.mjs'
import { loadUsers, saveUsers } from '../wallet-store.mjs'
import { appendAudit } from '../audit-log.mjs'
import { generateEthereumWallet, deriveEthereumAddress, getBalance, getEthereumBalance, deriveEthereumPrivateKey, sendTransaction, estimateGas } from '../tatum-client.mjs'

const router = express.Router()

const MAX_AMOUNT = 100
const MAX_ADDRESSES = 1000
const ADDR_RE = /^0x[0-9a-fA-F]{40}$/

// Simple in-memory rate limiter: per key, sliding window of 60s, max 60 requests.
const RATE_LIMIT = 60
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

function rateLimitMiddleware(req, res, next) {
  const key = (req.headers.authorization || req.ip || 'anon')
  if (!rateLimit(key)) {
    return res.status(429).json({ error: 'too many requests' })
  }
  next()
}

router.use(rateLimitMiddleware)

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

function getToken(req) {
  const h = req.headers.authorization || ''
  const m = h.match(/^Bearer\s+(.+)$/i)
  return m ? m[1].trim() : null
}

const DEFAULT_USER = { userId: 'default', wallets: [] }

function getUser(req, res) {
  const expected = process.env.TATUM_AUTH_PASSWORD
  // Dev mode: no password configured -> shared default user, no auth required.
  if (!expected) {
    if (!users.has('__default__')) {
      users.set('__default__', DEFAULT_USER)
      saveUsers(users)
    }
    return users.get('__default__')
  }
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
  saveUsers(users)
  appendAudit({ event: 'auth.login', userId })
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
router.post('/wallets/generate', async (req, res) => {
  const user = getUser(req, res)
  if (!user) return
  const { count = 1, chain } = req.body || {}
  const c = (typeof chain === 'string' && chain.length > 0) ? chain : 'ethereum-mainnet'
  const n = Math.max(1, Math.min(100, Number(count) || 1))
  const newWallets = []

  let tatumWallet = null
  // Only Ethereum generation is supported by Tatum in this app today.
  if (c.toLowerCase().startsWith('ethereum') || c.toLowerCase() === 'eth') {
    try {
      tatumWallet = await generateEthereumWallet()
    } catch {
      tatumWallet = null
    }
  }

  for (let i = 0; i < n; i++) {
    let addr = null
    let priv = null
    let xpub = null
    if (tatumWallet) {
      try {
        addr = await deriveEthereumAddress(tatumWallet.xpub, i)
        xpub = tatumWallet.xpub
        // Derive the private key too, so the wallet stays recoverable/spendable.
        try {
          priv = await deriveEthereumPrivateKey(tatumWallet.mnemonic, i)
        } catch {
          priv = null
        }
      } catch {
        addr = null
      }
    }
    if (!addr || !priv) {
      priv = randomPrivateKey()
      addr = deriveAddress(priv)
      xpub = null
    }
    const wallet = { address: addr, privateKey: priv, balance: 0 }
    if (xpub) {
      wallet.xpub = xpub
      wallet.index = i
    }
    user.wallets.push(wallet)
    newWallets.push({ address: addr, balance: 0 })
  }
  saveUsers(users)
  appendAudit({ event: 'wallet.generate', count: newWallets.length, chain: c })
  res.json({ generated: newWallets.length, wallets: newWallets })
})

// Fill sequence: top up a list of addresses
orouter.post('/wallets/fill-sequence', async (req, res) => {
  const user = getUser(req, res)
  if (!user) return
  const { addresses = [], amount = 0.01, chain } = req.body || {}
  const amt = validAmount(amount)
  if (amt === null) return res.status(400).json({ error: 'amount must be a positive number <= ' + MAX_AMOUNT })
  const list = validAddresses(addresses)
  if (list === null) return res.status(400).json({ error: 'addresses must be an array of up to ' + MAX_ADDRESSES + ' valid hex addresses' })
  const fillChain = (typeof chain === 'string' && chain.length > 0) ? chain : 'ethereum-mainnet'
  if (!validChain(fillChain)) return res.status(400).json({ error: 'chain must be a non-empty string' })
  const fromKey = process.env.TATUM_FROM_PRIVATE_KEY
  const results = []
  for (const addr of list) {
    const w = user.wallets.find((x) => x.address === addr)
    if (w) {
      let txId = null
      let real = false
      if (fromKey) {
        try {
          txId = await sendTransaction(fillChain, addr, amt, fromKey)
          real = true
        } catch {
          real = false
        }
      }
      w.balance += amt
      const entry = { address: addr, balance: w.balance }
      if (txId) entry.txId = txId
      if (!real) entry.simulated = true
      results.push(entry)
    } else {
      results.push({ address: addr, error: 'not found' })
    }
  }
  saveUsers(users)
  appendAudit({ event: 'wallet.fill-sequence', count: results.length, amount: amt, chain: fillChain })
  res.json({ filled: results.length, results })
})

// Topup a single wallet
router.post('/wallets/topup', async (req, res) => {
  const user = getUser(req, res)
  if (!user) return
  const { address, amount = 0.01, chain } = req.body || {}
  const topupChain = (typeof chain === 'string' && chain.length > 0) ? chain : 'ethereum-mainnet'
  if (typeof address !== 'string' || !ADDR_RE.test(address)) {
    return res.status(400).json({ error: 'address must be a valid hex address' })
  }
  const amt = validAmount(amount)
  if (amt === null) return res.status(400).json({ error: 'amount must be a positive number <= ' + MAX_AMOUNT })
  const w = user.wallets.find((x) => x.address === address)
  if (!w) return res.status(404).json({ error: 'wallet not found' })

  // Try a real Tatum transaction when a source key is configured; fall back to
  // a simulated balance update when the API is unavailable or no key is set.
  if (!validChain(topupChain)) return res.status(400).json({ error: 'chain must be a non-empty string' })
  const fromKey = process.env.TATUM_FROM_PRIVATE_KEY
  let txId = null
  let real = false
  if (fromKey) {
    try {
      txId = await sendTransaction(topupChain, address, amt, fromKey)
      real = true
    } catch {
      real = false
    }
  }
  w.balance += amt
  saveUsers(users)
  appendAudit({ event: 'wallet.topup', address, amount: amt, chain: topupChain, txId: txId || null, simulated: !real })
  const payload = { address, balance: w.balance }
  if (txId) payload.txId = txId
  if (!real) payload.simulated = true
  res.json(payload)
})

// Reset all wallets for this user
router.post('/wallets/reset', (req, res) => {
  const user = getUser(req, res)
  if (!user) return
  user.wallets.length = 0
  saveUsers(users)
  appendAudit({ event: 'wallet.reset' })
  res.json({ reset: true, count: 0  })
})

// Operator refill (alias)
router.post('.operator/refill', async (req, res) => {
  const user = getUser(req, res)
  if (!user) return
  const { addresses = [], amount = 0.01, chain } = req.body || {}
  const amt = validAmount(amount)
  if (amt === null) return res.status(400).json({ error: 'amount must be a positive number <= ' + MAX_AMOUNT })
  const list = validAddresses(addresses)
  if (list === null) return res.status(400).json({ error: 'addresses must be an array of up to ' + MAX_ADDRESSES + ' valid hex addresses' })
  const refillChain = (typeof chain === 'string' && chain.length > 0) ? chain : 'ethereum-mainnet'
  if (!validChain(refillChain)) return res.status(400).json({ error: 'chain must be a non-empty string' })
  const fromKey = process.env.TATUM_FROM_PRIVATE_KEY
  const results = []
  for (const addr of list) {
    const w = user.wallets.find((x) => x.address === addr)
    if (w) {
      let txId = null
      let real = false
      if (fromKey) {
        try {
          txId = await sendTransaction(refillChain, addr, amt, fromKey)
          real = true
        } catch {
          real = false
        }
      }
      w.balance += amt
      const entry = { address: addr, balance: w.balance }
      if (txId) entry.txId = txId
      if (!real) entry.simulated = true
      results.push(entry)
    }
  }
  saveUsers(users)
  appendAudit({ event: 'wallet.refill', count: results.length, amount: amt, chain: refillChain })
  res.json({ refilled: results.length, results })
})


// Send / withdraw funds from one of the user's wallets to another address.
router.post('/wallets/send', async (req, res) => {
  const user = getUser(req, res)
  if (!user) return
  const { from, to, amount = 0.01, chain } = req.body || {}
  if (typeof from !== 'string' || !ADDR_RE.test(from)) {
    return res.status(400).json({ error: 'from must be a valid hex address' })
  }
  if (typeof to !== 'string' || !ADDR_RE.test(to)) {
    return res.status(400).json({ error: 'to must be a valid hex address })
  }
  if (from === to) {
    return res.status(400).json({ error: 'from and to must differ' })
  }
  const amt = validAmount(amount)
  if (amt === null) return res.status(400).json({ error: 'amount must be a positive number <= ' + MAX_AMOUNT })
  const c = (typeof chain === 'string' && chain.length > 0) ? chain : 'ethereum-mainnet' 
  if (!validChain(c)) return res.status(400).json({ error: 'chain must be a non-empty string' })
  const w = user.wallets.find((x) => x.address === from)
  if (!w) return res.status(404).json({ error: 'wallet not found' })
  if (w.balance < amt) return res.status(400).json({ error: 'insufficient balance' })

  const keyToUse = w.privateKey || process.env.TATUM_FROM_PRIVATE_KEY
  let txId = null
  let real = false
  if (keyToUse) {
    try {
      txId = await sendTransaction(c, to, amt, keyToUse)
      real = true
    } catch {
      real = false
    }
  }
  // Update local balance whether the send was real or simulated.
  w.balance -= amt
  saveUsers(users)
  appendAudit({ event: 'wallet.send', from, to, amount: amt, chain: c, txId: txId || null, simulated: !real })
  const payload = { from, to, amount: amt, chain: c, balance: w.balance }
  if (txId) payload.txId = txId
  if (!real) payload.simulated = true
  res.json(payload)
})

// Estimate the fee for a transfer before broadcasting.
router.post('/wallets/estimate', async (req, res) => {
  const user = getUser(req, res)
  if (!user) return
  const { from, to, amount = 0.01, chain } = req.body || {}
  if (typeof from !== 'string' || !ADDR_RE.test(from)) {
    return res.status(400).json({ error: 'from must be a valid hex address' })
  }
  if (typeof to !== 'string' || !ADDR_RE.test(to)) {
    return res.status(400).json({ error: 'to must be a valid hex address' })
  }
  const amt = validAmount(amount)
  if (amt === null) return res.status(400).json({ error: 'amount must be a positive number <= ' + MAX_AMOUNT })
  const c = (typeof chain === 'string' && chain.length > 0) ? chain : 'ethereum-mainnet' 
  if (!validChain(c)) return res.status(400).json({ error: 'chain must be a non-empty string' })
  try {
    const est = await estimateGas(c, from, to, amt)
    appendAudit({ event: 'wallet.estimate', from, to, amount: amt, chain: c })
    res.json({ chain: c, from, to, amount: amt, estimate: est })
  } catch (e) {
    appendAudit({ event: 'wallet.estimate', from, to, amount: amt, chain: c, simulated: true })
    res.json({ chain: c, from, to, amount: amt, estimate: { gasLimit: '21000', gasPrice: '0' }, simulated: true })
  }
})

// Webhook receiver for incoming deposits (Tatum notifications).
orouter.post('/webhooks/tatum', async (req, res) => {
  const secret = process.env.TATUM_WEBHOOK_SECRET
  if (secret) {
    const got = req.headers['x-webhook-secret'] || req.headers['x-tatum-webhook-secret']
    if (got !== secret) return res.status(401).json({ error: 'unauthorized' })
  }
  const body = req.body || {}
  const addr = typeof body.address === 'string' ? body.address : (typeof body.to === 'string' ? body.to : null)
  const amt = Number(body.amount)
  const c = (typeof body.chain === 'string' && body.chain.length > 0) ? body.chain : 'ethereum-mainnet'
  if (!addr || !Number.isFinite(amt) || amt <= 0) {
    return res.status(400).json({ error: 'invalid payload' })
  }
  let credited = false
  for (const [, u] of users) {
    const w = u.wallets.find((x) => x.address === addr)
    if (w) {
      w.balance += amt
      credited = true
      appendAudit({ event: 'webhook.deposit', address: addr, amount: amt, chain: c, txId: body.txId || body.txHash || null })
      break
    }
  }
  saveUsers(users)
  res.json({ credited, address: addr, amount: amt, chain: c })
})


function validChain(v) {
  return typeof v === 'string' && v.length > 0 && v.length <= 64
}

function validBalanceAddress(chain, addr) {
  if (typeof addr !== 'string' || addr.length === 0) return false
  // Ethereum-style chains use 0x addresses; other chains have their own formats.
  if (chain.startsWith('ethereum') || chain.startsWith('bsc') || chain.startsWith('polygon') ||
      chain.startsWith('base') || chain.startsWith('arb') || chain.startsWith('optimism') ||
      chain.startsWith('avalanche') || chain.startsWith('fantom') || chain.startsWith('celo')) {
    return ADDR_RE.test(addr)
  }
  return true
}

async function handleBalance(req, res, chain, addr) {
  const c = chain || req.query.chain || 'ethereum-mainnet' 
  if (!validChain(c)) {
    return res.status(400).json({ error: 'chain must be a non-empty string' })
  }
  if (!validBalanceAddress(c, addr)) {
    return res.status(400).json({ error: 'address is not valid for the given chain' })
  }
  try {
    const data = await getBalance(c, addr)
    appendAudit({ event: 'balance.check', chain: c, address: addr })
    res.json({ address: addr, chain: c, balance: data && data.balance, data : data })
  } catch (e) {
    res.status(502).json({ error: e && e.message ? e.message : 'balance check failed' })
  }
}

// Real balance check via the Tatum API. Chain defaults to ethereum-mainnet.
router.get('/balance/:address', async (req, res) => {
  await handleBalance(req, res, req.query.chain, req.params.address)
})

router.get('/balance/:chain/:address', async (req, res) => {
  await handleBalance(req, res, req.params.chain, req.params.address)
})

router.get('/wallets/:address/balance', async (req, res) => {
  await handleBalance(req, res, req.query.chain, req.params.address)
})

router.get('/wallets/:chain/:address/balance', async (req, res) => {
  await handleBalance(req, res, req.params.chain, req.params.address)
})

export default router
