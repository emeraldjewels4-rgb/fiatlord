<?php
declare(strict_types=1);

/**
 * Server-Sent Events bridge for the web9999 and mining pages.
 *
 * The pages do not poll. Each browser opens one EventSource; the server emits
 * a `snapshot` only when the upstream JSON changes, and a `ping` keeps the
 * connection honest when nothing changed. The connection rotates after
 * LIVE_MAX_SECONDS. The page shows stale/offline state from those events, so a
 * dead feed is visible instead of looking current.
 *
 * The host's data endpoints are plain PHP, which cannot notify a reader when
 * MySQL changes, so this is a bounded relay rather than a true push source.
 * The cost is explicit: each reader holds a worker for at most
 * LIVE_MAX_SECONDS, and a hard PHP execution limit just above that window
 * closes the worker even if an upstream call or a slow client blocks. At most
 * LIVE_MAX_STREAMS readers are served at once, and the upstream is read at
 * most once per LIVE_CACHE_TTL_SECONDS across all readers. A reader that cannot
 * take the cache lock serves the last snapshot as stale instead of starting
 * another upstream request.
 */

const LIVE_TOPIC_PATHS = [
    'status' => '/api/web9999/',
    'markets' => '/api/markets',
    'coins' => '/api/web9999/coins',
];
const LIVE_CACHE_TTL_SECONDS = 10;
const LIVE_CHECK_INTERVAL_US = 5_000_000;
const LIVE_MAX_SECONDS = 15;
const LIVE_MAX_STREAMS = 8;
const LIVE_BUSY_RETRY_MS = 10_000;
const LIVE_HEARTBEAT_SECONDS = 5;
const LIVE_UPSTREAM_TIMEOUT_SECONDS = 4;

// live_origin:start
/** The first hop in a comma-separated forwarding header. */
function live_origin_first(string $value): string
{
    $parts = explode(',', $value);
    return trim((string) ($parts[0] ?? ''));
}

/** @return array{host: string, port: int|null}|null */
function live_origin_host(string $value): ?array
{
    $candidate = live_origin_first($value);
    if ($candidate === '' || strpbrk($candidate, "/?#@\\ \t\r\n") !== false) {
        return null;
    }
    $candidate = rtrim($candidate, '.');
    $parts = parse_url('http://' . $candidate);
    if (!is_array($parts) || !isset($parts['host']) || $parts['host'] === ''
        || isset($parts['user']) || isset($parts['pass'])
        || isset($parts['path']) || isset($parts['query']) || isset($parts['fragment'])) {
        return null;
    }
    $host = strtolower((string) $parts['host']);
    if (strpos($host, '[') === 0) {
        if (preg_match('/^\[[0-9a-f:.]+\]$/', $host) !== 1) {
            return null;
        }
    } elseif (preg_match('/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/', $host) !== 1) {
        return null;
    }
    $port = isset($parts['port']) ? (int) $parts['port'] : null;
    if ($port !== null && ($port < 1 || $port > 65535)) {
        return null;
    }
    return ['host' => $host, 'port' => $port];
}

/**
 * True for hosts that cannot be the public site: loopback/private/reserved IPs
 * and single-label names such as "localhost" or "internal". A reverse proxy
 * must not make the relay fetch one of these when a public forwarded host is
 * available.
 */
function live_origin_host_is_internal(string $host): bool
{
    $bare = strtolower(trim($host, '[]'));
    if ($bare === 'localhost' || $bare === '::1') {
        return true;
    }
    if (filter_var($bare, FILTER_VALIDATE_IP) !== false) {
        return filter_var(
            $bare,
            FILTER_VALIDATE_IP,
            FILTER_FLAG_NO_PRIV_RANGE | FILTER_FLAG_NO_RES_RANGE,
        ) === false;
    }
    return strpos($bare, '.') === false;
}

/** The public protocol, with the proxy's forwarding header taking precedence. */
function live_origin_proto(): string
{
    $forwarded = strtolower(live_origin_first((string) ($_SERVER['HTTP_X_FORWARDED_PROTO'] ?? '')));
    if ($forwarded === 'https' || $forwarded === 'http') {
        return $forwarded;
    }
    $https = strtolower(trim((string) ($_SERVER['HTTPS'] ?? '')));
    if ($https !== '' && $https !== 'off' && $https !== '0') {
        return 'https';
    }
    $scheme = strtolower(trim((string) ($_SERVER['REQUEST_SCHEME'] ?? '')));
    if ($scheme === 'https' || $scheme === 'http') {
        return $scheme;
    }
    return (int) ($_SERVER['SERVER_PORT'] ?? 0) === 443 ? 'https' : 'http';
}

/** A non-default public port, or null when the protocol default applies. */
function live_origin_port(?int $explicit): ?int
{
    if ($explicit !== null) {
        return $explicit;
    }
    $forwarded = live_origin_first((string) ($_SERVER['HTTP_X_FORWARDED_PORT'] ?? ''));
    if (preg_match('/^[0-9]+$/', $forwarded) === 1) {
        $port = (int) $forwarded;
        if ($port >= 1 && $port <= 65535) {
            return $port;
        }
    }
    $server = (int) ($_SERVER['SERVER_PORT'] ?? 0);
    if ($server > 0 && $server !== 80 && $server !== 443) {
        return $server;
    }
    return null;
}

/**
 * The same-origin base for the host's API, never taken from a query string.
 *
 * x10 can put an internal name in Host while X-Forwarded-Host carries the
 * public name. A valid public forwarded host therefore wins over a loopback,
 * private, reserved or single-label Host. A public Host remains the first
 * choice, and Host is still the fallback when no forwarded host exists. The
 * host is validated as a bare host[:port] so it cannot smuggle a path,
 * credentials or a second URL into the self-fetch, and SERVER_NAME remains only
 * as a last fallback when neither header is usable.
 */
function live_origin(): string
{
    $proto = live_origin_proto();
    $host = live_origin_host((string) ($_SERVER['HTTP_HOST'] ?? ''));
    $forwarded = live_origin_host((string) ($_SERVER['HTTP_X_FORWARDED_HOST'] ?? ''));

    $parsed = null;
    if ($forwarded !== null
        && !live_origin_host_is_internal($forwarded['host'])
        && ($host === null || live_origin_host_is_internal($host['host']))) {
        $parsed = $forwarded;
    }
    if ($parsed === null) {
        $parsed = $host ?? $forwarded;
    }
    if ($parsed === null) {
        $parsed = live_origin_host((string) ($_SERVER['SERVER_NAME'] ?? ''));
    }
    if ($parsed === null) {
        return $proto . '://localhost';
    }
    $host = $parsed['host'];
    $port = live_origin_port($parsed['port']);
    if ($port !== null
        && !(($proto === 'http' && $port === 80) || ($proto === 'https' && $port === 443))) {
        $host .= ':' . $port;
    }
    return $proto . '://' . $host;
}
// live_origin:end

/** @return list<string> */
function live_topics(): array
{
    $requested = isset($_GET['topics']) ? explode(',', (string) $_GET['topics']) : [];
    $topics = [];
    foreach ($requested as $topic) {
        $name = trim($topic);
        if (isset(LIVE_TOPIC_PATHS[$name]) && !in_array($name, $topics, true)) {
            $topics[] = $name;
        }
    }
    if ($topics === []) {
        $topics = array_keys(LIVE_TOPIC_PATHS);
    }
    return $topics;
}

/** @return array<string, mixed> */
function live_http_json(string $url): array
{
    $body = false;
    $status = 0;
    $error = '';

    if (function_exists('curl_init')) {
        $handle = curl_init($url);
        if ($handle === false) {
            throw new RuntimeException('curl could not be started');
        }
        curl_setopt_array($handle, [
            CURLOPT_RETURNTRANSFER => true,
            CURLOPT_FOLLOWLOCATION => false,
            CURLOPT_CONNECTTIMEOUT => 2,
            CURLOPT_TIMEOUT => LIVE_UPSTREAM_TIMEOUT_SECONDS,
            CURLOPT_HTTPHEADER => ['Accept: application/json'],
            CURLOPT_USERAGENT => 'loveriver-entangle-live/1.0',
        ]);
        $body = curl_exec($handle);
        $status = (int) curl_getinfo($handle, CURLINFO_RESPONSE_CODE);
        $error = (string) curl_error($handle);
        curl_close($handle);
    } else {
        $context = stream_context_create([
            'http' => [
                'method' => 'GET',
                'header' => "Accept: application/json\r\n",
                'timeout' => LIVE_UPSTREAM_TIMEOUT_SECONDS,
                'ignore_errors' => true,
            ],
        ]);
        $body = @file_get_contents($url, false, $context);
        foreach ($http_response_header ?? [] as $line) {
            if (preg_match('#^HTTP/\S+\s+(\d{3})#', $line, $match) === 1) {
                $status = (int) $match[1];
            }
        }
    }

    if ($body === false || $status < 200 || $status >= 300) {
        throw new RuntimeException($error !== '' ? $error : 'upstream answered HTTP ' . $status);
    }
    $decoded = json_decode((string) $body, true);
    if (!is_array($decoded)) {
        throw new RuntimeException('upstream did not return a JSON object');
    }
    return $decoded;
}

/** @param array<string, mixed> $topics @param array<string, mixed> $errors */
function live_revision(array $topics, bool $stale, array $errors): string
{
    return hash('sha256', (string) json_encode([$topics, $stale, $errors]));
}

/** @param list<string> $topics @return array<string, mixed> */
function live_fetch(string $origin, array $topics, ?array $previous = null): array
{
    $data = [];
    $errors = [];
    $stale = false;

    foreach ($topics as $topic) {
        try {
            $payload = live_http_json($origin . LIVE_TOPIC_PATHS[$topic]);
            $data[$topic] = $payload;
            if (($payload['ok'] ?? true) === false) {
                $stale = true;
                $errors[$topic] = (string) ($payload['error'] ?? 'upstream reported a failure');
            }
        } catch (Throwable $error) {
            $stale = true;
            $errors[$topic] = $error->getMessage();
            $carried = $previous['topics'][$topic] ?? null;
            if (is_array($carried)) {
                $data[$topic] = $carried;
            }
        }
    }

    // The revision covers the serving state as well as the payload: a topic that
    // starts failing while its last good answer is carried forward must still
    // reach the page, or the page would keep calling that reading live.
    return [
        'ok' => true,
        'revision' => live_revision($data, $stale, $errors),
        'generatedAt' => gmdate('c'),
        'stale' => $stale,
        'errors' => $errors,
        'topics' => $data,
    ];
}

function live_cache_path(string $origin, array $topics): string
{
    return sys_get_temp_dir() . '/loveriver-entangle-live-' . sha1($origin . '|' . implode(',', $topics)) . '.json';
}

/** @return array<string, mixed>|null */
function live_read_cache(string $path): ?array
{
    $raw = @file_get_contents($path);
    if ($raw === false || $raw === '') {
        return null;
    }
    $decoded = json_decode($raw, true);
    if (!is_array($decoded) || !isset($decoded['topics']) || !is_array($decoded['topics'])) {
        return null;
    }
    return $decoded;
}

/**
 * Share one upstream read across every connected reader. A reader that cannot
 * take the lock serves the last good cache rather than starting another set of
 * API requests; the stream then labels the data stale.
 *
 * @param list<string> $topics
 * @return array<string, mixed>
 */
function live_snapshot(string $origin, array $topics): array
{
    $path = live_cache_path($origin, $topics);
    $cache = live_read_cache($path);
    $age = $cache === null ? INF : microtime(true) - (float) ($cache['cachedAt'] ?? 0);

    if ($cache !== null && $age < LIVE_CACHE_TTL_SECONDS) {
        return $cache;
    }

    $lock = @fopen($path . '.lock', 'c');
    if ($lock !== false && flock($lock, LOCK_EX | LOCK_NB)) {
        try {
            $fresh = live_fetch($origin, $topics, $cache);
            $fresh['cachedAt'] = microtime(true);
            @file_put_contents($path, (string) json_encode($fresh), LOCK_EX);
            return $fresh;
        } finally {
            flock($lock, LOCK_UN);
            fclose($lock);
        }
    }
    if ($lock !== false) {
        fclose($lock);
    }

    // Only the lock holder may call upstream. Everyone else gets the last good
    // snapshot marked stale; a missing first snapshot is a short stale answer,
    // never a second set of API requests. This is what keeps the upstream read
    // at one per cache window even when many readers arrive together.
    if ($cache !== null) {
        $cache['stale'] = true;
        $cache['revision'] = live_revision($cache['topics'], true, $cache['errors'] ?? []);
        return $cache;
    }
    return [
        'ok' => true,
        'revision' => live_revision([], true, ['feed' => 'waiting for the first upstream read']),
        'generatedAt' => gmdate('c'),
        'stale' => true,
        'errors' => ['feed' => 'waiting for the first upstream read'],
        'topics' => [],
    ];
}

/** @param array<string, mixed>|string $data */
function live_send(string $event, $data, ?int $id = null): void
{
    if ($id !== null) {
        echo 'id: ' . $id . "\n";
    }
    echo 'event: ' . $event . "\n";
    $payload = is_string($data) ? $data : (string) json_encode($data);
    foreach (explode("\n", $payload) as $line) {
        echo 'data: ' . $line . "\n";
    }
    echo "\n";
    @ob_flush();
    @flush();
}

/**
 * Reserve one of a fixed number of stream slots. A false `opened` means the
 * temp directory is unavailable; in that case the stream is allowed rather
 * than taking the whole site down. A true `opened` with no handle means every
 * slot is busy, and the caller must answer with a short retry instead of
 * holding another worker.
 *
 * @return array{handle: resource|null, opened: bool}
 */
function live_slot(): array
{
    $opened = false;
    for ($index = 0; $index < LIVE_MAX_STREAMS; $index += 1) {
        $path = sys_get_temp_dir() . '/loveriver-entangle-live-slot-' . $index . '.lock';
        $handle = @fopen($path, 'c');
        if ($handle === false) {
            continue;
        }
        $opened = true;
        if (flock($handle, LOCK_EX | LOCK_NB)) {
            return ['handle' => $handle, 'opened' => true];
        }
        fclose($handle);
    }
    return ['handle' => null, 'opened' => $opened];
}

while (ob_get_level() > 0) {
    @ob_end_flush();
}
@ini_set('zlib.output_compression', '0');
@ini_set('output_buffering', '0');
@ini_set('implicit_flush', '1');
// Keep a hard cap just above the stream deadline. The final loop iteration can
// still wait for one upstream timeout, so the limit is not exactly 15 seconds.
set_time_limit(LIVE_MAX_SECONDS + LIVE_UPSTREAM_TIMEOUT_SECONDS + 1);
ignore_user_abort(false);

header('Content-Type: text/event-stream; charset=utf-8');
header('Cache-Control: no-cache, no-store, must-revalidate');
header('Pragma: no-cache');
header('X-Accel-Buffering: no');
header('Connection: keep-alive');

$slot = live_slot();
if ($slot['handle'] === null && $slot['opened']) {
    header('Retry-After: ' . (int) ceil(LIVE_BUSY_RETRY_MS / 1000));
    echo 'retry: ' . LIVE_BUSY_RETRY_MS . "\n\n";
    live_send('bye', ['reason' => 'busy', 'retryMs' => LIVE_BUSY_RETRY_MS]);
    exit;
}

$origin = live_origin();
$topics = live_topics();
$deadline = microtime(true) + LIVE_MAX_SECONDS;
$lastRevision = null;
$lastPing = 0;
$sequence = 0;

echo "retry: 1000\n\n";

while (!connection_aborted() && microtime(true) < $deadline) {
    $snapshot = live_snapshot($origin, $topics);
    if ($snapshot['revision'] !== $lastRevision) {
        $sequence += 1;
        live_send('snapshot', $snapshot, $sequence);
        $lastRevision = $snapshot['revision'];
        $lastPing = time();
    } elseif (time() - $lastPing >= LIVE_HEARTBEAT_SECONDS) {
        live_send('ping', ['t' => time()]);
        $lastPing = time();
    }
    $remaining = $deadline - microtime(true);
    if ($remaining <= 0) {
        break;
    }
    usleep((int) min(LIVE_CHECK_INTERVAL_US, $remaining * 1_000_000));
}

live_send('bye', ['reason' => 'rotate']);
if (is_resource($slot['handle'])) {
    flock($slot['handle'], LOCK_UN);
    fclose($slot['handle']);
}
