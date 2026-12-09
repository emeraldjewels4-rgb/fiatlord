#!/usr/bin/env mjs
/* Reconciliation tool for default-wallet conflicts.
   Usage: node reconcile-wallets.mjs <wallets-file> <wallet-key> [--print-keys] [--online]
   If TATUM_WALLETS_FILE and TATUM_WALLET_KEY are set in the environment,
   the arguments can be omitted.
   --print-keys: print private keys (NOT RECOMMENDED for production use).
   --online: run in online mode (checks Tatum API connectivity).
   Default: offline mode, private keys are decrypted but NOT printed.
*/
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

const ALG = 'aes-256-gcm'
const PREFIX = 'enc:v1:'

function filePath() {
  return process.env.TATUM_WALLETS_FILE || path.resolve(process.cwd(), 'data', 'wallets.json')
}

function deriveKey(hex) {
  const resolved = hex || process.env.TATUM_WALLET_KEY
  if (!resolved) throw new Error('TATUM_WALLET_KEY is required: set a 64-character hex string (32 bytes)')
  if (!/^[0-9a-fA-F]{64}$/.test(resolved)) throw new Error('TATUM_WALLET_KEY must be exactly 64 hex characters (32 bytes)')
  return Buffer.from(resolved, 'hex')
}

function encryptPrivateKey(plain, key) {
  if (typeof plain !== 'string' || plain.startsWith(PREFIX)) return plain
  const iv = crypto.randomBytes(12)
  const cipher = crypto.createCipheriv(ALG, key, iv)
  const ct = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return PREFIX + iv.toString('base64') + ':' + tag.toString('base64') + ':' + ct.toString('base64')
}

function decryptPrivateKey(value, key) {
  if (typeof value !== 'string' || !value.startsWith(PREFIX)) return value
  const parts = value.slice(PREFIX.length).split(':')
  if (parts.length !== 3) return value
  try {
    const iv = Buffer.from(parts[0], 'base64')
    const tag = Buffer.from(parts[1], 'base64')
    const ct = Buffer.from(parts[2], 'base64')
    const decipher = crypto.createCipheriv(ALG, key, iv)
    decipher.setAuthTag(tag)
    const pt = Buffer.concat([decipher.update(ct), decipher.final()])
    return pt.toString('utf8')
  } catch {
    return value
  }
}

function decryptWallet(w, key) {
  if (!w || typeof w !== 'object') return w
  return { ...w, privateKey: w.privateKey ? decryptPrivateKey(w.privateKey, key) : w.privateKey }
}

// Parse CLI arguments
const args = process.argv.slice(2)
let walletsFile = args[0] || process.env.TATUM_WALLETS_FILE || path.resolve(process.cwd(), 'data', 'wallets.json')
let walletKeyHex = args[1] || process.env.TATUM_WALLET_KEY
let printKeys = args.includes('--print-keys')
let onlineMode = args.includes('--online')

if (!walletKeyHex) throw new Error('Wallet key must be provided as second argument or via TATUM_WALLET_KEY env var')

const key = deriveKey(walletKeyHex)

// Read the store
let raw = ''
try {
  raw = fs.readFileSync(walletsFile, 'utf8')
} catch {
  console.error('Error: could not read wallets file: ' + walletsFile)
  process.exit(1)
}

// Parse and decrypt each wallet's private key
let obj = null
try {
  obj = JSON.parse(raw)
} catch {
  console.error('Error: wallets file is not valid JSON')
  process.exit(1)
}

// Find default wallet records
// __default__ is one record
// The other record's key is the SHA-256 hash of the exact text '__default__'
const defaultKeyHash = crypto.createHash('sha256').update('__default__').digest('hex')

function printUsageWarning() {
  console.log('WARNING: Printing private keys is NOT RECOMMENDED for production use.')
  console.log('Only use this in trusted offline environments.')
  console.log('Private keys reveal full access to associated wallets.')
  console.log()
}

// Resolve the wallet store path
const resolvedFile = walletsFile

// Read the store
let objContent = null
try {
  objContent = JSON.parse(raw)
} catch {
  console.error('Error: wallets file is not valid JSON')
  process.exit(1)
}

// Determine mode
const isOnline = onlineMode || false

console.log('Default-wallet conflict reconciliation tool')
console.log('=' .repeat(50))
console.log('Wallets file: ' + resolvedFile)
console.log('Wallet key fingerprint: ' + walletKeyHex.slice(0, 8) + '...')
console.log('Mode: ' + (isOnline ? 'online' : 'offline'))
console.log()

if (printKeys) {
  printUsageWarning()
}

// Find record 1: key = "__default__"
console.log('Record 1: key = "__default__"')
const rec1 = objContent && objContent.__default__
if (rec1 && rec1.wallets && rec1.wallets.length > 0) {
  console.log('  Wallets: ' + rec1.wallets.length)
  rec1.wallets.forEach((w, i) => {
    const dec = decryptWallet(w, key)
    const addrs = rec1.wallets.map(x => decryptWallet(x, key).address)
    const addr = addrs[i]
    const showKey = printKeys && dec.privateKey ? ', privateKey=' + dec.privateKey : ''
    const showLabel = dec.label ? ', label=' + dec.label : ''
    console.log('  Wallet ' + (i + 1) + ': address=' + addrs[i] + showKey + showLabel)
  })
} else {
  console.log('  Wallets: (empty)')
}

// Find record 2: key = SHA-256 hash of "__default__"
console.log()
console.log('Record 2: key = SHA-256("__default__") = ' + defaultKeyHash)
const rec2 = objContent && objContent[defaultKeyHash]
if (rec2 && rec2.wallets && rec2.wallets.length > 0) {
  console.log('  Wallets: ' + rec2.wallets.length)
  rec2.wallets.forEach((w, i) => {
    const dec = decryptWallet(w, key)
    const addrs = rec2.wallets.map(x => decryptWallet(x, key).address)
    const addr = addrs[i]
    const showKey = printKeys && dec.privateKey ? ', privateKey=' + dec.privateKey : ''
    const showLabel = dec.label ? ', label=' + dec.label : ''
    console.log('  Wallet ' + (i + 1) + ': address=' + addrs[i] + showKey + showLabel)
  })
} else {
  console.log('  Wallets: (empty)')
}

// Compare the two records' wallets
console.log()
console.log('Comparison:')
console.log('-'.repeat(50))

if (objContent && objContent.__default__ && objContent[defaultKeyHash]) {
  const rec1Addrs = new Set()
  const rec2Addrs = new Set()
  if (objContent.__default__.wallets) {
    objContent.__default__.wallets.forEach(w => rec1Addrs.add(decryptWallet(w, key).address))
  }
  if (objContent[defaultKeyHash].wallets) {
    objContent[defaultKeyHash].wallets.forEach(w => rec2Addrs.add(decryptWallet(w, key).address))
  }

  const onlyInRec1 = [...rec1Addrs].filter(a => !rec2Addrs.has(a))
  const onlyInRec2 = [...rec2Addrs].filter(a => !rec1Addrs.has(a))
  const common = [...rec1Addrs].filter(a => rec2Addrs.has(a))

  if (onlyInRec1.length > 0) {
    console.log('Addresses only in Record 1: ' + onlyInRec1.join(', '))
  }
  if (onlyInRec2.length > 0) {
    console.log('Addresses only in Record 2: ' + onlyInRec2.join(', '))
  }
  if (common.length > 0) {
    console.log('Common addresses: ' + common.join(', '))
  }

  if (onlyInRec1.length === 0 && onlyInRec2.length === 0 && common.length > 0) {
    console.log('Both records contain the same addresses (but may have different private keys or balances)')
  }
}

// Online mode: check API connectivity
async function checkOnline() {
  if (!isOnline) return
  console.log()
  console.log('Online mode: checking Tatum API connectivity...')
  try {
    const fetch = (await import('node:fetch')).fetch
    const apiResp = await fetch('https://api.tatum.io/v3/wallet/balance', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + (process.env.TATUM_API_KEY || 'demo-key')
      },
      body: JSON.stringify({ address: '' })
    })
    console.log('API response status: ' + apiResp.status)
  } catch (e) {
    console.log('Online mode: API check failed - ' + e.message)
  }
}

checkOnline().then(() => {
  console.log()
  console.log('End of reconciliation.')
  if (printKeys) {
    console.log('(Private keys were printed as requested with --print-keys flag)')
  } else {
    console.log('(Use --print-keys flag to print private keys - NOT RECOMMENDED)')
  }
})