#!/usr/bin/env php
<?php

declare(strict_types=1);

/**
 * x10_push.php - batched push into ledger_entries.
 *
 * Input: JSON array on stdin, one object per row:
 *   [{"amount": "12.5000", "timestamp": "2026-12-01 10:00:00"}, ...]
 *
 * The id column is intentionally omitted so MariaDB assigns it. The origin is
 * fixed to x10 for this node. All rows are inserted in one transaction with a
 * prepared statement; any failure rolls the batch back.
 *
 * Configuration comes from:
 *   X10_DB_DSN, X10_DB_USER, X10_DB_PASSWORD
 */

function fail(string $message, int $code = 1): void
{
    fwrite(STDERR, $message . PHP_EOL);
    exit($code);
}

$raw = stream_get_contents(STDIN);
if ($raw === false || trim($raw) === '') {
    fail('usage: x10_push.php < records.json', 64);
}

$records = json_decode($raw, true);
if (!is_array($records)) {
    fail('input must be a JSON array', 64);
}

$dsn = getenv('X10_DB_DSN') ?: '';
$user = getenv('X10_DB_USER') ?: 'scan';
$password = getenv('X10_DB_PASSWORD') ?: '';
if ($dsn === '') {
    fail('X10_DB_DSN is required', 2);
}

try {
    $pdo = new PDO($dsn, $user, $password, [
        PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION,
        PDO::ATTR_EMULATE_PREPARES => false,
    ]);
} catch (Throwable $error) {
    fail('cannot connect: ' . $error->getMessage(), 2);
}

$statement = $pdo->prepare(
    'INSERT INTO ledger_entries (origin_node, amount, timestamp) VALUES (?, ?, ?)'
);

$pdo->beginTransaction();
try {
    foreach ($records as $index => $record) {
        if (!is_array($record)) {
            throw new InvalidArgumentException("record {$index} is not an object");
        }

        $amount = $record['amount'] ?? null;
        $timestamp = $record['timestamp'] ?? null;
        if (!is_string($amount) || !is_numeric($amount)) {
            throw new InvalidArgumentException("record {$index} has an invalid amount");
        }
        if (!is_string($timestamp) || $timestamp === '') {
            throw new InvalidArgumentException("record {$index} has an invalid timestamp");
        }

        $statement->execute(['x10', $amount, $timestamp]);
    }

    $pdo->commit();
} catch (Throwable $error) {
    if ($pdo->inTransaction()) {
        $pdo->rollBack();
    }
    fail('batch failed: ' . $error->getMessage(), 1);
}

echo json_encode(['inserted' => count($records)], JSON_THROW_ON_ERROR) . PHP_EOL;
