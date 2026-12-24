<?php
// x10_push.php — Node-specific pusher for x10 node
// Uses prepared statements, omits `id`, checks errors, wraps batches in transactions
//
// Usage: php scripts/x10_push.php < records.json
// stdin is a JSON array of objects, each with origin_node, amount and timestamp:
//   [{"origin_node":"x10","amount":"12.5000","timestamp":"2026-12-02 18:00:00"}]
// Exit codes: 0 PASS, 1 FAIL (malformed input, or the database rejected the batch),
// 3 BLOCKED (a credential is missing or empty). Nothing is written unless every
// record validates, and the whole batch commits or rolls back as one transaction.

// The endpoint and credential come from the environment, never from this file.
// deploy/secrets.env defines X10_HOST, X10_PORT, X10_USER and X10_PASSWORD; the
// deploy path sources that file with `set -a`, so a child inherits them. These
// keys are not per-node, so they stay bare.
//
// Fail closed before a connection exists: a missing, empty or whitespace-only
// value is BLOCKED (3), never a fallback. A blank user or key would otherwise
// reach PDO as a placeholder and authenticate as nobody.
$missing = [];
foreach (["X10_HOST", "X10_PORT", "X10_USER", "X10_PASSWORD"] as $key) {
    $value = getenv($key);
    if ($value === false || trim($value) === "") {
        $missing[] = $key;
    }
}
if ($missing) {
    fwrite(
        STDERR,
        "x10_push: missing or empty " . implode(", ", $missing)
            . " in the environment (expected from deploy/secrets.env)\n"
    );
    exit(3);
}

// A PHP 7.3-compatible list check: array_is_list() is 8.1+, and the x10 host's
// PHP version is not ours to assume.
function is_list(array $a)
{
    $expected = 0;
    foreach ($a as $key => $_) {
        if ($key !== $expected) {
            return false;
        }
        $expected++;
    }
    return true;
}

// DECIMAL(19,4) wants a plain decimal string. Floats are rounded to the column's
// scale here rather than left to binary representation; integers and numeric
// strings keep their exact value for the server to round.
function amount_string($value)
{
    if (is_int($value)) {
        return (string) $value;
    }
    if (is_float($value)) {
        if (!is_finite($value)) {
            return null;
        }
        $text = rtrim(rtrim(number_format($value, 4, ".", ""), "0"), ".");
        return ($text === "" || $text === "-") ? "0" : $text;
    }
    if (is_string($value)) {
        $text = trim($value);
        if (preg_match('/^-?\d+(?:\.\d+)?$/', $text) === 1) {
            return $text;
        }
    }
    return null;
}

// ledger_entries.timestamp is DATETIME: accept exactly the shape MySQL writes,
// and reject impossible dates instead of letting the server normalise them.
function timestamp_string($value)
{
    if (!is_string($value)) {
        return null;
    }
    $text = trim($value);
    $parsed = DateTime::createFromFormat("!Y-m-d H:i:s", $text);
    if ($parsed === false || $parsed->format("Y-m-d H:i:s") !== $text) {
        return null;
    }
    return $text;
}

// --- input: records on stdin, validated before anything opens a connection ---
$raw = stream_get_contents(STDIN);
if ($raw === false) {
    fwrite(STDERR, "x10_push: cannot read stdin\n");
    exit(1);
}
if (trim($raw) === "") {
    fwrite(STDERR, "x10_push: no JSON on stdin (expected an array of records)\n");
    exit(1);
}

try {
    // Decode objects as stdClass so an empty JSON object ({}) is not mistaken
    // for an empty array; only a JSON array is accepted at the top level.
    $records = json_decode($raw, false, 512, JSON_THROW_ON_ERROR);
} catch (JsonException $e) {
    fwrite(STDERR, "x10_push: malformed JSON on stdin: " . $e->getMessage() . "\n");
    exit(1);
}

if (!is_array($records) || !is_list($records)) {
    fwrite(STDERR, "x10_push: stdin must be a JSON array of records\n");
    exit(1);
}

$ALLOWED_ORIGINS = ["windows", "linux", "x10"];
$rows = [];
$errors = [];
foreach ($records as $index => $record) {
    $label = "record " . ($index + 1);

    if (!($record instanceof stdClass)) {
        $errors[] = $label . ": expected an object";
        continue;
    }
    $record = (array) $record;

    $origin = $record["origin_node"] ?? null;
    $origin = is_string($origin) ? trim($origin) : null;
    if ($origin === null || !in_array($origin, $ALLOWED_ORIGINS, true)) {
        $errors[] = $label . ": origin_node must be one of " . implode(", ", $ALLOWED_ORIGINS);
    }

    $amount = array_key_exists("amount", $record) ? amount_string($record["amount"]) : null;
    if ($amount === null) {
        $errors[] = $label . ": amount must be a decimal number";
    }

    $timestamp = array_key_exists("timestamp", $record)
        ? timestamp_string($record["timestamp"])
        : null;
    if ($timestamp === null) {
        $errors[] = $label . ": timestamp must be YYYY-MM-DD HH:MM:SS";
    }

    if ($origin !== null && $amount !== null && $timestamp !== null) {
        $rows[] = ["origin_node" => $origin, "amount" => $amount, "timestamp" => $timestamp];
    }
}

if ($errors) {
    $shown = array_slice($errors, 0, 20);
    fwrite(STDERR, "x10_push: refusing the batch; nothing was written\n");
    foreach ($shown as $error) {
        fwrite(STDERR, "  " . $error . "\n");
    }
    if (count($errors) > count($shown)) {
        fwrite(STDERR, "  ... and " . (count($errors) - count($shown)) . " more\n");
    }
    exit(1);
}

if (!$rows) {
    echo "x10_push: 0 records; nothing to push\n";
    exit(0);
}

// --- push: one transaction, one prepared statement, commit or roll back ---
$pgsql = getenv("X10_DRIVER") === "pgsql";
$batchHash = hash("sha256", json_encode($rows, JSON_UNESCAPED_SLASHES));
try {
    $pdo = new PDO(
        sprintf(
            $pgsql
                ? "pgsql:host=%s;port=%s;dbname=fiatgodx_scan"
                : "mysql:host=%s;port=%s;dbname=fiatgodx_scan;charset=utf8mb4",
            getenv("X10_HOST"),
            getenv("X10_PORT")
        ),
        getenv("X10_USER"),
        getenv("X10_PASSWORD"),
        [PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION]
    );

    $pdo->beginTransaction();
    if ($pgsql) {
        // PostgreSQL: record each imported batch by a hash of its validated rows.
        // A repeated batch is skipped in the same transaction, so retrying
        // cannot add duplicate ledger entries or change cached balances.
        $pdo->exec(
            "CREATE TABLE IF NOT EXISTS x10_import_batches ("
            . "batch_sha256 char(64) PRIMARY KEY, "
            . "record_count integer NOT NULL, "
            . "imported_at timestamptz NOT NULL DEFAULT now())"
        );
        $seen = $pdo->prepare(
            "SELECT record_count FROM x10_import_batches WHERE batch_sha256 = ?"
        );
        $seen->execute([$batchHash]);
        if ($seen->fetchColumn() !== false) {
            $pdo->rollBack();
            echo "Batch already imported; skipped " . count($rows) . " records\n";
            exit(0);
        }
    }
    // Prepared statement: omit `id`, let auto-increment handle PK
    $stmt = $pdo->prepare(
        "INSERT INTO ledger_entries (origin_node, amount, timestamp) VALUES (?, ?, ?)"
    );
    foreach ($rows as $row) {
        $stmt->execute([$row["origin_node"], $row["amount"], $row["timestamp"]]);
    }
    if ($pgsql) {
        $mark = $pdo->prepare(
            "INSERT INTO x10_import_batches (batch_sha256, record_count) VALUES (?, ?)"
        );
        $mark->execute([$batchHash, count($rows)]);
    }
    $pdo->commit();
    echo "Successfully pushed " . count($rows) . " records to ledger_entries\n";
} catch (Throwable $e) {
    if (isset($pdo) && $pdo instanceof PDO && $pdo->inTransaction()) {
        $pdo->rollBack();
    }
    fwrite(STDERR, "x10_push: " . $e->getMessage() . "\n");
    exit(1);
}
