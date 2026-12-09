<?php
/**
 * Minimal stand-ins for the real snbd_n8n module's library classes, used only so
 * Actions::snbdN8n() can run in the test harness without the actual module installed.
 */

declare(strict_types=1);

namespace SnbdN8n\Lib;

final class ContainerManager
{
    public static array $nextLogs = ['success' => true, 'logs' => "[INFO] n8n started\n[INFO] worker ready"];
    public static array $nextPassword = ['success' => true, 'message' => 'Password changed.'];

    public function __construct(array $params)
    {
    }

    public function getLogs(int $hostingId, int $lines = 200): string
    {
        if (empty(self::$nextLogs['success'])) {
            throw new \RuntimeException(self::$nextLogs['message'] ?? 'Failed');
        }
        return (string) (self::$nextLogs['logs'] ?? '');
    }

    public function changePassword(string $email, string $password, string $actor, int $actorId): array
    {
        return self::$nextPassword;
    }
}

final class WsTokenManager
{
    public static array $nextResult = ['success' => true, 'token' => 'n8n-fake-jwt', 'ttl' => 90];

    public static function issue(int $hostingId, int $clientId, string $containerName, string $endpoint = 'stats'): array
    {
        return self::$nextResult;
    }
}
