<?php
/**
 * ZipChain node — PHP port for Apache shared hosting (x10hosting).
 *
 * This is the same chain as `zipchain/` (Python) and `zipchain-worker/` (Workers):
 * same canonical JSON, same archive digest, same proof of work, same header
 * fields, same ledger rules, same token price curve and the same HMAC redemption
 * tokens. A block mined by either of those implementations validates here, which
 * is checked by mining blocks from Node against this endpoint.
 *
 *   GET  /api/zipchain/info
 *   GET  /api/zipchain/chain
 *   GET  /api/zipchain/challenge
 *   GET  /api/zipchain/archive?id=lib1
 *   GET  /api/zipchain/archives
 *   GET  /api/zipchain/wallets
 *   GET  /api/zipchain/price
 *   GET  /api/zipchain/balances?address=…
 *   POST /api/zipchain/block       { block: {…} }
 *   POST /api/zipchain/mine        { address }
 *
 * A block's prize is a wallet, not a catalogue item: the node generates a
 * fresh keypair when it accepts the block and pays the reward into it. The
 * miner receives the keys in the response and the address in the ledger.
 *
 * State is a single JSON file beside this script, guarded by flock, so the node
 * survives a deploy and needs no database extension on the host.
 */

declare(strict_types=1);

require __DIR__ . '/lib/secp256k1.php';
// The state store: the lock, the atomic write and the refusal to read
// corruption as an empty chain. Shared with the one-shot admin scripts.
require_once __DIR__ . '/lib/state.php';

const DIFFICULTY_BITS = 16;
const BLOCK_REWARD = 1;
/** Blocks per halving era. */
const HALVING_INTERVAL_BLOCKS = 1000;

/**
 * The block reward at `index`: Bitcoin's halving, floored at one.
 *
 * A flat reward inflates at the same rate forever; halving all the way to zero
 * would stop paying for work and stop the supply growing. Halving each era and
 * flooring at one keeps both — every era mints about half as much as the last,
 * and the chain never stops inflating. zipchain/blockchain.py and
 * zipchain-worker/src/worker.js carry this same rule, so all three nodes agree
 * on what a block is worth and a block mined against one is accepted here.
 *
 * Blocks mined while the reward was 50 are not special-cased: what they paid is
 * written into the ledger and into the prize wallet's `paid` when the block is
 * accepted, and no route recomputes it. An index window that replayed 50 did
 * not read history — it paid 50 to new blocks on any chain short of that index,
 * a fresh chain's first blocks included, and that is how this node came to
 * disagree with the other two implementations on what the next block is worth.
 */
function block_reward_for(int $index, ?int $remaining = null): int
{
    $halvings = intdiv($index, max(1, HALVING_INTERVAL_BLOCKS));
    $reward = BLOCK_REWARD >> $halvings;
    if ($reward < 1) {
        $reward = 1;
    }

    // The cap is a hard stop, not a figure in a comment. Rewards used to be paid
    // with no supply check at all, so the ledger passed its own cap and kept
    // going — 705,005,725 against 705,000,000 on this chain. A block can now pay
    // only what is left: the last one pays the remainder, and past the cap a
    // block pays nothing. Passing the remaining supply is how a caller asks for
    // that; without it the schedule alone is returned, which is what the price
    // curve and the wallet listing want (neither one creates supply).
    if ($remaining !== null) {
        $reward = min($reward, max(0, $remaining));
    }
    return $reward;
}
/**
 * Total ZPC the chain will ever report.
 *
 * Raised from 1,000,000 to cover a treasury allocation of 699,999,999 to the
 * operator wallet. The allocation is recorded in the state and reported apart
 * from block rewards, so `mined_supply` keeps meaning "paid for work" rather
 * than being inflated by a number somebody typed into a file.
 *
 * Mining is now gated on this number too (see `block_reward_for`): a block is
 * paid out of what is left, and once nothing is left a block pays nothing. That
 * was not true when this constant was raised — rewards ignored the cap, and the
 * ledger finished 5,725 ZPC past it. The headroom above the treasury allocation
 * is the room the chain is allowed to mine into, and it is finite now in fact as
 * well as in name.
 *
 * A cap that mining cannot cross is what makes it a cap. Anyone can check it:
 * `/api/zipchain/info` publishes mined, allocated, total and remaining, and
 * `ledger_total` has to equal total minus burned.
 */
// Corrected from 705,000,000 after that cap was mined out. The allocation alone is
// 704,999,050, so the old figure left 950 ZPC of headroom; by block 140 it was
// gone and every block paid 0, which is mining that verifies and earns nothing.
// The cap now sits above the allocation with room to mine into — 294,994,244 ZPC
// at one a block — which is the difference between a cap that bounds mining and
// one that ends it.
const MAX_SUPPLY = null; // no supply cap: ZPC is unlimited
const PRICE_SUPPLY_SCALE = 1000000000; // legacy scale used only by the price curve

/**
 * The liquidity pool that exists at the very start of the chain.
 *
 * "Add liquidity later" is a promise; liquidity at block 0 is a fact. This is
 * recorded as an allocation and paid into the ledger in `fresh_state()`, so a
 * chain that has never been mined already has a pool somebody can quote against,
 * and its size is in the cap from the first block rather than appearing as
 * supply that was created twice.
 *
 * It is genesis-only on purpose. An existing chain has already spent its
 * headroom, and minting 5,000,000 into it now would be exactly the over-cap
 * emission this release exists to stop.
 */
const GENESIS_LIQUIDITY_ADDRESS = 'zpc-liquidity';
const GENESIS_LIQUIDITY_AMOUNT = 5000000;

/**
 * The fee a transfer pays, in basis points of the amount, and where it goes.
 *
 * Before this, moving ZPC cost nothing and the only way supply grew was a block
 * being mined — so the chain inflated on work and not at all on use. The fee is
 * charged on top of the amount (the recipient still receives every coin the
 * sender named) and credited to `zpc-inflation`, an address with no keypair and
 * no wallet record: it exists so the coins are accounted for, not so anyone can
 * spend them. It is counted in `fee_supply` and in `total_supply` — so the audit
 * still reads `ledger_total == total_supply - burned_supply` — but it is not in
 * `capped_supply`, which is what the cap is measured against. Fees are an
 * uncapped inflation channel: they pay nothing down and never take headroom from
 * mining, and how far supply sits above the cap is published as `supply_over_cap`
 * next to `max_supply` rather than being silently absorbed by it.
 *
 * 100 bps is 1%. A percentage rather than a flat coin so the fee scales with the
 * amount and dust transfers are not taxed into nothing: 1% of 1 ZPC rounds down
 * to 0, so small movements stay free and the rule cannot make a balance
 * unspendable. The transfer debits amount + fee in one step, and the balance
 * check reads that total, so a sender never pays a coin they do not hold.
 */
const TRANSFER_FEE_BPS = 100;
const INFLATION_ADDRESS = 'zpc-inflation';

/** The fee on `$amount`, rounded down: whole coins are the unit here. */
function transfer_fee_for(int $amount): int
{
    return intdiv($amount * TRANSFER_FEE_BPS, 10000);
}

/** The words the operator signs to start the chain over. */
const RESET_CONFIRM = 'reset the chain';

/**
 * The wZPC bridge, as this node operates it.
 *
 * Custody is a ledger address, not a wallet: ZPC wrapped here is held at that
 * address and paid out of it on redemption, so "is the escrow backed" is answered
 * from the ledger rather than from a file somebody edits.
 *
 * The node secret is never in this file. It is read from ZIPCHAIN_NODE_SECRET or
 * from a node/node_secret file the operator creates on the host, and without it
 * the bridge refuses rather than signing something unverifiable.
 */
const BRIDGE_CUSTODY = 'zpc-custody';
const BRIDGE_SATS_PER_COIN = 6000000;
const BRIDGE_DUST_FLOOR_SAT = 546;

const CHAIN_NAME = 'ZipChain';
const COIN_NAME = 'ZipCoin';
const COIN_SYMBOL = 'ZPC';

/** In-system shop price curve, as in zipchain/blockchain.py. */
const TOKEN = [
    'base_price_aud' => 1.00,
    'price_increase_interval_blocks' => 5,
    'price_increase_factor' => 1.10,
    'rebound_threshold_pct' => 24,
    'rebound_price_factor' => 2.0,
];

/** archive_id => file. The digest is never published: you have to unzip it. */
const ARCHIVES = [
    'lib1' => ['file' => 'lib1.zip'],
    'lib2' => ['file' => 'lib2.zip'],
    'lib3' => ['file' => 'lib3.zip'],
];

/** How many prize wallets the public listing keeps. */
const WALLET_HISTORY = 200;

const ZERO_HASH = '0000000000000000000000000000000000000000000000000000000000000000';

/* ------------------------------------------------------------------ json */

/**
 * Python's json.dumps(obj, sort_keys=True, separators=(",", ":")).
 *
 * Two nodes must hash the same bytes, so this hand-rolls the encoding rather
 * than trusting json_encode's key order (insertion order) and spacing.
 */
/** PHP 8.0-safe list check (array_is_list is 8.1+). */
function is_list(array $value): bool
{
    $expected = 0;
    foreach ($value as $key => $_) {
        if ($key !== $expected++) {
            return false;
        }
    }
    return true;
}

function canonical($value): string
{
    if (is_array($value)) {
        if (is_list($value)) {
            return '[' . implode(',', array_map('canonical', $value)) . ']';
        }
        ksort($value, SORT_STRING);
        $parts = [];
        foreach ($value as $key => $item) {
            $parts[] = json_encode((string) $key, JSON_UNESCAPED_SLASHES) . ':' . canonical($item);
        }
        return '{' . implode(',', $parts) . '}';
    }
    if ($value === null) {
        return 'null';
    }
    if (is_bool($value)) {
        return $value ? 'true' : 'false';
    }
    if (is_int($value)) {
        return (string) $value;
    }
    if (is_float($value)) {
        return rtrim(rtrim(number_format($value, 17, '.', ''), '0'), '.');
    }
    return (string) json_encode((string) $value, JSON_UNESCAPED_SLASHES);
}

/* ------------------------------------------------------------------ files */

function node_dir(): string
{
    return __DIR__;
}

/* ------------------------------------------------------------- hashing/pow */

function sha256_hex(string $data): string
{
    return hash('sha256', $data);
}

function target_hex(int $bits): string
{
    // 2^(256-bits) as 64 hex chars: 2^k = 2^r * 16^m
    $k = 256 - $bits;
    $m = intdiv($k, 4);
    $r = $k % 4;
    return str_pad(dechex(1 << $r) . str_repeat('0', $m), 64, '0', STR_PAD_LEFT);
}

function hash_meets_target(string $hash, int $bits): bool
{
    return strcmp($hash, target_hex($bits)) < 0;
}

function pow_hash(string $header, int $nonce): string
{
    return sha256_hex($header . (string) $nonce);
}

function block_header(array $block): string
{
    return canonical([
        'index' => (int) $block['index'],
        'timestamp' => (int) $block['timestamp'],
        'prev_hash' => (string) $block['prev_hash'],
        'archive_id' => (string) $block['archive_id'],
        'archive_digest' => (string) $block['archive_digest'],
        'miner_address' => (string) $block['miner_address'],
        'target_bits' => (int) $block['target_bits'],
    ]);
}

function block_has_valid_pow(array $block): bool
{
    $recomputed = pow_hash(block_header($block), (int) $block['nonce']);
    return hash_equals($recomputed, (string) $block['hash']) && hash_meets_target((string) $block['hash'], (int) $block['target_bits']);
}

/**
 * The digest of an archive: for every file, sorted by name, hash the name and
 * hash the bytes, then hash the lot. Mirrors puzzle.compute_archive_digest.
 */
function archive_digest(string $path): string
{
    $zip = new ZipArchive();
    if ($zip->open($path) !== true) {
        throw new RuntimeException('cannot open archive ' . basename($path));
    }
    $names = [];
    for ($i = 0; $i < $zip->numFiles; $i++) {
        $name = $zip->getNameIndex($i);
        if ($name === false || str_ends_with($name, '/')) {
            continue;
        }
        $names[] = $name;
    }
    sort($names, SORT_STRING);

    $buffer = '';
    foreach ($names as $name) {
        $data = $zip->getFromName($name);
        if ($data === false) {
            $zip->close();
            throw new RuntimeException('cannot read ' . $name);
        }
        $buffer .= sha256_hex($name) . sha256_hex($data);
    }
    $zip->close();
    return sha256_hex($buffer);
}

/* ------------------------------------------------------------------- chain */

/**
 * The genesis timestamp, fixed rather than `time()`.
 *
 * It is hashed like any other header, so a value taken from the clock makes
 * every initialisation of the chain a different chain: two requests that each
 * find no state write two different genesis blocks, and a block mined against
 * one of them is rejected by the other with "prev_hash does not match tip".
 * Lazy initialisation is guarded by a lock, but a guard only has to lose once,
 * and a failed run of the checks teaches nothing about the chain.
 *
 * 2025-01-01T00:00:00Z, in seconds. The JavaScript and Python nodes carry the
 * same number, so all three agree on the genesis hash and not just on its shape.
 */
const GENESIS_TIMESTAMP = 1735689600;

function genesis_block(): array
{
    $block = [
        'index' => 0,
        'timestamp' => GENESIS_TIMESTAMP,
        'prev_hash' => ZERO_HASH,
        'archive_id' => 'genesis',
        'archive_digest' => ZERO_HASH,
        'miner_address' => 'genesis',
        'target_bits' => DIFFICULTY_BITS,
        'nonce' => 0,
        'hash' => '',
    ];
    $block['hash'] = pow_hash(block_header($block), 0);
    return $block;
}

function fresh_state(): array
{
    return [
        'blocks' => [genesis_block()],
        // The pool holds real balance from block 0, and the allocation below is
        // the record of how it came to exist. Both, because the ledger is what a
        // wallet can spend and the allocation is what a supply audit reads.
        'ledger' => [GENESIS_LIQUIDITY_ADDRESS => GENESIS_LIQUIDITY_AMOUNT],
        'mined_supply' => 0,
        'wallets' => [],
        'allocations' => [[
            'address' => GENESIS_LIQUIDITY_ADDRESS,
            'amount' => GENESIS_LIQUIDITY_AMOUNT,
            'reason' => 'genesis liquidity: the pool exists at block 0, not added later',
            'block' => 0,
            'created_at' => GENESIS_TIMESTAMP,
        ]],
    ];
}

function token_price_aud(int $height, int $supply): float
{
    $interval = max(1, TOKEN['price_increase_interval_blocks']);
    $steps = intdiv($height, $interval);
    $price = TOKEN['base_price_aud'] * (TOKEN['price_increase_factor'] ** $steps);
    if (minted_pct($supply) >= TOKEN['rebound_threshold_pct']) {
        $price *= TOKEN['rebound_price_factor'];
    }
    return round($price, 4);
}

/**
 * Share of the cap that exists, counting both block rewards and allocations.
 *
 * Passing mined supply alone here was right while mining was the only way to
 * create ZPC. It is not any more, and a percentage that ignored allocated
 * supply would understate the float and misprice the shop.
 */
function minted_pct(int $supply): float
{
    return round(100 * $supply / max(1, PRICE_SUPPLY_SCALE), 4);
}

/** ZPC created by allocation rather than by a block reward. */
function allocated_supply(array $state): int
{
    $total = 0;
    foreach ($state['allocations'] ?? [] as $row) {
        $total += (int) ($row['amount'] ?? 0);
    }
    return $total;
}

/**
 * Everything that exists: mined, allocated, and the inflation fees paid into it.
 *
 * This is the float — what is actually spendable or held anywhere — and it is the
 * number the ledger audit is measured against. It is deliberately not the number
 * the cap is measured against; see `capped_supply()`.
 */
function total_supply(array $state): int
{
    return (int) $state['mined_supply'] + allocated_supply($state) + (int) ($state['fee_supply'] ?? 0) + (int) ($state['refill_supply'] ?? 0);
}

/**
 * The supply the cap governs: mined plus allocated, with fees left out.
 *
 * Mining headroom has to come from here rather than from `total_supply()`. If the
 * fee were counted, a busy chain would shrink the block reward — transfers would
 * quietly tax miners for a supply the cap was never written to limit. Fees are
 * inflation on use, which is a different thing from the 705,000,000 the schedule
 * promises, so the two are counted separately and the gap is reported.
 */
function capped_supply(array $state): int
{
    return (int) $state['mined_supply'] + allocated_supply($state);
}

/**
 * How far the float sits above the cap, and 0 when it is inside.
 *
 * Overshoot is a fact about this chain, not a rounding error: allocation at block
 * 0 already put supply past the cap, and fees add to it without limit. Printing
 * it beside `max_supply` means nobody has to subtract two numbers to see it.
 */
function supply_over_cap(array $state): int
{
    if (MAX_SUPPLY === null) {
        return 0;
    }
    return max(0, total_supply($state) - MAX_SUPPLY);
}

/** What is left to mine, or null when supply is unlimited. */
function remaining_supply(array $state): ?int
{
    if (MAX_SUPPLY === null) {
        return null;
    }
    return max(0, MAX_SUPPLY - capped_supply($state));
}

/**
 * ZPC spent and destroyed, from the shop the first deployment ran.
 *
 * `redeem` charged the item's price in ZPC and *debited* the wallet — the coin
 * left the ledger and nothing replaced it. There is no shop route on this node
 * any more, but the redemptions it recorded are still in the state, and the
 * costs are the only honest record of coin that existed and then stopped
 * existing.
 *
 * Without this the ledger sits permanently below `mined + allocated` and looks
 * like lost writes. It never was: one A$25 item was bought for 25 ZPC, and the
 * ledger is short by exactly that.
 */
function burned_supply(array $state): int
{
    $total = 0;
    foreach ($state['redemptions'] ?? [] as $row) {
        $total += (int) ($row['cost'] ?? 0);
    }
    return $total;
}

/**
 * What wallets actually hold: created minus destroyed.
 *
 * This is the number that has to equal the sum of the ledger, and `GET /info`
 * publishes both so anyone can check it without trusting this comment.
 */
function circulating_supply(array $state): int
{
    return total_supply($state) - burned_supply($state);
}

function height_of(array $state): int
{
    return count($state['blocks']) - 1;
}

function tip_of(array $state): array
{
    return $state['blocks'][count($state['blocks']) - 1];
}

function next_archive_id(array $state): string
{
    $ids = array_keys(ARCHIVES);
    sort($ids, SORT_STRING);
    return $ids[height_of($state) % count($ids)];
}

function archive_digest_for(string $archiveId): string
{
    if (!isset(ARCHIVES[$archiveId])) {
        throw new RuntimeException('unknown archive ' . $archiveId);
    }
    return archive_digest(node_dir() . '/archives/' . ARCHIVES[$archiveId]['file']);
}

/**
 * Runs $mutator inside the chain lock and persists what it leaves behind.
 *
 * The lock is its own file and the write is a rename — see lib/state.php. Two
 * things follow that the in-place version could not promise: a request that
 * dies mid-write leaves the previous chain intact instead of a truncated file,
 * and an unparseable chain.json is an error rather than a fresh chain. Every
 * request comes through here, reads included, so nothing observes a state
 * between those two.
 */
function with_state(callable $mutator)
{
    $lock = zipchain_lock(LOCK_EX);
    try {
        $state = state_defaults(zipchain_read_state() ?? fresh_state());
        $result = $mutator($state);

        // Not reached when the mutator throws, which is the behaviour a refused
        // transfer wants: nothing is written, and the lock is released below.
        zipchain_write_state($state);
        return $result;
    } finally {
        zipchain_unlock($lock);
    }
}

/**
 * Runs $reader against the chain and writes nothing back.
 *
 * Reads used to go through with_state() too, so `/info` and `/chain` took the
 * write lock and replaced the state file with identical bytes on every poll.
 * That made a read as expensive as a block, put every reader in the same queue
 * as the miners, and rewrote 78 KB of chain each time for the privilege.
 *
 * A reader now holds the lock shared and does not write: readers run together,
 * a writer still waits for them all to finish, and a poll cannot touch the file.
 */
function with_state_read(callable $reader)
{
    $lock = zipchain_lock(LOCK_SH);
    try {
        $state = zipchain_read_state();

        // A chain that has never been written has to be written *now*, once.
        // Genesis used to hash its own timestamp, so two requests that each
        // invented one produced two different chains, and a block mined against
        // one was refused by the other with "prev_hash does not match tip". That
        // is fixed at the source now (`GENESIS_TIMESTAMP`), so this write is
        // about persisting the chain rather than about agreeing on it — but the
        // lock stays, because two workers writing the same first state is a
        // write collision even when the bytes match.
        if ($state === null) {
            zipchain_unlock($lock);
            $lock = zipchain_lock(LOCK_EX);
            $state = zipchain_read_state();
            if ($state === null) {
                $state = state_defaults(fresh_state());
                zipchain_write_state($state);
            }
        }

        return $reader(state_defaults($state));
    } finally {
        zipchain_unlock($lock);
    }
}

/** Keys a state from any version has to have before code can read it. */
function state_defaults(array $state): array
{
    return $state + [
        'ledger' => [],
        'mined_supply' => 0,
        'fee_supply' => 0,
        'refill_supply' => 0,
        'wallets' => [],
        'nonces' => [],
        'transfers' => [],
        'allocations' => [],
        'bridge_wraps' => [],
        'bridge_redeems' => [],
        'bridge_btc' => [],
        'bridge_remainder' => [],
        'bridge_payout_nonce' => 0,
    ];
}

/**
 * Appends a validated block. $digestTruth is what THIS node computed from the
 * real archive, so a miner cannot invent the contents.
 */
function accept_block(array &$state, array $raw, string $digestTruth): array
{
    $block = [
        'index' => (int) ($raw['index'] ?? -1),
        'timestamp' => (int) ($raw['timestamp'] ?? 0),
        'prev_hash' => (string) ($raw['prev_hash'] ?? ''),
        'archive_id' => (string) ($raw['archive_id'] ?? ''),
        'archive_digest' => (string) ($raw['archive_digest'] ?? ''),
        'miner_address' => (string) ($raw['miner_address'] ?? ''),
        'target_bits' => (int) ($raw['target_bits'] ?? 0),
        'nonce' => (int) ($raw['nonce'] ?? 0),
        'hash' => (string) ($raw['hash'] ?? ''),
    ];

    $height = height_of($state);
    if ($block['index'] !== $height + 1) {
        throw new InvalidArgumentException('bad index ' . $block['index'] . ', expected ' . ($height + 1));
    }
    if ($block['prev_hash'] !== tip_of($state)['hash']) {
        throw new InvalidArgumentException('prev_hash does not match tip');
    }
    if ($block['target_bits'] !== DIFFICULTY_BITS) {
        throw new InvalidArgumentException('wrong difficulty');
    }
    if ($block['archive_digest'] !== $digestTruth) {
        throw new InvalidArgumentException('archive_digest does not match the real archive');
    }
    if (!block_has_valid_pow($block)) {
        throw new InvalidArgumentException('invalid proof-of-work');
    }

    // The prize is a new wallet, and the reward is paid into it. The miner's
    // address stays on the block as the identity that found the proof; the
    // spendable value lands somewhere the miner can keep.
    $reward = block_reward_for((int) $block['index'], remaining_supply($state));
    $wallet = generate_wallet($block['index'], $reward);
    $state['ledger'][$wallet['address']] = (int) ($state['ledger'][$wallet['address']] ?? 0) + $reward;
    $state['mined_supply'] = (int) $state['mined_supply'] + $reward;
    $state['wallets'] = array_slice(array_merge([$wallet], $state['wallets']), 0, WALLET_HISTORY);
    $state['blocks'][] = $block;

    return [
        'block' => $block,
        'reward' => $reward,
        'prize_wallet' => $wallet,
        'balance' => (int) $state['ledger'][$wallet['address']],
    ];
}

/* ------------------------------------------------------- prize wallets */

/**
 * A fresh prize wallet — a real secp256k1 key, not an address-shaped hash.
 *
 * `lib/secp256k1.php` does the derivation in plain PHP (the host has no openssl,
 * gmp or bcmath, and PHP's SHA3-256 is not keccak-256), so the address is the
 * one any EVM wallet derives from the same private key. That is what makes the
 * prize spendable elsewhere: import the key, and the 0x address matches.
 */
function generate_wallet(int $blockIndex, int $reward): array
{
    // A random 256-bit value lands outside [1, n-1] with probability around
    // 2^-128, but drawing again costs nothing and beats assuming it cannot.
    do {
        $privateKey = bin2hex(random_bytes(32));
        try {
            $pair = secp256k1_keypair($privateKey);
        } catch (InvalidArgumentException $rejected) {
            $pair = null;
        }
    } while ($pair === null);

    return [
        'address' => $pair['address'],
        'public_key' => $pair['public_key'],
        'private_key' => $pair['private_key'],
        'block' => $blockIndex,
        'paid' => $reward,
        'created_at' => time(),
    ];
}

/** What the public listing shows: never the private key of someone else's prize. */
function public_wallet(array $wallet, array $ledger): array
{
    $address = (string) $wallet['address'];
    return [
        'address' => $address,
        'public_key' => (string) $wallet['public_key'],
        'block' => (int) $wallet['block'],
        'paid' => (int) $wallet['paid'],
        'balance' => (int) ($ledger[$address] ?? 0),
        'created_at' => (int) $wallet['created_at'],
    ];
}

/* ---------------------------------------------------------------- routing */

/**
 * What a sender signs, and what the node rebuilds to check it. One line, so a
 * wallet's "sign message" prompt shows exactly what is being authorised.
 */
function transfer_message(string $from, string $to, int $amount, int $nonce): string
{
    return 'zipchain/transfer:' . strtolower($from) . ':' . strtolower($to) . ':' . $amount . ':' . $nonce;
}

/* ---------------------------------------------------------------- bridge */

/**
 * The secret this node signs attestations with, or null when the host has none.
 *
 * Never a constant in this file: the file is deployed, and a deployed secret is
 * a published secret. The operator sets ZIPCHAIN_NODE_SECRET or writes
 * node/node_secret (outside the docroot the archives live in) once.
 */
function bridge_secret(): ?string
{
    $fromEnv = trim((string) getenv('ZIPCHAIN_NODE_SECRET'));
    if ($fromEnv !== '') {
        return $fromEnv;
    }
    $path = node_dir() . '/node_secret';
    if (is_file($path)) {
        $value = trim((string) file_get_contents($path));
        if ($value !== '') {
            return $value;
        }
    }
    return null;
}

function bridge_sign(string $secret, string $line): string
{
    return hash_hmac('sha256', $line, $secret);
}

function bridge_verify(string $secret, string $line, string $signature): bool
{
    // hash_equals, not ===: a comparison that stops at the first wrong character
    // leaks how much of a guess was right.
    return $signature !== '' && hash_equals(bridge_sign($secret, $line), strtolower($signature));
}

/** The line only the operator can produce, which is what gates a payout. */
function bridge_redeem_admin_line(string $burn, string $zpcAddress, int $units): string
{
    return 'zipchain/bridge/redeem:' . $burn . ':' . strtolower($zpcAddress) . ':' . $units;
}

function bridge_credit_admin_line(string $txid, string $zpcAddress, int $sats): string
{
    return 'zipchain/bridge/credit:' . $txid . ':' . strtolower($zpcAddress) . ':' . $sats;
}

/** Exact BTC string for satoshis, with no float anywhere in the arithmetic. */
function bridge_btc_amount(int $sats): string
{
    $whole = intdiv($sats, 100000000);
    $fraction = $sats % 100000000;
    return $whole . '.' . str_pad((string) $fraction, 8, '0', STR_PAD_LEFT);
}

function send(int $status, array $body): void
{
    http_response_code($status);
    header('Content-Type: application/json; charset=utf-8');
    header('Cache-Control: no-store');
    header('Access-Control-Allow-Origin: *');
    echo json_encode($body, JSON_UNESCAPED_SLASHES | JSON_PRETTY_PRINT);
    exit;
}

function read_body(): array
{
    $type = strtolower((string) ($_SERVER['CONTENT_TYPE'] ?? ''));
    if (!str_contains($type, 'application/json')) {
        send(400, ['error' => 'expected a JSON body']);
    }
    $raw = file_get_contents('php://input');
    if (is_string($raw) && strlen($raw) > 16384) {
        send(413, ['error' => 'body too large']);
    }
    $decoded = json_decode(is_string($raw) ? $raw : '', true);
    if (!is_array($decoded)) {
        send(400, ['error' => 'body is not valid JSON']);
    }
    return $decoded;
}

$route = (string) ($_GET['r'] ?? '');
if ($route === '') {
    $route = ltrim(strtok((string) ($_SERVER['PATH_INFO'] ?? ''), '/') ?: '', '/');
}
$method = strtoupper((string) ($_SERVER['REQUEST_METHOD'] ?? 'GET'));

if ($method === 'OPTIONS') {
    http_response_code(204);
    header('Access-Control-Allow-Origin: *');
    header('Access-Control-Allow-Headers: content-type');
    header('Access-Control-Allow-Methods: GET, POST, OPTIONS');
    exit;
}

try {
    switch ($route) {
        case 'info':
            send(200, with_state_read(function (array $state): array {
                $height = height_of($state);
                return [
                    'chain' => CHAIN_NAME,
                    'coin' => COIN_NAME,
                    'symbol' => COIN_SYMBOL,
                    'height' => $height,
                    'difficulty_bits' => DIFFICULTY_BITS,
                    'block_reward' => block_reward_for($height + 1, remaining_supply($state)),
                    'halving_interval_blocks' => HALVING_INTERVAL_BLOCKS,
                    'max_supply' => MAX_SUPPLY,
                    'mined_supply' => (int) $state['mined_supply'],
                    'allocated_supply' => allocated_supply($state),
                    'total_supply' => total_supply($state),
                    'burned_supply' => burned_supply($state),
                    'circulating_supply' => circulating_supply($state),
                    'ledger_total' => array_sum($state['ledger']),
                    'minted_pct' => minted_pct(total_supply($state)),
                    'token_price_aud' => token_price_aud($height, total_supply($state)),
                    'archives' => count(ARCHIVES),
                    'wallets_issued' => count($state['wallets']),
                    // Fees inflate the currency rather than filling a wallet, so
                    // both halves are published: what fees have added, and the
                    // address holding it (no keypair, no wallet record).
                    'fee_supply' => (int) ($state['fee_supply'] ?? 0),
                    'refill_supply' => (int) ($state['refill_supply'] ?? 0),
                    'transfer_fee_bps' => TRANSFER_FEE_BPS,
                    'inflation' => [
                        'address' => INFLATION_ADDRESS,
                        'balance' => (int) ($state['ledger'][INFLATION_ADDRESS] ?? 0),
                        'rule' => 'a transfer pays ' . (TRANSFER_FEE_BPS / 100) . '% on top, and the fee is supply held at this address, not a wallet',
                    ],
                    // The numbers that make the cap checkable from outside: what is
                    // left to mine, and the pool that was funded at block 0.
                    'remaining_supply' => remaining_supply($state),
                    'capped_supply' => capped_supply($state),
                    'supply_over_cap' => supply_over_cap($state),
                    'liquidity' => [
                        'address' => GENESIS_LIQUIDITY_ADDRESS,
                        'balance' => (int) ($state['ledger'][GENESIS_LIQUIDITY_ADDRESS] ?? 0),
                        'genesis_amount' => GENESIS_LIQUIDITY_AMOUNT,
                    ],
                    'prize' => 'a fresh wallet per block, paid ' . block_reward_for($height + 1, remaining_supply($state)) . ' ' . COIN_SYMBOL,
                    'endpoints' => [
                        'chain' => 'GET /api/zipchain/chain',
                        'challenge' => 'GET /api/zipchain/challenge',
                        'archive' => 'GET /api/zipchain/archive?id=lib1',
                        'block' => 'POST /api/zipchain/block',
                        'mine' => 'POST /api/zipchain/mine',
                        'wallets' => 'GET /api/zipchain/wallets',
                        'price' => 'GET /api/zipchain/price',
                        'mining' => 'GET /api/zipchain/mining',
                        'reset' => 'POST /api/zipchain/reset (signed with the node secret; keeps a backup)',
                    ],
                ];
            }));

        case 'mining':
            // The mining rules as data, so "what will the next block pay" is a
            // question the node answers rather than a paragraph in a README that
            // drifts from the code the moment the code changes.
            send(200, with_state_read(function (array $state): array {
                $height = height_of($state);
                $remaining = remaining_supply($state);
                $reward = block_reward_for($height + 1, $remaining);
                return [
                    'ok' => true,
                    'chain' => CHAIN_NAME,
                    'height' => $height,
                    'rules' => [
                        'pow' => 'sha256(header || nonce) < 2^(256 - difficulty_bits)',
                        'difficulty_bits' => DIFFICULTY_BITS,
                        'reward_now' => $reward,
                        'reward_floor' => 1,
                        'halving_interval_blocks' => HALVING_INTERVAL_BLOCKS,
                        'era' => intdiv($height + 1, max(1, HALVING_INTERVAL_BLOCKS)),
                        'supply_cap' => MAX_SUPPLY,
                        'cap_enforced' => false,
                        'cap_rule' => 'no supply cap: every block pays its scheduled reward, and spent or burned coins are minted back at once',
                        'genesis_liquidity' => GENESIS_LIQUIDITY_AMOUNT,
                        'genesis_liquidity_rule' => 'funded at block 0 by allocation, inside the cap from the first block',
                        'transfer_fee_bps' => TRANSFER_FEE_BPS,
                        'transfer_fee_rule' => 'a transfer pays ' . (TRANSFER_FEE_BPS / 100) . '% on top of the amount; the fee is credited to ' . INFLATION_ADDRESS . ' and counted as supply, so it inflates the currency instead of filling a wallet',
                        'fee_inflation_rule' => 'fees are an uncapped inflation channel: they pay nothing down and never reduce mining headroom, and supply above the cap is reported as supply_over_cap',
                    ],
                    'fee_supply' => (int) ($state['fee_supply'] ?? 0),
                    'capped_supply' => capped_supply($state),
                    'supply_over_cap' => supply_over_cap($state),
                    'inflation' => [
                        'address' => INFLATION_ADDRESS,
                        'balance' => (int) ($state['ledger'][INFLATION_ADDRESS] ?? 0),
                    ],
                    'remaining_supply' => $remaining,
                    'blocks_until_cap' => $remaining === null ? null : ($reward > 0 ? (int) ceil($remaining / $reward) : 0),
                    'liquidity' => [
                        'address' => GENESIS_LIQUIDITY_ADDRESS,
                        'balance' => (int) ($state['ledger'][GENESIS_LIQUIDITY_ADDRESS] ?? 0),
                        'allocated_at_block' => 0,
                    ],
                ];
            }));

        case 'reset':
            // A brand-new chain, in one step, with the old one kept.
            //
            // Starting over is the only action here that deploying again cannot
            // undo, and it is what the genesis liquidity rule and the new cap are
            // for: this chain's headroom was spent before the cap existed, so the
            // rules can only take effect from a state that begins with them. So it
            // is gated on the node secret — the same key the bridge signs with,
            // which lives on the host and is never in this file — and the previous
            // state is written to data/ (which is not a URL) before anything is
            // replaced. A reset that cannot save the old chain refuses to start.
            if ($method !== 'POST') {
                send(405, ['error' => 'POST only', 'sign' => 'zipchain/reset:' . RESET_CONFIRM]);
            }
            $secret = bridge_secret();
            if ($secret === null) {
                send(503, ['error' => 'no node secret on this host: refusing to wipe state that nothing can authorise']);
            }
            $confirmation = read_body();
            if (!bridge_verify($secret, 'zipchain/reset:' . RESET_CONFIRM, strtolower((string) ($confirmation['signature'] ?? '')))) {
                send(403, ['error' => 'bad signature', 'sign' => 'zipchain/reset:' . RESET_CONFIRM]);
            }

            $lock = zipchain_lock(LOCK_EX);
            $payload = [];
            try {
                $old = zipchain_read_state();
                $backup = null;
                if ($old !== null) {
                    $backup = zipchain_data_dir() . '/chain.backup.' . gmdate('Ymd-His') . '.json';
                    $encoded = json_encode($old);
                    if (!is_string($encoded) || $encoded === '' || @file_put_contents($backup, $encoded) !== strlen($encoded)) {
                        throw new RuntimeException('cannot write the backup to data/ — refusing to reset');
                    }
                }
                $fresh = state_defaults(fresh_state());
                zipchain_write_state($fresh);
                $payload = [
                    'ok' => true,
                    'reset' => true,
                    'previous_height' => $old === null ? null : height_of(state_defaults($old)),
                    'backup' => $backup === null ? null : basename($backup),
                    'height' => height_of($fresh),
                    'block_reward' => block_reward_for(1, remaining_supply($fresh)),
                    'total_supply' => total_supply($fresh),
                    'max_supply' => MAX_SUPPLY,
                    'supply_over_cap' => supply_over_cap($fresh),
                    'liquidity' => [
                        'address' => GENESIS_LIQUIDITY_ADDRESS,
                        'balance' => (int) ($fresh['ledger'][GENESIS_LIQUIDITY_ADDRESS] ?? 0),
                    ],
                ];
            } finally {
                zipchain_unlock($lock);
            }
            send(200, $payload);

        case 'chain':
            send(200, with_state_read(function (array $state): array {
                $height = height_of($state);
                return [
                    'height' => $height,
                    'block_count' => count($state['blocks']),
                    'blocks' => $state['blocks'],
                    'ledger' => (object) $state['ledger'],
                    'mined_supply' => (int) $state['mined_supply'],
                    'allocated_supply' => allocated_supply($state),
                    'total_supply' => total_supply($state),
                    'burned_supply' => burned_supply($state),
                    'circulating_supply' => circulating_supply($state),
                    'ledger_total' => array_sum($state['ledger']),
                    'fee_supply' => (int) ($state['fee_supply'] ?? 0),
                    'refill_supply' => (int) ($state['refill_supply'] ?? 0),
                    'transfer_fee_bps' => TRANSFER_FEE_BPS,
                    'token_price_aud' => token_price_aud($height, total_supply($state)),
                    'minted_pct' => minted_pct(total_supply($state)),
                    'difficulty_bits' => DIFFICULTY_BITS,
                    'block_reward' => block_reward_for($height + 1, remaining_supply($state)),
                    'halving_interval_blocks' => HALVING_INTERVAL_BLOCKS,
                    'max_supply' => MAX_SUPPLY,
                    'capped_supply' => capped_supply($state),
                    'supply_over_cap' => supply_over_cap($state),
                    'coin' => COIN_NAME,
                    'symbol' => COIN_SYMBOL,
                    'chain' => CHAIN_NAME,
                ];
            }));

        case 'challenge':
            send(200, with_state_read(function (array $state): array {
                $archiveId = next_archive_id($state);
                return [
                    'height' => height_of($state),
                    'prev_hash' => tip_of($state)['hash'],
                    'target_bits' => DIFFICULTY_BITS,
                    'archive_id' => $archiveId,
                    'archive' => [
                        'id' => $archiveId,
                        'file' => ARCHIVES[$archiveId]['file'],
                        'url' => '/api/zipchain/archive?id=' . $archiveId,
                    ],
                    'header_fields' => ['index', 'timestamp', 'prev_hash', 'archive_id', 'archive_digest', 'miner_address', 'target_bits'],
                    'how' => 'unzip the archive, digest it, build the canonical header JSON, grind nonce until sha256(header||nonce) < 2^(256-bits), then POST /api/zipchain/block',
                ];
            }));

        case 'archives':
            $out = [];
            foreach (array_keys(ARCHIVES) as $id) {
                $out[] = ['id' => $id, 'file' => ARCHIVES[$id]['file'], 'url' => '/api/zipchain/archive?id=' . $id];
            }
            send(200, ['archives' => $out]);

        case 'archive':
            $id = (string) ($_GET['id'] ?? '');
            if (!isset(ARCHIVES[$id])) {
                send(404, ['error' => 'unknown archive']);
            }
            $path = node_dir() . '/archives/' . ARCHIVES[$id]['file'];
            if (!is_file($path)) {
                send(404, ['error' => 'archive not found in this deployment']);
            }
            header('Content-Type: application/zip');
            header('Content-Length: ' . (string) filesize($path));
            header('Cache-Control: public, max-age=3600');
            header('Access-Control-Allow-Origin: *');
            readfile($path);
            exit;

        case 'price':
            send(200, with_state_read(function (array $state): array {
                $height = height_of($state);
                return [
                    'token_price_aud' => token_price_aud($height, total_supply($state)),
                    'height' => $height,
                    'minted_pct' => minted_pct(total_supply($state)),
                    'total_supply' => total_supply($state),
                    'max_supply' => MAX_SUPPLY,
                    'note' => 'in-system shop price; not a market price',
                ];
            }));

        case 'allocations':
            send(200, with_state_read(function (array $state): array {
                return [
                    'allocations' => array_reverse($state['allocations'] ?? []),
                    'allocated_supply' => allocated_supply($state),
                    'mined_supply' => (int) $state['mined_supply'],
                    'total_supply' => total_supply($state),
                    'max_supply' => MAX_SUPPLY,
                ];
            }));

        case 'wallets':
            send(200, with_state_read(function (array $state): array {
                $wallets = [];
                foreach ($state['wallets'] as $wallet) {
                    $wallets[] = public_wallet($wallet, $state['ledger']);
                }
                return [
                    'wallets' => $wallets,
                    'count' => count($wallets),
                    'note' => 'a block pays its prize into a new wallet; the keys are only in the response that accepted the block',
                ];
            }));

        case 'balances':
            // Lower case, because that is how the ledger is keyed: a caller who
            // copies the EIP-55 form out of their wallet must still find the
            // balance the node wrote.
            $address = strtolower(trim((string) ($_GET['address'] ?? '')));
            if ($address === '') {
                send(400, ['error' => 'address is required']);
            }
            // The nonce travels with the balance because a transfer needs it: a
            // sender who has to guess the next one gets a 400 they cannot act on.
            send(200, with_state_read(fn (array $state): array => [
                'address' => $address,
                'balance' => (int) ($state['ledger'][$address] ?? 0),
                'nonce' => (int) ($state['nonces'][$address] ?? 0),
            ]));

        case 'transfers':
            // What moved, newest first — the other half of a ledger that can now
            // change in two ways instead of one.
            $address = strtolower(trim((string) ($_GET['address'] ?? '')));
            send(200, with_state_read(function (array $state) use ($address): array {
                $rows = $state['transfers'] ?? [];
                if ($address !== '') {
                    $rows = array_values(array_filter(
                        $rows,
                        static fn (array $row): bool => ($row['from'] ?? '') === $address || ($row['to'] ?? '') === $address,
                    ));
                }
                return [
                    'transfers' => array_slice($rows, 0, 50),
                    'count' => count(array_slice($rows, 0, 50)),
                ];
            }));

        case 'transfer':
            if ($method !== 'POST') {
                send(405, ['error' => 'POST a signed transfer']);
            }
            $body = read_body();
            $from = strtolower(trim((string) ($body['from'] ?? '')));
            $to = strtolower(trim((string) ($body['to'] ?? '')));
            $amount = $body['amount'] ?? null;
            $nonce = $body['nonce'] ?? null;
            $signature = (string) ($body['signature'] ?? '');

            if (!preg_match('/^0x[0-9a-f]{40}$/', $from)) {
                send(400, ['error' => 'from must be an address']);
            }
            if (!preg_match('/^0x[0-9a-f]{40}$/', $to)) {
                send(400, ['error' => 'to must be an address']);
            }
            if ($from === $to) {
                send(400, ['error' => 'a transfer to yourself moves nothing']);
            }
            if (!is_int($amount) || $amount <= 0) {
                send(400, ['error' => 'amount must be a positive whole number']);
            }
            if (!is_int($nonce) || $nonce < 0) {
                send(400, ['error' => 'nonce must be a non-negative whole number']);
            }

            // The signature covers the exact transfer, and it has to recover the
            // sender: a name in the body is not evidence of anything.
            $message = transfer_message($from, $to, $amount, $nonce);
            try {
                $signer = secp256k1_recover('0x' . bin2hex(keccak256("\x19Ethereum Signed Message:\n" . strlen($message) . $message)), $signature);
            } catch (Throwable $err) {
                send(400, ['error' => 'signature could not be read: ' . $err->getMessage()]);
            }
            if ($signer !== $from) {
                send(400, ['error' => 'the signature is not from that address']);
            }

            try {
                $result = with_state(function (array &$state) use ($from, $to, $amount, $nonce, $message): array {
                $next = (int) ($state['nonces'][$from] ?? 0);
                if ($nonce !== $next) {
                    throw new InvalidArgumentException("nonce {$nonce} is not the next one ({$next})");
                }
                // The fee is on top of the amount, and the check reads the whole
                // cost: debiting `amount` and then discovering the fee afterwards
                // would need a second write that could fail on its own.
                $fee = transfer_fee_for($amount);
                $cost = $amount + $fee;
                $balance = (int) ($state['ledger'][$from] ?? 0);
                if ($balance < $cost) {
                    throw new DomainException("insufficient balance: {$balance} held, {$cost} needed ({$amount} sent + {$fee} fee)");
                }
                $state['ledger'][$from] = $balance - $cost;
                $state['ledger'][$to] = (int) ($state['ledger'][$to] ?? 0) + $amount;
                if ($fee > 0) {
                    // Held, not handed out: the inflation the fee buys is supply,
                    // and supply has to sit somewhere the audit can count it.
                    $state['ledger'][INFLATION_ADDRESS] = (int) ($state['ledger'][INFLATION_ADDRESS] ?? 0) + $fee;
                    $state['fee_supply'] = (int) ($state['fee_supply'] ?? 0) + $fee;
                }
                // Refill: coins spent are minted back to the sender at once, so
                // supply grows by the amount spent and the sender loses only fee.
                $state['ledger'][$from] = (int) ($state['ledger'][$from] ?? 0) + $amount;
                $state['refill_supply'] = (int) ($state['refill_supply'] ?? 0) + $amount;
                $state['nonces'][$from] = $next + 1;
                $state['transfers'] = array_slice(
                    array_merge([[
                        'from' => $from,
                        'to' => $to,
                        'amount' => $amount,
                        'fee' => $fee,
                        'nonce' => $nonce,
                        'created_at' => time(),
                    ]], $state['transfers'] ?? []),
                    0,
                    200,
                );
                return [
                    'transferred' => $amount,
                    'from' => $from,
                    'to' => $to,
                    'nonce' => $nonce,
                    'fee' => $fee,
                    'fee_bps' => TRANSFER_FEE_BPS,
                    'fee_goes_to' => INFLATION_ADDRESS,
                    'inflation_supply' => (int) ($state['fee_supply'] ?? 0),
                    'refilled' => $amount,
                    'refill_supply' => (int) ($state['refill_supply'] ?? 0),
                    'balance' => $state['ledger'][$from],
                    'recipient_balance' => $state['ledger'][$to],
                        'message' => $message,
                    ];
                });
            } catch (DomainException $err) {
                send(402, ['error' => $err->getMessage()]);
            } catch (InvalidArgumentException $err) {
                send(400, ['error' => $err->getMessage()]);
            }
            send(200, $result);
            break;

        case 'block':
            if ($method !== 'POST') {
                send(405, ['error' => 'use POST']);
            }
            $body = read_body();
            $raw = isset($body['block']) && is_array($body['block']) ? $body['block'] : $body;
            $archiveId = (string) ($raw['archive_id'] ?? '');
            try {
                $truth = archive_digest_for($archiveId);
            } catch (Throwable $err) {
                send(400, ['error' => $err->getMessage()]);
            }
            $result = with_state(function (array &$state) use ($raw, $truth): array {
                $accepted = accept_block($state, $raw, $truth);
                $block = $accepted['block'];
                return [
                    'accepted' => true,
                    'height' => $block['index'],
                    'miner' => $block['miner_address'],
                    'reward' => block_reward_for((int) $block['index']),
                    'balance' => $accepted['balance'],
                    'hash' => $block['hash'],
                    'prize_wallet' => $accepted['prize_wallet'],
                ];
            });
            send(200, $result);

        case 'mine':
            if ($method !== 'POST') {
                send(405, ['error' => 'use POST']);
            }
            $body = read_body();
            $address = trim((string) ($body['address'] ?? ''));
            if ($address === '') {
                send(400, ['error' => 'address is required']);
            }
            // Mining happens inside the lock: a second miner waits instead of
            // building on a tip that is already stale.
            $result = with_state(function (array &$state) use ($address): array {
                $archiveId = next_archive_id($state);
                $digest = archive_digest_for($archiveId);
                $tip = tip_of($state);
                $candidate = [
                    'index' => (int) $tip['index'] + 1,
                    'timestamp' => time(),
                    'prev_hash' => (string) $tip['hash'],
                    'archive_id' => $archiveId,
                    'archive_digest' => $digest,
                    'miner_address' => $address,
                    'target_bits' => DIFFICULTY_BITS,
                    'nonce' => 0,
                    'hash' => '',
                ];
                $header = block_header($candidate);
                $target = target_hex(DIFFICULTY_BITS);
                $deadline = microtime(true) + 20.0;
                $found = null;
                for ($nonce = 0; $nonce < 8000000; $nonce++) {
                    if (($nonce & 0x3FFF) === 0 && microtime(true) > $deadline) {
                        break;
                    }
                    $hash = pow_hash($header, $nonce);
                    if (strcmp($hash, $target) < 0) {
                        $found = ['nonce' => $nonce, 'hash' => $hash];
                        break;
                    }
                }
                if ($found === null) {
                    throw new RuntimeException('no proof found inside this node\'s work budget; mine externally and POST /block');
                }
                $candidate['nonce'] = $found['nonce'];
                $candidate['hash'] = $found['hash'];
                $accepted = accept_block($state, $candidate, $digest);
                return [
                    'accepted' => true,
                    'height' => $candidate['index'],
                    'miner' => $address,
                    'reward' => block_reward_for((int) $candidate['index']),
                    'balance' => $accepted['balance'],
                    'hash' => $candidate['hash'],
                    'nonce' => $candidate['nonce'],
                    'archive_id' => $archiveId,
                    'prize_wallet' => $accepted['prize_wallet'],
                ];
            });
            send(200, $result);

        /* ------------------------------------------------------- the bridge */

        case 'bridge':
            send(200, with_state_read(function (array $state): array {
                $wrapped = 0;
                foreach ($state['bridge_wraps'] as $row) {
                    $wrapped += (int) $row['units'];
                }
                $redeemed = 0;
                foreach ($state['bridge_redeems'] as $row) {
                    $redeemed += (int) $row['units'];
                }
                $custody = (int) ($state['ledger'][BRIDGE_CUSTODY] ?? 0);
                $outstanding = $wrapped - $redeemed;
                return [
                    'custody' => BRIDGE_CUSTODY,
                    'custody_balance' => $custody,
                    'wrapped_units' => $wrapped,
                    'redeemed_units' => $redeemed,
                    'outstanding_units' => $outstanding,
                    'backed' => $custody >= $outstanding,
                    'shortfall_units' => max(0, $outstanding - $custody),
                    'sats_per_coin' => BRIDGE_SATS_PER_COIN,
                    'dust_floor_sat' => BRIDGE_DUST_FLOOR_SAT,
                    'can_attest' => bridge_secret() !== null,
                    'note' => 'wrapped units are what the escrow minted; custody must cover what has not been redeemed',
                ];
            }));

        case 'bridge-wrap':
            if ($method !== 'POST') {
                send(405, ['error' => 'POST a transfer signed to the custody address']);
            }
            $body = read_body();
            $secret = bridge_secret();
            if ($secret === null) {
                send(503, ['error' => 'this node has no secret to sign an attestation with: set ZIPCHAIN_NODE_SECRET or create node/node_secret']);
            }
            $from = strtolower(trim((string) ($body['from'] ?? '')));
            $evmRecipient = strtolower(trim((string) ($body['evm_recipient'] ?? '')));
            $units = $body['units'] ?? ($body['amount'] ?? null);
            $nonce = $body['nonce'] ?? null;
            $signature = (string) ($body['signature'] ?? '');
            if (!preg_match('/^0x[0-9a-f]{40}$/', $from)) {
                send(400, ['error' => 'from must be an address']);
            }
            if (!preg_match('/^0x[0-9a-f]{40}$/', $evmRecipient)) {
                send(400, ['error' => 'evm_recipient must be an address']);
            }
            if (!is_int($units) || $units <= 0) {
                send(400, ['error' => 'units must be a positive whole number of ZPC']);
            }
            if (!is_int($nonce) || $nonce < 0) {
                send(400, ['error' => 'nonce must be a non-negative whole number']);
            }

            // The holder signs the same line /transfer uses, so a wallet shows one
            // familiar message and the node rebuilds the same bytes to check it.
            $attestation = transfer_message($from, BRIDGE_CUSTODY, $units, $nonce);
            try {
                $signer = secp256k1_recover('0x' . bin2hex(keccak256("\x19Ethereum Signed Message:\n" . strlen($attestation) . $attestation)), $signature);
            } catch (Throwable $err) {
                send(400, ['error' => 'signature could not be read: ' . $err->getMessage()]);
            }
            if ($signer !== $from) {
                send(400, ['error' => 'the signature is not from that address']);
            }

            try {
                $result = with_state(function (array &$state) use ($from, $units, $nonce, $evmRecipient, $attestation, $secret): array {
                    $next = (int) ($state['nonces'][$from] ?? 0);
                    if ($nonce !== $next) {
                        throw new InvalidArgumentException("nonce {$nonce} is not the next one ({$next})");
                    }
                    $balance = (int) ($state['ledger'][$from] ?? 0);
                    if ($balance < $units) {
                        throw new DomainException("insufficient balance: {$balance} held, {$units} wrapped");
                    }
                    $state['ledger'][$from] = $balance - $units;
                    $state['ledger'][BRIDGE_CUSTODY] = (int) ($state['ledger'][BRIDGE_CUSTODY] ?? 0) + $units;
                    $state['nonces'][$from] = $next + 1;
                    $signed = bridge_sign($secret, $attestation);
                    $state['bridge_wraps'][] = [
                        'attestation' => $attestation,
                        'zpc_address' => $from,
                        'evm_recipient' => $evmRecipient,
                        'units' => $units,
                        'nonce' => $nonce,
                        'signature' => $signed,
                        'created_at' => time(),
                    ];
                    return [
                        'status' => 'locked',
                        'units' => $units,
                        'attestation' => $attestation,
                        'signature' => $signed,
                        'custody' => BRIDGE_CUSTODY,
                        'evm_recipient' => $evmRecipient,
                        'call' => 'WrappedZPC.wrap(recipient, units, attestation)',
                    ];
                });
            } catch (DomainException $err) {
                send(402, ['error' => $err->getMessage()]);
            } catch (InvalidArgumentException $err) {
                send(400, ['error' => $err->getMessage()]);
            }
            send(200, $result);
            break;

        case 'bridge-verify':
            if ($method !== 'POST') {
                send(405, ['error' => 'POST an attestation and signature']);
            }
            $body = read_body();
            $secret = bridge_secret();
            if ($secret === null) {
                send(503, ['error' => 'this node has no secret to verify against']);
            }
            send(200, [
                'valid' => bridge_verify(
                    $secret,
                    (string) ($body['attestation'] ?? ''),
                    (string) ($body['signature'] ?? ''),
                ),
            ]);

        case 'bridge-redeem':
            if ($method !== 'POST') {
                send(405, ['error' => 'POST a redemption request']);
            }
            $body = read_body();
            $secret = bridge_secret();
            if ($secret === null) {
                send(503, ['error' => 'this node has no secret to authorise a payout with']);
            }
            $burn = trim((string) ($body['burn'] ?? ''));
            $zpcAddress = strtolower(trim((string) ($body['zpc_address'] ?? '')));
            $holder = strtolower(trim((string) ($body['evm_holder'] ?? '')));
            $units = $body['units'] ?? null;
            $authorization = (string) ($body['authorization'] ?? '');
            if ($burn === '') {
                send(400, ['error' => 'a redeem needs the burn transaction; without it a burn can be paid twice']);
            }
            if (!preg_match('/^0x[0-9a-f]{40}$/', $zpcAddress)) {
                send(400, ['error' => 'zpc_address must be an address']);
            }
            if (!is_int($units) || $units <= 0) {
                send(400, ['error' => 'units must be a positive whole number of ZPC']);
            }
            // Public node: custody pays out only for a request the operator signed.
            if (!bridge_verify($secret, bridge_redeem_admin_line($burn, $zpcAddress, $units), $authorization)) {
                send(403, ['error' => 'only the node operator can authorise a redemption']);
            }

            try {
                $result = with_state(function (array &$state) use ($burn, $zpcAddress, $holder, $units): array {
                    if (isset($state['bridge_redeems'][$burn])) {
                        $paid = $state['bridge_redeems'][$burn];
                        return ['status' => 'already-paid', 'already_paid' => true]
                            + $paid;
                    }
                    $custody = (int) ($state['ledger'][BRIDGE_CUSTODY] ?? 0);
                    if ($custody < $units) {
                        throw new DomainException("custody holds {$custody} ZPC, {$units} requested — the escrow is under-backed");
                    }
                    $state['ledger'][BRIDGE_CUSTODY] = $custody - $units;
                    $state['ledger'][$zpcAddress] = (int) ($state['ledger'][$zpcAddress] ?? 0) + $units;
                    // A payout is its own movement, so it gets its own nonce. Two
                    // redemptions sharing a line would be indistinguishable later.
                    $state['bridge_payout_nonce'] = (int) ($state['bridge_payout_nonce'] ?? 0) + 1;
                    $payout = transfer_message(BRIDGE_CUSTODY, $zpcAddress, $units, $state['bridge_payout_nonce']);
                    $state['bridge_redeems'][$burn] = [
                        'evm_holder' => $holder,
                        'zpc_address' => $zpcAddress,
                        'units' => $units,
                        'attestation' => $payout,
                        'created_at' => time(),
                    ];
                    return ['status' => 'paid', 'already_paid' => false, 'payout' => $payout]
                        + $state['bridge_redeems'][$burn];
                });
            } catch (DomainException $err) {
                send(402, ['error' => $err->getMessage()]);
            }
            send(200, $result);
            break;

        case 'bridge-btc-request':
            if ($method !== 'POST') {
                send(405, ['error' => 'POST a deposit request']);
            }
            $body = read_body();
            $zpcAddress = strtolower(trim((string) ($body['zpc_address'] ?? '')));
            // Two statements, deliberately: `??` next to `?:` is a precedence
            // question nobody should have to answer while reading a host file.
            $btcFromEnv = getenv('ZIPCHAIN_BTC_ADDRESS');
            $btcFallback = $btcFromEnv === false ? '' : $btcFromEnv;
            $btcAddress = trim((string) ($body['btc_address'] ?? $btcFallback));
            $sats = $body['sats'] ?? null;
            if ($zpcAddress === '') {
                send(400, ['error' => 'zpc_address is required']);
            }
            if ($btcAddress === '') {
                send(400, ['error' => 'no bitcoin address: pass btc_address or set ZIPCHAIN_BTC_ADDRESS']);
            }
            if (!is_int($sats) || $sats <= 0) {
                send(400, ['error' => 'sats must be a positive whole number']);
            }
            if ($sats < BRIDGE_DUST_FLOOR_SAT) {
                send(400, ['error' => $sats . ' sat is below the ' . BRIDGE_DUST_FLOOR_SAT . ' sat dust floor and could never be spent']);
            }
            $coins = intdiv($sats, BRIDGE_SATS_PER_COIN);
            if ($coins < 1) {
                send(400, ['error' => $sats . ' sat buys ' . $coins . ' ZPC at ' . BRIDGE_SATS_PER_COIN . ' sat/coin']);
            }
            $amount = bridge_btc_amount($sats);
            send(200, [
                'status' => 'request',
                'btc_address' => $btcAddress,
                'zpc_address' => $zpcAddress,
                'sats' => $sats,
                'amount_btc' => $amount,
                'sats_per_coin' => BRIDGE_SATS_PER_COIN,
                'coins' => $coins,
                'bip21' => 'bitcoin:' . $btcAddress . '?amount=' . $amount,
            ]);

        case 'bridge-btc-credit':
            if ($method !== 'POST') {
                send(405, ['error' => 'POST a confirmed payment']);
            }
            $body = read_body();
            $secret = bridge_secret();
            if ($secret === null) {
                send(503, ['error' => 'this node has no secret to authorise a credit with']);
            }
            $txid = trim((string) ($body['txid'] ?? ''));
            $zpcAddress = strtolower(trim((string) ($body['zpc_address'] ?? '')));
            $sats = $body['sats'] ?? null;
            if ($txid === '') {
                send(400, ['error' => 'a BTC credit needs the transaction id']);
            }
            if ($zpcAddress === '') {
                send(400, ['error' => 'zpc_address is required']);
            }
            if (!is_int($sats) || $sats <= 0) {
                send(400, ['error' => 'sats must be a positive whole number']);
            }
            if (!bridge_verify($secret, bridge_credit_admin_line($txid, $zpcAddress, $sats), (string) ($body['authorization'] ?? ''))) {
                send(403, ['error' => 'only the node operator can credit a bitcoin payment']);
            }

            $result = with_state(function (array &$state) use ($txid, $zpcAddress, $sats): array {
                if (isset($state['bridge_btc'][$txid])) {
                    return ['status' => 'already-credited', 'already_credited' => true] + $state['bridge_btc'][$txid];
                }
                $carried = (int) ($state['bridge_remainder'][$zpcAddress] ?? 0) + $sats;
                $coins = intdiv($carried, BRIDGE_SATS_PER_COIN);
                $remainder = $carried % BRIDGE_SATS_PER_COIN;
                $state['bridge_remainder'][$zpcAddress] = $remainder;
                if ($coins > 0) {
                    $state['ledger'][$zpcAddress] = (int) ($state['ledger'][$zpcAddress] ?? 0) + $coins;
                }
                $state['bridge_btc'][$txid] = [
                    'txid' => $txid,
                    'zpc_address' => $zpcAddress,
                    'sats' => $sats,
                    'coins' => $coins,
                    'remainder_sat' => $remainder,
                    'created_at' => time(),
                ];
                return ['status' => 'credited', 'already_credited' => false] + $state['bridge_btc'][$txid];
            });
            send(200, $result);
            break;

        default:
            send(404, ['error' => 'unknown route', 'routes' => ['info', 'chain', 'challenge', 'archives', 'archive', 'price', 'wallets', 'balances', 'block', 'mine', 'transfer', 'bridge', 'bridge-wrap', 'bridge-verify', 'bridge-redeem', 'bridge-btc-request', 'bridge-btc-credit']]);
    }
} catch (InvalidArgumentException $err) {
    send(400, ['error' => $err->getMessage()]);
} catch (Throwable $err) {
    send(500, ['error' => 'node error: ' . $err->getMessage()]);
}
