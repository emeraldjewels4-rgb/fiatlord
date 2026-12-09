function stripPrivateKeys(value) {
  if (Array.isArray(value)) return value.map(stripPrivateKeys)
  if (value && typeof value === 'object') {
    const out = {}
    for (const [k, v] of Object.entries(value)) {
      if (k === 'privateKey' || k === 'private_key') continue
      out[k] = stripPrivateKeys(v)
    }
    return out
  }
  return value
}

export function credentialGuard(req, res, next) {
  const originalJson = res.json.bind(res)
  res.json = (body) => {
    let safe = stripPrivateKeys(body)
    if (safe && typeof safe === 'object') {
      const key = process.env.TATUM_API_KEY
      if (key) {
        try {
          const str = JSON.stringify(safe)
          const redacted = str.replaceAll(key, '***')
          safe = JSON.parse(redacted)
        } catch {
          // fall through with the un-redacted-but-stripped body
        }
      }
    }
    return originalJson(safe)
  }
  next()
}
