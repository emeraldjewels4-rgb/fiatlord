<?php
declare(strict_types=1);

/**
 * secp256k1 key derivation and Ethereum-style addresses, in plain PHP.
 *
 * Why this is hand-rolled rather than three lines of openssl:
 *
 *   - the shared host this node runs on has no openssl, gmp or bcmath
 *     (`openssl_pkey_new()` is undefined there, checked on the real host), so
 *     there is no keygen to call;
 *   - PHP's hash extension has `sha3-256`, but Ethereum addresses use the
 *     original keccak-256 padding, which is a different digest. `hash()` cannot
 *     produce it.
 *
 * So both halves live here: keccak-f[1600] and the secp256k1 scalar
 * multiplication that turns a private key into a public key. That makes a
 * ZipChain prize wallet a real key — the address derives the way an Ethereum
 * address does, so the same private key imports into any EVM wallet and the
 * same address shows up. Nothing here signs; it only derives.
 *
 * Representation:
 *   - 256-bit integers are 16 little-endian limbs of 16 bits, held in PHP ints.
 *     Base 2^16 keeps every product and every partial sum inside a 64-bit int
 *     (a limb product is < 2^32 and at most 16 of them accumulate, so the worst
 *     case is < 2^36), which is why this does not need gmp.
 *   - curve points are Jacobian [X, Y, Z] triples of those integers. With Z = 1
 *     that is an affine point; Z = 0 is the point at infinity.
 *   - keccak lanes are 64-bit values split into [lo, hi] pairs of 32-bit ints,
 *     because PHP ints are signed and a bare 64-bit shift would drag sign bits
 *     into the result.
 *
 * No part of this file is on a request path: `lib/.htaccess` refuses it over
 * HTTP and the node only `require`s it.
 */

/* ------------------------------------------------------------- keccak-256 */

const KEC_MASK32 = 0xFFFFFFFF;

/** 64-bit lane rotation, with the lane held as [lo, hi]. */
function kec_rotl(int $lo, int $hi, int $n): array
{
    $n &= 63;
    if ($n === 0) {
        return [$lo, $hi];
    }
    if ($n === 32) {
        return [$hi, $lo];
    }
    if ($n < 32) {
        return [
            (($lo << $n) | ($hi >> (32 - $n))) & KEC_MASK32,
            (($hi << $n) | ($lo >> (32 - $n))) & KEC_MASK32,
        ];
    }
    $m = $n - 32;
    return [
        (($hi << $m) | ($lo >> (32 - $m))) & KEC_MASK32,
        (($lo << $m) | ($hi >> (32 - $m))) & KEC_MASK32,
    ];
}

/** The 24 iota round constants, as 64-bit hex. */
function kec_round_constants(): array
{
    static $lanes = null;
    if ($lanes !== null) {
        return $lanes;
    }
    static $hex = [
        '0000000000000001', '0000000000008082', '800000000000808a', '8000000080008000',
        '000000000000808b', '0000000080000001', '8000000080008081', '8000000000008009',
        '000000000000008a', '0000000000000088', '0000000080008009', '000000008000000a',
        '000000008000808b', '800000000000008b', '8000000000008089', '8000000000008003',
        '8000000000008002', '8000000000000080', '000000000000800a', '800000008000000a',
        '8000000080008081', '8000000000008080', '0000000080000001', '8000000080008008',
    ];
    $lanes = [];
    foreach ($hex as $value) {
        $lanes[] = [hexdec(substr($value, 8)), hexdec(substr($value, 0, 8))];
    }
    return $lanes;
}

/** rho offsets, indexed [x][y]. */
function kec_rho(): array
{
    return [
        [0, 36, 3, 41, 18],
        [1, 44, 10, 45, 2],
        [62, 6, 43, 15, 61],
        [28, 55, 25, 21, 56],
        [27, 20, 39, 8, 14],
    ];
}

/** One keccak-f[1600] permutation over 25 [lo, hi] lanes. */
function kec_permute(array $a): array
{
    $rc = kec_round_constants();
    $rho = kec_rho();
    $b = array_fill(0, 25, [0, 0]);

    for ($round = 0; $round < 24; $round++) {
        // theta: column parities, then D[x] = C[x-1] ^ rot(C[x+1], 1).
        $c = [];
        for ($x = 0; $x < 5; $x++) {
            $lo = 0;
            $hi = 0;
            for ($y = 0; $y < 5; $y++) {
                $lane = $a[$x + 5 * $y];
                $lo ^= $lane[0];
                $hi ^= $lane[1];
            }
            $c[$x] = [$lo, $hi];
        }
        for ($x = 0; $x < 5; $x++) {
            $left = $c[($x + 4) % 5];
            $right = $c[($x + 1) % 5];
            $rot = kec_rotl($right[0], $right[1], 1);
            $d = [$left[0] ^ $rot[0], $left[1] ^ $rot[1]];
            for ($y = 0; $y < 5; $y++) {
                $i = $x + 5 * $y;
                $a[$i][0] ^= $d[0];
                $a[$i][1] ^= $d[1];
            }
        }

        // rho + pi: B[y, 2x+3y] = rot(A[x, y], r[x][y]).
        for ($x = 0; $x < 5; $x++) {
            for ($y = 0; $y < 5; $y++) {
                $lane = $a[$x + 5 * $y];
                $b[$y + 5 * ((2 * $x + 3 * $y) % 5)] = kec_rotl($lane[0], $lane[1], $rho[$x][$y]);
            }
        }

        // chi: A[x, y] = B[x, y] ^ (~B[x+1, y] & B[x+2, y]).
        // The mask is implicit: B values are 32-bit, so `&` clears the sign bits
        // that `~` brings in.
        for ($y = 0; $y < 5; $y++) {
            for ($x = 0; $x < 5; $x++) {
                $i = $x + 5 * $y;
                $i1 = (($x + 1) % 5) + 5 * $y;
                $i2 = (($x + 2) % 5) + 5 * $y;
                $a[$i] = [
                    $b[$i][0] ^ ((~$b[$i1][0]) & $b[$i2][0]),
                    $b[$i][1] ^ ((~$b[$i1][1]) & $b[$i2][1]),
                ];
            }
        }

        // iota.
        $a[0] = [$a[0][0] ^ $rc[$round][0], $a[0][1] ^ $rc[$round][1]];
    }

    return $a;
}

/**
 * keccak-256 — the pre-NIST padding Ethereum uses (domain byte 0x01), not
 * SHA3-256 (0x06). Rate 136 bytes, capacity 64.
 */
function keccak256(string $bytes): string
{
    $rate = 136;
    $state = array_fill(0, 25, [0, 0]);

    $pad = $rate - (strlen($bytes) % $rate);
    if ($pad === 1) {
        // The 0x01 and the 0x80 land on the same byte.
        $padded = $bytes . "\x81";
    } else {
        $padded = $bytes . "\x01" . str_repeat("\x00", $pad - 2) . "\x80";
    }

    $length = strlen($padded);
    for ($offset = 0; $offset < $length; $offset += $rate) {
        for ($lane = 0; $lane < 17; $lane++) {
            $p = $offset + 8 * $lane;
            $lo = ord($padded[$p])
                | (ord($padded[$p + 1]) << 8)
                | (ord($padded[$p + 2]) << 16)
                | (ord($padded[$p + 3]) << 24);
            $hi = ord($padded[$p + 4])
                | (ord($padded[$p + 5]) << 8)
                | (ord($padded[$p + 6]) << 16)
                | (ord($padded[$p + 7]) << 24);
            $state[$lane] = [$state[$lane][0] ^ $lo, $state[$lane][1] ^ $hi];
        }
        $state = kec_permute($state);
    }

    // The first 32 bytes of the state, little-endian per lane.
    $out = '';
    for ($lane = 0; $lane < 4; $lane++) {
        [$lo, $hi] = $state[$lane];
        $out .= chr($lo & 0xFF) . chr(($lo >> 8) & 0xFF) . chr(($lo >> 16) & 0xFF) . chr(($lo >> 24) & 0xFF)
            . chr($hi & 0xFF) . chr(($hi >> 8) & 0xFF) . chr(($hi >> 16) & 0xFF) . chr(($hi >> 24) & 0xFF);
    }
    return $out;
}

/* --------------------------------------------------- 256-bit limb arithmetic */

/** secp256k1 field prime, 2^256 - 2^32 - 977. */
function ec_prime(): array
{
    static $p = null;
    if ($p === null) {
        $p = ec_from_hex('fffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2f');
    }
    return $p;
}

/** Group order n — a private key must be below it. */
function ec_order(): array
{
    static $n = null;
    if ($n === null) {
        $n = ec_from_hex('fffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141');
    }
    return $n;
}

/** Generator point, affine. */
function ec_generator(): array
{
    static $g = null;
    if ($g === null) {
        $g = [
            ec_from_hex('79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798'),
            ec_from_hex('483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8'),
        ];
    }
    return $g;
}

function ec_from_int(int $value): array
{
    $limbs = array_fill(0, 16, 0);
    $limbs[0] = $value & 0xFFFF;
    $limbs[1] = ($value >> 16) & 0xFFFF;
    return $limbs;
}

/** 64 hex chars (an optional 0x prefix is dropped) to 16 little-endian limbs. */
function ec_from_hex(string $hex): array
{
    if (str_starts_with($hex, '0x') || str_starts_with($hex, '0X')) {
        $hex = substr($hex, 2);
    }
    $hex = ltrim($hex, '0');
    if ($hex === '') {
        $hex = '0';
    }
    if (strlen($hex) > 64) {
        throw new InvalidArgumentException('not a 256-bit value');
    }
    $hex = str_pad($hex, 64, '0', STR_PAD_LEFT);
    $limbs = [];
    for ($i = 0; $i < 16; $i++) {
        $limbs[$i] = (int) hexdec(substr($hex, 64 - 4 * ($i + 1), 4));
    }
    return $limbs;
}

function ec_to_hex(array $a): string
{
    $hex = '';
    for ($i = count($a) - 1; $i >= 0; $i--) {
        $hex .= sprintf('%04x', $a[$i] & 0xFFFF);
    }
    return ltrim($hex, '0') === '' ? '0' : ltrim($hex, '0');
}

/** Drop zero limbs above the most significant non-zero one. */
function limbs_trim(array $a): array
{
    $i = count($a) - 1;
    while ($i >= 0 && $a[$i] === 0) {
        $i--;
    }
    return $i < 0 ? [] : array_slice($a, 0, $i + 1);
}

function limbs_cmp(array $a, array $b): int
{
    $la = count($a);
    $lb = count($b);
    if ($la !== $lb) {
        return $la < $lb ? -1 : 1;
    }
    for ($i = $la - 1; $i >= 0; $i--) {
        if ($a[$i] !== $b[$i]) {
            return $a[$i] < $b[$i] ? -1 : 1;
        }
    }
    return 0;
}

/** a + b for any lengths; the result is trimmed. */
function limbs_add(array $a, array $b): array
{
    $length = max(count($a), count($b));
    $out = [];
    $carry = 0;
    for ($i = 0; $i < $length; $i++) {
        $sum = ($a[$i] ?? 0) + ($b[$i] ?? 0) + $carry;
        $out[$i] = $sum & 0xFFFF;
        $carry = $sum >> 16;
    }
    if ($carry > 0) {
        $out[$length] = $carry;
    }
    return $out;
}

/** a - b, requiring a >= b. */
function limbs_sub(array $a, array $b): array
{
    $out = [];
    $borrow = 0;
    $length = count($a);
    for ($i = 0; $i < $length; $i++) {
        $diff = $a[$i] - ($b[$i] ?? 0) - $borrow;
        if ($diff < 0) {
            $diff += 0x10000;
            $borrow = 1;
        } else {
            $borrow = 0;
        }
        $out[$i] = $diff;
    }
    return limbs_trim($out);
}

/** a * b for any lengths, by schoolbook over 16-bit limbs. */
function limbs_mul(array $a, array $b): array
{
    if (count($a) === 0 || count($b) === 0) {
        return [];
    }
    $out = array_fill(0, count($a) + count($b), 0);
    foreach ($a as $i => $ai) {
        if ($ai === 0) {
            continue;
        }
        foreach ($b as $j => $bj) {
            // ai * bj < 2^32, and at most 16 of them land on one slot before
            // the carry pass below, so the accumulator stays well inside 2^63.
            $out[$i + $j] += $ai * $bj;
        }
    }
    $carry = 0;
    for ($i = 0; $i < count($out); $i++) {
        $value = $out[$i] + $carry;
        $out[$i] = $value & 0xFFFF;
        $carry = $value >> 16;
    }
    return limbs_trim($out);
}

/**
 * Reduce any value below 2^512 modulo p.
 *
 * p is pseudo-Mersenne: 2^256 ≡ 2^32 + 977, so the high half can be folded into
 * the low half with a multiply by that small constant instead of a division.
 * Three folds take 512 bits down under 2^256; the final reduction is a compare
 * and subtract.
 */
function ec_reduce(array $value): array
{
    $c = [977, 0, 1]; // 2^32 + 977
    $value = limbs_trim($value);
    $guard = 0;

    while (count($value) > 16) {
        if (++$guard > 8) {
            throw new RuntimeException('modular reduction did not converge');
        }
        $low = array_slice($value, 0, 16);
        $high = array_slice($value, 16);
        $value = limbs_add($low, limbs_mul($high, $c));
    }

    $value = array_pad($value, 16, 0);
    $p = ec_prime();
    while (limbs_cmp($value, $p) >= 0) {
        $value = array_pad(limbs_sub($value, $p), 16, 0);
    }
    return $value;
}

function ec_mulmod(array $a, array $b): array
{
    return ec_reduce(limbs_mul($a, $b));
}

function ec_addmod(array $a, array $b): array
{
    return ec_reduce(limbs_add($a, $b));
}

function ec_submod(array $a, array $b): array
{
    if (limbs_cmp($a, $b) >= 0) {
        return array_pad(limbs_sub($a, $b), 16, 0);
    }
    return array_pad(limbs_sub(ec_prime(), limbs_sub($b, $a)), 16, 0);
}

/** a^-1 mod p, by Fermat: a^(p-2). */
function ec_inv(array $a): array
{
    $exponent = limbs_sub(ec_prime(), ec_from_int(2));
    $result = ec_from_int(1);
    for ($i = 255; $i >= 0; $i--) {
        $result = ec_mulmod($result, $result);
        if ((($exponent[$i >> 4] ?? 0) >> ($i & 15)) & 1) {
            $result = ec_mulmod($result, $a);
        }
    }
    return $result;
}

/* --------------------------------------------------------- curve arithmetic */

/** Z = 0 is the point at infinity. */
function ec_is_infinity(array $point): bool
{
    return limbs_trim($point[2]) === [];
}

/** dbl-2009-l, for a curve with a = 0. */
function ec_double(array $point): array
{
    [$x, $y, $z] = $point;
    if (ec_is_infinity($point) || limbs_trim($y) === []) {
        return [$x, $y, $z];
    }

    $a = ec_mulmod($x, $x);
    $b = ec_mulmod($y, $y);
    $c = ec_mulmod($b, $b);
    $d = ec_submod(
        ec_submod(ec_mulmod(ec_addmod($x, $b), ec_addmod($x, $b)), $a),
        $c,
    );
    $d = ec_addmod($d, $d);
    $e = ec_addmod(ec_addmod($a, $a), $a);
    $f = ec_mulmod($e, $e);
    $eight = ec_from_int(8);
    $three = ec_from_int(3);

    $x3 = ec_submod($f, ec_addmod($d, $d));
    $y3 = ec_submod(
        ec_mulmod($e, ec_submod($d, $x3)),
        ec_mulmod($eight, $c),
    );
    $z3 = ec_addmod(ec_mulmod($y, $z), ec_mulmod($y, $z));

    unset($three);
    return [$x3, $y3, $z3];
}

/** add-2007-bl, mixed: a Jacobian point plus an affine one (Z = 1). */
function ec_add_affine(array $point, array $affine): array
{
    [$x1, $y1, $z1] = $point;
    [$x2, $y2] = $affine;

    if (ec_is_infinity($point)) {
        return [$x2, $y2, ec_from_int(1)];
    }

    $z1z1 = ec_mulmod($z1, $z1);
    $u2 = ec_mulmod($x2, $z1z1);
    $s2 = ec_mulmod($y2, ec_mulmod($z1, $z1z1));
    $h = ec_submod($u2, $x1);
    $r = ec_submod($s2, $y1);
    $r = ec_addmod($r, $r);

    if (limbs_trim($h) === []) {
        // Same x: either the same point (double it) or its negation.
        if (limbs_trim($r) === []) {
            return ec_double($point);
        }
        return [ec_from_int(0), ec_from_int(1), ec_from_int(0)];
    }

    $hh = ec_mulmod($h, $h);
    $i = ec_mulmod(ec_from_int(4), $hh);
    $j = ec_mulmod($h, $i);
    $v = ec_mulmod($x1, $i);
    $x3 = ec_submod(ec_submod(ec_mulmod($r, $r), $j), ec_addmod($v, $v));
    $y3 = ec_submod(
        ec_mulmod($r, ec_submod($v, $x3)),
        ec_mulmod(ec_addmod($y1, $y1), $j),
    );
    $z3 = ec_submod(
        ec_submod(ec_mulmod(ec_addmod($z1, $h), ec_addmod($z1, $h)), $z1z1),
        $hh,
    );

    return [$x3, $y3, $z3];
}

/** k * G, for a 16-limb scalar. */
function ec_mul_generator(array $scalar): array
{
    $generator = ec_generator();
    $acc = [ec_from_int(0), ec_from_int(1), ec_from_int(0)]; // infinity

    for ($bit = 255; $bit >= 0; $bit--) {
        $acc = ec_double($acc);
        if ((($scalar[$bit >> 4] ?? 0) >> ($bit & 15)) & 1) {
            $acc = ec_add_affine($acc, $generator);
        }
    }

    return $acc;
}

/** Jacobian back to affine: multiply through by Z^-1 and Z^-2. */
function ec_to_affine(array $point): array
{
    if (ec_is_infinity($point)) {
        throw new RuntimeException('the point at infinity has no affine form');
    }
    [$x, $y, $z] = $point;
    if (limbs_trim($z) === ec_from_int(1)) {
        return [$x, $y];
    }
    $zinv = ec_inv($z);
    $zinv2 = ec_mulmod($zinv, $zinv);
    $zinv3 = ec_mulmod($zinv2, $zinv);
    return [ec_mulmod($x, $zinv2), ec_mulmod($y, $zinv3)];
}

/* ---------------------------------------------------------------- addresses */

/**
 * The uncompressed public key: 0x04 || X (32 bytes) || Y (32 bytes), as hex
 * without the 0x. This is the form the SEC1 encoding everyone else expects.
 */
function secp256k1_public_key(string $privateKeyHex): string
{
    $scalar = ec_from_hex($privateKeyHex);
    if (limbs_trim($scalar) === [] || limbs_cmp($scalar, ec_order()) >= 0) {
        throw new InvalidArgumentException('a private key must be in [1, n-1]');
    }
    [$x, $y] = ec_to_affine(ec_mul_generator($scalar));
    return '04' . str_pad(ec_to_hex($x), 64, '0', STR_PAD_LEFT)
        . str_pad(ec_to_hex($y), 64, '0', STR_PAD_LEFT);
}

/** EIP-55: upper-case the address nibbles whose keccak hash nibble is 8 or more. */
function eip55_checksum(string $lowerHex): string
{
    $hash = bin2hex(keccak256($lowerHex));
    $out = '';
    for ($i = 0; $i < 40; $i++) {
        $char = $lowerHex[$i];
        $out .= hexdec($hash[$i]) >= 8 ? strtoupper($char) : $char;
    }
    return $out;
}

/**
 * The address a private key owns: keccak-256 of the uncompressed public key
 * without its 0x04 prefix, last 20 bytes.
 *
 * Lower case, deliberately. The ledger is keyed by this string, and an address
 * that is sometimes checksummed and sometimes not is two different keys: a
 * balance written under `0xAbC…` would be invisible to a lookup for `0xabc…`.
 * Ethereum's own tooling treats the lower-case form as canonical for storage
 * and the mixed case as display only (`eip55_checksum()` above is that part).
 *
 * This is byte-for-byte the address any EVM wallet derives from the same key,
 * which is the point: a ZipChain prize can be swept by importing it elsewhere.
 */
function secp256k1_address(string $privateKeyHex): string
{
    $publicKey = hex2bin(secp256k1_public_key($privateKeyHex));
    return '0x' . substr(bin2hex(keccak256(substr($publicKey, 1))), 24);
}

/** Everything a prize response carries about a key, derived in one pass. */
function secp256k1_keypair(string $privateKeyHex): array
{
    $publicKey = secp256k1_public_key($privateKeyHex);
    $hash = bin2hex(keccak256(hex2bin(substr($publicKey, 2))));
    return [
        // A prefix, not a character mask. `ltrim($hex, '0x')` strips every
        // leading `0` and `x`, so a key that happened to start with a zero came
        // back shorter than 64 characters — and, worse, it was no longer the key
        // its address was derived from, so the prize could never be swept. One in
        // sixteen blocks draws such a key, which is how CI caught it.
        'private_key' => secp256k1_strip_prefix(strtolower($privateKeyHex)),
        'public_key' => $publicKey,
        'address' => '0x' . substr($hash, 24),
    ];
}

/** Drop an optional 0x, keeping every significant digit. */
function secp256k1_strip_prefix(string $hex): string
{
    if (substr($hex, 0, 2) === '0x') {
        return substr($hex, 2);
    }
    return $hex;
}

/* ------------------------------------------------------ signatures (mod n) */

/**
 * Reduce a value modulo an arbitrary modulus, by shift-and-subtract.
 *
 * `ec_reduce` only handles p, which is pseudo-Mersenne (2^256 ≡ 2^32 + 977). The
 * group order n has no such shape, so signatures need a general reduction — and
 * a general reduction is exactly where an unbounded loop would hang the node, so
 * the guard throws instead of spinning.
 */
function bn_mod(array $value, array $mod): array
{
    $mod = limbs_trim($mod);
    if ($mod === []) {
        throw new InvalidArgumentException('modulus is zero');
    }
    $value = limbs_trim($value);
    if ($value === [] || limbs_cmp($value, $mod) < 0) {
        return array_pad($value, 16, 0);
    }

    // Long division a bit at a time: the remainder starts empty, each step shifts
    // in one bit of the dividend, and the modulus is subtracted at most once.
    //
    // The shift-and-subtract version this replaces estimated its shift from limb
    // counts, but limbs_cmp compares counts before values, so an untrimmed array
    // could look longer while being numerically smaller; the estimate never
    // improved and the loop spun until its guard threw. Consuming one bit per
    // iteration cannot spin: there are only 16 * count(value) of them.
    $remainder = [];
    $bits = count($value) * 16;
    for ($i = $bits - 1; $i >= 0; $i--) {
        $remainder = limbs_trim(limbs_shl1($remainder));
        if (((($value[$i >> 4] ?? 0) >> ($i & 15)) & 1) === 1) {
            $remainder = limbs_trim(limbs_add($remainder, [1]));
        }
        if ($remainder !== [] && limbs_cmp($remainder, $mod) >= 0) {
            $remainder = limbs_trim(limbs_sub($remainder, $mod));
        }
    }
    return array_pad($remainder, 16, 0);
}

/** Shift left by one bit. */
function limbs_shl1(array $a): array
{
    $out = [];
    $carry = 0;
    $count = count($a);
    for ($i = 0; $i < $count; $i++) {
        $cur = $a[$i];
        $out[$i] = (($cur << 1) | $carry) & 0xFFFF;
        $carry = ($cur >> 15) & 1;
    }
    if ($carry === 1) {
        $out[$count] = 1;
    }
    return $out;
}

function bn_mulmod(array $a, array $b, array $mod): array
{
    return bn_mod(limbs_mul($a, $b), $mod);
}

function bn_addmod(array $a, array $b, array $mod): array
{
    return bn_mod(limbs_add($a, $b), $mod);
}

function bn_submod(array $a, array $b, array $mod): array
{
    $a = bn_mod($a, $mod);
    $b = bn_mod($b, $mod);
    if (limbs_cmp($a, $b) >= 0) {
        return array_pad(limbs_sub($a, $b), 16, 0);
    }
    return array_pad(limbs_sub(limbs_add($a, $mod), $b), 16, 0);
}

/** a^-1 mod n, by Fermat: a^(n-2). */
function bn_inv(array $a, array $mod): array
{
    if (limbs_trim($a) === []) {
        throw new InvalidArgumentException('cannot invert zero');
    }
    $exponent = limbs_sub($mod, ec_from_int(2));
    $result = ec_from_int(1);
    for ($i = 255; $i >= 0; $i--) {
        $result = bn_mulmod($result, $result, $mod);
        if ((($exponent[$i >> 4] ?? 0) >> ($i & 15)) & 1) {
            $result = bn_mulmod($result, $a, $mod);
        }
    }
    return $result;
}

/** base^exponent in the field, for the square root below. */
function ec_pow(array $base, array $exponent): array
{
    $result = ec_from_int(1);
    for ($i = 255; $i >= 0; $i--) {
        $result = ec_mulmod($result, $result);
        if ((($exponent[$i >> 4] ?? 0) >> ($i & 15)) & 1) {
            $result = ec_mulmod($result, $base);
        }
    }
    return $result;
}

/** Shift right by one bit. */
function limbs_shr1(array $a): array
{
    $out = [];
    $carry = 0;
    for ($i = count($a) - 1; $i >= 0; $i--) {
        $cur = $a[$i];
        $out[$i] = (($cur >> 1) | ($carry << 15)) & 0xFFFF;
        $carry = $cur & 1;
    }
    ksort($out);
    return limbs_trim($out);
}

/** Fixed-width hex, because an address is over 32 padded bytes, not trimmed ones. */
function limbs_to_hex64(array $a): string
{
    $a = array_pad($a, 16, 0);
    $hex = '';
    for ($i = 15; $i >= 0; $i--) {
        $hex .= sprintf('%04x', $a[$i] & 0xFFFF);
    }
    return $hex;
}

/** Affine addition; null is the point at infinity. */
function ec_affine_add(?array $p, ?array $q): ?array
{
    if ($p === null) {
        return $q;
    }
    if ($q === null) {
        return $p;
    }
    if (limbs_cmp($p[0], $q[0]) === 0) {
        if (limbs_trim(ec_addmod($p[1], $q[1])) === []) {
            return null; // p == -q
        }
        // doubling: slope = 3x^2 / 2y
        $xx = ec_mulmod($p[0], $p[0]);
        $numerator = ec_addmod(ec_addmod($xx, $xx), $xx);
        $slope = ec_mulmod($numerator, ec_inv(ec_addmod($p[1], $p[1])));
    } else {
        $slope = ec_mulmod(ec_submod($q[1], $p[1]), ec_inv(ec_submod($q[0], $p[0])));
    }
    $x = ec_submod(ec_submod(ec_mulmod($slope, $slope), $p[0]), $q[0]);
    $y = ec_submod(ec_mulmod($slope, ec_submod($p[0], $x)), $p[1]);
    return [array_pad($x, 16, 0), array_pad($y, 16, 0)];
}

/** k * point, double-and-add, over affine points. */
function ec_affine_mul(array $k, array $point): ?array
{
    $result = null;
    $addend = $point;
    for ($bit = 0; $bit < 256; $bit++) {
        if ((($k[$bit >> 4] ?? 0) >> ($bit & 15)) & 1) {
            $result = ec_affine_add($result, $addend);
        }
        $addend = ec_affine_add($addend, $addend);
    }
    return $result;
}

/**
 * The address that signed a 32-byte digest.
 *
 * This is ecrecover: R is the curve point with x = r, so y comes from a square
 * root and its parity from the recovery byte; Q = r⁻¹(sR − eG). Written the way
 * a verifier needs it rather than as a signing routine — the node only ever has
 * to check that the sender really authorised the transfer.
 */
function secp256k1_recover(string $digestHex, string $signatureHex): string
{
    $digest = strtolower((string) preg_replace('/^0x/i', '', $digestHex));
    if (!preg_match('/^[0-9a-f]{64}$/', $digest)) {
        throw new InvalidArgumentException('a digest is 32 bytes of hex');
    }
    $sig = strtolower((string) preg_replace('/^0x/i', '', $signatureHex));
    if (!preg_match('/^[0-9a-f]{130}$/', $sig)) {
        throw new InvalidArgumentException('a signature is 65 bytes of hex');
    }

    $order = ec_order();
    $r = ec_from_hex(substr($sig, 0, 64));
    $s = ec_from_hex(substr($sig, 64, 64));
    $v = hexdec(substr($sig, 128, 2));
    if ($v >= 27) {
        $v -= 27;
    }
    if ($v !== 0 && $v !== 1) {
        throw new InvalidArgumentException('bad recovery byte');
    }
    if (limbs_cmp($r, ec_from_int(1)) < 0 || limbs_cmp($r, $order) >= 0) {
        throw new InvalidArgumentException('r is out of range');
    }
    if (limbs_cmp($s, ec_from_int(1)) < 0 || limbs_cmp($s, $order) >= 0) {
        throw new InvalidArgumentException('s is out of range');
    }

    // p % 4 === 3, so y = (x^3 + 7)^((p + 1) / 4) is the square root.
    $alpha = ec_addmod(ec_mulmod(ec_mulmod($r, $r), $r), ec_from_int(7));
    $exponent = limbs_shr1(limbs_shr1(limbs_add(ec_prime(), ec_from_int(1))));
    $y = ec_pow($alpha, $exponent);
    if (limbs_cmp(ec_mulmod($y, $y), $alpha) !== 0) {
        throw new InvalidArgumentException('that r is not on the curve');
    }
    if ((($y[0] ?? 0) & 1) !== $v) {
        $y = ec_submod(ec_from_int(0), $y);
    }

    $rInv = bn_inv($r, $order);
    $e = ec_from_hex($digest);
    $u1 = bn_mulmod(bn_submod(ec_from_int(0), $e, $order), $rInv, $order);
    $u2 = bn_mulmod($s, $rInv, $order);

    $q = ec_affine_add(
        ec_affine_mul($u1, ec_generator()),
        ec_affine_mul($u2, [$r, array_pad($y, 16, 0)]),
    );
    if ($q === null) {
        throw new InvalidArgumentException('signature recovers the point at infinity');
    }

    $hash = bin2hex(keccak256(hex2bin(limbs_to_hex64($q[0]) . limbs_to_hex64($q[1]))));
    return '0x' . substr($hash, 24);
}
