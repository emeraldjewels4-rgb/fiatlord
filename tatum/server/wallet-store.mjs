import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

const ALG = 'aes-256-gcm'
const PREFIX = 'enc:v1:'

function filePath() {
  return process.env.TATUM_WALLETS_FILE || path.resolve(process.cwd(), 'data', 'wallets.json')
}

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
    const decipher = crypto.createDecipheriv(ALG, key, iv)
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

function encryptWallet(w, key) {
  if (!w || typeof w !== 'object') return w
  return { ...w, privateKey: w.privateKey ? encryptPrivateKey(w.privateKey, key) : w.privateKey }
}

export function loadUsers() {
  const file = filePath()
  const key = deriveKey()
  const users = new Map()
  try {
    if (fs.existsSync(file)) {
      const raw = fs.readFileSync(file, 'utf8')
      const obj = JSON.parse(raw)
      if (obj && typeof obj === 'object') {
        for (const [token, u] of Object.entries(obj)) {
          if (!u || typeof u !== 'object') continue
          users.set(token, {
            userId: typeof u.userId === 'string' && u.userId ? u.userId : crypto.randomUUID(),
            wallets: Array.isArray(u.wallets) ? u.wallets.map((w) => decryptWallet(w, key)) : [],
            ...(u.daily && typeof u.daily.date === 'string' && typeof u.daily.spent === 'number'
              ? { daily: { date: u.daily.date, spent: u.daily.spent } }
              : {}),
            ...(u.idempotency && typeof u.idempotency === 'object' && !Array.isArray(u.idempotency)
              ? {
                  idempotency: Object.fromEntries(Object.entries(u.idempotency).filter(
                    ([key, entry]) => typeof key === 'string' && entry && typeof entry.at === 'number' && typeof entry.status === 'number' && entry.body,
                  )),
                }
              : {}),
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
  const file = filePath()
  const key = deriveKey()
  try {
    const dir = path.dirname(file)
    fs.mkdirSync(dir, { recursive: true })
    const obj = {}
    for (const [token, u] of users) {
      obj[token] = {
        userId: u.userId,
        wallets: (u.wallets || []).map((w) => encryptWallet(w, key)),
        ...(u.daily ? { daily: { date: u.daily.date, spent: u.daily.spent } } : {}),
        ...(u.idempotency ? { idempotency: u.idempotency } : {}),
      }
    }
    const tmp = file + '.tmp'
    const fd = fs.openSync(tmp, 'w')
    fs.writeSync(fd, JSON.stringify(obj, null, 2))
    fs.fsyncSync(fd)
    fs.closeSync(fd)
    fs.renameSync(tmp, file)
  } catch (e) {
    throw new Error('wallet store save failed', { cause: e })
  }
}