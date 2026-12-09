import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

const FILE = process.env.TATUM_WALLETS_FILE || path.resolve(process.cwd(), 'data', 'wallets.json')

const ALG = 'aes-256-gcm'
const PREFIX = 'enc:v1:'

function deriveKey() {
  const hex = process.env.TATUM_WALLET_KEY
  if (!hex) {
    throw new Error('TATUM_WALLET_KEY is required: set a 64-character hex string (32 bytes)')
  }
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) {
    throw new Error('TATUM_WALLET_KEY must be exactly 64 hex characters (32 bytes)')
  }
  return Buffer.from(hex, 'hex')
}

const KEY = deriveKey()

function encryptPrivateKey(plain) {
  if (typeof plain !== 'string' || plain.startsWith(PREFIX)) return plain
  const iv = crypto.randomBytes(12)
  const cipher = crypto.createCipheriv(ALG, KEY, iv)
  const ct = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return PREFIX + iv.toString('base64') + ':' + tag.toString('base64') + ':' + ct.toString('base64')
}

function decryptPrivateKey(value) {
  if (typeof value !== 'string' || !value.startsWith(PREFIX)) return value
  const parts = value.slice(PREFIX.length).split(':')
  if (parts.length !== 3) return value
  try {
    const iv = Buffer.from(parts[0], 'base64')
    const tag = Buffer.from(parts[1], 'base64')
    const ct = Buffer.from(parts[2], 'base64')
    const decipher = crypto.createDecipheriv(ALG, KEY, iv)
    decipher.setAuthTag(tag)
    const pt = Buffer.concat([decipher.update(ct), decipher.final()])
    return pt.toString('utf8')
  } catch {
    return value
  }
}

function decryptWallet(w) {
  if (!w || typeof w !== 'object') return w
  return { ...w, privateKey: w.privateKey ? decryptPrivateKey(w.privateKey) : w.privateKey }
}

function encryptWallet(w) {
  if (!w || typeof w !== 'object') return w
  return { ...w, privateKey: w.privateKey ? encryptPrivateKey(w.privateKey) : w.privateKey }
}

export function loadUsers() {
  const users = new Map()
  try {
    if (fs.existsSync(FILE)) {
      const raw = fs.readFileSync(FILE, 'utf8')
      const obj = JSON.parse(raw)
      if (obj && typeof obj === 'object') {
        for (const [token, u] of Object.entries(obj)) {
          if (!u || typeof u !== 'object') continue
          users.set(token, {
            userId: typeof u.userId === 'string' ? u.userId : String(token),
            wallets: Array.isArray(u.wallets) ? u.wallets.map(decryptWallet) : [],
          })
        }
      }
    }
  } catch {
    // ignore corrupt/missing store; start empty
  }
  return users
}

export function saveUsers(users) {
  try {
    const dir = path.dirname(FILE)
    fs.mkdirSync(dir, { recursive: true })
    const obj = {}
    for (const [token, u] of users) {
      obj[token] = { userId: u.userId, wallets: (u.wallets || []).map(encryptWallet) }
    }
    const tmp = FILE + '.tmp'
    const fd = fs.openSync(tmp, 'w')
    fs.writeSync(fd, JSON.stringify(obj, null, 2))
    fs.fsyncSync(fd)
    fs.closeSync(fd)
    fs.renameSync(tmp, FILE)
  } catch (e) {
    console.error('wallet store save failed:', e && e.message ? e.message : e)
  }
}