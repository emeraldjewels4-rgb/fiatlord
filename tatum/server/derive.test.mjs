import { test, expect } from 'bun:test'
import { deriveAddress } from './derive.mjs'

test('keccak256 derivation matches known address for private key 1', () => {
  const addr = deriveAddress('0000000000000000000000000000000000000000000000000000000000000001')
  expect(addr.toLowerCase()).toBe('0x7e5f4552091a69125d5dfcb7b8c2659029395bdf')
})
