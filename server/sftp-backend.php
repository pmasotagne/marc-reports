<?php
declare(strict_types=1);

/*
 * Alma Informes - PHP SFTP backend
 *
 * Compatible endpoints:
 *   GET  sftp-backend.php/health
 *   POST sftp-backend.php/test
 *   POST sftp-backend.php/list
 *   POST sftp-backend.php/upload
 *   POST sftp-backend.php/upload-batch
 *
 * Recommended for private-key auth:
 *   composer require phpseclib/phpseclib:^3.0
 */

const DEFAULT_TIMEOUT = 30;

send_cors_headers();

if (($_SERVER['REQUEST_METHOD'] ?? 'GET') === 'OPTIONS') {
    http_response_code(204);
    exit;
}

try {
    $route = current_route();

    if ($route === '' || $route === 'health') {
        json_response([
            'status' => 'ok',
            'service' => 'Alma Informes - PHP SFTP Backend',
            'version' => '1.0.0',
            'driver' => available_driver(),
            'uploadEndpoint' => 'sftp-backend.php/upload',
            'batchEndpoint' => 'sftp-backend.php/upload-batch',
        ]);
    }

    $body = read_json_body();

    switch ($route) {
        case 'test':
            $sftp = extract_sftp($body);
            validate_sftp($sftp);
            $message = test_connection($sftp);
            json_response(['success' => true, 'message' => $message]);
            break;

        case 'list':
            $sftp = extract_sftp($body);
            validate_sftp($sftp);
            $dir = base_dir($sftp['path'] ?? '/');
            $files = list_remote_files($sftp, $dir);
            json_response(['success' => true, 'files' => $files, 'directory' => $dir]);
            break;

        case 'upload':
            $sftp = extract_sftp($body);
            validate_sftp($sftp);
            $file = $body['file'] ?? null;
            if (!is_array($file) || empty($file['name']) || !array_key_exists('content', $file)) {
                json_response(['success' => false, 'error' => 'Missing file name or content'], 400);
            }
            $path = upload_file($sftp, (string) $file['name'], (string) $file['content']);
            json_response([
                'success' => true,
                'message' => '"' . sanitize_filename((string) $file['name']) . '" uploaded to ' . $path,
                'path' => $path,
            ]);
            break;

        case 'upload-batch':
            $sftp = extract_sftp($body);
            validate_sftp($sftp);
            $files = $body['files'] ?? null;
            if (!is_array($files) || count($files) === 0) {
                json_response(['success' => false, 'error' => 'No files provided'], 400);
            }
            $result = upload_batch($sftp, $files);
            json_response($result, $result['success'] ? 200 : 207);
            break;

        default:
            json_response(['success' => false, 'error' => 'Unknown endpoint: ' . $route], 404);
    }
} catch (Throwable $e) {
    json_response(['success' => false, 'error' => $e->getMessage()], 500);
}

function send_cors_headers(): void
{
    $origin = $_SERVER['HTTP_ORIGIN'] ?? '';
    $allowed = getenv('ALLOWED_ORIGINS') ?: '*';

    if ($allowed === '*') {
        header('Access-Control-Allow-Origin: *');
    } else {
        $origins = array_map('trim', explode(',', $allowed));
        if ($origin !== '' && in_array($origin, $origins, true)) {
            header('Access-Control-Allow-Origin: ' . $origin);
            header('Vary: Origin');
        }
    }

    header('Access-Control-Allow-Methods: GET, POST, OPTIONS');
    header('Access-Control-Allow-Headers: Content-Type, Authorization');
    header('Access-Control-Max-Age: 86400');
    header('Content-Type: application/json; charset=utf-8');
}

function json_response(array $payload, int $status = 200): void
{
    http_response_code($status);
    echo json_encode($payload, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
    exit;
}

function current_route(): string
{
    $route = $_GET['route'] ?? '';
    if ($route === '') {
        $route = $_SERVER['PATH_INFO'] ?? '';
    }
    if ($route === '') {
        $uri = parse_url($_SERVER['REQUEST_URI'] ?? '', PHP_URL_PATH) ?: '';
        $script = $_SERVER['SCRIPT_NAME'] ?? '';
        if ($script !== '' && strpos($uri, $script) === 0) {
            $route = substr($uri, strlen($script));
        }
    }
    return trim((string) $route, '/');
}

function read_json_body(): array
{
    $raw = file_get_contents('php://input');
    if ($raw === false || trim($raw) === '') return [];

    $data = json_decode($raw, true);
    if (!is_array($data)) {
        throw new RuntimeException('Invalid JSON body: ' . json_last_error_msg());
    }
    return $data;
}

function extract_sftp(array $body): array
{
    $sftp = $body['sftp'] ?? $body;
    return is_array($sftp) ? normalize_sftp_params($sftp) : [];
}

function normalize_sftp_params(array $sftp): array
{
    foreach (['host', 'username', 'password', 'privateKey', 'passphrase', 'path'] as $key) {
        if (isset($sftp[$key]) && is_string($sftp[$key])) {
            $sftp[$key] = trim($sftp[$key]);
        }
    }
    if (isset($sftp['port'])) {
        $sftp['port'] = (int) $sftp['port'];
    }
    return $sftp;
}

function validate_sftp(array $sftp): void
{
    if (empty($sftp['host']) || empty($sftp['username'])) {
        json_response(['success' => false, 'error' => 'Missing SFTP host or username'], 400);
    }
    if (empty($sftp['password']) && empty($sftp['privateKey'])) {
        json_response(['success' => false, 'error' => 'Missing SFTP password or privateKey'], 400);
    }
}

function autoload_phpseclib(): void
{
    if (class_exists('\\phpseclib3\\Net\\SFTP')) return;

    $paths = [
        __DIR__ . '/vendor/autoload.php',
        __DIR__ . '/../vendor/autoload.php',
        dirname(__DIR__) . '/vendor/autoload.php',
        ($_SERVER['DOCUMENT_ROOT'] ?? '') . '/vendor/autoload.php',
    ];

    foreach ($paths as $path) {
        if ($path && is_file($path)) {
            require_once $path;
            if (class_exists('\\phpseclib3\\Net\\SFTP')) return;
        }
    }
}

function available_driver(): string
{
    autoload_phpseclib();
    if (class_exists('\\phpseclib3\\Net\\SFTP')) return 'phpseclib3';
    if (function_exists('ssh2_connect')) return 'ext-ssh2';
    return 'none';
}

function with_sftp(array $sftp, callable $callback)
{
    autoload_phpseclib();

    if (class_exists('\\phpseclib3\\Net\\SFTP')) {
        $client = connect_phpseclib($sftp);
        return $callback('phpseclib3', $client);
    }

    if (function_exists('ssh2_connect')) {
        $session = connect_ssh2($sftp);
        return $callback('ext-ssh2', $session);
    }

    throw new RuntimeException('No SFTP backend available. Install phpseclib/phpseclib or enable ext-ssh2.');
}

function connect_phpseclib(array $cfg)
{
    $host = trim((string) $cfg['host']);
    $port = (int) ($cfg['port'] ?? 22);
    $username = trim((string) $cfg['username']);

    $client = new \phpseclib3\Net\SFTP($host, $port, DEFAULT_TIMEOUT);
    if (!empty($cfg['privateKey'])) {
        $key = \phpseclib3\Crypt\PublicKeyLoader::load(
            (string) $cfg['privateKey'],
            empty($cfg['passphrase']) ? false : (string) $cfg['passphrase']
        );
        $ok = $client->login($username, $key);
    } else {
        $ok = $client->login($username, (string) ($cfg['password'] ?? ''));
    }

    if (!$ok) {
        throw new RuntimeException('SFTP authentication failed');
    }

    return $client;
}

function connect_ssh2(array $cfg): array
{
    if (!empty($cfg['privateKey'])) {
        throw new RuntimeException('privateKey auth with ext-ssh2 requires key files. Install phpseclib/phpseclib for privateKey text auth.');
    }

    $host = trim((string) $cfg['host']);
    $port = (int) ($cfg['port'] ?? 22);
    $username = trim((string) $cfg['username']);
    $password = (string) ($cfg['password'] ?? '');

    $connection = @ssh2_connect($host, $port);
    if (!$connection) {
        throw new RuntimeException('Could not connect to SFTP host');
    }

    if (!@ssh2_auth_password($connection, $username, $password)) {
        throw new RuntimeException('SFTP authentication failed');
    }

    $sftp = @ssh2_sftp($connection);
    if (!$sftp) {
        throw new RuntimeException('Could not initialize SFTP subsystem');
    }

    return ['connection' => $connection, 'sftp' => $sftp];
}

function normalize_dir(?string $dir): string
{
    $path = trim((string) ($dir ?? '/'));
    $path = str_replace('\\', '/', $path);
    $path = preg_replace('#/+#', '/', $path) ?: '/';
    if ($path === '') $path = '/';
    if ($path[0] !== '/') $path = '/' . $path;
    if (strpos($path, '/../') !== false || substr($path, -3) === '/..' || strpos($path, '/./') !== false || substr($path, -2) === '/.') {
        throw new RuntimeException('Invalid remote directory');
    }
    return $path;
}

function base_dir(?string $dir): string
{
    return normalize_dir($dir);
}

function sanitize_filename(string $filename): string
{
    $clean = preg_replace('/[\/\\\\\x00-\x1F\x7F]+/', '_', trim($filename)) ?: '';
    $clean = ltrim($clean, '.');
    if ($clean === '') {
        throw new RuntimeException('Invalid file name');
    }
    return $clean;
}

function remote_path(?string $dir, string $filename): string
{
    $base = normalize_dir($dir);
    return rtrim($base, '/') . '/' . sanitize_filename($filename);
}

function ensure_dir(string $driver, $client, string $dir): void
{
    $dir = normalize_dir($dir);
    if ($dir === '/') return;

    $parts = array_filter(explode('/', trim($dir, '/')), 'strlen');
    $current = '';
    foreach ($parts as $part) {
        $current .= '/' . $part;
        if ($driver === 'phpseclib3') {
            if (!$client->is_dir($current) && !$client->mkdir($current)) {
                throw new RuntimeException('Could not create remote directory: ' . $current);
            }
        } else {
            $uri = ssh2_uri($client, $current);
            if (!@is_dir($uri) && !@mkdir($uri, 0775)) {
                throw new RuntimeException('Could not create remote directory: ' . $current);
            }
        }
    }
}

function put_remote_file(string $driver, $client, string $path, string $content): void
{
    $dir = dirname($path);
    ensure_dir($driver, $client, $dir);

    if ($driver === 'phpseclib3') {
        if (!$client->put($path, $content)) {
            throw new RuntimeException('Could not upload remote file: ' . $path);
        }
        return;
    }

    $written = @file_put_contents(ssh2_uri($client, $path), $content);
    if ($written === false) {
        throw new RuntimeException('Could not upload remote file: ' . $path);
    }
}

function ssh2_uri(array $session, string $path): string
{
    $dir = rtrim(normalize_dir(dirname($path)), '/');
    return 'ssh2.sftp://' . intval($session['sftp']) . $dir . '/' . basename($path);
}

function test_connection(array $sftp): string
{
    return with_sftp($sftp, function (string $driver, $client) use ($sftp): string {
        $dir = base_dir($sftp['path'] ?? '/');
        try {
            $files = list_entries($driver, $client, $dir);
            return 'Connection OK. ' . count($files) . ' file(s) visible in "' . $dir . '"';
        } catch (Throwable $e) {
            return 'Connection OK. Directory "' . $dir . '" not readable: ' . $e->getMessage();
        }
    });
}

function upload_file(array $sftp, string $name, string $content): string
{
    return with_sftp($sftp, function (string $driver, $client) use ($sftp, $name, $content): string {
        $path = remote_path($sftp['path'] ?? '/', $name);
        put_remote_file($driver, $client, $path, $content);
        return $path;
    });
}

function upload_batch(array $sftp, array $files): array
{
    return with_sftp($sftp, function (string $driver, $client) use ($sftp, $files): array {
        $results = [];
        foreach ($files as $file) {
            $name = is_array($file) && isset($file['name']) ? (string) $file['name'] : '?';
            try {
                if (!is_array($file) || empty($file['name']) || !array_key_exists('content', $file)) {
                    throw new RuntimeException('Missing file name or content');
                }
                $path = remote_path($sftp['path'] ?? '/', (string) $file['name']);
                put_remote_file($driver, $client, $path, (string) $file['content']);
                $results[] = ['name' => sanitize_filename((string) $file['name']), 'success' => true, 'path' => $path];
            } catch (Throwable $e) {
                $results[] = ['name' => $name, 'success' => false, 'error' => $e->getMessage()];
            }
        }

        $successCount = count(array_filter($results, function (array $row): bool {
            return !empty($row['success']);
        }));

        return [
            'success' => $successCount === count($files),
            'successCount' => $successCount,
            'totalCount' => count($files),
            'results' => $results,
        ];
    });
}

function list_remote_files(array $sftp, string $dir): array
{
    return with_sftp($sftp, function (string $driver, $client) use ($dir): array {
        return list_entries($driver, $client, $dir);
    });
}

function list_entries(string $driver, $client, string $dir): array
{
    $dir = normalize_dir($dir);
    $files = [];

    if ($driver === 'phpseclib3') {
        $items = $client->rawlist($dir);
        if ($items === false) {
            throw new RuntimeException('Could not list remote directory: ' . $dir);
        }
        foreach ($items as $name => $attrs) {
            if ($name === '.' || $name === '..') continue;
            $path = rtrim($dir, '/') . '/' . $name;
            if ($client->is_dir($path)) continue;
            $mtime = isset($attrs['mtime']) ? (int) $attrs['mtime'] : 0;
            $files[] = [
                'name' => (string) $name,
                'size' => isset($attrs['size']) ? (int) $attrs['size'] : 0,
                'modified' => $mtime > 0 ? gmdate('c', $mtime) : '',
            ];
        }
    } else {
        $baseUri = 'ssh2.sftp://' . intval($client['sftp']) . $dir;
        $items = @scandir($baseUri);
        if ($items === false) {
            throw new RuntimeException('Could not list remote directory: ' . $dir);
        }
        foreach ($items as $name) {
            if ($name === '.' || $name === '..') continue;
            $uri = rtrim($baseUri, '/') . '/' . $name;
            if (!@is_file($uri)) continue;
            $mtime = @filemtime($uri) ?: 0;
            $files[] = [
                'name' => (string) $name,
                'size' => @filesize($uri) ?: 0,
                'modified' => $mtime > 0 ? gmdate('c', $mtime) : '',
            ];
        }
    }

    usort($files, function (array $a, array $b): int {
        return strcmp((string) ($b['modified'] ?? ''), (string) ($a['modified'] ?? ''));
    });

    return $files;
}
