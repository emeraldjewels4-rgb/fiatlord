// secp256k1 key derivation for ZipChain prize wallets, in plain JavaScript.
//
// Why this is here at all: a prize is a private key handed to whoever mined the
// block, and it is only worth anything if importing that key elsewhere lands on
// the address the node credited. That needs the real curve and the real keccak —
// hashing the key with SHA-256 produces a 0x-shaped string that no wallet can
// spend from.
//
// WebCrypto cannot do either half on Workers: it supports ECDSA over P-256 and
// P-384, not secp256k1, and `SHA3-256` is not `keccak-256` (they differ in the
// one padding byte, and Ethereum uses the pre-standard keccak). So both are
// implemented here — no dependencies, because the worker ships as plain ESM
// modules with no bundler.
//
// The vectors in `test/secp256k1.check.mjs` are the same ones the PHP node
// checks in `lib/secp256k1.check.php`, so the two implementations are held to
// one answer rather than two plausible ones.

/* ------------------------------------------------------------------ keccak */

const MASK_64 = (1n << 64n) - 1n;

/** Rotation offsets, r[x + 5y]. */
const ROTATION = [
  0n, 1n, 62n, 28n, 27n,
  36n, 44n, 6n, 55n, 20n,
  3n, 10n, 43n, 25n, 39n,
  41n, 45n, 15n, 21n, 8n,
  18n, 2n, 61n, 56n, 14n,
];

const ROUND_CONSTANTS = [
  0x0000000000000001n, 0x0000000000008082n, 0x800000000000808an, 0x8000000080008000n,
  0x000000000000808bn, 0x0000000080000001n, 0x8000000080008081n, 0x8000000000008009n,
  0x000000000000008an, 0x0000000000000088n, 0x0000000080008009n, 0x000000008000000an,
  0x000000008000808bn, 0x800000000000008bn, 0x8000000000008089n, 0x8000000000008003n,
  0x8000000000008002n, 0x8000000000000080n, 0x000000000000800an, 0x800000008000000an,
  0x8000000080008081n, 0x8000000000008080n, 0x0000000080000001n, 0x8000000080008008n,
];

function rotl(value, shift) {
  if (shift === 0n) return value;
  return ((value << shift) | (value >> (64n - shift))) & MASK_64;
}

/** Keccak-f[1600] on 25 lanes, in place. Lane i is state[x + 5y]. */
function permute(state) {
  const scratch = new Array(25).fill(0n);
  for (let round = 0; round < 24; round += 1) {
    // theta
    const column = new Array(5);
    for (let x = 0; x < 5; x += 1) {
      column[x] = state[x] ^ state[x + 5] ^ state[x + 10] ^ state[x + 15] ^ state[x + 20];
    }
    for (let x = 0; x < 5; x += 1) {
      const d = column[(x + 4) % 5] ^ rotl(column[(x + 1) % 5], 1n);
      for (let y = 0; y < 5; y += 1) state[x + 5 * y] ^= d;
    }

    // rho and pi together: B[y][2x + 3y] = rot(A[x][y], r[x][y])
    for (let x = 0; x < 5; x += 1) {
      for (let y = 0; y < 5; y += 1) {
        scratch[y + 5 * ((2 * x + 3 * y) % 5)] = rotl(state[x + 5 * y], ROTATION[x + 5 * y]);
      }
    }

    // chi
    for (let x = 0; x < 5; x += 1) {
      for (let y = 0; y < 5; y += 1) {
        const a = scratch[x + 5 * y];
        const b = scratch[(x + 1) % 5 + 5 * y];
        const c = scratch[(x + 2) % 5 + 5 * y];
        state[x + 5 * y] = a ^ (~b & MASK_64 & c);
      }
    }

    // iota
    state[0] ^= ROUND_CONSTANTS[round];
  }
}

/**
 * keccak-256 of a byte array. The padding byte is 0x01 — SHA3-256 would use
 * 0x06, and a single wrong byte there produces a whole different address.
 */
export function keccak256(bytes) {
  const rate = 136; // 1088-bit rate for a 256-bit output
  const input = Uint8Array.from(bytes);
  const padded = new Uint8Array(Math.ceil((input.length + 1) / rate) * rate);
  padded.set(input);
  padded[input.length] ^= 0x01;
  padded[padded.length - 1] ^= 0x80;

  const state = new Array(25).fill(0n);
  for (let offset = 0; offset < padded.length; offset += rate) {
    for (let lane = 0; lane < rate / 8; lane += 1) {
      let value = 0n;
      for (let byte = 7; byte >= 0; byte -= 1) {
        value = (value << 8n) | BigInt(padded[offset + lane * 8 + byte]);
      }
      state[lane] ^= value;
    }
    permute(state);
  }

  const out = new Uint8Array(32);
  for (let lane = 0; lane < 4; lane += 1) {
    let value = state[lane];
    for (let byte = 0; byte < 8; byte += 1) {
      out[lane * 8 + byte] = Number(value & 0xffn);
      value >>= 8n;
    }
  }
  return out;
}

/* --------------------------------------------------------------- the curve */

// y^2 = x^3 + 7 over F_p
const P = 0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2fn;
// the order of G
const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const GX = 0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798n;
const GY = 0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8n;

const mod = (value) => ((value % P) + P) % P;

/**
 * Inverse modulo any number, not just the field prime.
 *
 * The distinction matters: point arithmetic inverts mod p, while a signature
 * inverts k and r mod n, the order of the group. Using the field inverse in the
 * signature produced a valid-looking (r, s) that recovered to an unrelated
 * address — every part of it on the curve, and none of it the signer.
 */
function invertMod(value, modulus) {
  let a = ((value % modulus) + modulus) % modulus;
  if (a === 0n) throw new Error('cannot invert zero');
  let b = modulus;
  let [x0, x1] = [1n, 0n];
  while (b !== 0n) {
    const q = a / b;
    [a, b] = [b, a - q * b];
    [x0, x1] = [x1, x0 - q * x1];
  }
  return ((x0 % modulus) + modulus) % modulus;
}

/** Inverse in the field — one per point addition. */
function invert(value) {
  return invertMod(value, P);
}

/** Affine point addition; `null` is the point at infinity. */
function add(p, q) {
  if (p === null) return q;
  if (q === null) return p;
  if (p.x === q.x) {
    if (mod(p.y + q.y) === 0n) return null; // p == -q
    // doubling: slope = 3x^2 / 2y
    const slope = mod(3n * p.x * p.x) * invert(2n * p.y);
    const x = mod(slope * slope - 2n * p.x);
    return { x, y: mod(slope * (p.x - x) - p.y) };
  }
  const slope = mod(q.y - p.y) * invert(q.x - p.x);
  const x = mod(slope * slope - p.x - q.x);
  return { x, y: mod(slope * (p.x - x) - p.y) };
}

/** k * point by double-and-add. k is a 256-bit scalar. */
function multiply(k, point) {
  let result = null;
  let addend = point;
  let scalar = k;
  while (scalar > 0n) {
    if (scalar & 1n) result = add(result, addend);
    addend = add(addend, addend);
    scalar >>= 1n;
  }
  return result;
}

const hex64 = (value) => value.toString(16).padStart(64, '0');

function bytesToHex(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) out += bytes[i].toString(16).padStart(2, '0');
  return out;
}

function hexToBytes(hex) {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i += 1) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/** Modular exponentiation, for the square root below. */
function modPow(base, exponent, modulus) {
  let result = 1n;
  let b = mod(base);
  let e = exponent;
  while (e > 0n) {
    if (e & 1n) result = (result * b) % modulus;
    b = (b * b) % modulus;
    e >>= 1n;
  }
  return result;
}

/** A square root mod p. p % 4 === 3, so y = x^((p+1)/4) is the one that works. */
function sqrtMod(value) {
  const root = modPow(value, (P + 1n) / 4n, P);
  if (mod(root * root) !== mod(value)) throw new Error('that x is not on the curve');
  return root;
}

/* --------------------------------------------------------------- the wallet */

/**
 * A private key to the pair every EVM wallet would derive from it.
 *
 * `private_key` is the lower-case hex the caller passed in (minus any `0x`), so
 * it round-trips — including its leading zeros. The address is keccak-256 of the
 * uncompressed public key's X||Y, last 20 bytes, which is the same rule the PHP
 * node follows.
 */
export function deriveKeypair(privateKeyHex) {
  const trimmed = String(privateKeyHex).toLowerCase();
  const hex = trimmed.slice(0, 2) === '0x' ? trimmed.slice(2) : trimmed;
  if (!/^[0-9a-f]{64}$/.test(hex)) {
    throw new Error('a private key is 32 bytes of hex');
  }
  const scalar = BigInt(`0x${hex}`);
  if (scalar <= 0n || scalar >= N) throw new Error('private key outside [1, n-1]');

  const point = multiply(scalar, { x: GX, y: GY });
  if (point === null) throw new Error('private key produced the point at infinity');

  const publicKey = `04${hex64(point.x)}${hex64(point.y)}`;
  const hash = keccak256(hexToBytes(publicKey.slice(2)));
  return {
    private_key: hex,
    public_key: publicKey,
    address: `0x${bytesToHex(hash).slice(24)}`,
  };
}

/**
 * A fresh key from 32 random bytes.
 *
 * The draw is retried when it lands outside [1, n-1] — probability about 2^-128,
 * but assuming it cannot happen is exactly the kind of assumption that ships a
 * broken prize once in a lifetime of blocks.
 */
/**
 * EIP-191: what `personal_sign` hashes. Signing this is what makes the
 * signature verifiable by any wallet's "sign message" without a chain id.
 */
export function personalDigest(message) {
  const text = String(message);
  return keccak256(utf8(`\x19Ethereum Signed Message:\n${utf8(text).length}${text}`));
}

function utf8(text) {
  return new TextEncoder().encode(text);
}

function splitSignature(signatureHex) {
  const hex = String(signatureHex).toLowerCase().replace(/^0x/, '');
  if (!/^[0-9a-f]{130}$/.test(hex)) throw new Error('a signature is 65 bytes of hex');
  const r = BigInt(`0x${hex.slice(0, 64)}`);
  const s = BigInt(`0x${hex.slice(64, 128)}`);
  const v = parseInt(hex.slice(128, 130), 16);
  return { r, s, v: v >= 27 ? v - 27 : v };
}

/**
 * The address that produced a signature over a 32-byte digest.
 *
 * This is `ecrecover`: R is one of the two curve points with x = r, so y comes
 * from a square root and its parity from the recovery byte. Q = r⁻¹(sR − eG),
 * and the address is keccak-256 of Q's coordinates.
 */
export function recoverAddress(digestHex, signatureHex) {
  const { r, s, v } = splitSignature(signatureHex);
  if (r <= 0n || r >= N || s <= 0n || s >= N) throw new Error('signature out of range');
  if (v !== 0 && v !== 1) throw new Error('bad recovery byte');

  const x = r;
  const alpha = mod(x * x * x + 7n);
  let y = sqrtMod(alpha);
  if ((y & 1n) !== BigInt(v)) y = mod(-y);

  const e = BigInt(`0x${String(digestHex).replace(/^0x/, '')}`);
  const rInv = invertMod(r, N);
  // u1 and u2 are scalars, so they reduce mod n — reducing them mod p (as a
  // field element) recovers a perfectly valid point that belongs to nobody.
  const u1 = (((-e * rInv) % N) + N) % N;
  const u2 = (((s * rInv) % N) + N) % N;
  const point = add(multiply(u1, { x: GX, y: GY }), multiply(u2, { x, y }));
  if (point === null) throw new Error('signature recovers the point at infinity');

  const hash = keccak256(hexToBytes(`${hex64(point.x)}${hex64(point.y)}`));
  return `0x${bytesToHex(hash).slice(24)}`;
}

/**
 * Sign a digest with a private key. Used by the checks and by the app when a
 * prize key has to authorise a transfer.
 *
 * k is drawn fresh per signature and s is normalised to the lower half of the
 * order, which is what every wallet and every verifier expects (EIP-2).
 */
export function signDigest(digestHex, privateKeyHex, randomBytes) {
  const key = String(privateKeyHex).toLowerCase().replace(/^0x/, '');
  if (!/^[0-9a-f]{64}$/.test(key)) throw new Error('a private key is 32 bytes of hex');
  const d = BigInt(`0x${key}`);
  if (d <= 0n || d >= N) throw new Error('private key outside [1, n-1]');
  const e = BigInt(`0x${String(digestHex).replace(/^0x/, '')}`);
  const draw = randomBytes ?? (() => crypto.getRandomValues(new Uint8Array(32)));

  for (let attempt = 0; attempt < 16; attempt += 1) {
    const k = BigInt(`0x${bytesToHex(draw())}`) % N;
    if (k === 0n) continue;
    const point = multiply(k, { x: GX, y: GY });
    if (point === null) continue;
    const r = mod(point.x) % N;
    if (r === 0n) continue;
    const knv = invertMod(k, N);
    let s = (((knv * (((e + r * d) % N) + N)) % N) + N) % N;
    if (s === 0n) continue;
    let v = Number(point.y & 1n);
    if (s > N / 2n) {
      s = N - s;
      v ^= 1;
    }
    return `${r.toString(16).padStart(64, '0')}${s.toString(16).padStart(64, '0')}${v.toString(16).padStart(2, '0')}`;
  }
  throw new Error('could not draw a usable nonce');
}

export { P as CURVE_P, N as CURVE_N };

export function randomKeypair(randomBytes) {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const bytes = randomBytes();
    const hex = bytesToHex(bytes);
    try {
      return deriveKeypair(hex);
    } catch {
      continue;
    }
  }
  throw new Error('could not draw a private key in range');
}
