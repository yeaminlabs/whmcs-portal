<?php
/**
 * Sends the signed "purge this client's Google tokens" request to the portal when a
 * client is closed or deleted in WHMCS. Mirrors src/lib/internal-purge.js on the portal:
 * signature = HMAC-SHA256 over "google-purge\n<clientId>\n<ts>", keyed with the shared secret.
 */

declare(strict_types=1);

namespace SnbdPortalBridge;

final class GooglePurge
{
    public const LABEL = 'google-purge';

    public static function signature(int $clientId, int $ts, string $secret): string
    {
        return hash_hmac('sha256', self::LABEL . "\n" . $clientId . "\n" . $ts, $secret);
    }

    /**
     * Send the purge request. $post is injected so the logic is testable without a network:
     * fn(string $url, string $jsonBody): array{status: int, body: string}
     * Never throws; returns ['ok' => bool, 'status' => int, 'error' => string].
     */
    public static function send(string $portalUrl, int $clientId, string $secret, int $now, callable $post): array
    {
        if ($clientId <= 0 || $secret === '' || $portalUrl === '') {
            return ['ok' => false, 'status' => 0, 'error' => 'not configured'];
        }
        $body = json_encode([
            'clientId' => $clientId,
            'ts' => $now,
            'sig' => self::signature($clientId, $now, $secret),
        ], JSON_UNESCAPED_SLASHES);
        try {
            $res = $post(rtrim($portalUrl, '/') . '/internal/google/purge', (string) $body);
        } catch (\Throwable $e) {
            return ['ok' => false, 'status' => 0, 'error' => 'transport: ' . $e->getMessage()];
        }
        $status = (int) ($res['status'] ?? 0);
        return $status === 200
            ? ['ok' => true, 'status' => $status, 'error' => '']
            : ['ok' => false, 'status' => $status, 'error' => 'portal responded ' . $status];
    }

    /** Production transport: HTTPS POST with short timeouts so a close action is never held up. */
    public static function curlPost(string $url, string $jsonBody): array
    {
        $ch = curl_init($url);
        curl_setopt_array($ch, [
            CURLOPT_POST => true,
            CURLOPT_POSTFIELDS => $jsonBody,
            CURLOPT_HTTPHEADER => ['Content-Type: application/json'],
            CURLOPT_RETURNTRANSFER => true,
            CURLOPT_CONNECTTIMEOUT => 3,
            CURLOPT_TIMEOUT => 8,
        ]);
        $raw = curl_exec($ch);
        $status = (int) curl_getinfo($ch, CURLINFO_RESPONSE_CODE);
        curl_close($ch);
        return ['status' => $status, 'body' => is_string($raw) ? $raw : ''];
    }
}
