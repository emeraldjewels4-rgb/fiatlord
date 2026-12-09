import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

const ALG = 'aes-256-gcm'
const PREFIX = 'enc:v1:'

function auditFile() {
  return process.env.TATUM_AUDIT_FILE || path.resolve(process.cwd(), 'data', 'audit.log')
}

function maxBytes() {
  const n = Number(process.env.TATUM_AUDIT_MAX_BYTES)
  return Number.isFinite(n) && n > 0 ? n : 10 * 1024 * 1024
}

function maxFiles() {
  const n = Number(process.env.TATUM_AUDIT_MAX_FILES)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 5
}

function deriveKey() {
  const hex = process.env.TATUM_WALLET_KEY
  if (!hex || !/^[0-9a-fA-F]{64}$/.test(hex)) return null
  return Buffer.from(hex, 'hex')
}

function encryptLine(obj) {
  const key = deriveKey()
  if (!key) return null
  const iv = crypto.randomBytes(12)
  const cipher = crypto.createCipheriv(ALG, key, iv)
  const ct = Buffer.concat([cipher.update(JSON.stringify(obj), 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return PREFIX + iv.toString('base64') + ':' + tag.toString('base64') + ':' + ct.toString('base64')
}

function rotate() {
  const file = auditFile()
  const total = maxFiles()
  // delete oldest backup
  try { fs.unlinkSync(file + '.' + (total - 1)) } catch {}
  for (let i = total - 2; i >= 1; i--) {
    try { fs.renameSync(file + '.' + i, file + '.' + (i + 1)) } catch {}
  }
  try { fs.renameSync(file, file + '.1') } catch {}
}

export function appendAudit(entry) {
  try {
    const key = deriveKey()
    if (!key) {
      console.warn('audit log skipped: TATUM_WALLET_KEY is not set')
      return
    }
    const file = auditFile()
    const dir = path.dirname(file)
    fs.mkdirSync(dir, { recursive: true })
    let size = 0
    try { size = fs.statSync(file).size } catch {}
    if (size >= maxBytes()) rotate()
    const line = encryptLine({ ts: new Date().toISOString(), ...entry })
    if (!line) return
    const fd = fs.openSync(file, 'a')
    fs.writeSync(fd, line + '\n')
    fs.fsyncSync(fd)
    fs.closeSync(fd)
  } catch (e) {
    console.error('audit log write failed:', e && e.message ? e.message : e)
  }
}

export function auditFilePath() {
  return auditFile()
}
