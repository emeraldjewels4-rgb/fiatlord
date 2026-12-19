// Fill the user wallets from the admin wallets, 50 wallets per block.
//
// Coins can only come from block rewards. One mining wallet mines every block
// and supplies refills. When an admin is empty, the mining wallet sends it a
// refill; the admin then pays its share of the batch. Admins take turns in
// order, and each batch of 50 sends lands in one block, so the order is easy to
// follow. Refills are constant and continuous: rewards never halve. An empty
// wallet requests a 0.00001 second wait; Node's timer floor makes the real wait
// 1 ms before it is topped up to its maximum target. Pass --cap to enforce a
// supply cap as well.
//
// Run: node scripts/fill-wallets.mjs --per-wallet 0.1 --batch 50
import {
  fillWallets,
  formatUnits,
  REFILL_TIMER_MS,
  UNIT,
} from "../src/fill-wallets.ts";

function flag(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? fallback : process.argv[index + 1];
}

function units(value) {
  const [whole, fraction = ""] = String(value).split(".");
  if (fraction.length > 8) throw new Error(`${value} has more than 8 decimals`);
  return BigInt(whole) * UNIT + BigInt(fraction.padEnd(8, "0"));
}

const capValue = flag("cap", undefined);
const cap = capValue === undefined ? undefined : units(capValue);
const perWallet = units(flag("per-wallet", "0.1"));
const batchSize = Number(flag("batch", "50"));
const userCount = Number(flag("users", "999"));
const adminCount = Number(flag("admins", "9"));
const walletDir = flag("dir", "keys/generated");
const dataDir = flag("data", undefined);

console.log(`cap       ${cap === undefined ? "unlimited" : `${formatUnits(cap)} NIGHTOWL`}`);
console.log(`reward    1 NIGHTOWL per block, no halving`);
console.log(`refill    empty wallets wait ${REFILL_TIMER_MS / 1000} seconds (Node timer floor), then top up to maximum`);
console.log(`users     ${userCount}, ${formatUnits(perWallet)} NIGHTOWL each`);
console.log(`batch     ${batchSize} user wallets per block\n`);

let result;
try {
  result = await fillWallets({
    ...(cap === undefined ? {} : { cap }),
    perWallet,
    batchSize,
    userCount,
    adminCount,
    walletDir,
    ...(dataDir === undefined ? {} : { dataDir }),
    log: (line) => console.log(line),
  });
} catch (error) {
  console.error(`\nstopped: ${error.message}`);
  process.exit(1);
}

console.log(`\nfilled    ${result.filled}/${result.users.length} user wallets`);
console.log(`refills   ${result.refills}`);
console.log(`blocks    ${result.blocks} mined`);
console.log(
  cap === undefined
    ? `supply    ${formatUnits(result.supply)} NIGHTOWL (no cap)`
    : `supply    ${formatUnits(result.supply)} of ${formatUnits(cap)} NIGHTOWL`,
);
console.log(`cap wallet ${formatUnits(result.capWalletBalance)} NIGHTOWL`);
for (const [index, admin] of result.admins.entries()) {
  console.log(`admin     ${admin.label} ${formatUnits(result.adminBalances[index] ?? 0n)} NIGHTOWL`);
}
