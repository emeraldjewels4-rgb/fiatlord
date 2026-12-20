<?php
declare(strict_types=1);

/**
 * Same-origin relay for the Loveriver Entangle chain status.
 *
 * Reads the chain node's public GET /api/status and returns the small JSON
 * shape web9999 uses to show the Loveriver Entangle chain and its native coin,
 * NIGHTOWL. It does not read, copy or change /api/web9999/.
 *
 * The node base URL comes from server configuration only, never from the
 * request: the NIGHTOWL_NODE_URL environment variable first, then the
 * NIGHTOWL_NODE_URL_FALLBACK constant below. No credentials are sent,
 * redirects are refused, and the only upstream path read is /api/status.
 */

const NIGHTOWL_CHAIN_ID = 'loveriver-entangle-1';
const NIGHTOWL_CHAIN_NAME = 'Loveriver Entangle';
const NIGHTOWL_SYMBOL = 'NIGHTOWL';
const NIGHTOWL_DECIMALS = 8;
const NIGHTOWL_TIMEOUT_SECONDS = 4;
const NIGHTOWL_MAX_BYTES = 1048576;
const NIGHTOWL_CACHE_TTL_SECONDS = 10;
const NIGHTOWL_STALE_MAX_SECONDS = 120;
const NIGHTOWL_RATE_LIMIT = 60;
const NIGHTOWL_RATE_WINDOW_SECONDS = 60;

// Set this to the node's public base URL when the host cannot set environment
// variables, for example 'https://node.example.com'. Leave empty otherwise.
const NIGHTOWL_NODE_URL_FALLBACK = '';

/**
 * Send one JSON answer and stop.
 *
 * @param array<string, mixed> $payload
 */
function nightowl_answer(int $status, array $payload, array $headers = []): void
{
    http_response_code($status);
    header('Content-Type: application/json; charset=utf-8');
    header('Cache-Control: ' . ($status === 200 ? 'public, max-age=' . NIGHTOWL_CACHE_TTL_SECONDS : 'no-store'));
    header('X-Content-Type-Options: nosniff');
    foreach ($headers as $name => $value) {
        header($name . ': ' . $value);
    }
    echo json_encode($payload, JSON_UNESCAPED_SLASHES) . "\n";
    exit;
}

/**
 * File in the temp folder for one node base URL. Keys are hashed so no host
 * or address is written into a path.
 */
function nightowl_state_path(string $kind, string $key): string
{
    return rtrim(sys_get_temp_dir(), '/\\') . DIRECTORY_SEPARATOR . 'nightowl-' . $kind . '-' . substr(hash('sha256', $key), 0, 24) . '.json';
}

/**
 * Read the cached status answer for a node URL, or null when there is none.
 * The age is returned so the caller can choose fresh, stale or no cache.
 *
 * @return array{age: int, payload: array<string, mixed>}|null
 */
function nightowl_cache_read(string $key): ?array
{
    $raw = @file_get_contents(nightowl_state_path('cache', $key));
    if (!is_string($raw)) {
        return null;
    }
    $data = json_decode($raw, true);
    if (!is_array($data) || !isset($data['at'], $data['payload']) || !is_array($data['payload'])) {
        return null;
    }
    $age = time() - (int) $data['at'];
    if ($age < 0) {
        return null;
    }
    return ['age' => $age, 'payload' => $data['payload']];
}

/**
 * Store one successful status answer for a short time.
 *
 * @param array<string, mixed> $payload
 */
function nightowl_cache_write(string $key, array $payload): void
{
    $path = nightowl_state_path('cache', $key);
    $encoded = json_encode(['at' => time(), 'payload' => $payload], JSON_UNESCAPED_SLASHES);
    if ($encoded === false) {
        return;
    }
    $tmp = $path . '.' . getmypid() . '.tmp';
    if (@file_put_contents($tmp, $encoded, LOCK_EX) !== false) {
        if (!@rename($tmp, $path)) {
            @unlink($tmp);
        }
    }
}

/**
 * Fixed-window request limit per client address. Returns 0 when the request
 * may run, or the seconds to wait when the limit is reached. If the temp
 * folder is not writable the limit is skipped; the relay stays up.
 */
function nightowl_rate_check(string $client): int
{
    $path = nightowl_state_path('rate', $client);
    $now = time();
    $handle = @fopen($path, 'c+');
    if ($handle === false) {
        return 0;
    }
    try {
        if (!flock($handle, LOCK_EX)) {
            return 0;
        }
        $raw = stream_get_contents($handle);
        $state = json_decode((string) $raw, true);
        if (!is_array($state) || !isset($state['start'], $state['count'])
            || $now - (int) $state['start'] >= NIGHTOWL_RATE_WINDOW_SECONDS
            || $now < (int) $state['start']) {
            $state = ['start' => $now, 'count' => 0];
        }
        $state['start'] = (int) $state['start'];
        $state['count'] = (int) $state['count'] + 1;
        ftruncate($handle, 0);
        rewind($handle);
        fwrite($handle, (string) json_encode($state));
        fflush($handle);
        if ($state['count'] > NIGHTOWL_RATE_LIMIT) {
            return max(1, NIGHTOWL_RATE_WINDOW_SECONDS - ($now - $state['start']));
        }
        return 0;
    } finally {
        flock($handle, LOCK_UN);
        fclose($handle);
    }
}

/**
 * The configured node base URL, or null when it is missing or not acceptable.
 * Only the scheme, host, port and path are kept; credentials, queries and
 * fragments are refused.
 */
function nightowl_node_base(): ?string
{
    $configured = getenv('NIGHTOWL_NODE_URL');
    if (!is_string($configured) || trim($configured) === '') {
        $fromServer = $_SERVER['NIGHTOWL_NODE_URL'] ?? null;
        $configured = is_string($fromServer) ? $fromServer : '';
    }
    if (trim($configured) === '') {
        $configured = NIGHTOWL_NODE_URL_FALLBACK;
    }
    $configured = trim($configured);
    if ($configured === '') {
        return null;
    }
    $parts = parse_url($configured);
    if (!is_array($parts) || empty($parts['scheme']) || empty($parts['host'])) {
        return null;
    }
    $scheme = strtolower((string) $parts['scheme']);
    if ($scheme !== 'https' && $scheme !== 'http') {
        return null;
    }
    if (isset($parts['user']) || isset($parts['pass']) || isset($parts['query']) || isset($parts['fragment'])) {
        return null;
    }
    $host = (string) $parts['host'];
    if (strpos($host, ':') !== false && $host[0] !== '[') {
        $host = '[' . $host . ']';
    }
    $port = isset($parts['port']) ? ':' . (int) $parts['port'] : '';
    $path = rtrim((string) ($parts['path'] ?? ''), '/');
    return $scheme . '://' . $host . $port . $path;
}

/**
 * GET the node's status JSON.
 *
 * @return array<string, mixed>
 */
function nightowl_http_status(string $url): array
{
    $body = false;
    $status = 0;

    if (function_exists('curl_init')) {
        $handle = curl_init($url);
        if ($handle === false) {
            throw new RuntimeException('the chain node request could not start');
        }
        curl_setopt_array($handle, [
            CURLOPT_RETURNTRANSFER => true,
            CURLOPT_FOLLOWLOCATION => false,
            CURLOPT_CONNECTTIMEOUT => 2,
            CURLOPT_TIMEOUT => NIGHTOWL_TIMEOUT_SECONDS,
            CURLOPT_HTTPHEADER => ['Accept: application/json'],
            CURLOPT_USERAGENT => 'fiatlord-nightowl/1.0',
        ]);
        $body = curl_exec($handle);
        $status = (int) curl_getinfo($handle, CURLINFO_RESPONSE_CODE);
        curl_close($handle);
    } else {
        $context = stream_context_create([
            'http' => [
                'method' => 'GET',
                'header' => "Accept: application/json\r\n",
                'timeout' => NIGHTOWL_TIMEOUT_SECONDS,
                'ignore_errors' => true,
                'follow_location' => 0,
            ],
        ]);
        $body = @file_get_contents($url, false, $context);
        foreach ($http_response_header ?? [] as $line) {
            if (preg_match('#^HTTP/\S+\s+(\d{3})#', $line, $match) === 1) {
                $status = (int) $match[1];
            }
        }
    }

    if ($body === false) {
        throw new RuntimeException('the chain node did not answer');
    }
    if (strlen((string) $body) > NIGHTOWL_MAX_BYTES) {
        throw new RuntimeException('the chain node answer was too large');
    }
    if ($status < 200 || $status >= 300) {
        throw new RuntimeException('the chain node answered HTTP ' . $status);
    }
    $decoded = json_decode((string) $body, true);
    if (!is_array($decoded)) {
        throw new RuntimeException('the chain node did not return JSON');
    }
    return $decoded;
}

/**
 * A non-negative base-unit integer as a digit string. The node sends large
 * values such as supply as strings; no float conversion happens here.
 *
 * @param mixed $value
 */
function nightowl_units($value, string $field): string
{
    if (is_int($value) && $value >= 0) {
        return (string) $value;
    }
    if (is_string($value) && preg_match('/^[0-9]{1,80}$/', $value) === 1) {
        $trimmed = ltrim($value, '0');
        return $trimmed === '' ? '0' : $trimmed;
    }
    throw new RuntimeException('the chain node answer has no valid ' . $field);
}

try {
    $method = strtoupper((string) ($_SERVER['REQUEST_METHOD'] ?? 'GET'));
    if ($method !== 'GET') {
        header('Allow: GET');
        nightowl_answer(405, ['ok' => false, 'error' => 'method not allowed']);
    }

    $base = nightowl_node_base();
    if ($base === null) {
        nightowl_answer(503, ['ok' => false, 'error' => 'NIGHTOWL_NODE_URL is not configured on this host']);
    }

    $client = (string) ($_SERVER['REMOTE_ADDR'] ?? 'unknown');
    $retryAfter = nightowl_rate_check($client);
    if ($retryAfter > 0) {
        nightowl_answer(429, ['ok' => false, 'error' => 'too many requests; try again shortly'], ['Retry-After' => (string) $retryAfter]);
    }

    $cacheKey = $base;
    $cached = nightowl_cache_read($cacheKey);
    if ($cached !== null && $cached['age'] <= NIGHTOWL_CACHE_TTL_SECONDS) {
        nightowl_answer(200, $cached['payload'], ['X-Nightowl-Cache' => 'hit']);
    }

    try {
        $status = nightowl_http_status($base . '/api/status');

        $chainId = $status['chainId'] ?? null;
        if (!is_string($chainId) || $chainId !== NIGHTOWL_CHAIN_ID) {
            throw new RuntimeException('the configured node is not the Loveriver Entangle chain');
        }
        $height = $status['height'] ?? null;
        if (!is_int($height) || $height < 0) {
            throw new RuntimeException('the chain node answer has no valid height');
        }
        $accounts = $status['accounts'] ?? null;
        if (!is_int($accounts) || $accounts < 0) {
            throw new RuntimeException('the chain node answer has no valid account count');
        }
        $supply = nightowl_units($status['supply'] ?? null, 'supply');
        $blockReward = nightowl_units($status['pendingReward'] ?? null, 'block reward');
        $genesis = $status['genesisHash'] ?? null;
        if (!is_string($genesis) || preg_match('/^[0-9a-f]{64}$/i', $genesis) !== 1) {
            $genesis = null;
        }

        $payload = [
            'ok' => true,
            'chain' => [
                'name' => NIGHTOWL_CHAIN_NAME,
                'id' => $chainId,
                'head' => $height,
                'genesisHash' => $genesis,
            ],
            'coin' => [
                'symbol' => NIGHTOWL_SYMBOL,
                'decimals' => NIGHTOWL_DECIMALS,
                'supply' => $supply,
                'blockReward' => $blockReward,
                'accounts' => $accounts,
            ],
            'readAt' => time(),
        ];
        nightowl_cache_write($cacheKey, $payload);
    } catch (Throwable $upstream) {
        error_log('nightowl relay: ' . $upstream->getMessage());
        if ($cached !== null && $cached['age'] <= NIGHTOWL_STALE_MAX_SECONDS) {
            nightowl_answer(200, $cached['payload'], [
                'X-Nightowl-Cache' => 'stale',
                'Warning' => '110 - "Response is stale"',
            ]);
        }
        throw $upstream;
    }

    nightowl_answer(200, $payload, ['X-Nightowl-Cache' => 'miss']);
} catch (Throwable $error) {
    nightowl_answer(503, ['ok' => false, 'error' => $error->getMessage()]);
}
