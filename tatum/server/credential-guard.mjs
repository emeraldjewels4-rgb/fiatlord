export function credentialGuard(req, res, next) {
  const originalJson = res.json.bind(res)
  res.json = (body) => {
    if (body && typeof body === 'object') {
      const str = JSON.stringify(body)
      const key = process.env.TATUM_API_KEY
      if (key) {
        const redacted = str.replaceAll(key, '***')
        return originalJson(JSON.parse(redacted))
      }
    }
    return originalJson(body)
  }
  next()
}
