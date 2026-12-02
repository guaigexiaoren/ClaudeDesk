<?php
/**
 * ClaudeDesk 会话同步接口（PHP 7.4，文件存储）
 * 部署到虚拟主机 wwwroot/sync.php，配置放在同目录 sync-config.php。
 * 会话包存在 sync-data/ 下，以 .dat 保存，避免被 IIS 静态直出。
 */
declare(strict_types=1);

$CFG = require __DIR__ . '/sync-config.php';

header('Content-Type: application/json; charset=utf-8');
header('Cache-Control: no-store');

function json_out($data, int $status = 200): void
{
    http_response_code($status);
    echo json_encode($data, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
    exit;
}

function fail(string $code, string $msg, int $status = 400): void
{
    json_out(['ok' => false, 'code' => $code, 'error' => $msg], $status);
}

function uuid4(): string
{
    $b = random_bytes(16);
    $b[6] = chr((ord($b[6]) & 0x0f) | 0x40);
    $b[8] = chr((ord($b[8]) & 0x3f) | 0x80);
    return vsprintf('%s%s-%s-%s-%s-%s%s%s', str_split(bin2hex($b), 4));
}

function read_json_body(int $max = 1048576): array
{
    $raw = file_get_contents('php://input', false, null, 0, $max + 1);
    if ($raw === false || strlen($raw) > $max) {
        fail('too_large', 'request body too large', 413);
    }
    $data = json_decode($raw, true);
    if (!is_array($data)) {
        fail('bad_request', 'invalid json');
    }
    return $data;
}

function is_uuid($v): bool
{
    return is_string($v) && preg_match('/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i', $v) === 1;
}

function is_sha256($v): bool
{
    return is_string($v) && preg_match('/^[0-9a-f]{64}$/i', $v) === 1;
}

function root_dir(): string
{
    global $CFG;
    return rtrim((string)$CFG['data_dir'], '/\\');
}

function ensure_dirs(): void
{
    $r = root_dir();
    foreach (['sessions', 'uploads', 'tombstones'] as $d) {
        $p = $r . '/' . $d;
        if (!is_dir($p) && !mkdir($p, 0755, true) && !is_dir($p)) {
            fail('server_error', 'cannot create data dir', 500);
        }
    }
    $wc = $r . '/web.config';
    $want = "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<configuration>\n  <system.webServer>\n    <security>\n      <authorization>\n        <deny users=\"*\" />\n      </authorization>\n    </security>\n  </system.webServer>\n</configuration>\n";
    if (!is_file($wc) || @file_get_contents($wc) !== $want) {
        @file_put_contents($wc, $want, LOCK_EX);
    }
}

function rm_rf(string $p): bool
{
    if (is_file($p) || is_link($p)) return @unlink($p);
    if (!is_dir($p)) return true;
    foreach (scandir($p) as $e) {
        if ($e === '.' || $e === '..') continue;
        rm_rf($p . '/' . $e);
    }
    return @rmdir($p);
}

function dir_size(string $dir): int
{
    if (!is_dir($dir)) return 0;
    $n = 0;
    try {
        $it = new RecursiveIteratorIterator(new RecursiveDirectoryIterator($dir, FilesystemIterator::SKIP_DOTS));
        foreach ($it as $f) {
            if ($f->isFile()) $n += $f->getSize();
        }
    } catch (Throwable $e) {
        return $n;
    }
    return $n;
}

function read_meta(string $path): ?array
{
    if (!is_file($path)) return null;
    $raw = @file_get_contents($path);
    if ($raw === false) return null;
    $m = json_decode($raw, true);
    return is_array($m) ? $m : null;
}

function write_meta(string $path, array $meta): void
{
    $tmp = $path . '.tmp-' . bin2hex(random_bytes(4));
    if (@file_put_contents($tmp, json_encode($meta, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES), LOCK_EX) === false
        || !@rename($tmp, $path)) {
        @unlink($tmp);
        fail('server_error', 'write failed', 500);
    }
}

function session_dir(string $sid): string
{
    return root_dir() . '/sessions/' . $sid;
}

function tombstone_path(string $sid): string
{
    return root_dir() . '/tombstones/' . $sid . '.dat';
}

function session_meta(array $m): array
{
    return [
        'sessionId' => $m['sessionId'] ?? '',
        'projectKey' => $m['projectKey'] ?? '',
        'cwd' => $m['cwd'] ?? '',
        'title' => $m['title'] ?? '',
        'createdAtMs' => isset($m['createdAtMs']) ? (int)$m['createdAtMs'] : null,
        'modifiedAtMs' => (int)($m['modifiedAtMs'] ?? 0),
        'lastEntryAtMs' => isset($m['lastEntryAtMs']) ? (int)$m['lastEntryAtMs'] : null,
        'rawSha256' => $m['rawSha256'] ?? '',
        'storedSha256' => $m['storedSha256'] ?? '',
        'encoding' => $m['encoding'] ?? '',
        'rawSize' => (int)($m['rawSize'] ?? 0),
        'storedSize' => (int)($m['storedSize'] ?? 0),
        'chunkCount' => (int)($m['chunkCount'] ?? 0),
        'chunkBytes' => (int)($m['chunkBytes'] ?? 0),
        'iv' => $m['iv'] ?? '',
        'tag' => $m['tag'] ?? '',
        'revision' => (int)($m['revision'] ?? 1),
        'syncProfile' => $m['syncProfile'] ?? 'conversation',
        'bundleVersion' => (int)($m['bundleVersion'] ?? 1),
        'includesSubagents' => !empty($m['includesSubagents']),
        'updatedAtMs' => (int)($m['updatedAtMs'] ?? 0),
    ];
}

/* ---------- 鉴权 ---------- */
$token = $_SERVER['HTTP_X_SYNC_TOKEN'] ?? '';
if (!is_string($token) || (string)$CFG['token'] === '' || !hash_equals((string)$CFG['token'], $token)) {
    fail('unauthorized', 'invalid token', 401);
}

$action = isset($_GET['action']) ? (string)$_GET['action'] : '';
$quota = (int)$CFG['quota_bytes'];
$maxSession = (int)$CFG['max_session_bytes'];
$chunkBytes = (int)$CFG['chunk_bytes'];

ensure_dirs();

try {
    switch ($action) {
        case 'ping':
        case 'stats': {
            $used = dir_size(root_dir());
            $count = 0;
            foreach (glob(root_dir() . '/sessions/*', GLOB_ONLYDIR) ?: [] as $d) {
                if (is_file($d . '/meta.dat')) $count++;
            }
            $free = @disk_free_space(root_dir());
            json_out([
                'ok' => true,
                'version' => '1.0-files',
                'time' => time(),
                'storage' => 'files',
                'usedBytes' => $used,
                'limitBytes' => $quota,
                'diskFreeBytes' => $free === false ? null : (int)$free,
                'count' => $count,
                'limits' => [
                    'quotaBytes' => $quota,
                    'usedBytes' => $used,
                    'maxSessionBytes' => $maxSession,
                    'chunkBytes' => $chunkBytes,
                ],
                'features' => ['gzip', 'aes-gcm', 'chunked', 'bundle-v1', 'tombstones', 'files'],
            ]);
            break;
        }

        case 'list': {
            $limit = isset($_GET['limit']) ? max(1, min(500, (int)$_GET['limit'])) : 200;
            $offset = isset($_GET['offset']) ? max(0, (int)$_GET['offset']) : 0;
            $projectKey = isset($_GET['projectKey']) ? (string)$_GET['projectKey'] : '';
            $all = [];
            foreach (glob(root_dir() . '/sessions/*', GLOB_ONLYDIR) ?: [] as $d) {
                $m = read_meta($d . '/meta.dat');
                if (!$m) continue;
                if ($projectKey !== '' && ($m['projectKey'] ?? '') !== $projectKey) continue;
                $all[] = session_meta($m);
            }
            usort($all, function ($a, $b) {
                $x = $a['lastEntryAtMs'] ?? $a['updatedAtMs'];
                $y = $b['lastEntryAtMs'] ?? $b['updatedAtMs'];
                return $y <=> $x;
            });
            $total = count($all);
            $sessions = array_slice($all, $offset, $limit);
            $deleted = [];
            if (isset($_GET['includeDeleted']) && $_GET['includeDeleted'] === '1') {
                foreach (glob(root_dir() . '/tombstones/*.dat') ?: [] as $f) {
                    $t = read_meta($f);
                    if ($t) {
                        $deleted[] = [
                            'sessionId' => $t['sessionId'] ?? basename($f, '.dat'),
                            'deletedAtMs' => (int)($t['deletedAtMs'] ?? 0),
                            'note' => $t['note'] ?? '',
                        ];
                    }
                }
                usort($deleted, function ($a, $b) { return $b['deletedAtMs'] <=> $a['deletedAtMs']; });
            }
            $used = dir_size(root_dir());
            json_out([
                'ok' => true,
                'total' => $total,
                'sessions' => $sessions,
                'deleted' => $deleted,
                'quota' => ['usedBytes' => $used, 'limitBytes' => $quota],
            ]);
            break;
        }

        case 'put-init': {
            $m = read_json_body();
            if (!is_uuid($m['sessionId'] ?? null)) fail('bad_request', 'bad sessionId');
            $projectKey = (string)($m['projectKey'] ?? '');
            if (!preg_match('/^[A-Za-z0-9-]{1,255}$/', $projectKey)) fail('bad_request', 'bad projectKey');
            $cwd = (string)($m['cwd'] ?? '');
            if ($cwd === '' || strlen($cwd) > 4096 || strpos($cwd, "\0") !== false) fail('bad_request', 'bad cwd');
            if (!is_sha256($m['rawSha256'] ?? null) || !is_sha256($m['storedSha256'] ?? null)) fail('bad_request', 'bad sha256');
            $encoding = (string)($m['encoding'] ?? '');
            if (!in_array($encoding, ['gzip', 'gzip+aes-256-gcm'], true)) fail('unsupported_encoding', 'bad encoding', 415);
            $iv = isset($m['iv']) && $m['iv'] !== '' ? base64_decode((string)$m['iv'], true) : null;
            $tag = isset($m['tag']) && $m['tag'] !== '' ? base64_decode((string)$m['tag'], true) : null;
            if ($encoding === 'gzip+aes-256-gcm') {
                if ($iv === false || strlen($iv) !== 12 || $tag === false || strlen($tag) !== 16) fail('bad_request', 'bad iv/tag');
            }
            $storedSize = (int)($m['storedSize'] ?? 0);
            if ($storedSize <= 0 || $storedSize > $maxSession) fail('too_large', 'session too large', 413);
            // 分片大小以客户端为准，服务端配置只作为默认值，避免改配置后旧客户端上传失败
            $clientChunk = (int)($m['chunkBytes'] ?? 0);
            if ($clientChunk <= 0) $clientChunk = $chunkBytes;
            if ($clientChunk < 1024 || $clientChunk > 64 * 1024 * 1024) fail('bad_request', 'bad chunkBytes');
            $m['chunkBytes'] = $clientChunk;
            $chunkCount = max(1, (int)ceil($storedSize / $clientChunk));
            if ($chunkCount !== (int)($m['chunkCount'] ?? $chunkCount)) fail('bad_request', 'chunkCount mismatch');

            $sid = $m['sessionId'];
            $existing = read_meta(session_dir($sid) . '/meta.dat');
            if ($existing && hash_equals((string)($existing['rawSha256'] ?? ''), (string)$m['rawSha256'])) {
                json_out(['ok' => true, 'unchanged' => true, 'revision' => (int)($existing['revision'] ?? 1)]);
            }
            $force = !empty($m['force']);
            if ($existing && !$force && (int)($m['baseRevision'] ?? -1) !== (int)($existing['revision'] ?? 1)) {
                json_out(['ok' => false, 'code' => 'conflict', 'error' => 'revision mismatch', 'remote' => session_meta($existing)], 409);
            }
            $tomb = read_meta(tombstone_path($sid));
            if ($tomb && !$force) {
                json_out(['ok' => false, 'code' => 'tombstoned', 'error' => 'deleted on server', 'deletedAtMs' => (int)($tomb['deletedAtMs'] ?? 0)], 409);
            }
            if ($force && $tomb) @unlink(tombstone_path($sid));

            // 清理中断超过 24 小时的残留上传，避免占满配额
            $cut = time() - 24 * 3600;
            foreach (glob(root_dir() . '/uploads/*', GLOB_ONLYDIR) ?: [] as $stale) {
                if (@filemtime($stale) < $cut) rm_rf($stale);
            }
            $used = dir_size(root_dir());
            $oldSize = $existing ? (int)($existing['storedSize'] ?? 0) : 0;
            if ($used - $oldSize + $storedSize > $quota) fail('quota_exceeded', 'storage quota exceeded', 507);

            $uploadId = uuid4();
            $ud = root_dir() . '/uploads/' . $uploadId;
            if (!mkdir($ud, 0755, true) && !is_dir($ud)) fail('server_error', 'cannot create upload dir', 500);
            $m['chunkCount'] = $chunkCount;
            $m['revision'] = $existing ? ((int)($existing['revision'] ?? 1) + 1) : 1;
            $m['updatedAtMs'] = (int)round(microtime(true) * 1000);
            $m['createdAtMs'] = isset($m['createdAtMs']) ? (int)$m['createdAtMs'] : null;
            write_meta($ud . '/meta.dat', $m);
            json_out(['ok' => true, 'uploadId' => $uploadId, 'revision' => $existing ? (int)($existing['revision'] ?? 1) : 0]);
            break;
        }

        case 'put-chunk': {
            $uploadId = (string)($_GET['uploadId'] ?? '');
            $index = (int)($_GET['index'] ?? -1);
            if (!is_uuid($uploadId) || $index < 0) fail('bad_request', 'bad uploadId/index');
            $ud = root_dir() . '/uploads/' . $uploadId;
            $m = read_meta($ud . '/meta.dat');
            if (!$m) fail('not_found', 'upload not found', 404);
            if ($index >= (int)$m['chunkCount']) fail('bad_request', 'index out of range');
            $data = file_get_contents('php://input');
            if ($data === false) fail('bad_request', 'missing body');
            $limit = (int)($m['chunkBytes'] ?? $chunkBytes);
            if (strlen($data) > $limit + 65536) fail('too_large', 'chunk too large', 413);
            $sha = hash('sha256', $data);
            $expect = $_SERVER['HTTP_X_SYNC_CHUNK_SHA256'] ?? '';
            if ($expect !== '' && !hash_equals($expect, $sha)) fail('bad_chunk', 'chunk sha mismatch');
            $cp = $ud . '/' . $index . '.dat';
            if (@file_put_contents($cp, $data, LOCK_EX) === false) fail('server_error', 'write chunk failed', 500);
            json_out(['ok' => true, 'index' => $index, 'receivedBytes' => strlen($data)]);
            break;
        }

        case 'put-finish': {
            $m = read_json_body();
            $uploadId = (string)($m['uploadId'] ?? '');
            if (!is_uuid($uploadId)) fail('bad_request', 'bad uploadId');
            $ud = root_dir() . '/uploads/' . $uploadId;
            $meta = read_meta($ud . '/meta.dat');
            if (!$meta) fail('not_found', 'upload not found', 404);

            $ctx = hash_init('sha256');
            $total = 0;
            for ($i = 0; $i < (int)$meta['chunkCount']; $i++) {
                $cp = $ud . '/' . $i . '.dat';
                if (!is_file($cp)) fail('missing_chunk', 'chunk ' . $i . ' missing');
                $data = file_get_contents($cp);
                $total += strlen($data);
                hash_update($ctx, $data);
            }
            if ($total !== (int)$meta['storedSize']) fail('bad_chunk', 'stored size mismatch');
            if (!hash_equals((string)$meta['storedSha256'], hash_final($ctx))) fail('bad_chunk', 'stored sha mismatch');

            $sid = $meta['sessionId'];
            $target = session_dir($sid);
            $existing = read_meta($target . '/meta.dat');
            if ($existing && empty($meta['force']) && (int)($meta['baseRevision'] ?? -1) !== (int)($existing['revision'] ?? 1)) {
                rm_rf($ud);
                json_out(['ok' => false, 'code' => 'conflict', 'error' => 'revision mismatch', 'remote' => session_meta($existing)], 409);
            }

            $backup = null;
            if (is_dir($target)) {
                $backup = $target . '.old-' . bin2hex(random_bytes(4));
                if (!@rename($target, $backup)) fail('server_error', 'cannot replace session', 500);
            }
            if (!@rename($ud, $target)) {
                if ($backup !== null) @rename($backup, $target);
                fail('server_error', 'cannot commit session', 500);
            }
            if ($backup !== null) rm_rf($backup);

            $meta['updatedAtMs'] = (int)round(microtime(true) * 1000);
            write_meta($target . '/meta.dat', $meta);
            json_out(['ok' => true, 'revision' => (int)$meta['revision'], 'rawSha256' => $meta['rawSha256'], 'created' => !$existing]);
            break;
        }

        case 'put-abort': {
            $m = read_json_body();
            $uploadId = (string)($m['uploadId'] ?? '');
            if (!is_uuid($uploadId)) fail('bad_request', 'bad uploadId');
            rm_rf(root_dir() . '/uploads/' . $uploadId);
            json_out(['ok' => true]);
            break;
        }

        case 'get-meta': {
            $sid = (string)($_GET['sessionId'] ?? '');
            if (!is_uuid($sid)) fail('bad_request', 'bad sessionId');
            $m = read_meta(session_dir($sid) . '/meta.dat');
            if (!$m) {
                $t = read_meta(tombstone_path($sid));
                if ($t) json_out(['ok' => false, 'code' => 'tombstoned', 'deletedAtMs' => (int)($t['deletedAtMs'] ?? 0)], 410);
                fail('not_found', 'session not found', 404);
            }
            $meta = session_meta($m);
            json_out(['ok' => true, 'session' => $meta, 'blob' => [
                'encoding' => $meta['encoding'],
                'iv' => $meta['iv'],
                'tag' => $meta['tag'],
                'rawSha256' => $meta['rawSha256'],
                'storedSha256' => $meta['storedSha256'],
                'rawSize' => $meta['rawSize'],
                'storedSize' => $meta['storedSize'],
                'chunkCount' => $meta['chunkCount'],
                'chunkBytes' => $meta['chunkBytes'],
            ]]);
            break;
        }

        case 'get-chunk': {
            $sid = (string)($_GET['sessionId'] ?? '');
            $index = (int)($_GET['index'] ?? -1);
            if (!is_uuid($sid) || $index < 0) fail('bad_request', 'bad sessionId/index');
            $m = read_meta(session_dir($sid) . '/meta.dat');
            if (!$m) fail('not_found', 'session not found', 404);
            if ($index >= (int)($m['chunkCount'] ?? 0)) fail('bad_request', 'index out of range');
            $cp = session_dir($sid) . '/' . $index . '.dat';
            if (!is_file($cp)) fail('not_found', 'chunk not found', 404);
            $data = file_get_contents($cp);
            header('Content-Type: application/octet-stream');
            header('Content-Length: ' . strlen($data));
            header('X-Sync-Chunk-Sha256: ' . hash('sha256', $data));
            header('X-Sync-Chunk-Index: ' . $index);
            echo $data;
            exit;
        }

        case 'delete': {
            $m = read_json_body();
            $ids = $m['sessionIds'] ?? null;
            if ($ids === null && isset($m['sessionId'])) $ids = [$m['sessionId']];
            if (!is_array($ids) || count($ids) === 0 || count($ids) > 200) fail('bad_request', 'bad sessionIds');
            $deleted = 0;
            foreach ($ids as $sid) {
                if (!is_uuid($sid)) continue;
                $t = [
                    'sessionId' => $sid,
                    'deletedAtMs' => (int)round(microtime(true) * 1000),
                    'deviceId' => (string)($m['deviceId'] ?? ''),
                    'note' => (string)($m['note'] ?? ''),
                ];
                write_meta(tombstone_path($sid), $t);
                if (is_dir(session_dir($sid))) {
                    rm_rf(session_dir($sid));
                    $deleted++;
                }
            }
            json_out(['ok' => true, 'deleted' => $deleted, 'usedBytes' => dir_size(root_dir()), 'limitBytes' => $quota]);
            break;
        }

        case 'prune': {
            $before = dir_size(root_dir());
            $cut = time() - 24 * 3600;
            foreach (glob(root_dir() . '/uploads/*', GLOB_ONLYDIR) ?: [] as $d) {
                if (@filemtime($d) < $cut) rm_rf($d);
            }
            foreach (glob(root_dir() . '/sessions/*.old-*', GLOB_ONLYDIR) ?: [] as $d) {
                rm_rf($d);
            }
            $after = dir_size(root_dir());
            json_out(['ok' => true, 'freedBytes' => max(0, $before - $after), 'usedBytes' => $after, 'limitBytes' => $quota]);
            break;
        }

        default:
            fail('bad_request', 'unknown action', 400);
    }
} catch (Throwable $e) {
    fail('server_error', 'server error', 500);
}
