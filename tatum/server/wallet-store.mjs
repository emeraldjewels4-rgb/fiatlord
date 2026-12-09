import fs from 'node:fs'
import path from 'node:path'

const FILE = process.env.TATUM_WALLETS_FILE || path.resolve(process.cwd(), 'data', 'wallets.json')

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
            wallets: Array.isArray(u.wallets) ? u.wallets : [],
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
      obj[token] = { userId: u.userId, wallets: u.wallets }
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