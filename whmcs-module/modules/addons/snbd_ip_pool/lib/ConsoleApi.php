<?php

declare(strict_types=1);

namespace SnbdIpPool;

/**
 * HMAC signing for the console-facing read endpoint (api.php).
 *
 * Signature: HMAC-SHA256(secret, "<unix ts>\n<raw body>"), sent as X-Pool-Ts and X-Pool-Sig.
 * Requests older or newer than MAX_SKEW seconds are rejected. The endpoint is read-only.
 */
final class ConsoleApi
{
    public const MAX_SKEW = 120;
    public const MIN_SECRET_LENGTH = 32;

    public static function sign(string $secret, int $timestamp, string $body): string
    {
        return hash_hmac('sha256', $timestamp . "\n" . $body, $secret);
    }

    public static function verify(string $secret, string $tsHeader, string $body, string $sigHeader, int $now): bool
    {
        if (strlen($secret) < self::MIN_SECRET_LENGTH) {
            return false;
        }
        if ($tsHeader === '' || !ctype_digit($tsHeader) || abs($now - (int) $tsHeader) > self::MAX_SKEW) {
            return false;
        }
        if (preg_match('/^[a-f0-9]{64}$/i', $sigHeader) !== 1) {
            return false;
        }
        return hash_equals(self::sign($secret, (int) $tsHeader, $body), strtolower($sigHeader));
    }

    /**
     * Free addresses only, in the shape the console needs to claim one.
     *
     * @param list<array<string, mixed>> $rows
     * @return list<array{ip: string, ipv6: string, source: string}>
     */
    public static function freeList(array $rows): array
    {
        $out = [];
        foreach ($rows as $row) {
            if ($row['status'] !== 'free') {
                continue;
            }
            $out[] = ['ip' => $row['ip'], 'ipv6' => $row['ipv6'], 'source' => $row['source']];
        }
        return $out;
    }

    public static function newSecret(): string
    {
        return bin2hex(random_bytes(32));
    }
}
