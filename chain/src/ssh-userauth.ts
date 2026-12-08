/**
 * SSH publickey authentication.
 *
 * RFC 4252 puts the signature in its own blob: a signature algorithm name and
 * then the signature itself. RFC 8332 splits that name from the one carried by
 * the request. A request may advertise an RSA key as "ssh-rsa",
 * "rsa-sha2-256" or "rsa-sha2-512", but when the signature is made with a SHA-2
 * algorithm the name inside the signature blob MUST be that same algorithm and
 * never "ssh-rsa". The two names are not interchangeable: a client that signs
 * with SHA-1 could otherwise dress the signature up as SHA-256, and the server
 * would believe it had accepted the stronger algorithm. So the blob name is
 * checked against the algorithm the session negotiated before any
 * cryptographic work happens.
 *
 * There is no transport in this file: no key exchange, no packet framing, no
 * encryption. These functions take the fields a userauth request arrives with,
 * given the algorithm the session agreed on, and decide whether the signature
 * is good.
 */

import { createPublicKey, verify as verifySignature } from "node:crypto";
import { bytesToHex, concatBytes, verify as verifyEd25519 } from "./crypto.ts";
import { ChainError } from "./errors.ts";

const SSH_MSG_USERAUTH_REQUEST = 50;
const SSH_KEY_TYPE_RSA = "ssh-rsa";
const SSH_KEY_TYPE_ED25519 = "ssh-ed25519";

/** The public key algorithm names an RSA key may use, per RFC 8332 section 3.1. */
const RSA_KEY_ALGORITHMS = ["ssh-rsa", "rsa-sha2-256", "rsa-sha2-512"] as const;

/** Every signature algorithm this verifier understands. */
const SSH_SIGNATURE_ALGORITHMS = [...RSA_KEY_ALGORITHMS, SSH_KEY_TYPE_ED25519] as const;

export type SshSignatureAlgorithm = (typeof SSH_SIGNATURE_ALGORITHMS)[number];

function utf8(text: string): Uint8Array {
  return new Uint8Array(Buffer.from(text, "utf8"));
}

function ascii(bytes: Uint8Array, what: string): string {
  for (const byte of bytes) {
    if (byte > 0x7f) throw new ChainError(`ssh: ${what} is not ASCII`, "bad_ssh");
  }
  return Buffer.from(bytes).toString("latin1");
}

/** Encodes an SSH `string`: a uint32 length followed by the bytes. */
export function encodeSshString(value: Uint8Array): Uint8Array {
  const out = new Uint8Array(4 + value.length);
  new DataView(out.buffer, out.byteOffset, 4).setUint32(0, value.length);
  out.set(value, 4);
  return out;
}

interface SshField {
  value: Uint8Array;
  next: number;
}

function readSshString(bytes: Uint8Array, offset: number, what: string): SshField {
  if (offset + 4 > bytes.length) {
    throw new ChainError(`ssh: truncated ${what}`, "bad_ssh");
  }
  const length = new DataView(bytes.buffer, bytes.byteOffset + offset, 4).getUint32(0);
  const start = offset + 4;
  const end = start + length;
  if (end > bytes.length) {
    throw new ChainError(`ssh: ${what} runs past the end of the buffer`, "bad_ssh");
  }
  return { value: bytes.subarray(start, end), next: end };
}

/** Reads an mpint as an unsigned magnitude; SSH never needs a negative one here. */
function readSshMpint(bytes: Uint8Array, offset: number, what: string): { next: number; magnitude: Uint8Array } {
  const field = readSshString(bytes, offset, what);
  const value = field.value;
  if (value.length > 0 && (value[0]! & 0x80) !== 0) {
    throw new ChainError(`ssh: ${what} is negative`, "bad_key");
  }

  let start = 0;
  while (start < value.length && value[start] === 0x00) start += 1;
  if (start === value.length) throw new ChainError(`ssh: ${what} is zero`, "bad_key");

  return { next: field.next, magnitude: value.subarray(start) };
}

export interface SshPublicKeyAuthRequest {
  /** the session identifier from the key exchange, signed along with the request */
  sessionId: Uint8Array;
  /** user name field of the request */
  user: string;
  /** service name field, normally "ssh-connection" */
  service: string;
  /** the public key algorithm name field; may be any name the key type allows */
  publicKeyAlgorithm: string;
  /** the public key blob, beginning with the key type */
  publicKeyBlob: Uint8Array;
  /** the signature blob: a string naming the signature algorithm, then the signature */
  signatureBlob: Uint8Array;
  /** the signature algorithm the session negotiated; the blob must name this one */
  signatureAlgorithm: SshSignatureAlgorithm;
}

/** The bytes an SSH publickey request signs, per RFC 4252 section 7. */
export function publicKeyAuthPayload(
  request: Pick<SshPublicKeyAuthRequest, "sessionId" | "user" | "service" | "publicKeyAlgorithm" | "publicKeyBlob">,
): Uint8Array {
  return concatBytes(
    encodeSshString(request.sessionId),
    Uint8Array.of(SSH_MSG_USERAUTH_REQUEST),
    encodeSshString(utf8(request.user)),
    encodeSshString(utf8(request.service)),
    encodeSshString(utf8("publickey")),
    Uint8Array.of(0x01), // TRUE: this request carries a signature
    encodeSshString(utf8(request.publicKeyAlgorithm)),
    encodeSshString(request.publicKeyBlob),
  );
}

type ParsedPublicKey =
  | { type: typeof SSH_KEY_TYPE_ED25519; raw: Uint8Array }
  | { type: typeof SSH_KEY_TYPE_RSA; exponent: Uint8Array; modulus: Uint8Array };

function parsePublicKeyBlob(blob: Uint8Array): ParsedPublicKey {
  const type = readSshString(blob, 0, "public key type");
  const name = ascii(type.value, "public key type");

  if (name === SSH_KEY_TYPE_ED25519) {
    const key = readSshString(blob, type.next, "ed25519 public key");
    if (key.value.length !== 32) {
      throw new ChainError(`ssh: ed25519 public key is ${key.value.length} bytes, not 32`, "bad_key");
    }
    if (key.next !== blob.length) throw new ChainError("ssh: trailing bytes after the public key", "bad_ssh");
    return { type: SSH_KEY_TYPE_ED25519, raw: key.value };
  }

  if (name === SSH_KEY_TYPE_RSA) {
    const exponent = readSshMpint(blob, type.next, "RSA exponent");
    const modulus = readSshMpint(blob, exponent.next, "RSA modulus");
    if (modulus.next !== blob.length) throw new ChainError("ssh: trailing bytes after the public key", "bad_ssh");
    return { type: SSH_KEY_TYPE_RSA, exponent: exponent.magnitude, modulus: modulus.magnitude };
  }

  throw new ChainError(`ssh: unsupported public key type ${JSON.stringify(name)}`, "unsupported_algorithm");
}

interface ParsedSignature {
  algorithm: string;
  bytes: Uint8Array;
}

function parseSignatureBlob(blob: Uint8Array): ParsedSignature {
  const algorithm = readSshString(blob, 0, "signature algorithm");
  const signature = readSshString(blob, algorithm.next, "signature");
  if (signature.next !== blob.length) throw new ChainError("ssh: trailing bytes after the signature", "bad_ssh");
  return { algorithm: ascii(algorithm.value, "signature algorithm name"), bytes: signature.value };
}

/**
 * An RSA key can be advertised under any of the three RSA names, but nothing
 * else may name it, and an ed25519 key may only be advertised as ssh-ed25519.
 */
function checkPublicKeyAlgorithm(algorithm: string, keyType: ParsedPublicKey["type"]): void {
  const allowed: readonly string[] = keyType === SSH_KEY_TYPE_RSA ? RSA_KEY_ALGORITHMS : [SSH_KEY_TYPE_ED25519];
  if (!allowed.includes(algorithm)) {
    throw new ChainError(
      `ssh: public key algorithm ${JSON.stringify(algorithm)} cannot name a ${keyType} key`,
      "bad_key",
    );
  }
}

function rsaDigest(algorithm: string): string {
  switch (algorithm) {
    case "rsa-sha2-256":
      return "sha256";
    case "rsa-sha2-512":
      return "sha512";
    case "ssh-rsa":
      return "sha1";
    default:
      throw new ChainError(
        `ssh: ${JSON.stringify(algorithm)} is not an RSA signature algorithm`,
        "unsupported_algorithm",
      );
  }
}

/**
 * Verifies a signed publickey request. Throws ChainError on any failure, so the
 * caller can answer with the code rather than a bare rejection.
 */
export function verifyPublicKeyAuth(request: SshPublicKeyAuthRequest): void {
  const signature = parseSignatureBlob(request.signatureBlob);

  // The rule RFC 8332 turns on: the blob names the algorithm that signed, not
  // the name the request used to advertise the key.
  if (signature.algorithm !== request.signatureAlgorithm) {
    throw new ChainError(
      `ssh: signature blob names ${JSON.stringify(signature.algorithm)} but the session negotiated ${JSON.stringify(request.signatureAlgorithm)}`,
      "algorithm_mismatch",
    );
  }

  const key = parsePublicKeyBlob(request.publicKeyBlob);
  checkPublicKeyAlgorithm(request.publicKeyAlgorithm, key.type);

  // RFC 8332 section 3.2: a request that advertises a SHA-2 algorithm must
  // carry a signature naming that same one. "ssh-rsa" in this field says
  // nothing about the hash, so it stays allowed and the signature decides.
  if (
    request.publicKeyAlgorithm !== SSH_KEY_TYPE_RSA &&
    request.publicKeyAlgorithm !== request.signatureAlgorithm
  ) {
    throw new ChainError(
      `ssh: request names ${JSON.stringify(request.publicKeyAlgorithm)} but the signature names ${JSON.stringify(request.signatureAlgorithm)}`,
      "algorithm_mismatch",
    );
  }

  const payload = publicKeyAuthPayload(request);

  if (key.type === SSH_KEY_TYPE_ED25519) {
    if (request.signatureAlgorithm !== SSH_KEY_TYPE_ED25519) {
      throw new ChainError(
        `ssh: ${JSON.stringify(request.signatureAlgorithm)} cannot sign for an ed25519 key`,
        "algorithm_mismatch",
      );
    }
    if (!verifyEd25519(bytesToHex(key.raw), payload, bytesToHex(signature.bytes))) {
      throw new ChainError("ssh: publickey signature does not verify", "bad_signature");
    }
    return;
  }

  const keyObject = createPublicKey({
    key: {
      kty: "RSA",
      n: Buffer.from(key.modulus).toString("base64url"),
      e: Buffer.from(key.exponent).toString("base64url"),
    },
    format: "jwk",
  });

  // RSA keys verify with PKCS#1 v1.5 padding, which is what ssh-rsa and the two
  // rsa-sha2 algorithms use.
  if (!verifySignature(rsaDigest(request.signatureAlgorithm), payload, keyObject, signature.bytes)) {
    throw new ChainError("ssh: publickey signature does not verify", "bad_signature");
  }
}
