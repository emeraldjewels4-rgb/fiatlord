<?php
/**
 * One-shot ZPC allocator for the PHP ZipChain node.
 *
 * Updates the shared chain state under the node's own lock, records the
 * allocation, and credits the ledger. ZPC has no supply cap, so an allocation
 * is never refused for exceeding a fixed maximum. The supply report still
 * counts mined, allocated, fee and refill supply so it agrees with the ledger.
 *
 * Usage:
 *   php zipchain-allocate.php <address> <amount> [reason]
 *   php zipchain-allocate.php --address=<address> --amount=<amount> [--reason=<reason>]
 *
 * Deploy beside the node's lib/ directory (or set ZIPCHAIN_NODE_LIB to the
 * directory that holds state.php).
 */

declare(strict_types=1);

$libCandidates = [];
$envLib = getenv('ZIPCHAIN_NODE_LIB');
if (is_string($envLib) && trim($envLib) !== '') {
    $libCandidates[] = rtrim(trim($envLib), '/\\') . '/state.php';
}
$libCandidates[] = __DIR__ . '/lib/state.php';
$libCandidates[] = dirname(__DIR__) . '/lib/state.php';
$stateLib = null;
foreach ($libCandidates as $candidate) {
    if (is_file($candidate)) {
        $stateLib = $candidate;
        break;
    }
}
if ($stateLib === null) {
    fwrite(STDERR, "cannot find lib/state.php — deploy the allocator beside the node or set ZIPCHAIN_NODE_LIB\n");
    exit(1);
}
require_once $stateLib;

/**
 * No supply cap: ZPC is unlimited. Kept as an explicit rule so the supply
 * report and any future cap share one definition.
 */
const ZIPCHAIN_MAX_SUPPLY = null;
const ZIPCHAIN_INFLATION_ADDRESS = 'zpc-inflation';

function allocate_usage(): string
{
    return "Usage: php zipchain-allocate.php <address> <amount> [reason]\n"
        . "       php zipchain-allocate.php --address=<address> --amount=<amount> [--reason=<reason>]\n";
}

/**
 * @param list<string> $argv
 * @return array{address:string,amount:string,reason:string}
 */
function allocate_parse_args(array $argv): array
{
    $positional = [];
    $options = ['address' => null, 'amount' => null, 'reason' => null];
    $count = count($argv);
    for ($i = 0; $i < $count; $i++) {
        $arg = (string) $argv[$i];
        if ($arg === '--help' || $arg === '-h' || $arg === 'help') {
            fwrite(STDOUT, allocate_usage());
            exit(0);
        }
        if ($arg === '--') {
            $positional = array_merge($positional, array_slice($argv, $i + 1));
            break;
        }
        if (str_starts_with($arg, '--')) {
            $pair = explode('=', substr($arg, 2), 2);
            $name = $pair[0];
            if (!array_key_exists($name, $options)) {
                throw new InvalidArgumentException("unknown option --{$name}\n" . allocate_usage());
            }
            if (count($pair) === 2) {
                $options[$name] = $pair[1];
            } elseif ($i + 1 < $count) {
                $options[$name] = (string) $argv[++$i];
            } else {
                throw new InvalidArgumentException("--{$name} needs a value\n" . allocate_usage());
            }
            continue;
        }
        $positional[] = $arg;
    }

    if ($options['address'] === null && isset($positional[0])) {
        $options['address'] = $positional[0];
    }
    if ($options['amount'] === null && isset($positional[1])) {
        $options['amount'] = $positional[1];
    }
    if ($options['reason'] === null && isset($positional[2])) {
        $options['reason'] = implode(' ', array_slice($positional, 2));
    }
    if ($options['address'] === null || trim((string) $options['address']) === '') {
        throw new InvalidArgumentException("address is required\n" . allocate_usage());
    }
    if ($options['amount'] === null || trim((string) $options['amount']) === '') {
        throw new InvalidArgumentException("amount is required\n" . allocate_usage());
    }
    return [
        'address' => (string) $options['address'],
        'amount' => (string) $options['amount'],
        'reason' => trim((string) ($options['reason'] ?? '')),
    ];
}

function allocate_normalize_state(array $state): array
{
    return $state + [
        'blocks' => [],
        'ledger' => [],
        'mined_supply' => 0,
        'fee_supply' => 0,
        'refill_supply' => 0,
        'allocations' => [],
        'redemptions' => [],
    ];
}

function allocate_allocated_supply(array $state): int
{
    $total = 0;
    foreach ($state['allocations'] ?? [] as $row) {
        $total += (int) ($row['amount'] ?? 0);
    }
    return $total;
}

function allocate_burned_supply(array $state): int
{
    $total = 0;
    foreach ($state['redemptions'] ?? [] as $row) {
        $total += (int) ($row['cost'] ?? 0);
    }
    return $total;
}

function allocate_total_supply(array $state): int
{
    return (int) ($state['mined_supply'] ?? 0)
        + allocate_allocated_supply($state)
        + (int) ($state['refill_supply'] ?? 0);
}

function allocate_remaining_supply(array $state): ?int
{
    if (ZIPCHAIN_MAX_SUPPLY === null) {
        return null;
    }
    $capped = (int) ($state['mined_supply'] ?? 0) + allocate_allocated_supply($state);
    return max(0, ZIPCHAIN_MAX_SUPPLY - $capped);
}

function allocate_parse_amount(string $raw): int
{
    $raw = trim($raw);
    if (!preg_match('/^[0-9]+$/', $raw)) {
        throw new InvalidArgumentException('amount must be a positive whole number');
    }
    $normalized = ltrim($raw, '0');
    if ($normalized === '') {
        throw new InvalidArgumentException('amount must be greater than zero');
    }
    $amount = (int) $normalized;
    if ($amount <= 0 || (string) $amount !== $normalized) {
        throw new InvalidArgumentException('amount is too large');
    }
    return $amount;
}

$error = null;
$result = null;
$lock = null;
try {
    $args = allocate_parse_args(array_slice($argv, 1));
    $address = strtolower(trim($args['address']));
    if (!preg_match('/^[a-z0-9][a-z0-9._:-]{0,127}$/', $address)) {
        throw new InvalidArgumentException('address must be a lower-case ledger address (letters, digits, ., _, :, -)');
    }
    $amount = allocate_parse_amount($args['amount']);
    $reason = $args['reason'] !== '' ? $args['reason'] : 'manual allocation';
    if (strlen($reason) > 500) {
        $reason = substr($reason, 0, 500);
    }

    $lock = zipchain_lock(LOCK_EX);
    $raw = zipchain_read_state();
    if ($raw === null) {
        throw new RuntimeException('chain state does not exist yet — start the node once before allocating');
    }
    $state = allocate_normalize_state($raw);
    if (!is_array($state['ledger'])) {
        $state['ledger'] = [];
    }
    if (!is_array($state['allocations'])) {
        $state['allocations'] = [];
    }

    $remaining = allocate_remaining_supply($state);
    if ($remaining !== null && $amount > $remaining) {
        throw new RuntimeException("allocation of {$amount} exceeds remaining supply {$remaining}");
    }

    $height = max(0, count($state['blocks'] ?? []) - 1);
    $state['ledger'][$address] = (int) ($state['ledger'][$address] ?? 0) + $amount;
    $state['allocations'][] = [
        'address' => $address,
        'amount' => $amount,
        'reason' => $reason,
        'block' => $height,
        'created_at' => time(),
    ];
    zipchain_write_state($state);

    $allocated = allocate_allocated_supply($state);
    $mined = (int) ($state['mined_supply'] ?? 0);
    $fee = (int) ($state['fee_supply'] ?? 0);
    $refill = (int) ($state['refill_supply'] ?? 0);
    $burned = allocate_burned_supply($state);
    $total = allocate_total_supply($state);
    $ledgerTotal = 0;
    foreach ($state['ledger'] as $ledgerAddress => $ledgerBalance) {
        if ((string) $ledgerAddress === ZIPCHAIN_INFLATION_ADDRESS) {
            continue;
        }
        $ledgerTotal += (int) $ledgerBalance;
    }

    $result = [
        'ok' => true,
        'address' => $address,
        'amount' => $amount,
        'reason' => $reason,
        'height' => $height,
        'ledger_balance' => (int) $state['ledger'][$address],
        'allocated_supply' => $allocated,
        'mined_supply' => $mined,
        'fee_supply' => $fee,
        'refill_supply' => $refill,
        'burned_supply' => $burned,
        'total_supply' => $total,
        'circulating_supply' => $total - $burned,
        'ledger_total' => $ledgerTotal,
        'max_supply' => ZIPCHAIN_MAX_SUPPLY,
        'remaining_supply' => allocate_remaining_supply($state),
        'supply_over_cap' => 0,
    ];
} catch (Throwable $err) {
    $error = $err;
} finally {
    if ($lock !== null) {
        zipchain_unlock($lock);
    }
}

if ($error !== null) {
    fwrite(STDERR, 'allocation failed: ' . $error->getMessage() . "\n");
    exit(1);
}
fwrite(STDOUT, json_encode($result, JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES) . "\n");
