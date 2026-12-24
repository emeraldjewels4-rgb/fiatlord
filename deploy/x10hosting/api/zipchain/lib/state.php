<?php
/**
 * The chain state store: a locked JSON file, or a transactional MySQL row.
 *
 * The node used to keep the lock on the state file itself and rewrite it in
 * place — truncate, then write. That is safe against a *concurrent* writer
 * (flock serialises them) and unsafe against everything else:
 *
 *   - a request that dies between the truncate and the write leaves a file that
 *     does not parse, and the node treated unparseable state as an empty chain,
 *     so one bad write rewrote the chain to genesis;
 *   - a reader that opens the file while it is truncated can see zero bytes;
 *   - there is nothing to fall back to, because the good bytes are already gone.
 *
 * So the write now goes to a temporary file in the same directory and is moved
 * into place with rename(), which is atomic on a POSIX filesystem: a reader sees
 * either the old chain or the new one, never a mixture, and a crash before the
 * rename leaves the previous chain untouched.
 *
 * That change is why the lock moved to its own file (`chain.lock`). A lock held
 * on `chain.json` stops meaning anything the moment a rename replaces the inode:
 * the next request would open the *new* file, lock that, and never wait for the
 * request still holding the old one. The lock file is never replaced, so every
 * request — reads included — queues on the same inode.
 *
 * Every entry point that touches the state must come through here: the node in
 * index.php, the one-shot allocator and the one-shot auditor. `php-node.check.mjs`
 * fails a push if either script grows its own copy of this logic.
 */

declare(strict_types=1);

function zipchain_data_dir(): string
{
    $dir = dirname(__DIR__) . '/data';
    if (!is_dir($dir)) {
        @mkdir($dir, 0775, true);
    }
    return $dir;
}

function zipchain_state_path(): string
{
    return zipchain_data_dir() . '/chain.json';
}

/**
 * MySQL is opt-in. The private config file defaults to the account directory,
 * one level above public_html in the assembled x10 deployment.
 */
function zipchain_database(): ?PDO
{
    static $pdo = null;

    $configPath = getenv('ZIPCHAIN_DB_CONFIG');
    if (!is_string($configPath) || trim($configPath) === '') {
        $configPath = dirname(__DIR__, 4) . '/zipchain-db.php';
    }
    $config = [];
    if (is_file($configPath)) {
        $loaded = require $configPath;
        if (!is_array($loaded)) {
            throw new RuntimeException('ZipChain database config must return an array');
        }
        $config = $loaded;
    }

    $dsn = getenv('ZIPCHAIN_DB_DSN');
    if (!is_string($dsn) || trim($dsn) === '') {
        $dsn = (string) ($config['dsn'] ?? '');
    }
    if (trim($dsn) === '') {
        return null;
    }
    if ($pdo instanceof PDO) {
        return $pdo;
    }
    if (!str_starts_with($dsn, 'mysql:')) {
        throw new RuntimeException('ZipChain database DSN must use MySQL');
    }

    $user = getenv('ZIPCHAIN_DB_USER');
    $password = getenv('ZIPCHAIN_DB_PASSWORD');
    if (!is_string($user) || $user === '') {
        $user = (string) ($config['user'] ?? '');
    }
    if (!is_string($password) || $password === '') {
        $password = (string) ($config['password'] ?? '');
    }

    try {
        $pdo = new PDO($dsn, $user, $password, [
            PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION,
            PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC,
            PDO::ATTR_EMULATE_PREPARES => false,
        ]);
        $pdo->exec(
            'CREATE TABLE IF NOT EXISTS zipchain_state (' .
            'id TINYINT UNSIGNED NOT NULL PRIMARY KEY, payload LONGTEXT NULL' .
            ') ENGINE=InnoDB'
        );
        $pdo->exec('INSERT IGNORE INTO zipchain_state (id, payload) VALUES (1, NULL)');
        return $pdo;
    } catch (PDOException $error) {
        $pdo = null;
        throw new RuntimeException('cannot initialize configured ZipChain MySQL store', 0, $error);
    }
}

/** Never replaced, so every process locks the same inode. */
function zipchain_lock_path(): string
{
    return zipchain_data_dir() . '/chain.lock';
}

/**
 * Take the chain lock. LOCK_EX for a read-modify-write, LOCK_SH to read.
 *
 * @return resource|array{pdo: PDO}
 */
function zipchain_lock(int $mode = LOCK_EX)
{
    $pdo = zipchain_database();
    if ($pdo instanceof PDO) {
        try {
            $pdo->beginTransaction();
            $suffix = $mode === LOCK_EX ? ' FOR UPDATE' : '';
            $statement = $pdo->query('SELECT payload FROM zipchain_state WHERE id = 1' . $suffix);
            $payload = $statement->fetchColumn();

            if ($mode === LOCK_EX && ($payload === false || $payload === null || $payload === '') && is_file(zipchain_state_path())) {
                $legacy = zipchain_read_file_state();
                if ($legacy !== null) {
                    $encoded = json_encode($legacy);
                    if (!is_string($encoded) || $encoded === '') {
                        throw new RuntimeException('cannot encode the legacy ZipChain state');
                    }
                    $update = $pdo->prepare('UPDATE zipchain_state SET payload = ? WHERE id = 1');
                    $update->execute([$encoded]);
                }
            }
            return ['pdo' => $pdo];
        } catch (Throwable $error) {
            if ($pdo->inTransaction()) {
                $pdo->rollBack();
            }
            throw $error;
        }
    }

    $handle = @fopen(zipchain_lock_path(), 'c');
    if ($handle === false) {
        throw new RuntimeException('cannot open the chain lock — data/ must be writable by PHP');
    }
    if (!flock($handle, $mode)) {
        fclose($handle);
        throw new RuntimeException('cannot lock the chain');
    }
    return $handle;
}

/** @param resource|array{pdo: PDO} $handle */
function zipchain_unlock($handle): void
{
    if (is_array($handle) && ($handle['pdo'] ?? null) instanceof PDO) {
        $pdo = $handle['pdo'];
        if ($pdo->inTransaction()) {
            $pdo->commit();
        }
        return;
    }
    flock($handle, LOCK_UN);
    fclose($handle);
}

/**
 * The chain on disk, or null when there is none yet.
 *
 * A file that exists and does not parse is *corruption*, and it is thrown
 * rather than returned as null: answering "empty chain" is what lets a single
 * bad write erase every block, allocation and balance the node ever recorded.
 */
function zipchain_read_state(): ?array
{
    $pdo = zipchain_database();
    if ($pdo instanceof PDO) {
        $statement = $pdo->query('SELECT payload FROM zipchain_state WHERE id = 1');
        $raw = $statement->fetchColumn();
        if (!is_string($raw) || trim($raw) === '') {
            return null;
        }
        return zipchain_decode_state($raw, 'MySQL');
    }

    return zipchain_read_file_state();
}

function zipchain_read_file_state(): ?array
{
    $path = zipchain_state_path();
    if (!is_file($path)) {
        return null;
    }
    $raw = @file_get_contents($path);
    if (!is_string($raw) || trim($raw) === '') {
        return null;
    }
    return zipchain_decode_state($raw, 'data/chain.json');
}

function zipchain_decode_state(string $raw, string $source): array
{
    $decoded = json_decode($raw, true);
    if (!is_array($decoded) || !isset($decoded['blocks']) || !is_array($decoded['blocks'])) {
        throw new RuntimeException($source . ' did not parse — refusing to treat the chain as empty');
    }
    return $decoded;
}

/**
 * Replace the state file atomically.
 *
 * The bytes are checked by decoding them before anything is moved into place:
 * an atomic rename of an unreadable file is still a broken chain, just a
 * faster one.
 */
function zipchain_write_state(array $state): void
{
    $encoded = json_encode($state);
    if (!is_string($encoded) || $encoded === '') {
        throw new RuntimeException('cannot encode the chain state — refusing to write');
    }
    $readBack = json_decode($encoded, true);
    if (!is_array($readBack) || !isset($readBack['blocks']) || !is_array($readBack['blocks'])) {
        throw new RuntimeException('the encoded chain state does not parse — refusing to write');
    }

    $pdo = zipchain_database();
    if ($pdo instanceof PDO) {
        $statement = $pdo->prepare('UPDATE zipchain_state SET payload = ? WHERE id = 1');
        $statement->execute([$encoded]);
        return;
    }

    // Same directory as the target, because rename() is only atomic within one
    // filesystem; a temp file elsewhere would become a copy.
    $temp = zipchain_data_dir() . '/chain.' . getmypid() . '.' . bin2hex(random_bytes(6)) . '.tmp';
    $handle = @fopen($temp, 'xb');
    if ($handle === false) {
        throw new RuntimeException('cannot create a temporary state file in data/');
    }

    $length = strlen($encoded);
    $written = 0;
    while ($written < $length) {
        $chunk = @fwrite($handle, substr($encoded, $written));
        if ($chunk === false || $chunk === 0) {
            fclose($handle);
            @unlink($temp);
            throw new RuntimeException('short write to the temporary state file');
        }
        $written += $chunk;
    }
    fflush($handle);
    // 8.1+; the data is already in the kernel either way, this only survives a
    // power cut. A filesystem that refuses it is not a reason to fail the write.
    if (function_exists('fsync')) {
        @fsync($handle);
    }
    fclose($handle);
    @chmod($temp, 0644);

    if (!@rename($temp, zipchain_state_path())) {
        @unlink($temp);
        throw new RuntimeException('cannot move the new state into place');
    }
}
