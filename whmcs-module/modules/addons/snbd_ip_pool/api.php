<?php
/**
 * SNBD IP Pool — console read endpoint. POST JSON {"server_id": <BDIX node id>}, HMAC signed.
 * Headers: X-Pool-Ts (unix seconds), X-Pool-Sig (HMAC-SHA256 of "<ts>\n<body>" with the console secret).
 * Read-only. Always answers JSON.
 */

declare(strict_types=1);

ini_set('display_errors', '0');
ob_start();

use SnbdIpPool\ConsoleApi;
use SnbdIpPool\Inventory;
use SnbdIpPool\Pool;
use SnbdIpPool\PoolStatus;

function snbd_ip_pool_send(int $status, array $payload): void
{
    while (ob_get_level() > 0) {
        ob_end_clean();
    }
    http_response_code($status);
    header('Content-Type: application/json; charset=utf-8');
    header('Cache-Control: no-store');
    echo json_encode($payload, JSON_UNESCAPED_SLASHES);
    exit;
}

if (($_SERVER['REQUEST_METHOD'] ?? '') !== 'POST') {
    snbd_ip_pool_send(405, ['ok' => false, 'error' => 'method_not_allowed']);
}

$body = (string) file_get_contents('php://input', false, null, 0, 4097);
if (strlen($body) > 4096) {
    snbd_ip_pool_send(413, ['ok' => false, 'error' => 'body_too_large']);
}

require_once __DIR__ . '/lib/autoload.php';

try {
    require_once __DIR__ . '/../../../init.php';
} catch (\Throwable $e) {
    snbd_ip_pool_send(500, ['ok' => false, 'error' => 'internal']);
}

$secret = Pool::consoleSecret();
$authentic = ConsoleApi::verify(
    $secret,
    (string) ($_SERVER['HTTP_X_POOL_TS'] ?? ''),
    $body,
    (string) ($_SERVER['HTTP_X_POOL_SIG'] ?? ''),
    time()
);
if (!$authentic) {
    snbd_ip_pool_send(401, ['ok' => false, 'error' => 'unauthorized']);
}

$data = json_decode($body, true);
$serverId = is_array($data) ? (int) ($data['server_id'] ?? 0) : 0;
if ($serverId <= 0) {
    snbd_ip_pool_send(400, ['ok' => false, 'error' => 'server_id_required']);
}

$node = Pool::node($serverId);
if ($node === null) {
    snbd_ip_pool_send(404, ['ok' => false, 'error' => 'unknown_node']);
}

Pool::ensureSchema();
Inventory::refreshStale(Pool::nodeRows());
$rows = Pool::rows($serverId);
$counts = PoolStatus::counts($rows);
$state = Pool::loadInventory($serverId);

snbd_ip_pool_send(200, [
    'ok' => true,
    'server_id' => $node->id,
    'node' => $node->name,
    'counts' => $counts,
    'free' => ConsoleApi::freeList($rows),
    'proxmox' => [
        'verified' => $state !== null && $state['good'] !== null && $state['ok'],
        'good_at' => $state['good_at'] ?? null,
    ],
]);
