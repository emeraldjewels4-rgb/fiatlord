// Place small random amounts of NIGHTOWL into random user wallets.
// Uses the node's /api/faucet endpoint, so FAUCET_PRIVATE_KEY must be set.
//
// Run: node scripts/place-currency.mjs --count 20 --max 0.5 --rpc http://127.0.0.1:8545
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

function flag(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? fallback : process.argv[i + 1];
}

const rpc = flag("rpc", "http://127.0.0.1:8545");
const count = Number(flag("count", "10"));
const maxWhole = Number(flag("max", "0.5"));

const walletDir = flag("dir", "keys/generated/users");
let addresses = [];
try {
  addresses = readdirSync(walletDir)
    .filter((f) => f.endsWith(".json"))
    .map((f) => JSON.parse(readFileSync(join(walletDir, f), "utf8")).address)
    .filter(Boolean);
} catch (e) {
  console.error("cannot read wallets:", e.message);
  process.exit(1);
}
if (addresses.length === 0) {
  console.error("no user wallets found in", walletDir);
  process.exit(1);
}

function pick() { return addresses[Math.floor(Math.random() * addresses.length)]; }
function amount() {
  const units = Math.floor(Math.random() * (maxWhole * 1e8 + 1));
  return String(units < 1000 ? 1000 : units); // at least 0.00001 NIGHTOWL
}

let ok = 0;
for (let i = 0; i < count; i++) {
  const to = pick();
  const amt = amount();
  try {
    const res = await fetch(rpc + "/api/faucet", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ address: to, amount: amt }),
    });
    const data = await res.json();
    if (data.accepted) { ok++; console.log(`placed ${amt} -> ${to} (${data.hash})`); }
    else console.error("rejected:", data);
  } catch (e) {
    console.error("error:", e.message);
  }
}
console.log(`done: ${ok}/${count} placements`);
