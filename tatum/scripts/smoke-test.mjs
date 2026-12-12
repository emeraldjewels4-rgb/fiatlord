#!/usr/bin/env mjs
/* On-chain smoke test for Tatum API integration.
   Requires TATUM_API_KEY to be set.
   Usage: TATUM_API_KEY=<key> bun scripts/smoke-test.mjs
*/
import { tatumFetch } from '../server/tatum-client.mjs'

async function main() {
  console.log('Tatum on-chain smoke test')
  console.log('=' .repeat(40))

  const apiKey = process.env.TATUM_API_KEY
  if (!apiKey) {
    console.error('Error: TATUM_API_KEY is required')
    process.exit(1)
  }

  // Test 1: Check API connectivity
  console.log('Test 1: API connectivity...')
  try {
    const resp = await tatumFetch('/v3/ethereum/account/balance/0x0000000000000000000000000000000000000000')
    if (resp.ok) {
      const data = await resp.json()
      console.log('  PASS: API responded with balance:', data.balance || '0')
    } else {
      const body = await resp.json().catch(() => ({}))
      console.log('  FAIL: API returned', resp.status, body.message || '')
    }
  } catch (e) {
    console.log('  FAIL:', e.message)
  }

  // Test 2: Check RPC gateway
  console.log('Test 2: RPC gateway...')
  try {
    const resp = await tatumFetch('/v3/blockchain/rpc/ethereum', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'eth_blockNumber', params: [], id: 1 }),
    })
    if (resp.ok) {
      const data = await resp.json()
      console.log('  PASS: RPC responded with block:', data.result || 'unknown')
    } else {
      console.log('  FAIL: RPC returned', resp.status)
    }
  } catch (e) {
    console.log('  FAIL:', e.message)
  }

  console.log()
  console.log('Smoke test complete.')
}

main().catch((e) => {
  console.error('Fatal error:', e.message)
  process.exit(1)
})