// Rotate (or re-encrypt) the wallet store's private keys from one key to another.
//
// Usage:
//   TATUM_WALLETS_FILE=/path/to/wallets.json \
//   TATUM_OLD_WALLET_KEY=<64 hex chars> \
//   TATUM_NEW_WALLET_KEY=<64 hex chars> \
//   bun scripts/rotate-wallet-key.mjs
//
// The old key decrypts the existing file; the new key encrypts the output.
// Keep a backup of the old key and the store file before running.

import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

const FILE = process.env.TATUM_WALLETS_FILE || path.resolve(process.cwd(), 'data', 'wallets.json')
const OLD = process.env.TATUM_OLD_WALLET_KEY
const NEW = process.env.TATUM_NEW_WALLET_KEY

if (!OLD || !/^[0-9a-fA-F]{64}$/.test(OLD)) {
  console.error('TATUM_OLD_WALLET_KEY must be a 64-character hex string')
  process.exit(1)
}
if (!NEW || !/^[0-9a-fA-F]{64}$/.test(NEW)) {
  console.error('TATUM_NEW_WALLET_KEY must be a 64-character hex string')
  process.exit(1)
}

const ALG = 'aes-256-gcm'
const PREFIX = 'enc:v1:'
const oldKey = Buffer.from(OLD, 'hex')
const newKey = Buffer.from(NEW, 'hex')

function decrypt(value, key) {
  if (typeof value !== 'string' || !value.startsWith(PREFIX)) return value
  const parts = value.slice(PREFIX.length).split(':')
  if (parts.length !== 3) return value
  const iv = Buffer.from(parts[0], 'base64')
  const tag = Buffer.from(parts[1], 'base64')
  const ct = Buffer.from(parts[2], 'base64')
  const decipher = crypto.createDecipheriv(ALG, key, iv)
  decipher.setAuthTag(tag)
  const pt = Buffer.concat([decipher.update(ct), decipher.final()])
  return pt.toString('utf8')
}

function encrypt(value, key) {
  if (typeof value !== 'string') return value
  if (value.startsWith(PREFIX)) value = decrypt(value, oldKey)
  const iv = crypto.randomBytes(12)
  const cipher = crypto.createCipheriv(ALG, key, iv)
  const ct = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return PREFIX + iv.toString('base64') + ':' + tag.toString('base64') + ':' + ct.toString('base64')
}

function walk(wallets, fn) {
  return wallets.map((w) => {
    if (!w || typeof w !== 'object') return w
    return { ...w, privateKey: w.privateKey ? fn(w.privateKey) : w.privateKey }
  })
}

let raw
try {
  raw = fs.readFileSync(FILE, 'utf8')
} catch (e) {
  console.error('Cannot read store file:', e.message)
  process.exit(1)
}

let obj
try {
  obj = JSON.parse(raw)
} catch (e) {
  console.error('Store file is not valid JSON:', e.message)
  process.exit(1)
}

for (const token of Object.keys(obj)) {
  const u = obj[token]
  if (u && Array.isArray(u.wallets)) {
    // decrypt with old key, then encrypt with new key
    const plain = walk(u.wallets, (v) => decrypt(v, oldKey))
    u.wallets = walk(plain, (v) => encrypt(v, newKey))
  }
}

const tmp = FILE + '.tmp'
const fd = fs.openSync(tmp, 'w')
fs.writeSync(fd, JSON.stringify(obj, null, 2))
fs.fsyncSync(fd)
fs.closeSync(fd)
fs.renameSync(tmp, FILE)
console.log('Rotated encryption key for', FILE)