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

export async function generateEthereumWallet() {
  const response = await tatumFetch('/v3/ethereum/wallet')
  if (!response.ok) {
    throw new Error(`Tatum wallet generation failed: ${response.status}`)
  }
  const body = await response.json()
  if (!body || !body.xpub) {
    throw new Error('Tatum wallet response missing xpub')
  }
  return { mnemonic: body.mnemonic, xpub: body.xpub }
}

export async function deriveEthereumAddress(xpub, index) {
  const response = await tatumFetch(`/v3/ethereum/address/${xpub}/${index}`)
  if (!response.ok) {
    throw new Error(`Tatum address derivation failed: ${response.status}`)
  }
  const body = await response.json()
  const address = body && (body.address || body)
  if (typeof address !== 'string') {
    throw new Error('Tatum address response missing address')
  }
  return address
}

export async function getBalance(chain, address) {
  const c = chain || 'ethereum-mainnet'
  const response = await tatumFetch(`/v4/data/blockchains/balance?chain=${encodeURIComponent(c)}&address=${encodeURIComponent(address)}`)
  if (!response.ok) {
    throw new Error(`Tatum balance check failed: ${response.status}`)
  }
  const body = await response.json()
  // Convert the raw (smallest-unit) balance into main units using decimals.
  if (body && typeof body.balance !== 'undefined' && typeof body.decimals !== 'undefined') {
    try {
      const raw = String(body.balance)
      const dec = Number(body.decimals)
      if (Number.isFinite(dec) && dec >= 0) {
        const main = Number(BigInt(raw)) / Math.pow(10, dec)
        body.rawBalance = raw
        body.balance = String(main)
      }
    } catch {
      // Leave the balance unchanged if conversion is not possible.
    }
  }
  return body
}

export async function getEthereumBalance(address) {
  // Prefer the recommended v4 endpoint; fall back to the v3 path if it fails.
  try {
    return await getBalance('ethereum-mainnet', address)
  } catch {
    const response = await tatumFetch(`/v3/ethereum/account/balance/${address}`)
    if (!response.ok) {
      throw new Error(`Tatum balance check failed: ${response.status}`)
    }
    const body = await response.json()
    // Normalize v3 response to the v4 shape.
    if (body && typeof body.balance !== 'undefined') return { balance: body.balance }
    if (body && typeof body.data !== 'undefined') return { balance: body.data }
    return body
  }
}


export async function deriveEthereumPrivateKey(mnemonic, index) {
  const response = await tatumFetch('/v3/ethereum/wallet/priv', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mnemonic, index }),
  })
  if (!response.ok) {
    throw new Error(`Tatum private key derivation failed: ${response.status}`)
  }
  const body = await response.json()
  const key = body && (body.key || body.privateKey || body.private_key)
  if (typeof key !== 'string') {
    throw new Error('Tatum private key response missing key')
  }
  return key
}


export async function sendEthereumTransaction(to, amount, fromPrivateKey) {
  const response = await tatumFetch('/v3/ethereum/transaction', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      currency: 'ETH',
      to,
      amount: String(amount),
      fromPrivateKey,
    }),
  })
  if (!response.ok) {
    throw new Error(`Tatum transaction send failed: ${response.status}`)
  }
  const body = await response.json()
  const txId = body && (body.txId || body.txHash || body.id)
  if (typeof txId !== 'string') {
    throw new Error('Tatum transaction response missing txId')
  }
  return txId
}


function chainSendInfo(chain) {
  const c = String(chain || 'ethereum-mainnet').toLowerCase()
  if (c.startsWith('ethereum') || c === 'eth') return { path: 'ethereum', currency: 'ETH' }
  if (c.startsWith('bsc') || c.startsWith('bnb')) return { path: 'bsc', currency: 'BSC' }
  if (c.startsWith('polygon') || c.startsWith('matic')) return { path: 'polygon', currency: 'MATIC' }
  if (c.startsWith('base')) return { path: 'base', currency: 'ETH_BASE' }
  if (c.startsWith('arbitrum') || c.startsWith('arb')) return { path: 'arb', currency: 'ETH_ARB' }
  if (c.startsWith('optimism') || c.startsWith('op')) return { path: 'optimism', currency: 'ETH_OP' }
  if (c.startsWith('avalanche') || c.startsWith('avax')) return { path: 'avalanche', currency: 'AVAX' }
  if (c.startsWith('fantom') || c.startsWith('ftm')) return { path: 'fantom', currency: 'FTM' }
  if (c.startsWith('celo')) return { path: 'celo', currency: 'CELO' }
  throw new Error(`send not supported for chain: ${chain}`)
}

export async function sendTransaction(chain, to, amount, fromPrivateKey) {
  const info = chainSendInfo(chain)
  const response = await tatumFetch(`/v3/${info.path}/transaction`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      currency: info.currency,
      to,
      amount: String(amount),
      fromPrivateKey,
    }),
  })
  if (!response.ok) {
    throw new Error(`Tatum transaction send failed: ${response.status}`)
  }
  const body = await response.json()
  const txId = body && (body.txId || body.txHash || body.id)
  if (typeof txId !== 'string') {
    throw new Error('Tatum transaction response missing txId')
  }
  return txId
}

export async function estimateGas(chain, from, to, amount) {
  const code = chainCode(chain)
  const response = await tatumFetch('/v4/blockchainOperations/gas', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chain: code, from, to, amount: String(amount) }),
  })
  if (!response.ok) {
    throw new Error(`Tatum gas estimate failed: ${response.status}`)
  }
  const body = await response.json()
  return body
}

function chainCode(chain) {
  const c = String(chain || 'ethereum-mainnet').toLowerCase()
  if (c.startsWith('ethereum')) return 'ETH'
  if (c.startsWith('bsc') || c.startsWith('bnb')) return 'BSC'
  if (c.startsWith('polygon') || c.startsWith('matic')) return 'MATIC'
  if (c.startsWith('base')) return 'BASE'
  if (c.startsWith('arbitrum') || c.startsWith('arb')) return 'ARB'
  if (c.startsWith('optimism') || c.startsWith('op')) return 'OPTIMISM'
  if (c.startsWith('avalanche') || c.startsWith('avax')) return 'AVAX'
  if (c.startsWith('fantom') || c.startsWith('ftm')) return 'FTM'
  return c.toUpperCase().replace(/-mainnet$/, '')
}
