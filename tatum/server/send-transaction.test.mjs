import { test, expect, beforeAll, afterAll } from 'bun:test'

process.env.TATUM_API_KEY = 'testkey123'

const { sendTransaction } = await import('./tatum-client.mjs')

const CASES = [
  { chain: 'ethereum-mainnet', path: '/v3/ethereum/transaction', currency: 'ETH' },
  { chain: 'eth', path: '/v3/ethereum/transaction', currency: 'ETH' },
  { chain: 'bsc-mainnet', path: '/v3/bsc/transaction', currency: 'BSC' },
  { chain: 'polygon-mainnet', path: '/v3/polygon/transaction', currency: 'MATIC' },
  { chain: 'base-mainnet', path: '/v3/base/transaction', currency: 'ETH_BASE' },
  { chain: 'arb-one-mainnet', path: '/v3/arb/transaction', currency: 'ETH_ARB' },
  { chain: 'arbitrum-mainnet', path: '/v3/arb/transaction', currency: 'ETH_ARB' },
  { chain: 'optimism-mainnet', path: '/v3/optimism/transaction', currency: 'ETH_OP' },
  { chain: 'avalanche-mainnet', path: '/v3/avalanche/transaction', currency: 'AVAX' },
  { chain: 'fantom-mainnet', path: '/v3/fantom/transaction', currency: 'FTM' },
  { chain: 'celo-mainnet', path: '/v3/celo/transaction', currency: 'CELO' },
]

for (const c of CASES) {
  test(`sendTransaction routes ${c.chain} to ${c.path} with currency ${c.currency}`, async () => {
    let capturedUrl = null
    let capturedBody = null
    const originalFetch = globalThis.fetch
    globalThis.fetch = async (url, init) => {
      capturedUrl = String(url)
      capturedBody = JSON.parse(init.body)
      return new Response(JSON.stringify({ txId: '0xabc123' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }
    try {
      const txId = await sendTransaction(c.chain, '0x' + '1'.repeat(40), 0.01, '0xkey')
      expect(txId).toBe('0xabc123')
      expect(capturedUrl).toContain(c.path)
      expect(capturedBody.currency).toBe(c.currency)
      expect(capturedBody.to).toBe('0x' + '1'.repeat(40))
      expect(capturedBody.amount).toBe('0.01')
      expect(capturedBody.fromPrivateKey).toBe('0xkey')
    } finally {
      globalThis.fetch = originalFetch
    }
  })
}

test('sendTransaction throws for an unsupported chain', async () => {
  await expect(sendTransaction('solana-mainnet', '0x' + '1'.repeat(40), 0.01, '0xkey')).rejects.toThrow()
})

test('sendTransaction propagates a non-2xx response', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => new Response('boom', { status: 500 })
  try {
    await expect(sendTransaction('bsc-mainnet', '0x' + '1'.repeat(40), 0.01, '0xkey')).rejects.toThrow()
  } finally {
    globalThis.fetch = originalFetch
  }
})
