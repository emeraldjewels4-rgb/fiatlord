<?php
declare(strict_types=1);

/**
 * Vectors for lib/secp256k1.php.
 *
 *   php deploy/x10hosting/api/zipchain/lib/secp256k1.check.php
 *
 * Two kinds of vector:
 *
 *   - published keccak-256 values, and the padding boundaries (135 and 136
 *     bytes) where the domain byte and the final 0x80 collide in one byte;
 *   - private key -> address pairs whose addresses are fixed in every Ethereum
 *     client. `1`, `2` and `3` are the canonical low-scalar list, the
 *     `ac0974be…` key is Hardhat's account #0 and `4c0883a6…` is the key from
 *     the Ethereum wiki's key-derivation example. Each is checked in both
 *     forms: the lower-case one the node stores and hands out, and the EIP-55
 *     mixed-case one every wallet displays — the second also proves the
 *     checksum hash, since it is keccak-256 of the address itself.
 *
 * The values were cross-checked against `ethers.keccak256` and
 * `new ethers.Wallet(key).address`, then frozen here: this file is run by the
 * CI zipchain job, which installs PHP and no Node packages, so it must not
 * depend on ethers to know the right answer.
 *
 * Exit status is the verdict: 0 when every vector matches, 1 otherwise.
 */

require __DIR__ . '/secp256k1.php';

$failures = 0;
$checks = 0;

function check(string $label, string $actual, string $expected): void
{
    global $failures, $checks;
    $checks++;
    if ($actual === $expected) {
        echo "  ok   {$label}\n";
        return;
    }
    $failures++;
    echo "  FAIL {$label}\n       expected {$expected}\n       actual   {$actual}\n";
}

function check_true(string $label, bool $condition, string $detail = ''): void
{
    global $failures, $checks;
    $checks++;
    if ($condition) {
        echo "  ok   {$label}\n";
        return;
    }
    $failures++;
    echo "  FAIL {$label}" . ($detail === '' ? '' : "\n       {$detail}") . "\n";
}

/* ------------------------------------------------------------------ keccak */

echo "keccak-256\n";
$keccak = [
    'empty' => ['', 'c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470'],
    'abc' => ['abc', '4e03657aea45a94fc7d47ba826c8d667c0d1e6e33a64a036ec44f58fa12d6c45'],
    'pangram' => [
        'The quick brown fox jumps over the lazy dog',
        '4d741b6f1eb29cb2a9b9911c82f56fa8d73b04959d3d9d222895df6c0b28aa15',
    ],
    // One byte short of the 136-byte rate: the 0x01 and 0x80 land on one byte.
    '135 bytes' => [str_repeat('a', 135), '34367dc248bbd832f4e3e69dfaac2f92638bd0bbd18f2912ba4ef454919cf446'],
    // Exactly one rate block, so the whole padding is a second block.
    '136 bytes' => [str_repeat('a', 136), 'a6c4d403279fe3e0af03729caada8374b5ca54d8065329a3ebcaeb4b60aa386e'],
    // More than one absorbed block.
    '300 bytes' => [str_repeat('a', 300), '5b7e0e47a96f32a88b4f14ca177982790807c40e1a105742ba0fc1babe1ef826'],
];
foreach ($keccak as $label => [$input, $expected]) {
    check($label, bin2hex(keccak256($input)), $expected);
}

/* ---------------------------------------------------------- keys and addresses */

echo "\nsecp256k1 -> address\n";
// Each entry: private key, lower-case address (the node's canonical form), the
// published EIP-55 checksummed address, and the public key's X coordinate.
$vectors = [
    'key 1' => [
        '0000000000000000000000000000000000000000000000000000000000000001',
        '0x7e5f4552091a69125d5dfcb7b8c2659029395bdf',
        '0x7E5F4552091A69125d5DfCb7b8C2659029395Bdf',
        // The uncompressed X coordinate for key 1, which is G's own x.
        '79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798',
    ],
    'key 2' => [
        '0000000000000000000000000000000000000000000000000000000000000002',
        '0x2b5ad5c4795c026514f8317c7a215e218dccd6cf',
        '0x2B5AD5c4795c026514f8317c7a215E218DcCD6cF',
        'c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5',
    ],
    'key 3' => [
        '0000000000000000000000000000000000000000000000000000000000000003',
        '0x6813eb9362372eef6200f3b1dbc3f819671cba69',
        '0x6813Eb9362372EEF6200f3b1dbC3f819671cBA69',
        'f9308a019258c31049344f85f89d5229b531c845836f99b08601f113bce036f9',
    ],
    'hardhat account 0' => [
        'ac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80',
        '0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266',
        '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266',
        '8318535b54105d4a7aae60c08fc45f9687181b4fdfc625bd1a753fa7397fed75',
    ],
    'ethereum wiki example' => [
        '4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318',
        '0x2c7536e3605d9c16a7a3d7b1898e529396a65c23',
        '0x2c7536E3605D9C16a7a3D7b1898e529396a65c23',
        '4e3b81af9c2234cad09d679ce6035ed1392347ce64ce405f5dcd36228a25de6e',
    ],
];

foreach ($vectors as $label => [$privateKey, $address, $checksummed, $expectedX]) {
    $pair = secp256k1_keypair($privateKey);
    check("{$label} address", $pair['address'], $address);
    check("{$label} EIP-55 form", '0x' . eip55_checksum(substr($address, 2)), $checksummed);
    check_true(
        "{$label} public key is uncompressed 04||X||Y",
        strlen($pair['public_key']) === 130 && str_starts_with($pair['public_key'], '04'),
        "got {$pair['public_key']}",
    );
    check("{$label} public key X", substr($pair['public_key'], 2, 64), $expectedX);
    // The address and public_key fields must be the same derivation, not two.
    check("{$label} address matches its own public key", secp256k1_address($privateKey), $pair['address']);
    // `private_key` is what a miner imports to keep a prize, so it has to be the
    // key this address came from — every digit of it. The three low scalars above
    // start with 63 zeros, so a mask-based `ltrim($hex, '0x')` shows up here as a
    // one-character key rather than a flake nobody reproduces.
    check("{$label} private key round-trips", $pair['private_key'], $privateKey);
    check(
        "{$label} private key with a 0x prefix round-trips",
        secp256k1_keypair('0x' . $privateKey)['private_key'],
        $privateKey,
    );
}

/* ------------------------------------------------------------ curve invariants */

echo "\ncurve invariants\n";
$p = ec_prime();
$seven = ec_from_int(7);

foreach ($vectors as $label => [$privateKey]) {
    $publicKey = secp256k1_public_key($privateKey);
    $x = ec_from_hex(substr($publicKey, 2, 64));
    $y = ec_from_hex(substr($publicKey, 66, 64));
    // y^2 == x^3 + 7 (mod p): the point is actually on the curve.
    $left = ec_mulmod($y, $y);
    $right = ec_addmod(ec_mulmod(ec_mulmod($x, $x), $x), $seven);
    check_true("{$label} lies on secp256k1", limbs_cmp($left, $right) === 0);
    check_true("{$label} X and Y are below p", limbs_cmp($x, $p) < 0 && limbs_cmp($y, $p) < 0);
}

// G must be the generator the vectors assume.
$generator = ec_generator();
check('generator X', ec_to_hex($generator[0]), '79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798');
check('generator Y', ec_to_hex($generator[1]), '483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8');

// (n - 1) * G == -G, i.e. x is G's x and y is p - G's y. This is the one check
// that proves the scalar loop and the group order agree with each other; a
// multiplication that silently added one point too many or too few fails here
// while every small-scalar vector above still passes.
$nMinusOne = limbs_sub(ec_order(), ec_from_int(1));
[$nx, $ny] = ec_to_affine(ec_mul_generator($nMinusOne));
check('(n-1)G X == G X', ec_to_hex($nx), ec_to_hex($generator[0]));
check('(n-1)G Y == p - G Y', ec_to_hex($ny), ec_to_hex(ec_submod($p, $generator[1])));

/* ------------------------------------------------------------- rejections */

echo "\ninvalid keys\n";
foreach ([
    'zero' => '0',
    'order n' => 'fffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141',
    '2^256 - 1' => 'ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff',
] as $label => $key) {
    $threw = false;
    try {
        secp256k1_address($key);
    } catch (InvalidArgumentException $expected) {
        $threw = true;
    }
    check_true("{$label} is refused", $threw);
}

// n - 1 is the largest valid key, and it must be accepted.
$accepted = false;
try {
    secp256k1_address('fffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364140');
    $accepted = true;
} catch (Throwable $error) {
    $accepted = false;
}
check_true('n - 1 is accepted', $accepted);

/* ---------------------------------------------------------- signatures */

/* ------------------------------------------------- reduction mod n */

// Before any signature is checked, the arithmetic underneath it is checked
// directly. bn_mod is the one function every verification passes through, and
// its predecessor could spin instead of dividing, so these pin its behaviour on
// known values rather than hoping an ECDSA vector would notice.
echo "
modulus checks
";
$orderLimbs = ec_order();
$hexOf = static fn (array $limbs): string => limbs_to_hex64($limbs);

check('n mod n is zero', $hexOf(bn_mod($orderLimbs, $orderLimbs)), str_repeat('0', 64));
check(
    'n - 1 mod n is n - 1',
    $hexOf(bn_mod(limbs_sub($orderLimbs, ec_from_int(1)), $orderLimbs)),
    'fffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364140',
);
check(
    'n + 1 mod n is 1',
    $hexOf(bn_mod(limbs_add($orderLimbs, ec_from_int(1)), $orderLimbs)),
    str_repeat('0', 63) . '1',
);
check(
    'a multiple of n reduces to zero',
    $hexOf(bn_mod(limbs_mul($orderLimbs, limbs_sub($orderLimbs, ec_from_int(1))), $orderLimbs)),
    str_repeat('0', 64),
);
// p mod n = p - n, a 129-bit value — the case where the estimate in the old
// shift-and-subtract loop was worst.
check(
    'p mod n is p - n',
    $hexOf(bn_mod(ec_prime(), $orderLimbs)),
    '000000000000000000000000000000014551231950b75fc4402da1722fc9baee',
);
check(
    '(n - 1)^2 mod n is 1',
    $hexOf(bn_mulmod(limbs_sub($orderLimbs, ec_from_int(1)), limbs_sub($orderLimbs, ec_from_int(1)), $orderLimbs)),
    str_repeat('0', 63) . '1',
);
check(
    '2 * inv(2) mod n is 1',
    $hexOf(bn_mulmod(ec_from_int(2), bn_inv(ec_from_int(2), $orderLimbs), $orderLimbs)),
    str_repeat('0', 63) . '1',
);
check(
    'inv(n - 1) mod n is n - 1',
    $hexOf(bn_inv(limbs_sub($orderLimbs, ec_from_int(1)), $orderLimbs)),
    'fffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364140',
);
check(
    'p is not reduced as if it were already below n',
    $hexOf(bn_mod(ec_prime(), ec_prime())),
    str_repeat('0', 64),
);

// Frozen from ethers 6.17 (`wallet.signMessage` over the message a transfer
// uses), because CI installs no Node packages. The JavaScript node verifies the
// same vector in `zipchain-worker/test/secp256k1.check.mjs`, so the two nodes are
// held to one answer rather than to each other.
echo "\nsigned transfers\n";
$transferMessage = 'zipchain/transfer:0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266:'
    . '0xabababababababababababababababababababab:120:0';
$transferDigest = '0xa2d182908ee534fa8c2c7eb418c082b160479e9917c8fb09341ddf3c8bc3f740';
$ethersSignature = '0xcd1d736e1b18ae14bf0d7965e1336a0d50e8adae12fc13a01b769b5b4f31600b'
    . '7bbac86b3ed5f1bdbc3cfa1444230731d9d9d179df94cd5d37c571d58fd96bbd1c';
$sender = '0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266';

// EIP-191, the same prefix a wallet's "sign message" applies — the plain hash
// of the text is not what gets signed.
$prefixed = "\x19Ethereum Signed Message:\n" . strlen($transferMessage) . $transferMessage;
check('personal_sign digest of the transfer', bin2hex(keccak256($prefixed)), substr($transferDigest, 2));
check('a wallet signature recovers its own address', secp256k1_recover($transferDigest, $ethersSignature), $sender);

// The same signature must not authorise a different digest, or a different
// amount — that is the whole reason the amount is inside the signed text.
$otherDigest = '0x' . str_repeat('11', 32);
check_true(
    'a different digest recovers somebody else',
    secp256k1_recover($otherDigest, $ethersSignature) !== $sender,
);
$swapped = 'zipchain/transfer:' . $sender . ':0x' . str_repeat('ab', 20) . ':1200:0';
check_true(
    'the amount cannot be swapped after signing',
    secp256k1_recover('0x' . bin2hex(keccak256($swapped)), $ethersSignature) !== $sender,
);

// Refusals: a signature that is not 65 bytes, an r off the curve, a bad byte.
foreach ([
    'short signature' => $transferDigest . ':' . 'abcd',
    'r of zero' => $transferDigest . ':0x' . str_repeat('0', 128) . '1b',
    'recovery byte 5' => $transferDigest . ':' . substr($ethersSignature, 2, 128) . '05',
] as $label => $case) {
    [$digest, $signature] = explode(':', $case, 2);
    $refused = false;
    try {
        secp256k1_recover($digest, $signature);
    } catch (Throwable $error) {
        $refused = true;
    }
    check_true("{$label} is refused", $refused);
}

/* ------------------------------------------------------------ verdict */

echo "\n";
if ($failures > 0) {
    echo "FAILED: {$failures} of {$checks} checks\n";
    exit(1);
}
echo "PASS: {$checks} checks (keccak-256, key derivation, addresses, curve invariants)\n";
