import { secp256k1 } from '@noble/curves/secp256k1.js'
import sha3 from 'js-sha3'
const keccak256 = sha3.keccak256

function hexToBytes(hex) {
  const clean = hex.startsWith('0x') ? hex.slice(2) : hex
  const bytes = new Uint8Array(clean.length / 2)
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16)
  }
  return bytes
}

export function deriveAddress(privateKeyHex) {
  const privBytes = hexToBytes(privateKeyHex)
  const pub = secp256k1.getPublicKey(privBytes, false)
  const xy = pub.slice(1)
  // keccak256 expects Uint8Array or string; pass bytes via Buffer
  const hash = keccak256(Buffer.from(xy))
  return '0x' + hash.slice(-40)
}

export function randomPrivateKey() {
  const bytes = new Uint8Array(32)
  crypto.getRandomValues(bytes)
  return Array.from(bytes).map((b) => b.toString(16).padStart(2, '0')).join('')
}
