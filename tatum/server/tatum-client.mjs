export class MissingApiKeyError extends Error {
  constructor() {
    super('TATUM_API_KEY is not set for this workspace')
    this.name = 'MissingApiKeyError'
  }
}

export function tatumApiBase() {
  return (process.env.TATUM_API_BASE || 'https://api.tatum.io').replace(/\/+$/, '')
}

function tatumDomain() {
  const host = new URL(tatumApiBase()).hostname
  return host.replace(/^api\./, '')
}

export function tatumGatewayUrl(chain, network = 'mainnet') {
  return `https://${chain}-${network}.gateway.${tatumDomain()}`
}

function apiKey() {
  const key = process.env.TATUM_API_KEY
  if (!key) throw new MissingApiKeyError()
  return key
}

const TIMEOUT_MS = 20000

function withKey(headers) {
  const h = new Headers(headers)
  h.set('x-api-key', apiKey())
  return h
}

const MISREAD = ['result', 'error', 'data', 'value', 'balance', 'items', 'id', 'jsonrpc']

function loudOnMisread(response) {
  for (const name of MISREAD) {
    Object.defineProperty(response, name, {
      get() {
        throw new TypeError(
          `Read .${name} from a Tatum fetch Response. Parse it first: ` +
            `const body = await response.json(), then read body.${name}.`,
        )
      },
    })
  }
  Object.defineProperty(response, 'toJSON', {
    value() {
      throw new TypeError('Serialized a Tatum fetch Response. Send await response.json() instead.')
    },
  })
  return response
}

export async function tatumFetch(path, init = {}) {
  const response = await fetch(`${tatumApiBase()}${path.startsWith('/') ? path : `/${path}`}`, {
    signal: AbortSignal.timeout(TIMEOUT_MS),
    ...init,
    headers: withKey(init.headers),
  })
  return loudOnMisread(response)
}

export async function tatumRpc(chain, body, network = 'mainnet') {
  const response = await fetch(tatumGatewayUrl(chain, network), {
    method: 'POST',
    signal: AbortSignal.timeout(TIMEOUT_MS),
    headers: withKey({ 'Content-Type': 'application/json' }),
    body: JSON.stringify(body),
  })
  return loudOnMisread(response)
}
