import elliptic from "elliptic";
import { createHash } from "node:crypto";

const ec = new elliptic.ec("secp256k1");
const key = ec.genKeyPair();
const message = "fusion + bun + elliptic";
const digest = createHash("sha256").update(message).digest();
const signature = key.sign(digest);
const verified = key.verify(digest, signature);

console.log("message:", message);
console.log("public key:", key.getPublic("hex"));
console.log("verified:", verified);

if (!verified) {
  process.exit(1);
}
