<?php
/**
 * Minimal stand-ins for the real openclaw_n8n module's library classes, used only so
 * Actions::openclawN8n() can run in the test harness without the actual module installed.
 */

declare(strict_types=1);

namespace OpenClawN8n\Lib;

final class ContainerManager
{
    public function __construct(array $params)
    {
    }
}

final class WsTokenManager
{
    public static array $nextResult = ['success' => true, 'token' => 'fake-jwt', 'ttl' => 90];

    public static function issue(int $hostingId, int $clientId, string $containerName, string $endpoint = 'stats'): array
    {
        return self::$nextResult;
    }
}
