import fs from 'node:fs'
import path from 'node:path'

const CREDS = '/creds/creds.json'
try {
  if (fs.existsSync(CREDS)) {
    const raw = fs.readFileSync(CREDS, 'utf8')
    const data = JSON.parse(raw)
    if (data.TATUM_API_KEY) process.env.TATUM_API_KEY = data.TATUM_API_KEY
    if (data.TATUM_API_BASE) process.env.TATUM_API_BASE = data.TATUM_API_BASE
  }
} catch {}
