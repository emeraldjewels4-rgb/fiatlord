<?php
/**
 * Read-only ZPC supply audit for the PHP ZipChain node.
 *
 * Reads the chain under the node's shared lock and checks that every supply
 * source is accounted for: mined, allocated, fee inflation and the immediate
 * refill of spent coins. ZPC is unlimited, so there is no cap check; the audit
 * reports max_supply and remaining_supply as null and supply_over_cap as 0.
 *
 * Exit code 0 means all checks passed. Any failed check prints the JSON report
 * and exits 1.
 *
 * Usage:
 *   php zipchain-audit.php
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
    fwrite(STDERR, "cannot find lib/state.php — deploy the auditor beside the node or set ZIPCHAIN_NODE_LIB\n");
    exit(1);
}
require_once $stateLib;

/** No supply cap: ZPC is unlimited. */
const ZIPCHAIN_MAX_SUPPLY = null;
const ZIPCHAIN_INFLATION_ADDRESS = 'zpc-inflation';

function audit_normalize_state(array $state): array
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

function audit_allocated_supply(array $state): int
{
    $total = 0;
    foreach ($state['allocations'] ?? [] as $row) {
        $total += (int) ($row['amount'] ?? 0);
    }
    return $total;
}

function audit_burned_supply(array $state): int
{
    $total = 0;
    foreach ($state['redemptions'] ?? [] as $row) {
        $total += (int) ($row['cost'] ?? 0);
    }
    return $total;
}

function audit_remaining_supply(array $state): ?int
{
    if (ZIPCHAIN_MAX_SUPPLY === null) {
        return null;
    }
    $capped = (int) ($state['mined_supply'] ?? 0) + audit_allocated_supply($state);
    return max(0, ZIPCHAIN_MAX_SUPPLY - $capped);
}

$error = null;
$report = null;
$lock = null;
try {
    $lock = zipchain_lock(LOCK_SH);
    $raw = zipchain_read_state();
    if ($raw === null) {
        throw new RuntimeException('chain state does not exist yet — start the node once before auditing');
    }
    $state = audit_normalize_state($raw);
    $ledger = is_array($state['ledger']) ? $state['ledger'] : [];
    $allocations = is_array($state['allocations']) ? $state['allocations'] : [];
    $redemptions = is_array($state['redemptions']) ? $state['redemptions'] : [];
    $state['ledger'] = $ledger;
    $state['allocations'] = $allocations;
    $state['redemptions'] = $redemptions;

    $blocks = is_array($state['blocks']) ? count($state['blocks']) : 0;
    $height = max(0, $blocks - 1);
    $ledgerTotal = 0;
    $negativeBalance = 0;
    $addresses = 0;
    foreach ($ledger as $address => $balance) {
        // The inflation wallet holds fees; it is accounted for separately via
        // fee_supply and is not part of the spendable ledger total.
        if ((string) $address === ZIPCHAIN_INFLATION_ADDRESS) {
            continue;
        }
        $value = (int) $balance;
        $ledgerTotal += $value;
        $addresses++;
        if ($value < 0) {
            $negativeBalance++;
        }
    }

    $mined = (int) ($state['mined_supply'] ?? 0);
    $fee = (int) ($state['fee_supply'] ?? 0);
    $refill = (int) ($state['refill_supply'] ?? 0);
    $allocated = audit_allocated_supply($state);
    $burned = audit_burned_supply($state);
    $capped = $mined + $allocated;
    $total = $mined + $allocated + $refill;
    $circulating = $total - $burned;
    $feeLedger = (int) ($ledger[ZIPCHAIN_INFLATION_ADDRESS] ?? 0);
    $remaining = audit_remaining_supply($state);
    $supplyOverCap = ZIPCHAIN_MAX_SUPPLY === null ? 0 : max(0, $total - ZIPCHAIN_MAX_SUPPLY);

    $checks = [
        [
            'name' => 'unlimited_supply',
            'ok' => ZIPCHAIN_MAX_SUPPLY === null && $remaining === null && $supplyOverCap === 0,
            'detail' => 'max_supply=null remaining_supply=null supply_over_cap=0',
        ],
        [
            'name' => 'ledger_equals_circulating_supply',
            'ok' => $ledgerTotal === $circulating,
            'detail' => "ledger_total={$ledgerTotal} circulating_supply={$circulating} (mined={$mined} allocated={$allocated} fee={$fee} refill={$refill} burned={$burned})",
        ],
        [
            'name' => 'supply_sources_not_negative',
            'ok' => $mined >= 0 && $allocated >= 0 && $fee >= 0 && $refill >= 0 && $burned >= 0,
            'detail' => "mined={$mined} allocated={$allocated} fee={$fee} refill={$refill} burned={$burned}",
        ],
        [
            'name' => 'no_negative_ledger_balances',
            'ok' => $negativeBalance === 0,
            'detail' => "negative_balances={$negativeBalance}",
        ],
        [
            'name' => 'fee_supply_matches_inflation_wallet',
            'ok' => $feeLedger === $fee,
            'detail' => "fee_supply={$fee} inflation_wallet={$feeLedger}",
        ],
        [
            'name' => 'allocations_are_positive',
            'ok' => array_reduce(
                $allocations,
                static fn (bool $ok, $row): bool => $ok && is_array($row) && (int) ($row['amount'] ?? 0) > 0,
                true
            ),
            'detail' => 'allocations=' . count($allocations),
        ],
    ];
    $ok = true;
    foreach ($checks as $check) {
        if (!$check['ok']) {
            $ok = false;
            break;
        }
    }

    $report = [
        'ok' => $ok,
        'chain' => 'ZipChain',
        'symbol' => 'ZPC',
        'height' => $height,
        'blocks' => $blocks,
        'addresses' => $addresses,
        'ledger_total' => $ledgerTotal,
        'mined_supply' => $mined,
        'allocated_supply' => $allocated,
        'fee_supply' => $fee,
        'refill_supply' => $refill,
        'burned_supply' => $burned,
        'total_supply' => $total,
        'circulating_supply' => $circulating,
        'capped_supply' => $capped,
        'max_supply' => ZIPCHAIN_MAX_SUPPLY,
        'remaining_supply' => $remaining,
        'supply_over_cap' => $supplyOverCap,
        'allocations_count' => count($allocations),
        'checks' => $checks,
    ];
} catch (Throwable $err) {
    $error = $err;
} finally {
    if ($lock !== null) {
        zipchain_unlock($lock);
    }
}

if ($error !== null) {
    fwrite(STDERR, 'audit failed: ' . $error->getMessage() . "\n");
    exit(1);
}
fwrite(STDOUT, json_encode($report, JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES) . "\n");
exit($report['ok'] ? 0 : 1);
