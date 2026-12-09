import assert from "node:assert/strict";
import { generateKeyPairSync, sign as signBytes } from "node:crypto";
import type { KeyObject } from "node:crypto";
import { test } from "node:test";
import { ChainError } from "../src/errors.ts";
import { encodeSshString, publicKeyAuthPayload, verifyPublicKeyAuth } from "../src/ssh-userauth.ts";
import type { SshSignatureAlgorithm } from "../src/ssh-userauth.ts";

const SESSION_ID = new Uint8Array(32).fill(0x5a);
const USER = "loveriver";
const SERVICE = "ssh-connection";

function blob(...parts: Uint8Array[]): Uint8Array {
  return new Uint8Array(Buffer.concat(parts.map((part) => Buffer.from(part))));
}

function signatureBlob(algorithm: string, signature: Uint8Array): Uint8Array {
  return blob(encodeSshString(Buffer.from(algorithm, "utf8")), encodeSshString(signature));
}

/** Fixture only: the verifier reads mpints but never writes one. */
function encodeSshMpint(magnitude: Uint8Array): Uint8Array {
  let start = 0;
  while (start < magnitude.length && magnitude[start] === 0x00) start += 1;

  const body = magnitude.subarray(start);
  if (body.length === 0) return encodeSshString(new Uint8Array());

  if ((body[0]! & 0x80) !== 0) {
    const padded = new Uint8Array(body.length + 1);
    padded.set(body, 1);
    return encodeSshString(padded);
  }
  return encodeSshString(body);
}

function rsaKey(): { privateKey: KeyObject; publicKeyBlob: Uint8Array } {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = publicKey.export({ format: "jwk" }) as { e: string; n: string };
  return {
    privateKey,
    publicKeyBlob: blob(
      encodeSshString(Buffer.from("ssh-rsa", "utf8")),
      encodeSshMpint(new Uint8Array(Buffer.from(jwk.e, "base64url"))),
      encodeSshMpint(new Uint8Array(Buffer.from(jwk.n, "base64url"))),
    ),
  };
}

function ed25519Key(): { privateKey: KeyObject; publicKeyBlob: Uint8Array } {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const spki = new Uint8Array(publicKey.export({ format: "der", type: "spki" }) as Buffer);
  return {
    privateKey,
    publicKeyBlob: blob(
      encodeSshString(Buffer.from("ssh-ed25519", "utf8")),
      encodeSshString(spki.subarray(spki.length - 32)),
    ),
  };
}

interface Attempt {
  signatureAlgorithm: SshSignatureAlgorithm;
  publicKeyAlgorithm: string;
  digest: string | null;
  sessionId?: Uint8Array;
}

function attempt(
  key: { privateKey: KeyObject; publicKeyBlob: Uint8Array },
  options: Attempt,
  signatureAlgorithmName = options.signatureAlgorithm,
) {
  const sessionId = options.sessionId ?? SESSION_ID;
  const payload = publicKeyAuthPayload({
    sessionId,
    user: USER,
    service: SERVICE,
    publicKeyAlgorithm: options.publicKeyAlgorithm,
    publicKeyBlob: key.publicKeyBlob,
  });
  const signature = new Uint8Array(
    signBytes(options.digest as never, payload, key.privateKey),
  );
  return {
    sessionId,
    user: USER,
    service: SERVICE,
    publicKeyAlgorithm: options.publicKeyAlgorithm,
    publicKeyBlob: key.publicKeyBlob,
    signatureBlob: signatureBlob(signatureAlgorithmName, signature),
    signatureAlgorithm: options.signatureAlgorithm,
  };
}

function rejection(run: () => void): ChainError {
  try {
    run();
  } catch (error) {
    assert.ok(error instanceof ChainError, `expected ChainError, got ${String(error)}`);
    return error;
  }
  throw new Error("expected the request to be rejected");
}

test("an RSA key advertised as ssh-rsa may sign with either SHA-2 algorithm", () => {
  const key = rsaKey();

  // The request names the key "ssh-rsa"; the signature names the SHA-2
  // algorithm that actually signed. RFC 8332 section 3.1 allows exactly this.
  for (const [algorithm, digest] of [
    ["rsa-sha2-256", "sha256"],
    ["rsa-sha2-512", "sha512"],
  ] as const) {
    assert.doesNotThrow(() =>
      verifyPublicKeyAuth(
        attempt(key, { signatureAlgorithm: algorithm, publicKeyAlgorithm: "ssh-rsa", digest }),
      ),
    );
    assert.doesNotThrow(() =>
      verifyPublicKeyAuth(
        attempt(key, { signatureAlgorithm: algorithm, publicKeyAlgorithm: algorithm, digest }),
      ),
    );
  }
});

test("a SHA-2 signature blob may not name ssh-rsa", () => {
  const key = rsaKey();

  // Signed with SHA-256 but labelled ssh-rsa: accepting this would let a client
  // claim the strong algorithm for a weak signature.
  const error = rejection(() =>
    verifyPublicKeyAuth(
      attempt(
        key,
        { signatureAlgorithm: "rsa-sha2-256", publicKeyAlgorithm: "ssh-rsa", digest: "sha256" },
        "ssh-rsa",
      ),
    ),
  );
  assert.equal(error.code, "algorithm_mismatch");
  assert.match(error.message, /ssh-rsa/);
});

test("a signature blob naming the other SHA-2 algorithm is rejected", () => {
  const key = rsaKey();
  const error = rejection(() =>
    verifyPublicKeyAuth(
      attempt(
        key,
        { signatureAlgorithm: "rsa-sha2-256", publicKeyAlgorithm: "rsa-sha2-256", digest: "sha512" },
        "rsa-sha2-512",
      ),
    ),
  );
  assert.equal(error.code, "algorithm_mismatch");
});

test("a SHA-2 request field must name the algorithm the signature names", () => {
  const key = rsaKey();

  // Advertised as rsa-sha2-512, signed with rsa-sha2-256. RFC 8332 section 3.2
  // requires the client to encode the same algorithm in both places.
  const error = rejection(() =>
    verifyPublicKeyAuth(
      attempt(key, { signatureAlgorithm: "rsa-sha2-256", publicKeyAlgorithm: "rsa-sha2-512", digest: "sha256" }),
    ),
  );
  assert.equal(error.code, "algorithm_mismatch");
  assert.match(error.message, /rsa-sha2-512/);
});

test("an ssh-rsa signature still verifies when that is what was negotiated", () => {
  const key = rsaKey();
  assert.doesNotThrow(() =>
    verifyPublicKeyAuth(
      attempt(key, { signatureAlgorithm: "ssh-rsa", publicKeyAlgorithm: "ssh-rsa", digest: "sha1" }),
    ),
  );
});

test("a tampered or replayed RSA signature is rejected", () => {
  const key = rsaKey();
  const request = attempt(key, {
    signatureAlgorithm: "rsa-sha2-256",
    publicKeyAlgorithm: "ssh-rsa",
    digest: "sha256",
  });
  const flipped = Uint8Array.from(request.signatureBlob);
  const last = flipped.length - 1;
  flipped[last] = flipped[last]! ^ 0xff;
  assert.equal(rejection(() => verifyPublicKeyAuth({ ...request, signatureBlob: flipped })).code, "bad_signature");

  // Same signature, different session identifier: the KEX hash binds it.
  const otherSession = new Uint8Array(32).fill(0x11);
  assert.equal(
    rejection(() => verifyPublicKeyAuth({ ...request, sessionId: otherSession })).code,
    "bad_signature",
  );
});

test("the public key algorithm field cannot name a key of another type", () => {
  const key = rsaKey();
  const error = rejection(() =>
    verifyPublicKeyAuth(
      attempt(key, { signatureAlgorithm: "rsa-sha2-256", publicKeyAlgorithm: "ssh-ed25519", digest: "sha256" }),
    ),
  );
  assert.equal(error.code, "bad_key");
});

test("ed25519 keys verify under their own algorithm only", () => {
  const key = ed25519Key();
  assert.doesNotThrow(() =>
    verifyPublicKeyAuth(
      attempt(key, { signatureAlgorithm: "ssh-ed25519", publicKeyAlgorithm: "ssh-ed25519", digest: null }),
    ),
  );

  const error = rejection(() =>
    verifyPublicKeyAuth(
      attempt(
        key,
        { signatureAlgorithm: "ssh-ed25519", publicKeyAlgorithm: "ssh-ed25519", digest: null },
        "rsa-sha2-256",
      ),
    ),
  );
  assert.equal(error.code, "algorithm_mismatch");
});

test("malformed blobs are refused", () => {
  const key = rsaKey();
  const request = attempt(key, {
    signatureAlgorithm: "rsa-sha2-256",
    publicKeyAlgorithm: "ssh-rsa",
    digest: "sha256",
  });

  const paddedKey = blob(request.publicKeyBlob, Uint8Array.of(0x00));
  assert.equal(
    rejection(() => verifyPublicKeyAuth({ ...request, publicKeyBlob: paddedKey })).code,
    "bad_ssh",
  );

  const truncated = request.signatureBlob.subarray(0, request.signatureBlob.length - 4);
  assert.equal(
    rejection(() => verifyPublicKeyAuth({ ...request, signatureBlob: truncated })).code,
    "bad_ssh",
  );
});

test("mpints are encoded in the shortest positive form", () => {
  assert.deepEqual([...(encodeSshMpint(new Uint8Array([0x00, 0x00, 0x80])))], [0, 0, 0, 2, 0x00, 0x80]);
  assert.deepEqual([...(encodeSshMpint(new Uint8Array([0x00, 0x7f])))], [0, 0, 0, 1, 0x7f]);
});
